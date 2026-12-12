const GOOGLE_API_BASE = "https://generativelanguage.googleapis.com/v1beta";

let keyCursor = 0;

const QUOTA_SAFETY_FACTOR = 1.0;
const QUOTA_MAX_QUEUE_WAIT_MS = 120000;
const LOCAL_QUOTA_STATE = new Map();

// RPM / TPM / RPD snapshots copied from the user's AI Studio quota screen.
// The limiter uses the displayed caps without an additional blanket reserve.
// These are project-level snapshots, not live quota lookups.
const MODEL_QUOTAS = {
  "gemini-3.8-flash-lite-preview-tts": { rpm: 3, tpm: 10000, rpd: 10 },
  "gemini-3.8-flash-preview-tts": { rpm: 3, tpm: 10000, rpd: 10 },
  "gemini-3.1-flash-preview-tts": { rpm: 3, tpm: 10000, rpd: 10 },
  "gemini-2.5-flash-preview-tts": { rpm: 3, tpm: 10000, rpd: 10 },
  "gemini-3.8-flash-lite-tts": { rpm: 3, tpm: 10000, rpd: 10 },
  "gemini-3.8-flash-tts": { rpm: 3, tpm: 10000, rpd: 10 },
  "gemini-3.1-flash-tts": { rpm: 3, tpm: 10000, rpd: 10 },
  "gemini-2.5-flash-tts": { rpm: 3, tpm: 10000, rpd: 10 },
  "gemini-3.8-flash": { rpm: 5, tpm: 250000, rpd: 20 },
  "gemini-4-hydrogen": { rpm: 5, tpm: 250000, rpd: 20 },
  "gemini-robotics-er-2-preview": { rpm: 5, tpm: 250000, rpd: 20 },
  "gemini-3.6-flash": { rpm: 5, tpm: 250000, rpd: 20 },
  "gemini-3-flash": { rpm: 5, tpm: 250000, rpd: 20 },
  "gemini-3.5-flash-lite": { rpm: 15, tpm: 250000, rpd: 500 },
  "gemini-3.1-flash-lite": { rpm: 15, tpm: 250000, rpd: 500 },
  "gemini-2.5-flash-lite": { rpm: 10, tpm: 250000, rpd: 20 },
  "gemma-4-26b": { rpm: 30, tpm: 16000, rpd: 14400 },
  "gemma-4-26b-a4b": { rpm: 30, tpm: 16000, rpd: 14400 },
  "gemma-4-31b": { rpm: 30, tpm: 16000, rpd: 14400 },
  "gemini-embedding-001": { rpm: 100, tpm: 30000, rpd: 1000 },
  "gemini-embedding-2": { rpm: 100, tpm: 30000, rpd: 1000 },
  "gemini-embedding-002": { rpm: 100, tpm: 30000, rpd: 1000 },
};

const QUOTA_RESERVE_LUA = [
  'local now = tonumber(ARGV[1])',
  'local tokenCost = tonumber(ARGV[2])',
  'local rpmLimit = tonumber(ARGV[3])',
  'local tpmLimit = tonumber(ARGV[4])',
  'local rpdLimit = tonumber(ARGV[5])',
  'local dailyBaseline = tonumber(ARGV[6])',
  'local requestId = ARGV[7]',
  'local minuteKey = KEYS[1]',
  'local dayKey = KEYS[2]',
  'redis.call("SET", dayKey, dailyBaseline, "NX", "EX", 172800)',
  'redis.call("ZREMRANGEBYSCORE", minuteKey, "-inf", now - 60000)',
  'local entries = redis.call("ZRANGE", minuteKey, 0, -1, "WITHSCORES")',
  'local requestCount = #entries / 2',
  'local usedTokens = 0',
  'for i = 1, #entries, 2 do',
  '  local separator = string.find(entries[i], "|")',
  '  if separator then usedTokens = usedTokens + tonumber(string.sub(entries[i], 1, separator - 1)) end',
  'end',
  'local dailyCount = tonumber(redis.call("GET", dayKey) or "0")',
  'if dailyCount >= rpdLimit then return {0, -1, dailyCount, usedTokens, requestCount} end',
  'local waitMs = 0',
  'if requestCount >= rpmLimit and #entries >= 2 then',
  '  waitMs = math.max(waitMs, tonumber(entries[2]) + 60000 - now)',
  'end',
  'if usedTokens + tokenCost > tpmLimit then',
  '  local remainingTokens = usedTokens',
  '  for i = 1, #entries, 2 do',
  '    local separator = string.find(entries[i], "|")',
  '    if separator then remainingTokens = remainingTokens - tonumber(string.sub(entries[i], 1, separator - 1)) end',
  '    if remainingTokens + tokenCost <= tpmLimit then',
  '      waitMs = math.max(waitMs, tonumber(entries[i + 1]) + 60000 - now)',
  '      break',
  '    end',
  '  end',
  '  if remainingTokens + tokenCost > tpmLimit then return {0, -2, dailyCount, usedTokens, requestCount} end',
  'end',
  'if waitMs > 0 then return {0, waitMs, dailyCount, usedTokens, requestCount} end',
  'redis.call("ZADD", minuteKey, now, tostring(tokenCost) .. "|" .. requestId)',
  'redis.call("EXPIRE", minuteKey, 120)',
  'dailyCount = redis.call("INCR", dayKey)',
  'redis.call("EXPIRE", dayKey, 172800)',
  'return {1, 0, dailyCount, usedTokens + tokenCost, requestCount + 1}',
].join("\n");

function isProxyQuotaLimiterEnabled(env) {
  // Enabled by default so the proxy schedules requests against the supplied
  // project quota snapshot. Explicitly set "off" to bypass this local scheduler.
  return String(env.GEMINI_PROXY_QUOTA_LIMITER || "").trim().toLowerCase() !== "off";
}

function getModelQuota(model) {
  const id = String(model || "").trim().toLowerCase().replace(/^models\//, "");
  const known = Object.keys(MODEL_QUOTAS).sort((a, b) => b.length - a.length);
  const matched = known.find((name) =>
    id === name ||
    id.startsWith(name + "-preview") ||
    id.startsWith(name + "-latest") ||
    id.startsWith(name + "-exp") ||
    id.startsWith(name + "-it") ||
    (id.startsWith(name + "-") && /^[0-9]/.test(id.slice(name.length + 1)))
  );
  if (!matched) return null;
  const quota = MODEL_QUOTAS[matched];
  return {
    rpm: Math.max(1, Math.floor(quota.rpm * QUOTA_SAFETY_FACTOR)),
    tpm: Math.max(1, Math.floor(quota.tpm * QUOTA_SAFETY_FACTOR)),
    rpd: Math.max(1, Math.floor(quota.rpd * QUOTA_SAFETY_FACTOR)),
  };
}

function pacificDateKey(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return values.year + "-" + values.month + "-" + values.day;
}

function secondsUntilPacificMidnight(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, Number(part.value)]));
  return Math.max(1, 86400 - values.hour * 3600 - values.minute * 60 - values.second);
}

function getDailyBaseline(env, model, dateKey) {
  // Start from zero unless a known pre-existing daily usage value is supplied.
  // The supplied AI Studio snapshot showed 0 used for the listed models.
  const configuredDate = String(env.GEMINI_RPD_BASELINE_DATE || "").trim();
  if (!configuredDate || configuredDate !== dateKey) return 0;

  let baseline = {};
  try {
    baseline = JSON.parse(env.GEMINI_RPD_BASELINE || "{}");
  } catch {
    baseline = {};
  }
  if (!Object.prototype.hasOwnProperty.call(baseline, model)) return 0;
  return Math.max(0, Math.floor(Number(baseline[model]) || 0));
}

function estimateRequestTokens(googleBody, generationConfig) {
  let characters = 0;
  let images = 0;
  let audio = 0;
  let files = 0;

  const visit = (value) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!value || typeof value !== "object") return;
    if (typeof value.text === "string") characters += value.text.length;
    if (value.inlineData?.mimeType) {
      const mime = String(value.inlineData.mimeType).toLowerCase();
      if (mime.startsWith("image/")) images += 1;
      else if (mime.startsWith("audio/")) audio += 1;
      else if (mime === "application/pdf") files += 1;
    }
    for (const [key, child] of Object.entries(value)) {
      if (key !== "text" && key !== "inlineData") visit(child);
    }
  };

  visit(googleBody);

  // maxOutputTokens is a ceiling, not the normal output size. MangaYomi
  // commonly sends 20,000; charging all of it falsely exhausted Gemma's
  // smaller TPM budget even for short translation pages.
  const promptEstimate = Math.ceil(characters / 2) + images * 4096 + audio * 12000 + files * 12000;
  const outputCeiling = Math.max(1, Number(generationConfig.maxOutputTokens) || 4096);
  const expectedOutput = Math.max(512, Math.ceil(characters / 3) + 512);
  const outputEstimate = Math.min(outputCeiling, expectedOutput);
  const candidates = Math.max(1, Number(generationConfig.candidateCount) || 1);
  return promptEstimate + outputEstimate * candidates;
}
function estimateEmbeddingTokens(requests) {
  const characters = requests.reduce((sum, request) =>
    sum + String(request.content?.parts?.map((part) => part.text || "").join("") || "").length, 0);
  return Math.max(1, characters);
}

function quotaError(message, code, retryAfter, status = 429) {
  const error = new Error(message);
  error.proxyStatus = status;
  error.proxyCode = code;
  error.retryAfter = Math.max(1, Math.ceil(retryAfter || 1));
  return error;
}

function reserveLocalQuota(model, limits, tokenCost, env, now) {
  const dateKey = pacificDateKey(new Date(now));
  const stateKey = model + ":" + dateKey;
  let state = LOCAL_QUOTA_STATE.get(stateKey);
  if (!state) {
    state = { daily: getDailyBaseline(env, model, dateKey), entries: [] };
    LOCAL_QUOTA_STATE.set(stateKey, state);
  }

  state.entries = state.entries.filter((entry) => now - entry.at < 60000);
  if (state.daily >= limits.rpd) {
    return { allowed: false, reason: "daily", waitMs: secondsUntilPacificMidnight(new Date(now)) * 1000 };
  }
  const usedTokens = state.entries.reduce((sum, entry) => sum + entry.tokens, 0);
  let waitMs = 0;
  if (state.entries.length >= limits.rpm) {
    waitMs = Math.max(waitMs, state.entries[0].at + 60000 - now);
  }
  if (usedTokens + tokenCost > limits.tpm) {
    let remainingTokens = usedTokens;
    for (const entry of state.entries) {
      remainingTokens -= entry.tokens;
      if (remainingTokens + tokenCost <= limits.tpm) {
        waitMs = Math.max(waitMs, entry.at + 60000 - now);
        break;
      }
    }
    if (remainingTokens + tokenCost > limits.tpm) {
      return { allowed: false, reason: "too_large", waitMs: 0 };
    }
  }
  if (waitMs > 0) return { allowed: false, reason: "minute", waitMs };
  state.entries.push({ at: now, tokens: tokenCost });
  state.daily += 1;
  return { allowed: true };
}

async function reserveSharedQuota(model, limits, tokenCost, env, now) {
  const baseUrl = String(env.UPSTASH_REDIS_REST_URL || "").replace(/\/+$/, "");
  const token = String(env.UPSTASH_REDIS_REST_TOKEN || "");
  if (!baseUrl || !token) return null;
  if (!/^https:\/\//i.test(baseUrl)) throw new Error("UPSTASH_REDIS_REST_URL must use HTTPS.");

  const dateKey = pacificDateKey(new Date(now));
  const configuredNamespace = String(env.GEMINI_QUOTA_NAMESPACE || "").trim();
  // Migrate the old default namespace so counters from the earlier opt-in
  // scheduler (including the obsolete 3.8 baseline) do not contaminate this snapshot.
  const namespaceValue = !configuredNamespace || configuredNamespace === "default-project"
    ? "ai-studio-2026-12-12"
    : configuredNamespace;
  const namespace = namespaceValue.replace(/[^a-zA-Z0-9:_-]/g, "_");
  const root = "gemini-proxy:" + namespace + ":" + model + ":" + dateKey;
  const baseline = getDailyBaseline(env, model, dateKey);
  const requestId = now + "-" + Math.random().toString(36).slice(2);
  const response = await fetch(baseUrl + "/", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify([
      "EVAL", QUOTA_RESERVE_LUA, "2", root + ":minute", root + ":day",
      String(now), String(tokenCost), String(limits.rpm), String(limits.tpm),
      String(limits.rpd), String(baseline), requestId,
    ]),
    signal: AbortSignal.timeout(10000),
  });

  if (!response.ok) throw new Error("Upstash returned HTTP " + response.status + ".");
  const payload = await response.json();
  if (payload.error) throw new Error("Upstash error: " + payload.error);
  const result = payload.result;
  if (!Array.isArray(result) || result.length < 2) throw new Error("Upstash returned an invalid quota result.");
  if (Number(result[0]) === 1) return { allowed: true };
  if (Number(result[1]) === -1) {
    return { allowed: false, reason: "daily", waitMs: secondsUntilPacificMidnight(new Date(now)) * 1000 };
  }
  if (Number(result[1]) === -2) return { allowed: false, reason: "too_large", waitMs: 0 };
  return { allowed: false, reason: "minute", waitMs: Math.max(250, Number(result[1]) || 1000) };
}

async function reserveQuota(model, limits, tokenCost, env) {
  const now = Date.now();
  const shared = await reserveSharedQuota(model, limits, tokenCost, env, now);
  if (shared) return shared;
  return reserveLocalQuota(model, limits, tokenCost, env, now);
}

async function waitForQuota(model, limits, tokenCost, env) {
  const started = Date.now();
  let totalWait = 0;
  while (true) {
    let reservation;
    try {
      reservation = await reserveQuota(model, limits, tokenCost, env);
    } catch (error) {
      if (env.UPSTASH_REDIS_REST_URL || env.UPSTASH_REDIS_REST_TOKEN) {
        throw quotaError("The shared quota store is unavailable: " + error.message, "quota_store_unavailable", 30, 503);
      }
      throw error;
    }
    if (reservation.allowed) return totalWait;
    if (reservation.reason === "daily") {
      logProxyMetric({
        event: "proxy_quota_blocked",
        model,
        reason: "daily",
        rpm_limit: limits.rpm,
        tpm_limit: limits.tpm,
        rpd_limit: limits.rpd,
        estimated_tokens: tokenCost,
        store: env.UPSTASH_REDIS_REST_URL && env.UPSTASH_REDIS_REST_TOKEN ? "upstash_shared" : "instance_local",
      });
      throw quotaError(
        "The proxy's configured daily request budget for " + model + " is exhausted until the Pacific-time daily reset.",
        "proxy_daily_budget_reached",
        Math.ceil(reservation.waitMs / 1000)
      );
    }
    if (reservation.reason === "too_large") {
      logProxyMetric({
        event: "proxy_quota_blocked",
        model,
        reason: "estimated_token_budget",
        rpm_limit: limits.rpm,
        tpm_limit: limits.tpm,
        rpd_limit: limits.rpd,
        estimated_tokens: tokenCost,
      });
      throw quotaError(
        "This request is estimated to exceed the proxy's configured per-minute token budget for " + model + ". Reduce the prompt or output limit.",
        "proxy_request_exceeds_token_budget",
        60,
        413
      );
    }
    const waitMs = Math.max(250, reservation.waitMs);
    if (Date.now() - started + waitMs > QUOTA_MAX_QUEUE_WAIT_MS) {
      logProxyMetric({
        event: "proxy_quota_blocked",
        model,
        reason: "queue_wait_limit",
        rpm_limit: limits.rpm,
        tpm_limit: limits.tpm,
        rpd_limit: limits.rpd,
        estimated_tokens: tokenCost,
        queue_wait_ms: totalWait,
        next_wait_ms: waitMs,
        max_queue_wait_ms: QUOTA_MAX_QUEUE_WAIT_MS,
        store: env.UPSTASH_REDIS_REST_URL && env.UPSTASH_REDIS_REST_TOKEN ? "upstash_shared" : "instance_local",
      });
      throw quotaError(
        "The proxy's quota queue for " + model + " is full after " + Math.ceil(QUOTA_MAX_QUEUE_WAIT_MS / 1000) + " seconds. Retry later.",
        "proxy_rate_limit_queue_full",
        Math.ceil(waitMs / 1000)
      );
    }
    await new Promise((resolve) => setTimeout(resolve, waitMs + 50));
    totalWait += waitMs + 50;
  }
}

function logProxyMetric(metrics) {
  try {
    console.info("[gemini-proxy-metrics] " + JSON.stringify(metrics));
  } catch {
    // Metrics must never interrupt a translation.
  }
}


function corsHeaders(headers = {}) {
  const result = new Headers(headers);
  result.set("Access-Control-Allow-Origin", "*");
  result.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  result.set("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Requested-With");
  result.set("Access-Control-Expose-Headers", "Retry-After, Server-Timing, X-Proxy-Quota-Wait-Ms, X-Proxy-Gemini-Ms, X-Proxy-Region");
  result.set("Access-Control-Max-Age", "86400");
  return result;
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: corsHeaders({
      "Content-Type": "application/json; charset=utf-8",
      ...headers,
    }),
  });
}

function openAIError(message, type = "api_error", code = null, status = 500, param = null, headers = {}) {
  return json({ error: { message, type, param, code } }, status, headers);
}

function getKeys(env) {
  const raw = env.GEMINI_API_KEYS || env.GEMINI_API_KEY || "";
  // Repeated entries are the same credential, not independent pool slots.
  return [...new Set(raw.split(/[\n,;]+/).map((key) => key.trim()).filter(Boolean))];
}

function getRequestPath(url) {
  return url.pathname.replace(/^\/api/, "").replace(/\/+$/, "") || "/";
}

function getBearerToken(request) {
  const value = request.headers.get("authorization") || "";
  const match = value.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

function errorMessageFromGoogle(data, fallback) {
  return data && data.error && data.error.message ? data.error.message : fallback;
}

function googleApiError(response, data, fallback) {
  const retryAfter = response.headers.get("retry-after");
  const headers = retryAfter ? { "Retry-After": retryAfter } : {};

  return openAIError(
    errorMessageFromGoogle(data, fallback),
    response.status === 429 ? "rate_limit_error" : "api_error",
    data?.error?.status || String(response.status),
    response.status,
    null,
    headers
  );
}

function keyOrder(keys) {
  if (keys.length < 2) return keys.slice();
  const start = keyCursor % keys.length;
  keyCursor = (keyCursor + 1) % keys.length;
  return keys.slice(start).concat(keys.slice(0, start));
}

// Keys are selected round-robin for credential management. Configure keys from
// the same Google Cloud project: project-level quotas are shared by its keys.
// A 429 / RESOURCE_EXHAUSTED response is never retried with another key.
async function fetchWithKeyPool(keys, makeUrl, makeInit, quotaPolicy = null) {
  let lastError = null;
  const orderedKeys = keyOrder(keys);

  // A quota reservation belongs to one logical Gemini request, not one API-key
  // attempt. Reserve once so a 5xx/network failover does not consume RPM/RPD
  // multiple times for the same client request.
  if (quotaPolicy) {
    quotaPolicy.waitMs = (quotaPolicy.waitMs || 0) + await waitForQuota(
      quotaPolicy.model, quotaPolicy.limits, quotaPolicy.tokenCost, quotaPolicy.env
    );
  }

  for (let index = 0; index < orderedKeys.length; index += 1) {
    const key = orderedKeys[index];
    try {
      const init = typeof makeInit === "function" ? makeInit(key) : makeInit;
      const response = await fetch(makeUrl(key), init);

      if (response.status >= 500 && index < orderedKeys.length - 1) {
        await response.body?.cancel();
        continue;
      }

      return response;
    } catch (error) {
      if (error.name === "TimeoutError" || error.name === "AbortError") throw error;
      lastError = error;
    }
  }

  throw lastError || new Error("All configured Gemini credentials failed.");
}

function camelCaseObject(value) {
  if (Array.isArray(value)) return value.map(camelCaseObject);
  if (!value || typeof value !== "object") return value;
  const result = {};
  for (const [key, child] of Object.entries(value)) {
    const normalized = key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
    result[normalized] = camelCaseObject(child);
  }
  return result;
}

function getGoogleOptions(body) {
  return body.google ||
    body.extra_body?.google ||
    body.extra_body?.extra_body?.google ||
    body.provider_options?.google ||
    {};
}

function normalizeModel(model) {
  const value = String(model || "").trim().replace(/^models\//, "");
  if (!value || value.includes("?") || value.includes("#")) {
    throw new Error("A valid Gemini model name is required.");
  }
  return value;
}

function parseDataUrl(value) {
  const match = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/i.exec(value || "");
  if (!match) return null;

  const mimeType = (match[1] || "application/octet-stream").toLowerCase();
  const payload = match[3];
  const base64 = Boolean(match[2]);
  const buffer = base64
    ? Buffer.from(payload.replace(/\s/g, ""), "base64")
    : Buffer.from(decodeURIComponent(payload), "utf8");

  return { mimeType, data: buffer.toString("base64"), size: buffer.length };
}

function imageHostAllowed(hostname, env) {
  const configured = String(env.REMOTE_IMAGE_DOMAINS || "")
    .split(/[,\n;]+/)
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);

  if (!configured.length) return false;
  const host = hostname.toLowerCase();
  return configured.some((pattern) => {
    if (pattern.startsWith("*.")) {
      const suffix = pattern.slice(1);
      return host.endsWith(suffix) && host !== suffix.slice(1);
    }
    return host === pattern;
  });
}

async function fetchRemoteMedia(urlValue, env, maxBytes = 20 * 1024 * 1024) {
  let url;
  try {
    url = new URL(urlValue);
  } catch {
    throw new Error("Invalid media URL.");
  }

  if (url.protocol !== "https:" || !imageHostAllowed(url.hostname, env)) {
    throw new Error(
      "Remote media URL is disabled. Use a data URL or add its hostname to REMOTE_IMAGE_DOMAINS in Vercel."
    );
  }

  const response = await fetch(url, {
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });

  if (!response.ok) throw new Error("Remote media download failed with HTTP " + response.status + ".");
  const mimeType = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (!/^(image\/|audio\/|video\/|application\/pdf$)/.test(mimeType)) {
    throw new Error("Remote media has an unsupported content type.");
  }

  const declaredLength = Number(response.headers.get("content-length") || 0);
  if (declaredLength > maxBytes) throw new Error("Remote media exceeds the size limit.");

  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > maxBytes) throw new Error("Remote media exceeds the size limit.");

  return { mimeType, data: buffer.toString("base64"), size: buffer.length };
}

async function mediaPartFromUrl(urlValue, env, fallbackMime = "image/jpeg") {
  if (typeof urlValue !== "string" || !urlValue) throw new Error("Media URL is missing.");

  const data = parseDataUrl(urlValue);
  if (data) {
    if (data.size > 4 * 1024 * 1024) throw new Error("Inline media exceeds the 4 MB request limit.");
    return { inlineData: { mimeType: data.mimeType || fallbackMime, data: data.data } };
  }

  const downloaded = await fetchRemoteMedia(urlValue, env);
  return { inlineData: { mimeType: downloaded.mimeType || fallbackMime, data: downloaded.data } };
}

function safeJsonParse(value, fallback = {}) {
  if (typeof value === "object" && value !== null) return value;
  try {
    return JSON.parse(value || "{}");
  } catch {
    return fallback;
  }
}

function normalizeToolDeclarations(body) {
  const declarations = [];
  const openAITools = Array.isArray(body.tools) ? body.tools : [];

  for (const item of openAITools) {
    if (item?.type !== "function" || !item.function?.name) continue;
    const fn = item.function;
    declarations.push({
      name: fn.name,
      description: fn.description || "",
      ...(fn.parameters ? { parameters: fn.parameters } : {}),
    });
  }

  for (const fn of Array.isArray(body.functions) ? body.functions : []) {
    if (!fn?.name) continue;
    declarations.push({
      name: fn.name,
      description: fn.description || "",
      ...(fn.parameters ? { parameters: fn.parameters } : {}),
    });
  }

  return declarations;
}

function normalizeToolChoice(choice) {
  if (choice === "none") return { mode: "NONE" };
  if (choice === "required") return { mode: "ANY" };
  if (choice === "auto" || choice == null) return { mode: "AUTO" };

  const name = choice?.function?.name || choice?.name;
  if (name) return { mode: "ANY", allowedFunctionNames: [name] };
  return { mode: "AUTO" };
}

async function convertContent(content, env) {
  if (typeof content === "string") return [{ text: content }];
  if (!Array.isArray(content)) {
    if (content == null) return [{ text: "" }];
    throw new Error("Message content must be a string or an array of content parts.");
  }

  const parts = [];

  for (const item of content) {
    if (!item || typeof item !== "object") continue;

    if (item.type === "text" || item.type === "input_text") {
      parts.push({ text: String(item.text || "") });
      continue;
    }

    if (item.type === "image_url") {
      const urlValue = typeof item.image_url === "string" ? item.image_url : item.image_url?.url;
      parts.push(await mediaPartFromUrl(urlValue, env, "image/jpeg"));
      continue;
    }

    if (item.type === "input_image") {
      const imageValue = item.image_url || item.url || item.data;
      const urlValue = typeof imageValue === "object" ? imageValue.url : imageValue;
      parts.push(await mediaPartFromUrl(urlValue, env, "image/jpeg"));
      continue;
    }

    if (item.type === "input_audio" || item.type === "audio") {
      const raw = item.input_audio || item;
      const format = String(raw.format || "wav").toLowerCase();
      const mimeType = format === "mp3" ? "audio/mpeg" : "audio/" + format;
      if (raw.data && raw.data.startsWith("data:")) {
        parts.push(await mediaPartFromUrl(raw.data, env, mimeType));
      } else if (raw.data) {
        parts.push({ inlineData: { mimeType, data: raw.data } });
      } else if (raw.url) {
        parts.push(await mediaPartFromUrl(raw.url, env, mimeType));
      }
      continue;
    }

    if (item.type === "file" || item.type === "input_file") {
      const file = item.file || item;
      const dataValue = file.file_data || file.data || file.url;
      if (dataValue) {
        if (typeof dataValue === "string" && !dataValue.startsWith("data:") && !/^https:\/\//i.test(dataValue)) {
          parts.push({
            inlineData: {
              mimeType: file.mime_type || "application/pdf",
              data: dataValue,
            },
          });
        } else {
          const media = await mediaPartFromUrl(dataValue, env, file.mime_type || "application/pdf");
          parts.push(media);
        }
      } else {
        throw new Error("File input must contain base64 data or an allowed HTTPS URL.");
      }
      continue;
    }

    if (item.type === "video_url" || item.type === "input_video") {
      throw new Error("OpenAI video content blocks are not supported by this Chat Completions adapter yet. Use Gemini's native video fileData API.");
    }

    throw new Error("Unsupported content part type: " + String(item.type || "unknown"));
  }

  return parts.length ? parts : [{ text: "" }];
}

async function convertMessages(messages, env) {
  const contents = [];
  const systemParts = [];
  const toolNames = new Map();

  for (const message of messages) {
    if (!message || typeof message !== "object") {
      throw new Error("Every messages item must be an object.");
    }

    const role = String(message.role || "");

    if (role === "system" || role === "developer") {
      const parts = await convertContent(message.content, env);
      const text = parts.filter((part) => typeof part.text === "string").map((part) => part.text).join("");
      if (text) systemParts.push(text);
      continue;
    }

    if (role === "user") {
      const userParts = await convertContent(message.content, env);
      contents.push({ role: "user", parts: userParts.length ? userParts : [{ text: "" }] });
      continue;
    }

    if (role === "assistant") {
      const parts = await convertContent(message.content, env);
      for (const call of message.tool_calls || []) {
        const fn = call?.function;
        if (!fn?.name) continue;
        const args = safeJsonParse(fn.arguments, {});
        toolNames.set(call.id, fn.name);
        const thoughtSignature = call.extra_content?.google?.thought_signature;
        parts.push({
          functionCall: {
            name: fn.name,
            args,
            ...(thoughtSignature ? { thoughtSignature } : {}),
          },
        });
      }

      if (message.function_call?.name) {
        parts.push({
          functionCall: {
            name: message.function_call.name,
            args: safeJsonParse(message.function_call.arguments, {}),
          },
        });
      }

      contents.push({ role: "model", parts });
      continue;
    }

    if (role === "tool" || role === "function") {
      const name = message.name || toolNames.get(message.tool_call_id);
      if (!name) throw new Error("Tool response is missing its function name.");
      const responseText = typeof message.content === "string"
        ? message.content
        : JSON.stringify(message.content);
      contents.push({
        role: "user",
        parts: [{
          functionResponse: {
            name,
            response: { result: responseText },
          },
        }],
      });
      continue;
    }

    throw new Error("Unsupported message role: " + role);
  }

  if (!contents.length) throw new Error("At least one user, assistant, or tool message is required.");

  return {
    contents,
    systemInstruction: systemParts.length
      ? { parts: [{ text: systemParts.join("\n\n") }] }
      : undefined,
  };
}

function makeGenerationConfig(body, google) {
  const config = {};
  const customConfig = google.generationConfig || google.generation_config || {};
  if (typeof body.temperature === "number") config.temperature = body.temperature;
  if (typeof body.top_p === "number") config.topP = body.top_p;
  if (typeof body.top_k === "number") config.topK = body.top_k;
  if (typeof body.frequency_penalty === "number") config.frequencyPenalty = body.frequency_penalty;
  if (typeof body.presence_penalty === "number") config.presencePenalty = body.presence_penalty;
  if (typeof body.seed === "number") config.seed = body.seed;

  const maxTokens = body.max_completion_tokens ?? body.max_tokens;
  if (typeof maxTokens === "number") config.maxOutputTokens = maxTokens;

  if (body.stop) config.stopSequences = Array.isArray(body.stop) ? body.stop : [body.stop];
  if (body.response_format?.type === "json_object") {
    config.responseMimeType = "application/json";
  }
  if (body.response_format?.type === "json_schema") {
    const schema = body.response_format.json_schema?.schema;
    config.responseMimeType = "application/json";
    if (schema) config.responseJsonSchema = schema;
  }
  if (Array.isArray(body.modalities)) {
    config.responseModalities = body.modalities.map((item) => String(item).toUpperCase());
  }
  if (body.audio?.voice) {
    config.speechConfig = {
      voiceConfig: { prebuiltVoiceConfig: { voiceName: body.audio.voice } },
    };
  }

  Object.assign(config, camelCaseObject(customConfig));

  return config;
}

function buildGoogleTools(body, google) {
  const declarations = normalizeToolDeclarations(body);
  const tools = [];

  if (declarations.length && body.tool_choice !== "none" && body.function_call !== "none") {
    tools.push({ functionDeclarations: declarations });
  }

  const customTools = google.tools || [];
  if (Array.isArray(customTools)) {
    for (const tool of customTools) tools.push(camelCaseObject(tool));
  }

  if (body.code_interpreter || body.tools?.some((tool) => tool?.type === "code_interpreter")) {
    tools.push({ codeExecution: {} });
  }

  if (body.web_search_options || body.tools?.some((tool) => tool?.type === "web_search")) {
    tools.push({ googleSearch: {} });
  }

  return tools;
}

function buildToolConfig(body, declarationCount, google) {
  if (!declarationCount) return google.toolConfig ? camelCaseObject(google.toolConfig) : undefined;
  if (body.tool_choice === "none" || body.function_call === "none") return undefined;

  const choice = normalizeToolChoice(body.tool_choice || body.function_call);
  const functionCallingConfig = {
    mode: choice.mode,
    ...(choice.allowedFunctionNames ? { allowedFunctionNames: choice.allowedFunctionNames } : {}),
  };
  return { functionCallingConfig };
}

function extractCandidateParts(candidate) {
  return candidate?.content?.parts || [];
}

function finishReasonFromGoogle(reason, hasToolCalls = false) {
  if (hasToolCalls) return "tool_calls";
  if (reason === "MAX_TOKENS") return "length";
  if (reason === "SAFETY" || reason === "BLOCKLIST" || reason === "PROHIBITED_CONTENT" || reason === "IMAGE_SAFETY") return "content_filter";
  return "stop";
}

function mapCandidate(candidate, index) {
  const textParts = [];
  const toolCalls = [];
  const images = [];
  const audio = [];
  const thoughts = [];
  let hasToolCalls = false;

  for (const part of extractCandidateParts(candidate)) {
    if (typeof part.text === "string") {
      if (part.thought) thoughts.push(part.text);
      else textParts.push(part.text);
    }
    if (part.functionCall?.name) {
      hasToolCalls = true;
      toolCalls.push({
        id: "call_" + Math.random().toString(36).slice(2),
        type: "function",
        function: {
          name: part.functionCall.name,
          arguments: JSON.stringify(part.functionCall.args || {}),
        },
        ...(part.thoughtSignature ? { extra_content: { google: { thought_signature: part.thoughtSignature } } } : {}),
      });
    }
    if (part.inlineData?.mimeType?.startsWith("image/")) {
      images.push({
        type: "image_url",
        image_url: { url: "data:" + part.inlineData.mimeType + ";base64," + part.inlineData.data },
      });
    }
    if (part.inlineData?.mimeType?.startsWith("audio/")) {
      audio.push({
        data: part.inlineData.data,
        mime_type: part.inlineData.mimeType,
      });
    }
  }

  const message = {
    role: "assistant",
    content: textParts.length ? textParts.join("") : (hasToolCalls ? null : ""),
  };
  if (toolCalls.length) message.tool_calls = toolCalls;
  if (images.length) message.images = images;
  if (audio.length) message.audio = audio;
  if (thoughts.length) message.extra_content = { google: { thoughts } };

  const finishReason = finishReasonFromGoogle(candidate?.finishReason, hasToolCalls);

  return {
    index,
    message,
    finish_reason: finishReason,
    ...(candidate?.avgLogprobs !== undefined ? { logprobs: null } : {}),
  };
}

function makeUsage(metadata = {}) {
  const prompt = Number(metadata.promptTokenCount || 0);
  const completion = Number(metadata.candidatesTokenCount || 0);
  const thought = Number(metadata.thoughtsTokenCount || 0);

  return {
    prompt_tokens: prompt,
    completion_tokens: completion + thought,
    total_tokens: Number(metadata.totalTokenCount || prompt + completion + thought),
    ...(thought ? { completion_tokens_details: { reasoning_tokens: thought } } : {}),
  };
}

function makeChatCompletion(data, model) {
  if (data?.promptFeedback?.blockReason && !data?.candidates?.length) {
    throw new Error("Gemini blocked the prompt: " + data.promptFeedback.blockReason);
  }

  const candidates = Array.isArray(data.candidates) ? data.candidates : [];
  const choices = candidates.map((candidate, index) => mapCandidate(candidate, index));

  return {
    id: "chatcmpl-" + Math.random().toString(36).slice(2),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices,
    usage: makeUsage(data.usageMetadata),
    ...(data.promptFeedback ? { prompt_feedback: data.promptFeedback } : {}),
    ...(data.groundingMetadata ? { grounding_metadata: data.groundingMetadata } : {}),
  };
}

function sseChunk(id, created, model, index, delta, finishReason = null) {
  return {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index, delta, finish_reason: finishReason }],
  };
}

function streamOpenAI(upstream, model, includeUsage = false, metricContext = null) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const id = "chatcmpl-" + Math.random().toString(36).slice(2);
  const created = Math.floor(Date.now() / 1000);
  const reader = upstream.body.getReader();

  const body = new ReadableStream({
    async start(controller) {
      const emit = (value) => controller.enqueue(encoder.encode("data: " + JSON.stringify(value) + "\n\n"));
      const toolIndexes = new Map();
      const toolCounters = new Map();
      let finalUsage = null;
      let firstTokenMs = null;
      const streamStartedAt = Date.now();

      try {
        let buffer = "";
        emit(sseChunk(id, created, model, 0, { role: "assistant" }));

        const processEvent = (eventText) => {
          const dataLines = eventText
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trim());
          if (!dataLines.length) return;

          const payload = dataLines.join("\n");
          if (!payload || payload === "[DONE]") return;

          let parsed;
          try { parsed = JSON.parse(payload); } catch { return; }

          if (parsed.usageMetadata) finalUsage = makeUsage(parsed.usageMetadata);

          for (const candidate of parsed.candidates || []) {
            const choiceIndex = Number(candidate.index || 0);

            let candidateHasToolCalls = false;
            for (const part of extractCandidateParts(candidate)) {
              if (typeof part.text === "string" && !part.thought) {
                if (firstTokenMs === null) firstTokenMs = Date.now() - streamStartedAt;
                emit(sseChunk(id, created, model, choiceIndex, { content: part.text }));
              }

              if (part.functionCall?.name) {
                candidateHasToolCalls = true;
                const callKey = choiceIndex + ":" + part.functionCall.name;
                let toolIndex = toolIndexes.get(callKey);
                if (toolIndex === undefined) {
                  toolIndex = toolCounters.get(choiceIndex) || 0;
                  toolCounters.set(choiceIndex, toolIndex + 1);
                  toolIndexes.set(callKey, toolIndex);
                  emit(sseChunk(id, created, model, choiceIndex, {
                    tool_calls: [{
                      index: toolIndex,
                      id: "call_" + Math.random().toString(36).slice(2),
                      type: "function",
                      function: { name: part.functionCall.name, arguments: "" },
                    }],
                  }));
                }

                emit(sseChunk(id, created, model, choiceIndex, {
                  tool_calls: [{
                    index: toolIndex,
                    function: { arguments: JSON.stringify(part.functionCall.args || {}) },
                  }],
                }));
              }
            }

            if (candidate.finishReason) {
              emit(sseChunk(
                id, created, model, choiceIndex, {},
                finishReasonFromGoogle(candidate.finishReason, candidateHasToolCalls)
              ));
            }
          }
        };

        while (true) {
          const result = await reader.read();
          buffer += decoder.decode(result.value || new Uint8Array(), { stream: !result.done });
          buffer = buffer.replace(/\r\n/g, "\n");

          let boundary;
          while ((boundary = buffer.indexOf("\n\n")) !== -1) {
            const eventText = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            processEvent(eventText);
          }

          if (result.done) {
            if (buffer.trim()) processEvent(buffer);
            break;
          }
        }

        if (includeUsage && finalUsage) {
          emit({
            id,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [],
            usage: finalUsage,
          });
        }
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
        if (metricContext) {
          logProxyMetric({
            event: "chat_stream_complete",
            model,
            quota_wait_ms: metricContext.quotaWaitMs || 0,
            first_token_ms: firstTokenMs === null ? null : Math.max(0, (metricContext.upstreamHeadersMs || 0) - (metricContext.quotaWaitMs || 0)) + firstTokenMs,
            stream_body_ms: Date.now() - streamStartedAt,
            region: metricContext.region || "unknown",
            prompt_tokens: Number(finalUsage?.prompt_tokens || 0),
            output_tokens: Number(finalUsage?.completion_tokens || 0),
          });
        }
      } catch (error) {
        if (metricContext) {
          logProxyMetric({
            event: "chat_stream_error",
            model,
            quota_wait_ms: metricContext.quotaWaitMs || 0,
            first_token_ms: firstTokenMs === null ? null : Math.max(0, (metricContext.upstreamHeadersMs || 0) - (metricContext.quotaWaitMs || 0)) + firstTokenMs,
            stream_body_ms: Date.now() - streamStartedAt,
            error_name: String(error?.name || "Error"),
            region: metricContext.region || "unknown",
          });
        }
        controller.error(error);
      } finally {
        reader.releaseLock();
      }
    },
    cancel() {
      return reader.cancel();
    },
  });

  return new Response(body, {
    status: 200,
    headers: corsHeaders({
      ...(metricContext ? {
        "Server-Timing": "prepare;dur=" + (metricContext.preparationMs || 0) +
          ", quota;dur=" + (metricContext.quotaWaitMs || 0) +
          ", gemini;dur=" + Math.max(0, (metricContext.upstreamHeadersMs || 0) - (metricContext.quotaWaitMs || 0)),
      } : {}),
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
    }),
  });
}

async function handleChat(request, keys, env) {
  const preparationStartedAt = Date.now();
  let body;
  try {
    body = await request.json();
  } catch {
    return openAIError("Request body must be valid JSON.", "invalid_request_error", "invalid_json", 400);
  }

  if (!Array.isArray(body.messages) || !body.messages.length) {
    return openAIError("The messages field must be a non-empty array.", "invalid_request_error", "invalid_messages", 400);
  }

  const google = getGoogleOptions(body);
  const declarations = normalizeToolDeclarations(body);
  const n = body.n === undefined ? 1 : Number(body.n);

  if (!Number.isInteger(n) || n < 1 || n > 8) {
    return openAIError("n must be an integer from 1 to 8.", "invalid_request_error", "invalid_n", 400);
  }

  let model;
  let converted;
  try {
    model = normalizeModel(body.model);
    converted = await convertMessages(body.messages, env);
  } catch (error) {
    return openAIError(error.message, "invalid_request_error", "invalid_request", 400);
  }

  const preparationMs = Date.now() - preparationStartedAt;
  const generationConfig = makeGenerationConfig(body, google);
  if (n > 1) generationConfig.candidateCount = n;

  const googleTools = buildGoogleTools(body, google);
  const toolConfig = buildToolConfig(body, declarations.length, google);

  const googleBody = {
    contents: converted.contents,
    ...(converted.systemInstruction ? { systemInstruction: converted.systemInstruction } : {}),
    ...(Object.keys(generationConfig).length ? { generationConfig } : {}),
    ...(googleTools.length ? { tools: googleTools } : {}),
    ...(toolConfig ? { toolConfig } : {}),
    ...(google.safetySettings || google.safety_settings
      ? { safetySettings: camelCaseObject(google.safetySettings || google.safety_settings) }
      : {}),
    ...(google.cachedContent ? { cachedContent: google.cachedContent } : {}),
  };

  // Extra Google-native fields are passed through for advanced model features.
  for (const key of ["labels", "requestOptions", "modelArmorConfig"]) {
    if (google[key] !== undefined) googleBody[key] = google[key];
  }

  const isStream = body.stream === true;
  if (isStream && n > 1) {
    // Gemini supports multiple candidates; stream events are mapped by candidate index.
  }

  const action = isStream ? "streamGenerateContent?alt=sse" : "generateContent";
  const urlForKey = () =>
    GOOGLE_API_BASE + "/models/" + encodeURIComponent(model) + ":" + action;
  const initForKey = (key) => ({
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": key,
    },
    body: JSON.stringify(googleBody),
  });
  // Google owns the authoritative project quota. The local limiter is opt-in
  // because its static model table can be lower than the user's current Google tier.
  const modelQuota = isProxyQuotaLimiterEnabled(env) ? getModelQuota(model) : null;
  if (isProxyQuotaLimiterEnabled(env) && !modelQuota) {
    return openAIError("No optional proxy quota policy is configured for model " + model + ".", "invalid_request_error", "model_quota_not_configured", 400);
  }
  const quotaPolicy = modelQuota ? {
    model,
    limits: modelQuota,
    tokenCost: estimateRequestTokens(googleBody, generationConfig),
    env,
    waitMs: 0,
  } : null;
  const requestTimeoutMs = Math.min(240000, Math.max(10000, Number(env.GEMINI_REQUEST_TIMEOUT_MS) || 120000));
  const initWithTimeout = (key) => ({ ...initForKey(key), signal: AbortSignal.timeout(requestTimeoutMs) });

  let upstream;
  const upstreamStartedAt = Date.now();
  try {
    upstream = await fetchWithKeyPool(keys, urlForKey, initWithTimeout, quotaPolicy);
  } catch (error) {
    if (error.proxyStatus) {
      return openAIError(error.message, error.proxyStatus === 503 ? "server_error" : "rate_limit_error", error.proxyCode, error.proxyStatus, null, { "Retry-After": String(error.retryAfter) });
    }
    if (error.name === "TimeoutError" || error.name === "AbortError") {
      logProxyMetric({ event: "upstream_timeout", model, quota_wait_ms: quotaPolicy?.waitMs || 0, timeout_ms: requestTimeoutMs, region: env.VERCEL_REGION || "unknown" });
      return openAIError("Gemini request timed out after " + requestTimeoutMs + "ms.", "server_error", "upstream_timeout", 504);
    }
    return openAIError("Gemini service could not be reached: " + error.message, "server_error", "upstream_unavailable", 502);
  }
  const upstreamHeadersMs = Date.now() - upstreamStartedAt;
  const quotaWaitMs = quotaPolicy?.waitMs || 0;
  const geminiHeadersMs = Math.max(0, upstreamHeadersMs - quotaWaitMs);

  if (!upstream.ok) {
    const raw = await upstream.text();
    let data;
    try { data = JSON.parse(raw); } catch { data = null; }
    const providerError = data?.error || {};
    const providerDetails = Array.isArray(providerError.details)
      ? providerError.details.slice(0, 4).map((detail) =>
        String(detail?.reason || detail?.["@type"] || "unknown")
      ).join(",")
      : null;
    logProxyMetric({
      event: "chat_upstream_error",
      model,
      status: upstream.status,
      provider_error_status: providerError.status || null,
      provider_error_code: providerError.code || null,
      provider_error_details: providerDetails,
      retry_after: upstream.headers.get("retry-after"),
      quota_wait_ms: quotaWaitMs,
      response_headers_ms: upstreamHeadersMs,
      region: env.VERCEL_REGION || "unknown",
    });

    return googleApiError(upstream, data, raw || "Gemini request failed.");
  }

  if (isStream) {
    if (!upstream.body) return openAIError("Gemini returned an empty stream.", "server_error", "empty_stream", 502);
    return streamOpenAI(upstream, model, body.stream_options?.include_usage === true, {
      quotaWaitMs,
      upstreamHeadersMs,
      preparationMs,
      region: env.VERCEL_REGION || "unknown",
    });
  }

  let data;
  try {
    data = await upstream.json();
  } catch {
    return openAIError("Gemini returned an invalid JSON response.", "server_error", "invalid_upstream_response", 502);
  }

  try {
    const completion = makeChatCompletion(data, model);
    const totalMs = Date.now() - upstreamStartedAt;
    const metrics = {
      event: "chat_complete", model, stream: false,
      preparation_ms: preparationMs,
      quota_wait_ms: quotaWaitMs,
      gemini_response_wait_ms: geminiHeadersMs,
      gemini_body_ms: Math.max(0, totalMs - upstreamHeadersMs),
      total_upstream_ms: Math.max(0, totalMs - quotaWaitMs),
      prompt_tokens: Number(data?.usageMetadata?.promptTokenCount || 0),
      output_tokens: Number(data?.usageMetadata?.candidatesTokenCount || 0),
      region: env.VERCEL_REGION || "unknown",
    };
    logProxyMetric(metrics);
    return json(completion, 200, {
      "Server-Timing": "prepare;dur=" + preparationMs + ", quota;dur=" + quotaWaitMs + ", gemini;dur=" + Math.max(0, totalMs - quotaWaitMs),
      "X-Proxy-Quota-Wait-Ms": String(quotaWaitMs),
      "X-Proxy-Gemini-Ms": String(Math.max(0, totalMs - quotaWaitMs)),
      "X-Proxy-Region": String(env.VERCEL_REGION || "unknown"),
    });
  } catch (error) {
    return openAIError(error.message, "api_error", "generation_blocked", 400);
  }
}

async function handleEmbeddings(request, keys, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return openAIError("Request body must be valid JSON.", "invalid_request_error", "invalid_json", 400);
  }

  let model;
  try {
    model = normalizeModel(body.model || "gemini-embedding-001");
  } catch (error) {
    return openAIError(error.message, "invalid_request_error", "invalid_model", 400);
  }

  const inputs = Array.isArray(body.input) ? body.input : [body.input];
  if (!inputs.length || inputs.some((item) => item === undefined || item === null)) {
    return openAIError("The input field must contain one or more text values.", "invalid_request_error", "invalid_input", 400);
  }
  if (inputs.length > 100) {
    return openAIError("A maximum of 100 embeddings can be requested per call.", "invalid_request_error", "too_many_inputs", 400);
  }

  const google = getGoogleOptions(body);
  const taskType = google.taskType || google.task_type ||
    (body.input_type === "query" || body.input_type === "search_query" ? "RETRIEVAL_QUERY" :
      body.input_type === "document" ? "RETRIEVAL_DOCUMENT" : undefined);

  const outputDimensionality = body.dimensions || google.outputDimensionality || google.output_dimensionality;

  const requests = inputs.map((input) => {
    const text = typeof input === "string" ? input : (input.text || JSON.stringify(input));
    return {
      model: "models/" + model,
      content: { parts: [{ text }] },
      ...(taskType ? { taskType } : {}),
      ...(outputDimensionality ? { outputDimensionality: Number(outputDimensionality) } : {}),
    };
  });

  const urlForKey = () => GOOGLE_API_BASE + "/models/" + encodeURIComponent(model) +
    (requests.length === 1 ? ":embedContent" : ":batchEmbedContents");
  const initForKey = (key) => ({
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify(requests.length === 1 ? requests[0] : { requests }),
  });
  const modelQuota = isProxyQuotaLimiterEnabled(env) ? getModelQuota(model) : null;
  if (isProxyQuotaLimiterEnabled(env) && !modelQuota) {
    return openAIError("No optional proxy quota policy is configured for embedding model " + model + ".", "invalid_request_error", "model_quota_not_configured", 400);
  }
  const quotaPolicy = modelQuota
    ? { model, limits: modelQuota, tokenCost: estimateEmbeddingTokens(requests), env, waitMs: 0 }
    : null;
  const timeoutMs = Math.min(240000, Math.max(10000, Number(env.GEMINI_REQUEST_TIMEOUT_MS) || 120000));
  const initWithTimeout = (key) => ({ ...initForKey(key), signal: AbortSignal.timeout(timeoutMs) });
  let upstream;
  try {
    upstream = await fetchWithKeyPool(keys, urlForKey, initWithTimeout, quotaPolicy);
  } catch (error) {
    if (error.proxyStatus) return openAIError(error.message, error.proxyStatus === 503 ? "server_error" : "rate_limit_error", error.proxyCode, error.proxyStatus, null, { "Retry-After": String(error.retryAfter) });
    if (error.name === "TimeoutError" || error.name === "AbortError") return openAIError("Gemini embedding request timed out.", "server_error", "upstream_timeout", 504);
    return openAIError("Gemini embedding service could not be reached: " + error.message, "server_error", "upstream_unavailable", 502);
  }

  const raw = await upstream.text();
  let data;
  try { data = JSON.parse(raw); } catch { data = null; }

  if (!upstream.ok) {
    return googleApiError(upstream, data, raw || "Gemini embedding request failed.");
  }

  const embeddings = requests.length === 1 ? [data?.embedding] : (data?.embeddings || []);
  return json({
    object: "list",
    data: embeddings.map((item, index) => ({
      object: "embedding",
      index,
      embedding: item?.values || [],
    })),
    model,
    usage: {
      prompt_tokens: 0,
      total_tokens: 0,
    },
  });
}

async function handleModels(keys) {
  const initForKey = (key) => ({
    method: "GET",
    headers: { "x-goog-api-key": key },
    signal: AbortSignal.timeout(30000),
  });

  const allModels = [];
  let pageToken = "";

  // Gemini's ListModels API is paginated. Follow nextPageToken so newer
  // models are not hidden when the catalog grows beyond the first page.
  for (let page = 0; page < 20; page += 1) {
    const urlForKey = () =>
      GOOGLE_API_BASE + "/models?pageSize=100" +
      (pageToken ? "&pageToken=" + encodeURIComponent(pageToken) : "");

    let upstream;
    try {
      upstream = await fetchWithKeyPool(keys, urlForKey, initForKey);
    } catch (error) {
      return openAIError("Gemini service could not be reached: " + error.message, "server_error", "upstream_unavailable", 502);
    }

    const raw = await upstream.text();
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return openAIError("Gemini returned an invalid response.", "server_error", "invalid_upstream_response", 502);
    }

    if (!upstream.ok) {
      return googleApiError(upstream, data, "Gemini model list request failed.");
    }

    if (!Array.isArray(data.models)) {
      return openAIError("Gemini model list response did not contain a models array.", "server_error", "invalid_model_list", 502);
    }

    allModels.push(...data.models);

    const nextPageToken = data.nextPageToken;
    if (typeof nextPageToken !== "string" || !nextPageToken) {
      pageToken = "";
      break;
    }
    if (nextPageToken === pageToken || page === 19) {
      return openAIError("Gemini model list pagination did not complete.", "server_error", "model_list_pagination", 502);
    }
    pageToken = nextPageToken;
  }

  const seen = new Set();
  const compatible = allModels
    // Mangayomi's AI translator calls chat/completions, so expose models
    // that support text/multimodal content generation, not embedding-only APIs.
    .filter((model) =>
      Array.isArray(model.supportedGenerationMethods) &&
      model.supportedGenerationMethods.includes("generateContent")
    )
    .map((model) => {
      const id = String(model.name || "").replace(/^models\//, "");
      return {
        id,
        object: "model",
        created: 0,
        owned_by: "google",
        ...(model.displayName ? { display_name: model.displayName } : {}),
      };
    })
    .filter((model) => model.id && getModelQuota(model.id))
    .filter((model) => !seen.has(model.id) && seen.add(model.id));

  return json({ object: "list", data: compatible });
}

async function handle(request, env) {
  const url = new URL(request.url);
  const path = getRequestPath(url);
  const method = request.method.toUpperCase();

  if (method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders() });
  if (path === "/" || path === "/health") {
    return json({ status: "ok", service: "Gemini OpenAI-compatible proxy" });
  }

  if (!env.PROXY_TOKEN) {
    return openAIError("Server configuration is incomplete: PROXY_TOKEN is not set.", "server_error", "missing_proxy_token", 500);
  }
  if (getBearerToken(request) !== env.PROXY_TOKEN) {
    return openAIError("Invalid or missing proxy API key.", "authentication_error", "invalid_api_key", 401);
  }

  const keys = getKeys(env);
  if (!keys.length) {
    return openAIError("No Gemini API keys are configured.", "server_error", "missing_gemini_keys", 500);
  }

  if (path === "/v1/models" && method === "GET") return handleModels(keys);
  if (path === "/v1/chat/completions" && method === "POST") return handleChat(request, keys, env);
  if (path === "/v1/embeddings" && method === "POST") return handleEmbeddings(request, keys, env);

  if (["/v1/models", "/v1/chat/completions", "/v1/embeddings"].includes(path)) {
    return openAIError("Method not allowed.", "invalid_request_error", "method_not_allowed", 405);
  }

  return openAIError("Unknown endpoint: " + path, "invalid_request_error", "not_found", 404);
}

export default {
  async fetch(request, env = {}) {
    try {
      return await handle(request, env);
    } catch (error) {
      return openAIError("Unexpected proxy error: " + error.message, "server_error", "internal_error", 500);
    }
  },
};

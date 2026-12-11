const GOOGLE_API_BASE = "https://generativelanguage.googleapis.com/v1beta";

function corsHeaders(headers = {}) {
  const result = new Headers(headers);
  result.set("Access-Control-Allow-Origin", "*");
  result.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  result.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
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

function openAIError(message, type = "api_error", code = null, status = 500) {
  return json({ error: { message, type, param: null, code } }, status);
}

function getKeys(env) {
  const raw = env.GEMINI_API_KEYS || env.GEMINI_API_KEY || "";
  return raw.split(/[\n,;]+/).map((key) => key.trim()).filter(Boolean);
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

// The additional keys are standby credentials for transient network/5xx failures.
// HTTP 429 / RESOURCE_EXHAUSTED is returned immediately and is never retried
// with another key to bypass a Google project quota.
async function fetchWithStandby(keys, makeUrl, makeInit) {
  let lastError = null;

  for (let index = 0; index < keys.length; index += 1) {
    try {
      const init = typeof makeInit === "function" ? makeInit(keys[index]) : makeInit;
      const response = await fetch(makeUrl(keys[index]), init);
      if (response.status >= 500 && index < keys.length - 1) {
        await response.body?.cancel();
        continue;
      }
      return response;
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError || new Error("All configured Gemini endpoints failed.");
}

async function handleModels(keys) {
  const urlForKey = () => GOOGLE_API_BASE + "/models?pageSize=100";
  const initForKey = (key) => ({
    method: "GET",
    headers: { "x-goog-api-key": key },
  });

  let upstream;
  try {
    upstream = await fetchWithStandby(keys, urlForKey, initForKey);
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
    return openAIError(
      errorMessageFromGoogle(data, "Gemini model list request failed."),
      "api_error",
      data?.error?.status || String(upstream.status),
      upstream.status
    );
  }

  const models = Array.isArray(data.models) ? data.models : [];
  const compatible = models
    .filter((model) =>
      Array.isArray(model.supportedGenerationMethods) &&
      model.supportedGenerationMethods.includes("generateContent")
    )
    .map((model) => ({
      id: String(model.name || "").replace(/^models\//, ""),
      object: "model",
      created: 0,
      owned_by: "google",
    }))
    .filter((model) => model.id);

  return json({ object: "list", data: compatible });
}

function extractText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) {
    throw new Error("Each message content must be a string or an array of text parts.");
  }

  const parts = [];
  for (const item of content) {
    if (item && item.type === "text" && typeof item.text === "string") {
      parts.push(item.text);
    } else if (item && (item.type === "image_url" || item.type === "input_image")) {
      throw new Error("Image input is not included in this initial text-only proxy.");
    }
  }
  return parts.join("");
}

function convertMessages(messages) {
  const contents = [];
  const systemParts = [];

  for (const message of messages) {
    if (!message || typeof message !== "object") {
      throw new Error("Every messages item must be an object.");
    }

    const role = String(message.role || "");
    const text = extractText(message.content);

    if (role === "system" || role === "developer") {
      if (text) systemParts.push(text);
      continue;
    }

    if (role === "user") {
      contents.push({ role: "user", parts: [{ text }] });
      continue;
    }

    if (role === "assistant") {
      contents.push({ role: "model", parts: [{ text }] });
      continue;
    }

    if (role === "tool") {
      contents.push({ role: "user", parts: [{ text: "Tool result: " + text }] });
      continue;
    }

    throw new Error("Unsupported message role: " + role);
  }

  if (!contents.length) throw new Error("At least one user or assistant message is required.");

  return {
    contents,
    systemInstruction: systemParts.length
      ? { parts: [{ text: systemParts.join("\n\n") }] }
      : undefined,
  };
}

function makeGenerationConfig(body) {
  const config = {};

  if (typeof body.temperature === "number") config.temperature = body.temperature;
  if (typeof body.top_p === "number") config.topP = body.top_p;

  const maxTokens = body.max_completion_tokens ?? body.max_tokens;
  if (typeof maxTokens === "number") config.maxOutputTokens = maxTokens;

  if (body.stop) config.stopSequences = Array.isArray(body.stop) ? body.stop : [body.stop];
  if (body.response_format?.type === "json_object") config.responseMimeType = "application/json";

  return config;
}

function normalizeModel(model) {
  const value = String(model || "").trim().replace(/^models\//, "");
  if (!value || value.includes("?") || value.includes("#")) {
    throw new Error("A valid Gemini model name is required.");
  }
  return value;
}

function getCandidateText(data) {
  const parts = data?.candidates?.[0]?.content?.parts || [];
  return parts.filter((part) => typeof part.text === "string").map((part) => part.text).join("");
}

function mapFinishReason(reason) {
  if (reason === "MAX_TOKENS") return "length";
  if (reason === "SAFETY" || reason === "BLOCKLIST" || reason === "PROHIBITED_CONTENT") return "content_filter";
  return "stop";
}

function makeUsage(metadata = {}) {
  const prompt = Number(metadata.promptTokenCount || 0);
  const completion = Number(metadata.candidatesTokenCount || 0);
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: Number(metadata.totalTokenCount || prompt + completion),
  };
}

function makeCompletion(data, model) {
  const candidate = data?.candidates?.[0];
  if (!candidate && data?.promptFeedback?.blockReason) {
    throw new Error("Gemini blocked the prompt: " + data.promptFeedback.blockReason);
  }

  return {
    id: "chatcmpl-" + Math.random().toString(36).slice(2),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{
      index: 0,
      message: { role: "assistant", content: getCandidateText(data) },
      finish_reason: mapFinishReason(candidate?.finishReason),
    }],
    usage: makeUsage(data?.usageMetadata),
  };
}

function sseChunk(id, created, model, delta, finishReason = null) {
  return {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

function streamOpenAI(upstream, model) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const id = "chatcmpl-" + Math.random().toString(36).slice(2);
  const created = Math.floor(Date.now() / 1000);
  const reader = upstream.body.getReader();

  const body = new ReadableStream({
    async start(controller) {
      const emit = (value) => controller.enqueue(encoder.encode("data: " + JSON.stringify(value) + "\n\n"));

      try {
        emit(sseChunk(id, created, model, { role: "assistant" }));

        let buffer = "";
        let finishReason = "stop";

        const processEvent = (eventText) => {
          const dataLines = eventText
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trim());

          if (!dataLines.length) return;
          const payload = dataLines.join("\n");
          if (!payload || payload === "[DONE]") return;

          let parsed;
          try {
            parsed = JSON.parse(payload);
          } catch {
            return;
          }

          const text = getCandidateText(parsed);
          if (text) emit(sseChunk(id, created, model, { content: text }));

          const reason = parsed?.candidates?.[0]?.finishReason;
          if (reason) finishReason = mapFinishReason(reason);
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

        emit(sseChunk(id, created, model, {}, finishReason));
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      } catch (error) {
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
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
    }),
  });
}

async function handleChat(request, keys) {
  let body;
  try {
    body = await request.json();
  } catch {
    return openAIError("Request body must be valid JSON.", "invalid_request_error", "invalid_json", 400);
  }

  if (!Array.isArray(body.messages) || !body.messages.length) {
    return openAIError("The messages field must be a non-empty array.", "invalid_request_error", "invalid_messages", 400);
  }
  if (body.tools?.length || body.functions?.length) {
    return openAIError("Tool/function calling is not supported by this initial proxy version.", "invalid_request_error", "unsupported_tools", 400);
  }
  if (body.n !== undefined && body.n !== 1) {
    return openAIError("Only n=1 is supported.", "invalid_request_error", "unsupported_n", 400);
  }

  let model;
  let converted;
  try {
    model = normalizeModel(body.model);
    converted = convertMessages(body.messages);
  } catch (error) {
    return openAIError(error.message, "invalid_request_error", "invalid_request", 400);
  }

  const generationConfig = makeGenerationConfig(body);
  const googleBody = {
    contents: converted.contents,
    ...(converted.systemInstruction ? { systemInstruction: converted.systemInstruction } : {}),
    ...(Object.keys(generationConfig).length ? { generationConfig } : {}),
  };

  const isStream = body.stream === true;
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

  let upstream;
  try {
    upstream = await fetchWithStandby(keys, urlForKey, initForKey);
  } catch (error) {
    return openAIError("Gemini service could not be reached: " + error.message, "server_error", "upstream_unavailable", 502);
  }

  if (!upstream.ok) {
    const raw = await upstream.text();
    let data;
    try { data = JSON.parse(raw); } catch { data = null; }
    return openAIError(
      errorMessageFromGoogle(data, raw || "Gemini request failed."),
      upstream.status === 429 ? "rate_limit_error" : "api_error",
      data?.error?.status || String(upstream.status),
      upstream.status
    );
  }

  if (isStream) {
    if (!upstream.body) return openAIError("Gemini returned an empty stream.", "server_error", "empty_stream", 502);
    return streamOpenAI(upstream, model);
  }

  let data;
  try {
    data = await upstream.json();
  } catch {
    return openAIError("Gemini returned an invalid JSON response.", "server_error", "invalid_upstream_response", 502);
  }

  try {
    return json(makeCompletion(data, model));
  } catch (error) {
    return openAIError(error.message, "api_error", "generation_blocked", 400);
  }
}

async function handle(request, env) {
  const url = new URL(request.url);
  const path = getRequestPath(url);
  const method = request.method.toUpperCase();

  if (method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders() });
  if (path === "/" || path === "/health") return json({ status: "ok", service: "Gemini OpenAI-compatible proxy" });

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
  if (path === "/v1/chat/completions" && method === "POST") return handleChat(request, keys);

  if (path === "/v1/models" || path === "/v1/chat/completions") {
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

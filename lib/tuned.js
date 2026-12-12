// Thin wrapper around lib/worker.js that applies a fast "thinking" default for
// translation without touching the quota / OpenAI-conversion logic.
//
// Why: Gemini 3.x Flash models think by default (3.8 Flash = medium, 3 Flash =
// high). Translation does not need that, and the thinking tokens are what make
// each page take many seconds. An explicit google.generation_config.thinking_*
// sent by the client always wins.
//
// Env switches (Vercel Environment Variables):
//   GEMINI_DEFAULT_THINKING=off          -> disable this wrapper's default
//   GEMINI_DEFAULT_THINKING_LEVEL=LOW    -> force one level on every mapped model
import worker from "./worker.js";

const THINKING_DEFAULTS = [
  { name: "gemini-3.8-flash", level: "LOW" },
  { name: "gemini-4-hydrogen", level: "LOW" },
  { name: "gemini-3.6-flash", level: "MINIMAL" },
  { name: "gemini-3-flash", level: "MINIMAL" },
];

// Models for which Google answered "thinking not supported / invalid level".
// We stop injecting for them until the instance restarts.
const REJECTED_MODELS = new Set();

const CHAT_PATH = /\/v1\/chat\/completions\/?$/;

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function pickLevel(modelId, env) {
  const id = String(modelId || "").trim().toLowerCase().replace(/^models\//, "");
  if (!id || REJECTED_MODELS.has(id)) return null;
  const entry = THINKING_DEFAULTS.find(({ name }) =>
    new RegExp("^" + escapeRegExp(name) + "(-(preview|latest|exp)[\\w.-]*|-\\d[\\w.-]*)?$").test(id)
  );
  if (!entry) return null;
  const forced = String(env.GEMINI_DEFAULT_THINKING_LEVEL || "").trim().toUpperCase();
  return forced || entry.level;
}

// Same lookup order as getGoogleOptions() in worker.js.
function googleContainer(body) {
  for (const holder of [body, body.extra_body, body.extra_body?.extra_body, body.provider_options]) {
    if (holder && typeof holder.google === "object" && holder.google) return holder.google;
  }
  body.google = {};
  return body.google;
}

function hasExplicitThinking(google) {
  const config = google.generationConfig || google.generation_config || {};
  return Boolean(config.thinkingConfig || config.thinking_config);
}

function forward(request, bodyText, env) {
  return worker.fetch(
    new Request(request.url, { method: request.method, headers: request.headers, body: bodyText }),
    env
  );
}

export default {
  async fetch(request, env = {}) {
    const disabled = String(env.GEMINI_DEFAULT_THINKING || "").toLowerCase() === "off";
    if (disabled || request.method.toUpperCase() !== "POST" || !CHAT_PATH.test(new URL(request.url).pathname)) {
      return worker.fetch(request, env);
    }

    const originalText = await request.text();
    let body;
    try { body = JSON.parse(originalText); } catch { return forward(request, originalText, env); }
    if (!body || typeof body !== "object") return forward(request, originalText, env);

    const level = pickLevel(body.model, env);
    if (!level) return forward(request, originalText, env);

    const google = googleContainer(body);
    if (hasExplicitThinking(google)) return forward(request, originalText, env);

    const key = google.generationConfig ? "generationConfig" : "generation_config";
    google[key] = { ...(google[key] || {}), thinking_config: { thinking_level: level } };

    const response = await forward(request, JSON.stringify(body), env);

    // Safety net: if Google rejects the thinking setting, retry once without it
    // and remember not to inject it again for that model.
    if (response.status === 400) {
      const text = await response.clone().text();
      if (/thinking/i.test(text)) {
        const id = String(body.model).trim().toLowerCase().replace(/^models\//, "");
        REJECTED_MODELS.add(id);
        console.info("[gemini-proxy-metrics] " + JSON.stringify({ event: "thinking_default_rejected", model: id, level }));
        return forward(request, originalText, env);
      }
    }
    return response;
  },
};

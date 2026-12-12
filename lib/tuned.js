// Translation-focused routing and safe thinking defaults.
// Explicit Google thinking settings from the client always take precedence.
import worker from "./worker.js";

const THINKING_DEFAULTS = [
  { name: "gemini-3.8-flash", level: "LOW" },
  { name: "gemini-4-hydrogen", level: "LOW" },
  { name: "gemini-3.6-flash", level: "MINIMAL" },
  { name: "gemini-3-flash", level: "MINIMAL" },
  { name: "gemini-3.5-flash-lite", level: "MINIMAL" },
  { name: "gemini-3.1-flash-lite", level: "MINIMAL" },
];

const FAST_TRANSLATION_DEFAULT_MODEL = "gemini-3.1-flash-lite";
const FAST_TRANSLATION_MODELS = new Set([
  "gemini-3.1-flash-lite",
  "gemini-3.5-flash-lite",
]);
const REJECTED_MODELS = new Set();
const CHAT_PATH = /\\/v1\\/chat\\/completions\\/?$/;

function escapeRegExp(value) {
  return value.replace(/[.*+?^\${}()|[\\]\\\\]/g, "\\$&");
}

function normalizeModelId(modelId) {
  return String(modelId || "").trim().toLowerCase().replace(/^models\\//, "");
}

function isGemini38Flash(modelId) {
  const id = normalizeModelId(modelId);
  return /^gemini-3\\.8-flash(?:-(?:preview|latest|exp)[\\w.-]*|-\\d[\\w.-]*)?$/.test(id) &&
    !id.includes("tts");
}

function fastTranslationModel(env) {
  const configured = normalizeModelId(env.GEMINI_FAST_TRANSLATION_MODEL);
  return FAST_TRANSLATION_MODELS.has(configured)
    ? configured
    : FAST_TRANSLATION_DEFAULT_MODEL;
}

function pickLevel(modelId, env) {
  const id = normalizeModelId(modelId);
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
  return Boolean(
    config.thinkingConfig ||
    config.thinking_config ||
    config.thinkingLevel ||
    config.thinking_level
  );
}

function forward(request, bodyText, env) {
  return worker.fetch(
    new Request(request.url, {
      method: request.method,
      headers: request.headers,
      body: bodyText,
    }),
    env
  );
}

export default {
  async fetch(request, env = {}) {
    const disabled = String(env.GEMINI_DEFAULT_THINKING || "").toLowerCase() === "off";
    if (
      disabled ||
      request.method.toUpperCase() !== "POST" ||
      !CHAT_PATH.test(new URL(request.url).pathname)
    ) {
      return worker.fetch(request, env);
    }

    const originalText = await request.text();
    let body;
    try {
      body = JSON.parse(originalText);
    } catch {
      return forward(request, originalText, env);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return forward(request, originalText, env);
    }

    const google = googleContainer(body);
    if (hasExplicitThinking(google)) {
      return forward(request, originalText, env);
    }

    const requestedModel = normalizeModelId(body.model);
    const fastModeEnabled = String(env.GEMINI_FAST_TRANSLATION || "").toLowerCase() !== "off";
    if (fastModeEnabled && isGemini38Flash(requestedModel)) {
      const selectedModel = fastTranslationModel(env);
      body.model = selectedModel;
      console.info("[gemini-proxy-metrics] " + JSON.stringify({
        event: "fast_translation_model_routed",
        requested_model: requestedModel,
        selected_model: selectedModel,
        thinking_level: "MINIMAL",
      }));
    }

    const level = pickLevel(body.model, env);
    if (!level) return forward(request, originalText, env);

    const key = google.generationConfig ? "generationConfig" : "generation_config";
    google[key] = {
      ...(google[key] || {}),
      thinking_config: { thinking_level: level },
    };

    const response = await forward(request, JSON.stringify(body), env);

    // If a model rejects its thinking setting, retry once without the wrapper.
    if (response.status === 400) {
      const responseText = await response.clone().text();
      if (/thinking/i.test(responseText)) {
        const id = normalizeModelId(body.model);
        REJECTED_MODELS.add(id);
        console.info("[gemini-proxy-metrics] " + JSON.stringify({
          event: "thinking_default_rejected",
          model: id,
          level,
        }));
        return forward(request, originalText, env);
      }
    }

    return response;
  },
};

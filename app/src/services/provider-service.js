const {
  getEffectiveComfyProviderForWorkload,
  normalizeComfyHostValue,
} = require("./settings-service");

async function getConfiguredProvider(workload = "image") {
  const provider = await getEffectiveComfyProviderForWorkload(workload);
  const baseUrl = normalizeComfyHostValue(provider.baseUrl);
  const apiKey = String(provider.apiKey || "").trim();
  return {
    workload: String(provider.workload || workload || "image").trim().toLowerCase(),
    backendId: String(provider.backendId || "").trim(),
    backendName: String(provider.backendName || "").trim(),
    baseUrl,
    apiKey,
  };
}

function buildProviderHeaders(apiKey, extraHeaders = {}) {
  const headers = {
    Accept: "application/json",
    ...extraHeaders,
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
    headers["X-API-Key"] = apiKey;
  }
  return headers;
}

async function fetchProviderInfo(workload = "image") {
  const { baseUrl, apiKey, backendId, backendName } = await getConfiguredProvider(workload);
  if (!baseUrl) {
    return {
      kind: "none",
      name: "",
      baseUrl: "",
      apiKeyConfigured: Boolean(apiKey),
      backendId,
      backendName,
      raw: null,
    };
  }

  const headers = buildProviderHeaders(apiKey);

  try {
    const response = await fetch(`${baseUrl}/api/info`, {
      headers,
      signal: AbortSignal.timeout(5_000),
    });
    if (response.ok) {
      const payload = await response.json().catch(() => null);
      if (payload?.providerType) {
        return {
          kind: String(payload.providerType),
          name: String(payload.providerName || payload.providerType),
          baseUrl,
          apiKeyConfigured: Boolean(apiKey),
          backendId,
          backendName,
          raw: payload,
        };
      }
    }
  } catch {
    // Fall through to legacy provider detection.
  }

  try {
    const response = await fetch(`${baseUrl}/models/checkpoints`, {
      headers,
      signal: AbortSignal.timeout(5_000),
    });
    if (response.ok) {
      return {
        kind: "comfy",
        name: "ComfyUI",
        baseUrl,
        apiKeyConfigured: Boolean(apiKey),
        backendId,
        backendName,
        raw: null,
      };
    }
  } catch {
    // ignore
  }

  return {
    kind: "unknown",
    name: "Unknown backend",
    baseUrl,
    apiKeyConfigured: Boolean(apiKey),
    backendId,
    backendName,
    raw: null,
  };
}

module.exports = {
  getConfiguredProvider,
  buildProviderHeaders,
  fetchProviderInfo,
};

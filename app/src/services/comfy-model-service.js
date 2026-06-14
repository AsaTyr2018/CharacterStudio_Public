const { getConfiguredProvider, buildProviderHeaders, fetchProviderInfo } = require("./provider-service");

const CACHE_TTL_MS = 60 * 1000;

let cache = {
  expiresAt: 0,
  host: "",
  items: [],
  error: "",
};

function pickPreferredCheckpoint(items) {
  const preferredNames = [
    "Qwen-Rapid-AIO-SFW-v23.safetensors",
    "Qwen-Rapid-AIO-NSFW-v23.safetensors",
    "Qwen-Rapid-AIO-SFW-v19.safetensors",
    "Qwen-Rapid-AIO-NSFW-v19.safetensors",
    "Qwen-Rapid-AIO-SFW-v21.safetensors",
    "Qwen-Rapid-AIO-NSFW-v21.safetensors",
    "flux1-dev-fp8.safetensors",
    "flux1-schnell-fp8.safetensors",
    "FLUX.1-merged_uncensored.safetensors",
  ];
  for (const name of preferredNames) {
    if (items.includes(name)) {
      return name;
    }
  }
  return items[0] || "";
}

async function fetchCheckpointNames() {
  const provider = await fetchProviderInfo();
  const baseUrl = provider.baseUrl;
  if (!baseUrl) {
    return {
      items: [],
      preferred: "",
      error: "Image backend host is not configured.",
    };
  }

  if (provider.kind === "qwen-edit") {
    return {
      items: [],
      preferred: "",
      error: "",
    };
  }

  const { apiKey } = await getConfiguredProvider();
  const headers = buildProviderHeaders(apiKey);

  const response = await fetch(`${baseUrl}/models/checkpoints`, {
    headers,
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) {
    return {
      items: [],
      preferred: "",
      error: `Checkpoint query failed with status ${response.status}.`,
    };
  }

  const payload = await response.json().catch(() => []);
  const items = Array.isArray(payload)
    ? payload
        .map((value) => String(value || "").trim())
        .filter(Boolean)
    : [];

  return {
    items,
    preferred: pickPreferredCheckpoint(items),
    error: items.length === 0 ? "No checkpoints reported by ComfyUI." : "",
  };
}

async function getAvailableCheckpoints() {
  const { baseUrl: host } = await getConfiguredProvider();
  const now = Date.now();
  if (cache.host === host && cache.expiresAt > now) {
    return {
      items: cache.items,
      preferred: pickPreferredCheckpoint(cache.items),
      error: cache.error,
    };
  }

  try {
    const result = await fetchCheckpointNames();
    cache = {
      host,
      expiresAt: now + CACHE_TTL_MS,
      items: result.items,
      error: result.error,
    };
    return result;
  } catch (error) {
    cache = {
      host,
      expiresAt: now + CACHE_TTL_MS,
      items: [],
      error: error?.message || "Checkpoint query failed.",
    };
    return {
      items: [],
      preferred: "",
      error: cache.error,
    };
  }
}

function invalidateCheckpointCache() {
  cache = {
    expiresAt: 0,
    host: "",
    items: [],
    error: "",
  };
}

module.exports = {
  getAvailableCheckpoints,
  invalidateCheckpointCache,
};

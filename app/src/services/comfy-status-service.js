const appConfig = require("../config/app");
const { fetchProviderInfo, getConfiguredProvider, buildProviderHeaders } = require("./provider-service");
const {
  COMFY_WORKLOADS,
  getSettings,
  normalizeComfyHostValue,
} = require("./settings-service");

const CACHE_TTL_MS = 60 * 1000;
const INSTANCES_CACHE_TTL_MS = 60 * 1000;

let indicatorCache = {
  host: "",
  expiresAt: 0,
  indicator: null,
};

let instancesCache = {
  key: "",
  expiresAt: 0,
  instances: [],
};

function computeRoutingWorkloadMap(routing = {}) {
  const map = new Map();
  for (const workload of COMFY_WORKLOADS) {
    const backendId = String(routing?.[`${workload}BackendId`] || "").trim();
    if (!backendId) {
      continue;
    }
    if (!map.has(backendId)) {
      map.set(backendId, new Set());
    }
    map.get(backendId).add(workload);
  }
  return map;
}

async function probeBackend(baseUrl, apiKey) {
  const headers = buildProviderHeaders(apiKey);
  try {
    const infoResponse = await fetch(`${baseUrl}/api/info`, {
      headers,
      signal: AbortSignal.timeout(5_000),
    });
    if (infoResponse.ok) {
      const payload = await infoResponse.json().catch(() => null);
      return {
        online: true,
        stateText: "Online",
        providerName: String(payload?.providerName || payload?.providerType || "Backend"),
      };
    }
  } catch {
    // fall through
  }

  try {
    const checkpointsResponse = await fetch(`${baseUrl}/models/checkpoints`, {
      headers,
      signal: AbortSignal.timeout(5_000),
    });
    if (checkpointsResponse.ok) {
      return {
        online: true,
        stateText: "Online",
        providerName: "ComfyUI",
      };
    }
  } catch {
    // fall through
  }

  return {
    online: false,
    stateText: "Offline",
    providerName: "",
  };
}

async function getComfyBackendInstances(options = {}) {
  const includeSensitive = options.includeSensitive === true;
  const settings = await getSettings();
  const backends = Array.isArray(settings.comfyBackends) ? settings.comfyBackends : [];
  const routing = settings.comfyRouting && typeof settings.comfyRouting === "object"
    ? settings.comfyRouting
    : {};
  const routingMap = computeRoutingWorkloadMap(routing);

  const cacheKey = JSON.stringify({
    backends: backends.map((entry) => ({
      id: String(entry?.id || "").trim(),
      name: String(entry?.name || "").trim(),
      host: String(entry?.host || "").trim(),
      apiKeyConfigured: Boolean(String(entry?.apiKey || "").trim()),
      enabled: entry?.enabled !== false,
    })),
    routing,
  });
  const now = Date.now();
  if (instancesCache.key === cacheKey && instancesCache.expiresAt > now) {
    return instancesCache.instances.map((item) => ({
      ...item,
      host: includeSensitive ? item.host : "",
    }));
  }

  const instances = await Promise.all(
    backends.map(async (entry) => {
      const id = String(entry?.id || "").trim();
      const name = String(entry?.name || "").trim() || id || "backend";
      const normalizedHost = normalizeComfyHostValue(entry?.host || "");
      const enabled = entry?.enabled !== false;
      const workloads = Array.from(routingMap.get(id) || []);

      if (!normalizedHost) {
        return {
          id,
          name,
          host: normalizedHost,
          enabled,
          workloads,
          online: false,
          stateText: "No host",
          providerName: "",
        };
      }

      const probe = await probeBackend(normalizedHost, String(entry?.apiKey || "").trim());
      return {
        id,
        name,
        host: normalizedHost,
        enabled,
        workloads,
        online: probe.online,
        stateText: probe.stateText,
        providerName: probe.providerName,
      };
    })
  );

  instancesCache = {
    key: cacheKey,
    expiresAt: now + INSTANCES_CACHE_TTL_MS,
    instances,
  };

  return instances.map((item) => ({
    ...item,
    host: includeSensitive ? item.host : "",
  }));
}

async function getComfyIndicator(options = {}) {
  const includeSensitive = options.includeSensitive === true;
  const { baseUrl } = await getConfiguredProvider();
  const now = Date.now();

  if (indicatorCache.host === baseUrl && indicatorCache.expiresAt > now && indicatorCache.indicator) {
    const cached = { ...indicatorCache.indicator };
    if (!includeSensitive && cached.publicTitle) {
      cached.title = cached.publicTitle;
    }
    delete cached.publicTitle;
    return cached;
  }

  const provider = await fetchProviderInfo();

  if (!provider.baseUrl) {
    const indicator = {
      valueText: "No host",
      tone: "danger",
      title: "Image backend host is not configured.",
      publicTitle: "Image backend host is not configured.",
    };
    indicatorCache = {
      host: baseUrl,
      expiresAt: now + CACHE_TTL_MS,
      indicator,
    };
    return {
      valueText: indicator.valueText,
      tone: indicator.tone,
      title: indicator.title,
    };
  }

  if (provider.kind === "qwen-edit") {
    const indicator = {
      valueText: "Qwen Edit",
      tone: "success",
      title: includeSensitive
        ? `${provider.name} is reachable at ${provider.baseUrl}.`
        : `${provider.name} is reachable.`,
      publicTitle: `${provider.name} is reachable.`,
    };
    indicatorCache = {
      host: baseUrl,
      expiresAt: now + CACHE_TTL_MS,
      indicator,
    };
    return {
      valueText: indicator.valueText,
      tone: indicator.tone,
      title: includeSensitive ? indicator.title : indicator.publicTitle,
    };
  }

  if (provider.kind === "comfy") {
    const indicator = {
      valueText: provider.apiKeyConfigured ? "Comfy Ready" : "Comfy Host",
      tone: provider.apiKeyConfigured ? "success" : "warning",
      title: provider.apiKeyConfigured
        ? "ComfyUI host and API key are configured."
        : "ComfyUI host is configured. API key is optional and currently empty.",
      publicTitle: provider.apiKeyConfigured
        ? "ComfyUI is reachable."
        : "ComfyUI is reachable. API key is optional and currently empty.",
    };
    indicatorCache = {
      host: baseUrl,
      expiresAt: now + CACHE_TTL_MS,
      indicator,
    };
    return {
      valueText: indicator.valueText,
      tone: indicator.tone,
      title: includeSensitive ? indicator.title : indicator.publicTitle,
    };
  }

  const indicator = {
    valueText: "Offline/Maintenance",
    tone: "warning",
    title: includeSensitive
      ? `Host ${provider.baseUrl} is currently unreachable or did not identify as a supported backend.`
      : "The image backend is currently offline or under maintenance.",
    publicTitle: "The image backend is currently offline or under maintenance.",
  };
  indicatorCache = {
    host: baseUrl,
    expiresAt: now + CACHE_TTL_MS,
    indicator,
  };
  return {
    valueText: indicator.valueText,
    tone: indicator.tone,
    title: includeSensitive ? indicator.title : indicator.publicTitle,
  };
}

async function isBackendMaintenanceActive() {
  const indicator = await getComfyIndicator({ includeSensitive: false });
  return indicator?.valueText === "Offline/Maintenance";
}

function invalidateComfyIndicatorCache() {
  indicatorCache = {
    host: "",
    expiresAt: 0,
    indicator: null,
  };
  instancesCache = {
    key: "",
    expiresAt: 0,
    instances: [],
  };
}

module.exports = {
  getComfyIndicator,
  getComfyBackendInstances,
  isBackendMaintenanceActive,
  invalidateComfyIndicatorCache,
};

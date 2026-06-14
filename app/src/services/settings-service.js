const path = require("path");
const appConfig = require("../config/app");
const paths = require("../config/paths");
const { readJson, writeJson } = require("../lib/fs-utils");
const { query } = require("./db");

const settingsPath = path.join(paths.dataDir, "settings.json");
const COMFY_WORKLOADS = ["image", "video", "audio"];
const DEFAULT_COMFY_WORKLOAD_STATES = Object.freeze({
  imageEnabled: true,
  videoEnabled: true,
  audioEnabled: true,
});
let cachedSettings = null;

function normalizeComfyHostValue(value) {
  const raw = String(value || "").trim();
  if (!raw) {
    return "";
  }
  if (/^https?:\/\//i.test(raw)) {
    return raw.replace(/\/+$/, "");
  }
  return `http://${raw.replace(/\/+$/, "")}`;
}

function normalizeBackendId(value, fallback = "backend") {
  const normalized = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized || fallback;
}

function normalizeWorkload(value) {
  const normalized = String(value || "").trim().toLowerCase();
  return COMFY_WORKLOADS.includes(normalized) ? normalized : "image";
}

function normalizeComfyBackends(rawBackends, fallbackHost = "", fallbackApiKey = "") {
  const source = Array.isArray(rawBackends) ? rawBackends : [];
  const normalized = [];
  const usedIds = new Set();

  for (let index = 0; index < source.length; index += 1) {
    const item = source[index] || {};
    const fallbackId = `backend-${index + 1}`;
    let id = normalizeBackendId(item.id, fallbackId);
    if (usedIds.has(id)) {
      let suffix = 2;
      while (usedIds.has(`${id}-${suffix}`)) {
        suffix += 1;
      }
      id = `${id}-${suffix}`;
    }
    usedIds.add(id);
    normalized.push({
      id,
      name: String(item.name || "").trim() || id,
      host: String(item.host || "").trim(),
      apiKey: String(item.apiKey || "").trim(),
      enabled: item.enabled !== false,
    });
  }

  const hasRoutableBackend = normalized.some((entry) => String(entry.host || "").trim());
  const legacyHost = String(fallbackHost || "").trim();
  const legacyApiKey = String(fallbackApiKey || "").trim();
  if (!hasRoutableBackend && legacyHost) {
    let id = "default";
    if (usedIds.has(id)) {
      let suffix = 2;
      while (usedIds.has(`default-${suffix}`)) {
        suffix += 1;
      }
      id = `default-${suffix}`;
    }
    normalized.push({
      id,
      name: "Default Comfy",
      host: legacyHost,
      apiKey: legacyApiKey,
      enabled: true,
    });
  }

  return normalized;
}

function normalizeComfyRouting(rawRouting, backends) {
  const routingInput = rawRouting && typeof rawRouting === "object" ? rawRouting : {};
  const backendIds = new Set(backends.map((entry) => String(entry.id || "").trim()));
  const defaults = [];
  for (const workload of COMFY_WORKLOADS) {
    const requestedId = String(routingInput[`${workload}BackendId`] || "").trim();
    if (requestedId && backendIds.has(requestedId)) {
      defaults.push([workload, requestedId]);
      continue;
    }
    const fallbackBackend = backends.find(
      (entry) => entry.enabled !== false && String(entry.host || "").trim()
    );
    defaults.push([workload, String(fallbackBackend?.id || "").trim()]);
  }

  const mapping = Object.fromEntries(defaults);
  if (!mapping.video && mapping.image) {
    mapping.video = mapping.image;
  }
  if (!mapping.audio && mapping.video) {
    mapping.audio = mapping.video;
  }

  return {
    imageBackendId: String(mapping.image || ""),
    videoBackendId: String(mapping.video || ""),
    audioBackendId: String(mapping.audio || ""),
  };
}

function normalizeComfyWorkloads(rawWorkloads = {}) {
  const source = rawWorkloads && typeof rawWorkloads === "object" ? rawWorkloads : {};
  return {
    imageEnabled: source.imageEnabled !== false,
    videoEnabled: source.videoEnabled !== false,
    audioEnabled: source.audioEnabled !== false,
  };
}

function normalizeComfyTopology(input = {}) {
  const comfyHost = String(input.comfyHost || "").trim();
  const comfyApiKey = String(input.comfyApiKey || "").trim();
  const backends = normalizeComfyBackends(input.comfyBackends, comfyHost, comfyApiKey);
  const routing = normalizeComfyRouting(input.comfyRouting, backends);
  const workloads = normalizeComfyWorkloads(input.comfyWorkloads);

  const selectedImageBackend = backends.find(
    (entry) => String(entry.id || "").trim() === String(routing.imageBackendId || "").trim()
  );

  return {
    comfyBackends: backends,
    comfyRouting: routing,
    comfyWorkloads: workloads,
    comfyHost: String(selectedImageBackend?.host || comfyHost || "").trim(),
    comfyApiKey: String(selectedImageBackend?.apiKey || comfyApiKey || "").trim(),
  };
}

function defaultSettings() {
  return {
    comfyHost: "",
    comfyApiKey: "",
    comfyBackends: [],
    comfyRouting: {
      imageBackendId: "",
      videoBackendId: "",
      audioBackendId: "",
    },
    comfyWorkloads: { ...DEFAULT_COMFY_WORKLOAD_STATES },
    cleanupPrompt: appConfig.cleanupPrompt,
    systemPrompt: appConfig.systemPrompt,
    reviewRetentionMinutes: appConfig.reviewRetentionMinutes,
  };
}

function normalizePromptOverride(value) {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed || null;
}

async function getSettings() {
  const stored = await readJson(settingsPath, defaultSettings());
  const merged = {
    ...defaultSettings(),
    ...stored,
  };
  const topology = normalizeComfyTopology(merged);
  const normalized = {
    ...merged,
    ...topology,
  };
  cachedSettings = normalized;
  return normalized;
}

async function updateSettings(input) {
  const current = await getSettings();
  const parsedRetentionMinutes = Number(input.reviewRetentionMinutes);
  const normalizedRetentionMinutes =
    Number.isFinite(parsedRetentionMinutes) && parsedRetentionMinutes >= 0
      ? Math.floor(parsedRetentionMinutes)
      : current.reviewRetentionMinutes;
  const next = {
    ...current,
    ...input,
    comfyHost:
      typeof input.comfyHost === "string"
        ? input.comfyHost.trim()
        : current.comfyHost,
    comfyApiKey:
      typeof input.comfyApiKey === "string"
        ? input.comfyApiKey.trim()
        : current.comfyApiKey,
    cleanupPrompt:
      typeof input.cleanupPrompt === "string"
        ? input.cleanupPrompt.trim() || appConfig.cleanupPrompt
        : current.cleanupPrompt,
    systemPrompt:
      typeof input.systemPrompt === "string"
        ? input.systemPrompt.trim() || appConfig.systemPrompt
        : current.systemPrompt,
    reviewRetentionMinutes: normalizedRetentionMinutes,
  };
  const topology = normalizeComfyTopology({
    ...next,
    comfyBackends: Array.isArray(input.comfyBackends) ? input.comfyBackends : next.comfyBackends,
    comfyRouting:
      input.comfyRouting && typeof input.comfyRouting === "object"
        ? input.comfyRouting
        : next.comfyRouting,
    comfyWorkloads:
      input.comfyWorkloads && typeof input.comfyWorkloads === "object"
        ? input.comfyWorkloads
        : next.comfyWorkloads,
  });
  next.comfyBackends = topology.comfyBackends;
  next.comfyRouting = topology.comfyRouting;
  next.comfyWorkloads = topology.comfyWorkloads;
  next.comfyHost = topology.comfyHost;
  next.comfyApiKey = topology.comfyApiKey;
  await writeJson(settingsPath, next);
  cachedSettings = next;
  return next;
}

async function getComfyWorkloadState() {
  const settings = await getSettings();
  return normalizeComfyWorkloads(settings.comfyWorkloads);
}

async function isComfyWorkloadEnabled(workload = "image") {
  const normalizedWorkload = normalizeWorkload(workload);
  const states = await getComfyWorkloadState();
  return states[`${normalizedWorkload}Enabled`] !== false;
}

async function getUserSettings(userId) {
  const normalizedUserId = String(userId || "").trim();
  if (!normalizedUserId) {
    return {
      cleanupPrompt: null,
      systemPrompt: null,
    };
  }

  const result = await query(
    `SELECT cleanup_prompt, system_prompt
     FROM user_settings
     WHERE user_id = $1
     LIMIT 1`,
    [normalizedUserId]
  );
  const row = result.rows[0];
  return {
    cleanupPrompt: row?.cleanup_prompt ?? null,
    systemPrompt: row?.system_prompt ?? null,
  };
}

async function updateUserSettings(userId, input) {
  const normalizedUserId = String(userId || "").trim();
  if (!normalizedUserId) {
    throw new Error("User id is required.");
  }

  const cleanupPrompt = normalizePromptOverride(input.cleanupPrompt);
  const systemPrompt = normalizePromptOverride(input.systemPrompt);

  await query(
    `INSERT INTO user_settings (user_id, cleanup_prompt, system_prompt, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (user_id) DO UPDATE
     SET cleanup_prompt = EXCLUDED.cleanup_prompt,
         system_prompt = EXCLUDED.system_prompt,
         updated_at = NOW()`,
    [normalizedUserId, cleanupPrompt, systemPrompt]
  );

  return getUserSettings(normalizedUserId);
}

async function getResolvedPromptSettingsForUser(userId) {
  const [globalSettings, userSettings] = await Promise.all([
    getSettings(),
    getUserSettings(userId),
  ]);

  const effectiveCleanupPrompt =
    normalizePromptOverride(userSettings.cleanupPrompt) ||
    String(globalSettings.cleanupPrompt || "").trim() ||
    appConfig.cleanupPrompt;

  const effectiveSystemPrompt =
    normalizePromptOverride(userSettings.systemPrompt) ||
    String(globalSettings.systemPrompt || "").trim() ||
    appConfig.systemPrompt;

  return {
    global: {
      cleanupPrompt: String(globalSettings.cleanupPrompt || "").trim() || appConfig.cleanupPrompt,
      systemPrompt: String(globalSettings.systemPrompt || "").trim() || appConfig.systemPrompt,
    },
    user: {
      cleanupPrompt: normalizePromptOverride(userSettings.cleanupPrompt),
      systemPrompt: normalizePromptOverride(userSettings.systemPrompt),
    },
    effective: {
      cleanupPrompt: effectiveCleanupPrompt,
      systemPrompt: effectiveSystemPrompt,
    },
  };
}

async function getEffectiveComfyHost() {
  const provider = await getEffectiveComfyProviderForWorkload("image");
  return String(provider.baseUrl || "").trim() || appConfig.readComfyHostFallback();
}

async function getEffectiveComfyApiKey() {
  const provider = await getEffectiveComfyProviderForWorkload("image");
  return String(provider.apiKey || "").trim() || appConfig.readComfyApiKeyFallback();
}

async function getEffectiveComfyProviderForWorkload(workload = "image") {
  const normalizedWorkload = normalizeWorkload(workload);
  const settings = await getSettings();
  const backends = Array.isArray(settings.comfyBackends) ? settings.comfyBackends : [];
  const routing = settings.comfyRouting && typeof settings.comfyRouting === "object"
    ? settings.comfyRouting
    : {};

  const preferredBackendId = String(
    routing[`${normalizedWorkload}BackendId`] ||
      (normalizedWorkload === "video"
        ? routing.imageBackendId
        : normalizedWorkload === "audio"
          ? routing.videoBackendId || routing.imageBackendId
          : "") ||
      ""
  ).trim();

  const candidates = [];
  if (preferredBackendId) {
    const preferred = backends.find((entry) => String(entry.id || "").trim() === preferredBackendId);
    if (preferred) {
      candidates.push(preferred);
    }
  }
  for (const backend of backends) {
    if (!candidates.includes(backend)) {
      candidates.push(backend);
    }
  }

  const selected =
    candidates.find((entry) => entry.enabled !== false && String(entry.host || "").trim()) ||
    candidates.find((entry) => String(entry.host || "").trim()) ||
    null;

  const baseUrl = normalizeComfyHostValue(selected?.host || settings.comfyHost || "");
  const apiKey = String(selected?.apiKey || settings.comfyApiKey || "").trim();

  return {
    workload: normalizedWorkload,
    backendId: String(selected?.id || "").trim(),
    backendName: String(selected?.name || "").trim(),
    baseUrl,
    apiKey,
  };
}

module.exports = {
  COMFY_WORKLOADS,
  DEFAULT_COMFY_WORKLOAD_STATES,
  normalizeComfyHostValue,
  normalizeComfyWorkloads,
  getSettings,
  updateSettings,
  getComfyWorkloadState,
  isComfyWorkloadEnabled,
  getUserSettings,
  updateUserSettings,
  getResolvedPromptSettingsForUser,
  getEffectiveComfyProviderForWorkload,
  getEffectiveComfyHost,
  getEffectiveComfyApiKey,
};

const fs = require("fs/promises");
const http = require("http");
const https = require("https");
const path = require("path");
const { randomUUID } = require("crypto");
const sharp = require("sharp");
const appConfig = require("../config/app");
const { AppError } = require("../lib/errors");
const { ensureDir, slugify } = require("../lib/fs-utils");
const { generateImageThumbnail } = require("./asset-preview-service");
const { setCurrentLoadedCheckpoint } = require("./runtime-state-service");
const { getDefaultCheckpointForPipelineSync, getPipelineEntriesSync } = require("./checkpoint-registry-service");
const {
  getConfiguredProvider,
  buildProviderHeaders,
  fetchProviderInfo,
} = require("./provider-service");

const ASPECT_RATIO_CHOICES = [
  "auto",
  "1:1",
  "16:9",
  "9:16",
  "4:3",
  "3:4",
  "3:2",
  "2:3",
  "2:1",
  "1:2",
  "19.5:9",
  "9:19.5",
  "20:9",
  "9:20",
];

const FIXED_ASPECT_RATIO_CHOICES = ASPECT_RATIO_CHOICES.filter((item) => item !== "auto");

const OBJECT_INFO_CACHE_TTL_MS = 60 * 1000;
let objectInfoCache = {
  host: "",
  expiresAt: 0,
  payload: null,
};
const ORIGINAL_STYLE_PRESET_ID = "original-style";
const ORIGINAL_STYLE_NEGATIVE_GUARD =
  "photorealistic, photo, realistic skin texture, skin pores, cinematic lighting, realistic face, 3d render, cgi, physically based rendering, live-action look, documentary look";

function resolveComfyWorkload(value, fallback = "image") {
  const normalized = String(value || fallback || "image").trim().toLowerCase();
  if (normalized === "video" || normalized === "audio") {
    return normalized;
  }
  return "image";
}

async function getComfyBaseUrl(workload = "image") {
  const { baseUrl } = await getConfiguredProvider(resolveComfyWorkload(workload));
  if (!baseUrl) {
    throw new AppError("Image backend host is not configured.", 500);
  }
  return baseUrl;
}

async function getComfyApiKey(workload = "image") {
  const { apiKey } = await getConfiguredProvider(resolveComfyWorkload(workload));
  return String(apiKey || "").trim();
}

function createAbortError(message = "Operation aborted.") {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

function throwIfCanceled({ abortSignal, shouldCancel }) {
  if (typeof shouldCancel === "function" && shouldCancel()) {
    throw createAbortError("Job canceled by user.");
  }
  if (abortSignal?.aborted) {
    throw createAbortError("Job canceled by user.");
  }
}

function buildRequestSignal(abortSignal) {
  if (!abortSignal) {
    return AbortSignal.timeout(appConfig.comfyRequestTimeoutMs);
  }
  if (abortSignal.aborted) {
    throw createAbortError("Job canceled by user.");
  }
  return AbortSignal.any([
    AbortSignal.timeout(appConfig.comfyRequestTimeoutMs),
    abortSignal,
  ]);
}

async function requestBuffer(url, options = {}) {
  const {
    method = "GET",
    headers = {},
    body,
    abortSignal,
    shouldCancel,
  } = options;

  throwIfCanceled({ abortSignal, shouldCancel });
  const requestSignal = buildRequestSignal(abortSignal);
  const targetUrl = new URL(url);
  const transport = targetUrl.protocol === "https:" ? https : http;

  return new Promise((resolve, reject) => {
    const request = transport.request(
      targetUrl,
      {
        method,
        headers,
        signal: requestSignal,
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          resolve({
            statusCode: response.statusCode || 0,
            headers: response.headers,
            buffer: Buffer.concat(chunks),
          });
        });
        response.on("error", reject);
      }
    );

    request.setTimeout(appConfig.comfyRequestTimeoutMs, () => {
      request.destroy(
        new Error(`Request timed out after ${appConfig.comfyRequestTimeoutMs}ms.`)
      );
    });
    request.on("error", reject);

    if (body) {
      request.write(body);
    }
    request.end();
  });
}

async function requestJson(url, options = {}) {
  const workload = resolveComfyWorkload(options.workload);
  const apiKey = await getComfyApiKey(workload);
  const headers = buildProviderHeaders(apiKey, options.headers || {});

  const response = await requestBuffer(url, {
    ...options,
    headers,
  });
  const text = response.buffer.toString("utf8");
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }

  return {
    ok: response.statusCode >= 200 && response.statusCode < 300,
    status: response.statusCode,
    json,
    text,
  };
}

async function fetchComfyObjectInfo(workload = "image") {
  const normalizedWorkload = resolveComfyWorkload(workload);
  const baseUrl = await getComfyBaseUrl(normalizedWorkload);
  const now = Date.now();
  if (
    objectInfoCache.payload &&
    objectInfoCache.host === baseUrl &&
    objectInfoCache.expiresAt > now
  ) {
    return objectInfoCache.payload;
  }

  const response = await requestJson(`${baseUrl}/object_info`, {
    workload: normalizedWorkload,
  });
  if (!response.ok || !response.json) {
    throw new AppError(
      `ComfyUI object info request failed with status ${response.status}.`,
      response.status || 502,
      response.text || null
    );
  }

  objectInfoCache = {
    host: baseUrl,
    expiresAt: now + OBJECT_INFO_CACHE_TTL_MS,
    payload: response.json,
  };
  return response.json;
}

function readObjectInfoOptions(objectInfo, nodeName, inputName) {
  const nodeInfo = objectInfo?.[nodeName];
  const inputInfo =
    nodeInfo?.input?.required?.[inputName] ??
    nodeInfo?.input?.optional?.[inputName];
  if (!inputInfo) {
    return [];
  }

  if (Array.isArray(inputInfo)) {
    if (Array.isArray(inputInfo[0])) {
      return inputInfo[0].map((item) => String(item || "").trim()).filter(Boolean);
    }
    if (
      typeof inputInfo[0] === "string" &&
      inputInfo[0] === "COMBO" &&
      Array.isArray(inputInfo[1]?.options)
    ) {
      return inputInfo[1].options
        .map((item) => String(item || "").trim())
        .filter(Boolean);
    }
  }

  return [];
}

async function listAvailableCheckpoints(workload = "image") {
  try {
    const objectInfo = await fetchComfyObjectInfo(workload);
    const options = readObjectInfoOptions(
      objectInfo,
      "CheckpointLoaderSimple",
      "ckpt_name"
    );
    return Array.isArray(options) ? options : [];
  } catch {
    return [];
  }
}

function getI2VModelProfileById(modelProfileId = "") {
  const requestedId = String(modelProfileId || "").trim();
  const profiles = Array.isArray(appConfig.i2vModelProfiles)
    ? appConfig.i2vModelProfiles
    : [];
  return (
    profiles.find((profile) => String(profile?.id || "").trim() === requestedId) ||
    profiles.find((profile) => profile?.default) ||
    profiles[0] ||
    null
  );
}

function getI23DModelProfileById(modelProfileId = "") {
  const requestedId = String(modelProfileId || "").trim();
  const profiles = Array.isArray(appConfig.i23dModelProfiles)
    ? appConfig.i23dModelProfiles
    : [];
  return (
    profiles.find((profile) => String(profile?.id || "").trim() === requestedId) ||
    profiles.find((profile) => profile?.default) ||
    profiles[0] ||
    null
  );
}

function doesI2VProfileSupportGenerationProfile(profile, generationProfileId = "standard") {
  const supportedProfiles = Array.isArray(profile?.supportedGenerationProfiles)
    ? profile.supportedGenerationProfiles
        .map((item) => String(item || "").trim().toLowerCase())
        .filter(Boolean)
    : [];
  const normalizedProfileId = String(generationProfileId || "standard")
    .trim()
    .toLowerCase();
  if (!normalizedProfileId) {
    return true;
  }
  if (supportedProfiles.length === 0) {
    return true;
  }
  return supportedProfiles.includes(normalizedProfileId);
}

function isI2VModelProfileAvailable(profile, objectInfo) {
  if (!profile || !Array.isArray(profile.availability) || profile.availability.length === 0) {
    return true;
  }
  return profile.availability.every((rule) =>
    readObjectInfoOptions(objectInfo, rule.node, rule.input).includes(String(rule.value || "").trim())
  );
}

async function listAvailableI2VModelProfiles(workload = "image") {
  const profiles = Array.isArray(appConfig.i2vModelProfiles)
    ? appConfig.i2vModelProfiles
    : [];
  if (profiles.length === 0) {
    return [];
  }

  try {
    const objectInfo = await fetchComfyObjectInfo(workload);
    const available = profiles.filter((profile) =>
      isI2VModelProfileAvailable(profile, objectInfo)
    );
    return available.length > 0 ? available : [getI2VModelProfileById()].filter(Boolean);
  } catch {
    return [getI2VModelProfileById()].filter(Boolean);
  }
}

async function listAvailableI23DModelProfiles(workload = "image") {
  const profiles = Array.isArray(appConfig.i23dModelProfiles)
    ? appConfig.i23dModelProfiles
    : [];
  if (profiles.length === 0) {
    return [];
  }

  let objectInfo = null;
  try {
    objectInfo = await fetchComfyObjectInfo(workload);
  } catch {
    objectInfo = null;
  }

  const availableProfiles = profiles.filter((profile) => {
    const requirements = Array.isArray(profile?.availability) ? profile.availability : [];
    if (requirements.length === 0 || !objectInfo) {
      return true;
    }
    return requirements.every((requirement) => {
      const nodeName = String(requirement?.node || "").trim();
      const inputName = String(requirement?.input || "").trim();
      if (!nodeName) {
        return true;
      }
      if (!objectInfo?.[nodeName]) {
        return false;
      }
      if (!inputName) {
        return true;
      }
      const options = readObjectInfoOptions(objectInfo, nodeName, inputName);
      if (!requirement?.value) {
        return options.length >= 0;
      }
      return options.includes(String(requirement.value || "").trim());
    });
  });

  if (availableProfiles.length > 0) {
    return availableProfiles;
  }
  return profiles.filter((profile) => profile?.default).slice(0, 1);
}

async function postJson(url, payload, options = {}) {
  const body = JSON.stringify(payload);
  const response = await requestJson(url, {
    ...options,
    method: "POST",
    body,
    headers: {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body),
      ...(options.headers || {}),
    },
  });

  if (!response.ok || !response.json) {
    throw new AppError(
      `ComfyUI request failed with status ${response.status}.`,
      response.status || 502,
      response.text || null
    );
  }

  return response.json;
}

async function uploadImageToComfy(imagePath, options = {}) {
  const workload = resolveComfyWorkload(options.workload);
  const baseUrl = await getComfyBaseUrl(workload);
  const apiKey = await getComfyApiKey(workload);
  const fileBuffer = await fs.readFile(imagePath);
  const fileName = path.basename(imagePath);
  const boundary = `----dso-${randomUUID()}`;
  const bodyStart =
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="image"; filename="${fileName}"\r\n` +
    `Content-Type: application/octet-stream\r\n\r\n`;
  const bodyEnd = `\r\n--${boundary}--\r\n`;
  const body = Buffer.concat([
    Buffer.from(bodyStart, "utf8"),
    fileBuffer,
    Buffer.from(bodyEnd, "utf8"),
  ]);

  const headers = {
    "Content-Type": `multipart/form-data; boundary=${boundary}`,
    "Content-Length": body.length,
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
    headers["X-API-Key"] = apiKey;
  }

  const response = await requestBuffer(`${baseUrl}/upload/image`, {
    method: "POST",
    headers,
    body,
    abortSignal: options.abortSignal,
    shouldCancel: options.shouldCancel,
  });

  const text = response.buffer.toString("utf8");
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }

  if (response.statusCode < 200 || response.statusCode >= 300) {
    throw new AppError(
      `ComfyUI image upload failed with status ${response.statusCode}.`,
      response.statusCode || 502,
      text || null
    );
  }

  return {
    name: json?.name || fileName,
    subfolder: json?.subfolder || "",
    type: json?.type || "input",
  };
}

function combinePrompt(stylePromptOrLoraTrigger, loraTriggerOrCustomTag, customTagOrPrompt, maybePrompt) {
  const hasExplicitStyle = typeof maybePrompt !== "undefined";
  const stylePrompt = hasExplicitStyle ? String(stylePromptOrLoraTrigger || "").trim() : "";
  const trigger = hasExplicitStyle
    ? String(loraTriggerOrCustomTag || "").trim()
    : String(stylePromptOrLoraTrigger || "").trim();
  const tag = hasExplicitStyle
    ? String(customTagOrPrompt || "").trim()
    : String(loraTriggerOrCustomTag || "").trim();
  const prompt = hasExplicitStyle
    ? String(maybePrompt || "").trim()
    : String(customTagOrPrompt || "").trim();
  const parts = [stylePrompt, trigger, tag, prompt].filter(Boolean);
  return parts.join(", ");
}

function resolveI2VMotionPrompt(prompt) {
  const normalizedPrompt = String(prompt || "").trim();
  if (!normalizedPrompt) {
    return {
      motionMode: "auto",
      effectivePrompt:
        "Animate the source image with natural, coherent motion based on the visual content of the image. Preserve subject identity, face, outfit, proportions, composition, lighting, background, and overall style. Create believable movement that fits the scene: subtle body motion, breathing, blinking, gaze shifts, hair or fabric motion, environmental movement, and gentle camera motion only when it naturally supports the shot. Keep motion clean, stable, physically plausible, and temporally consistent from frame to frame. Use smooth continuous motion with no abrupt jumps, no sudden pose changes, and no random action changes. Do not invent unrelated actions, scene changes, or new subjects.",
    };
  }

  return {
    motionMode: "directed",
    effectivePrompt:
      `This is a directed image-to-video shot. The user's motion instruction has highest priority and should visibly drive the animation. Preserve the source subject, scene, composition, and identity, but make the requested action, body motion, secondary motion, timing, and camera movement clearly readable on screen. Prefer explicit, visible motion that matches the instruction over generic idle animation. Keep temporal continuity high: motion should progress smoothly and continuously across frames with no abrupt jumps, no pose popping, no sudden camera snaps, and no random movement changes. Motion instruction: ${normalizedPrompt}`,
  };
}

function getI2VNegativePrompt() {
  return [
    "blurry",
    "low quality",
    "low detail",
    "washed out",
    "smearing",
    "motion smear",
    "ghosting",
    "frame duplication",
    "flicker",
    "jitter",
    "temporal inconsistency",
    "pose popping",
    "abrupt motion",
    "sudden jump",
    "jump cut",
    "camera snap",
    "warped anatomy",
    "deformed hands",
    "broken limbs",
    "morphing face",
    "identity drift",
    "extra fingers",
    "extra limbs",
    "bad eyes",
    "text",
    "watermark",
    "logo",
    "overlay",
    "titles",
    "subtitles",
  ].join(", ");
}

function resolveI2VConditioningStrength(profile, motionMode) {
  const directedStrength = Number(profile?.directedConditioningStrength);
  const baseStrength = Number(profile?.conditioningStrength);
  const fallback = Number.isFinite(baseStrength) ? baseStrength : 0.65;
  if (motionMode === "directed" && Number.isFinite(directedStrength)) {
    return directedStrength;
  }
  return fallback;
}

function combineExpandPrompt(stylePromptOrSystemPrompt, systemPromptOrLoraTrigger, loraTriggerOrCustomTag, customTagOrPrompt, maybePrompt) {
  const hasExplicitStyle = typeof maybePrompt !== "undefined";
  const stylePrompt = hasExplicitStyle ? String(stylePromptOrSystemPrompt || "").trim() : "";
  const systemPrompt = hasExplicitStyle
    ? String(systemPromptOrLoraTrigger || "").trim()
    : String(stylePromptOrSystemPrompt || "").trim();
  const loraTrigger = hasExplicitStyle
    ? String(loraTriggerOrCustomTag || "").trim()
    : String(systemPromptOrLoraTrigger || "").trim();
  const customTag = hasExplicitStyle
    ? String(customTagOrPrompt || "").trim()
    : String(loraTriggerOrCustomTag || "").trim();
  const prompt = hasExplicitStyle
    ? String(maybePrompt || "").trim()
    : String(customTagOrPrompt || "").trim();
  const parts = [
    stylePrompt,
    systemPrompt,
    loraTrigger,
    customTag,
    prompt,
  ].filter(Boolean);
  return parts.join(", ");
}

function classifyPrompt(prompt) {
  const lowered = String(prompt || "").toLowerCase();
  if (lowered.includes("face") || lowered.includes("close-up") || lowered.includes("close up")) {
    return "face";
  }
  if (
    lowered.includes("seductive") ||
    lowered.includes("sensual") ||
    lowered.includes("alluring")
  ) {
    return "seductive";
  }
  return "normal";
}

function aspectRatioToSize(aspectRatio) {
  const table = {
    auto: [1024, 1024],
    "1:1": [1024, 1024],
    "16:9": [1344, 768],
    "9:16": [768, 1344],
    "4:3": [1152, 896],
    "3:4": [896, 1152],
    "3:2": [1216, 832],
    "2:3": [832, 1216],
    "2:1": [1408, 704],
    "1:2": [704, 1408],
    "19.5:9": [1472, 704],
    "9:19.5": [704, 1472],
    "20:9": [1536, 704],
    "9:20": [704, 1536],
  };
  return table[aspectRatio] || table.auto;
}

function parseAspectRatioValue(value) {
  const normalized = String(value || "").trim();
  const [widthText, heightText] = normalized.split(":");
  const width = Number(widthText);
  const height = Number(heightText);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return 0;
  }
  return width / height;
}

async function detectNearestAspectRatioFromImage(imagePath, fallback = "16:9") {
  const normalizedFallback = FIXED_ASPECT_RATIO_CHOICES.includes(String(fallback || "").trim())
    ? String(fallback || "").trim()
    : "16:9";
  const metadata = await sharp(imagePath).metadata();
  const width = Number(metadata?.width || 0);
  const height = Number(metadata?.height || 0);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return normalizedFallback;
  }
  const sourceRatio = width / height;
  let bestValue = normalizedFallback;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const value of FIXED_ASPECT_RATIO_CHOICES) {
    const ratio = parseAspectRatioValue(value);
    if (!ratio) {
      continue;
    }
    const distance = Math.abs(sourceRatio - ratio);
    if (distance < bestDistance) {
      bestDistance = distance;
      bestValue = value;
    }
  }
  return bestValue;
}

async function resolveVideoAspectRatioChoice(aspectRatio, imagePath, fallback = "16:9") {
  const normalized = String(aspectRatio || "").trim();
  if (!ASPECT_RATIO_CHOICES.includes(normalized)) {
    throw new AppError("Invalid I2V aspect ratio.", 400);
  }
  if (normalized === "auto") {
    return detectNearestAspectRatioFromImage(imagePath, fallback);
  }
  return normalized;
}

async function resolveI2VRenderConfig({
  aspectRatio,
  imagePath,
  keepInputResolution = false,
  fallback = "16:9",
}) {
  const useInputResolution = keepInputResolution === true;
  const resolvedAspectRatio = useInputResolution
    ? await detectNearestAspectRatioFromImage(imagePath, fallback)
    : await resolveVideoAspectRatioChoice(aspectRatio, imagePath, fallback);

  if (!useInputResolution) {
    const [width, height] = aspectRatioToVideoSize(resolvedAspectRatio);
    return {
      aspectRatio: resolvedAspectRatio,
      width,
      height,
      keepInputResolution: false,
    };
  }

  const metadata = await sharp(imagePath).rotate().metadata();
  const sourceWidth = Number(metadata?.width || 0);
  const sourceHeight = Number(metadata?.height || 0);
  if (!Number.isFinite(sourceWidth) || !Number.isFinite(sourceHeight) || sourceWidth <= 0 || sourceHeight <= 0) {
    const [width, height] = aspectRatioToVideoSize(resolvedAspectRatio);
    return {
      aspectRatio: resolvedAspectRatio,
      width,
      height,
      keepInputResolution: false,
    };
  }

  const alignedWidth = snapDimensionUp(sourceWidth, 64);
  const alignedHeight = snapDimensionUp(sourceHeight, 64);
  const cappedResolution = clampI2VInputResolutionToBudget(alignedWidth, alignedHeight, 64);

  return {
    aspectRatio: resolvedAspectRatio,
    width: cappedResolution.width,
    height: cappedResolution.height,
    keepInputResolution: cappedResolution.wasCapped ? false : true,
    wasResolutionCapped: cappedResolution.wasCapped,
    sourceWidth,
    sourceHeight,
  };
}

function requireCheckpoint(model) {
  const checkpoint = String(model || appConfig.comfyDefaultCheckpoint || "").trim();
  if (!checkpoint || /^change[_ -]?me/i.test(checkpoint)) {
    throw new AppError(
      "ComfyUI checkpoint is not configured. Set a model override or COMFYUI_CHECKPOINT_NAME.",
      500
    );
  }
  return checkpoint;
}

function isQwenRapidAioCheckpoint(checkpoint) {
  return /qwen-rapid-aio/i.test(String(checkpoint || ""));
}

function getGeneratorModelProfile(checkpoint) {
  const requestedCheckpoint = String(checkpoint || "").trim();
  return (
    (Array.isArray(appConfig.generatorModelProfiles) ? appConfig.generatorModelProfiles : []).find(
      (profile) => String(profile?.checkpoint || "").trim() === requestedCheckpoint
    ) || null
  );
}

function getGeneratorModelVae(checkpoint) {
  const profile = getGeneratorModelProfile(checkpoint);
  return String(profile?.vae || "").trim();
}

function getGeneratorModelCategory(checkpoint) {
  const profile = getGeneratorModelProfile(checkpoint);
  return String(profile?.category || "").trim().toLowerCase();
}

function applyGeneratorPromptAnchors(prompt, checkpoint) {
  const normalizedPrompt = String(prompt || "").trim();
  if (!normalizedPrompt) {
    return normalizedPrompt;
  }
  const category = getGeneratorModelCategory(checkpoint);
  if (category !== "ponyxl") {
    return normalizedPrompt;
  }
  const ponyPrefix =
    "score_9, score_8_up, score_7_up, score_6_up, score_5_up, score_4_up, source_anime";
  const loweredPrompt = normalizedPrompt.toLowerCase();
  const loweredPrefixTokens = [
    "score_9",
    "score_8_up",
    "score_7_up",
    "score_6_up",
    "score_5_up",
    "score_4_up",
    "source_anime",
  ];
  if (loweredPrefixTokens.some((token) => loweredPrompt.includes(token))) {
    return normalizedPrompt;
  }
  return `${ponyPrefix}, ${normalizedPrompt}`;
}

function getQwenRapidAioProfile(checkpoint) {
  const requestedCheckpoint = String(checkpoint || "").trim();
  const normalizedRequested = normalizeCheckpointNameForLookup(requestedCheckpoint);
  if (!normalizedRequested) {
    return null;
  }

  return (
    appConfig.qwenRapidAioProfiles.find((profile) =>
      [
        profile?.checkpoint,
        profile?.nsfwCheckpoint,
      ]
        .map((value) => normalizeCheckpointNameForLookup(value))
        .some((value) => value && value === normalizedRequested)
    ) || null
  );
}

function normalizeCheckpointNameForLookup(value) {
  const raw = String(value || "").trim();
  if (!raw) {
    return "";
  }
  const normalizedPath = raw.replace(/\\/g, "/");
  const fileName = normalizedPath.split("/").pop() || normalizedPath;
  return fileName.toLowerCase();
}

function inferQwenRapidAioProfileFromCheckpoint(checkpoint) {
  const normalized = normalizeCheckpointNameForLookup(checkpoint);
  if (!normalized) {
    return null;
  }
  if (normalized.includes("v19")) {
    return (
      appConfig.qwenRapidAioProfiles.find(
        (profile) => String(profile?.id || "").trim().toLowerCase() === "anime-v19"
      ) || null
    );
  }
  if (normalized.includes("v23")) {
    return (
      appConfig.qwenRapidAioProfiles.find(
        (profile) => String(profile?.id || "").trim().toLowerCase() === "real-v23"
      ) || null
    );
  }
  return null;
}

const qwenProfileFallbackWarnings = new Set();

function resolveQwenRapidAioSettings(checkpoint, phase = "variant") {
  const requestedCheckpoint = String(checkpoint || "").trim();
  const profile = getQwenRapidAioProfile(checkpoint);
  const inferredProfile = profile || inferQwenRapidAioProfileFromCheckpoint(checkpoint);
  const effectiveProfile =
    inferredProfile ||
    (Array.isArray(appConfig.qwenRapidAioProfiles) ? appConfig.qwenRapidAioProfiles[0] || null : null);
  const isCleanup = phase === "cleanup";

  if (profile) {
    const profileSteps = Math.max(1, Math.floor(Number(profile.steps) || 8));
    const profileCfg = Math.max(0.1, Number(profile.cfg) || 1);
    const rawProfileDenoise = isCleanup
      ? profile.cleanupDenoise ?? profile.denoise
      : profile.denoise;
    const profileDenoise = Math.max(0.05, Math.min(1, Number(rawProfileDenoise) || 0.65));
    return {
      checkpoint: requestedCheckpoint || profile.checkpoint,
      steps: profileSteps,
      cfg: profileCfg,
      samplerName: isCleanup
        ? profile.cleanupSamplerName || profile.samplerName
        : profile.samplerName,
      schedulerName: isCleanup
        ? profile.cleanupSchedulerName || profile.schedulerName
        : profile.schedulerName,
      denoise: profileDenoise,
      width: isCleanup
        ? profile.cleanupWidth || profile.width
        : profile.width,
      height: isCleanup
        ? profile.cleanupHeight || profile.height
        : profile.height,
    };
  }

  const warningKey = normalizeCheckpointNameForLookup(requestedCheckpoint) || "__default__";
  if (!qwenProfileFallbackWarnings.has(warningKey)) {
    qwenProfileFallbackWarnings.add(warningKey);
    console.warn(
      `[qwen-profile] Falling back to inferred/default profile for checkpoint "${requestedCheckpoint || "(empty)"}".`
    );
  }

  const fallbackCheckpoint =
    String(checkpoint || "").trim() ||
    String(effectiveProfile?.checkpoint || "").trim() ||
    String(appConfig.qwenRapidAioDefaultCheckpoint || "").trim() ||
    String(appConfig.comfyDefaultCheckpoint || "").trim();

  return {
    checkpoint: fallbackCheckpoint,
    steps: Math.max(
      1,
      Number(effectiveProfile?.steps ?? appConfig.qwenRapidAioSteps) || 8
    ),
    cfg: Math.max(
      0.1,
      Number(effectiveProfile?.cfg ?? appConfig.qwenRapidAioCfg) || 1
    ),
    samplerName:
      (isCleanup
        ? effectiveProfile?.cleanupSamplerName || effectiveProfile?.samplerName
        : effectiveProfile?.samplerName) ||
      appConfig.qwenRapidAioSamplerName ||
      "sa_solver",
    schedulerName:
      (isCleanup
        ? effectiveProfile?.cleanupSchedulerName || effectiveProfile?.schedulerName
        : effectiveProfile?.schedulerName) ||
      appConfig.qwenRapidAioSchedulerName ||
      "beta",
    denoise: Math.max(
      0.05,
      Math.min(
        1,
        Number(
          (isCleanup
            ? effectiveProfile?.cleanupDenoise ?? effectiveProfile?.denoise
            : effectiveProfile?.denoise) ?? appConfig.comfyDenoise ?? 1
        ) || 1
      )
    ),
    width:
      Number((isCleanup ? effectiveProfile?.cleanupWidth : effectiveProfile?.width) || 0) ||
      appConfig.qwenRapidAioWidth,
    height:
      Number((isCleanup ? effectiveProfile?.cleanupHeight : effectiveProfile?.height) || 0) ||
      appConfig.qwenRapidAioHeight,
  };
}

function snapDimension(value, alignment, minimum = alignment) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return minimum;
  }
  return Math.max(minimum, Math.round(numeric / alignment) * alignment);
}

function snapDimensionUp(value, alignment, minimum = alignment) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return minimum;
  }
  return Math.max(minimum, Math.ceil(numeric / alignment) * alignment);
}

function snapDimensionDown(value, alignment, minimum = alignment) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return minimum;
  }
  return Math.max(minimum, Math.floor(numeric / alignment) * alignment);
}

function resolveI2VInputResolutionLimits() {
  const envMaxPixels = Number(process.env.I2V_KEEP_INPUT_MAX_PIXELS);
  const envMaxDimension = Number(process.env.I2V_KEEP_INPUT_MAX_DIMENSION);
  const maxPixels = Number.isFinite(envMaxPixels) && envMaxPixels > 0
    ? Math.floor(envMaxPixels)
    : 1280 * 768;
  const maxDimension = Number.isFinite(envMaxDimension) && envMaxDimension > 0
    ? Math.floor(envMaxDimension)
    : 1536;
  return { maxPixels, maxDimension };
}

function clampI2VInputResolutionToBudget(width, height, alignment = 64) {
  const numericWidth = Math.max(alignment, Number(width) || alignment);
  const numericHeight = Math.max(alignment, Number(height) || alignment);
  const { maxPixels, maxDimension } = resolveI2VInputResolutionLimits();
  const currentPixels = numericWidth * numericHeight;
  const largestSide = Math.max(numericWidth, numericHeight);

  const pixelScale =
    currentPixels > maxPixels ? Math.sqrt(maxPixels / currentPixels) : 1;
  const dimensionScale =
    largestSide > maxDimension ? maxDimension / largestSide : 1;
  const scale = Math.min(1, pixelScale, dimensionScale);

  if (!Number.isFinite(scale) || scale >= 1) {
    return {
      width: numericWidth,
      height: numericHeight,
      wasCapped: false,
    };
  }

  const cappedWidth = snapDimensionDown(Math.floor(numericWidth * scale), alignment, alignment);
  const cappedHeight = snapDimensionDown(
    Math.floor(numericHeight * scale),
    alignment,
    alignment
  );

  return {
    width: cappedWidth,
    height: cappedHeight,
    wasCapped: true,
  };
}

function resolveNativeEditSize({ sourceWidth, sourceHeight }) {
  const width = Number(sourceWidth);
  const height = Number(sourceHeight);
  const alignment = Math.max(8, Number(appConfig.qwenRapidAioDimensionAlignment) || 64);
  return {
    width: snapDimensionUp(width, alignment),
    height: snapDimensionUp(height, alignment),
  };
}

function resolveAspectPreservedSize({
  sourceWidth,
  sourceHeight,
  targetWidth,
  targetHeight,
}) {
  const width = Number(sourceWidth);
  const height = Number(sourceHeight);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return {
      width: targetWidth,
      height: targetHeight,
    };
  }

  const alignment = Math.max(8, Number(appConfig.qwenRapidAioDimensionAlignment) || 64);
  const scale = Math.min(targetWidth / width, targetHeight / height);
  if (!Number.isFinite(scale) || scale <= 0) {
    return {
      width: targetWidth,
      height: targetHeight,
    };
  }

  let resolvedWidth = snapDimension(width * scale, alignment);
  let resolvedHeight = snapDimension(height * scale, alignment);

  resolvedWidth = Math.min(targetWidth, resolvedWidth);
  resolvedHeight = Math.min(targetHeight, resolvedHeight);

  if (width >= height && resolvedWidth < resolvedHeight) {
    resolvedWidth = Math.max(resolvedWidth, resolvedHeight);
  } else if (height > width && resolvedHeight < resolvedWidth) {
    resolvedHeight = Math.max(resolvedHeight, resolvedWidth);
  }

  return {
    width: resolvedWidth,
    height: resolvedHeight,
  };
}

function resolveOptionalLoraConfig({
  loraName,
  loraStrength,
  loraModelStrength,
  loraClipStrength,
}) {
  const name = String(loraName || "").trim();
  if (!name) {
    return null;
  }

  const sharedStrength = Number.isFinite(Number(loraStrength))
    ? Number(loraStrength)
    : 1;
  const modelStrength = Number.isFinite(Number(loraModelStrength))
    ? Number(loraModelStrength)
    : sharedStrength;
  const clipStrength = Number.isFinite(Number(loraClipStrength))
    ? Number(loraClipStrength)
    : sharedStrength;

  return {
    name,
    modelStrength,
    clipStrength,
  };
}

function parseOptionalFiniteNumber(value) {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "string" && value.trim() === "") {
    return null;
  }
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function resolveOptionalLoraConfigs({
  loras = [],
  loraName,
  loraStrength,
  loraModelStrength,
  loraClipStrength,
}) {
  if (Array.isArray(loras) && loras.length > 0) {
    return loras
      .map((item) =>
        resolveOptionalLoraConfig({
          loraName: item?.backendFileName || item?.name || "",
          loraStrength: item?.weight,
          loraModelStrength: item?.modelStrength ?? item?.weight,
          loraClipStrength: item?.clipStrength ?? 0,
        })
      )
      .filter(Boolean);
  }

  const single = resolveOptionalLoraConfig({
    loraName,
    loraStrength,
    loraModelStrength,
    loraClipStrength,
  });
  return single ? [single] : [];
}

function appendModelOnlyLoraNodes(workflow, baseModelRef, loras = [], startNodeId = 90) {
  let currentModelRef = baseModelRef;
  let nextNodeId = startNodeId;

  for (const lora of loras) {
    const nodeId = String(nextNodeId);
    workflow[nodeId] = {
      class_type: "LoraLoaderModelOnly",
      inputs: {
        model: currentModelRef,
        lora_name: lora.name,
        strength_model: lora.modelStrength,
      },
    };
    currentModelRef = [nodeId, 0];
    nextNodeId += 1;
  }

  return currentModelRef;
}

function appendModelAndClipLoraNodes(workflow, baseModelRef, baseClipRef, loras = [], startNodeId = 90) {
  let currentModelRef = baseModelRef;
  let currentClipRef = baseClipRef;
  let nextNodeId = startNodeId;

  for (const lora of loras) {
    const nodeId = String(nextNodeId);
    workflow[nodeId] = {
      class_type: "LoraLoader",
      inputs: {
        model: currentModelRef,
        clip: currentClipRef,
        lora_name: lora.name,
        strength_model: lora.modelStrength,
        strength_clip: lora.clipStrength,
      },
    };
    currentModelRef = [nodeId, 0];
    currentClipRef = [nodeId, 1];
    nextNodeId += 1;
  }

  return {
    modelRef: currentModelRef,
    clipRef: currentClipRef,
  };
}

function appendLtxAdvancedLoraNodes(workflow, baseModelRef, loras = [], startNodeId = 90) {
  let currentModelRef = baseModelRef;
  let nextNodeId = startNodeId;

  for (const lora of loras) {
    const nodeId = String(nextNodeId);
    workflow[nodeId] = {
      class_type: "LTX2LoraLoaderAdvanced",
      inputs: {
        lora_name: lora.name,
        model: currentModelRef,
        strength_model: lora.modelStrength,
        video: 1,
        video_to_audio: 1,
        audio: 1,
        audio_to_video: 1,
        other: 1,
      },
    };
    currentModelRef = [nodeId, 0];
    nextNodeId += 1;
  }

  return currentModelRef;
}

function combineNegativePrompt(styleNegativePrompt = "", fallbackNegativePrompt = "") {
  return [String(styleNegativePrompt || "").trim(), String(fallbackNegativePrompt || "").trim()]
    .filter(Boolean)
    .join(", ");
}

function sanitizeSteps(value, fallback = 20) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return Math.max(1, Math.round(Number(fallback) || 20));
  }
  return Math.max(1, Math.round(parsed));
}

function sanitizeCfg(value, fallback = 7) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return Math.max(0.1, Number(fallback) || 7);
  }
  return Math.max(0.1, parsed);
}

function sanitizeDenoise(value, fallback = 0.65) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return Math.min(1, Math.max(0.05, Number(fallback) || 0.65));
  }
  return Math.min(1, Math.max(0.05, parsed));
}

function isOriginalStylePreset(stylePresetId = "") {
  return String(stylePresetId || "").trim().toLowerCase() === ORIGINAL_STYLE_PRESET_ID;
}

function resolveOriginalStyleEditOverrides({ stylePresetId = "", phase = "variant" } = {}) {
  if (!isOriginalStylePreset(stylePresetId)) {
    return null;
  }

  const cleanupPhase = String(phase || "").trim().toLowerCase() === "cleanup";
  const defaultCfg = sanitizeCfg(appConfig.comfyCfg, 7);
  return {
    negativeGuard: ORIGINAL_STYLE_NEGATIVE_GUARD,
    qwenCfg: 1,
    qwenDenoise: cleanupPhase ? 0.30 : 0.40,
    standardCfg: Math.min(defaultCfg, 4.5),
    standardDenoise: cleanupPhase ? 0.28 : 0.38,
  };
}

function buildTextToImageWorkflow({
  prompt,
  aspectRatio,
  model,
  filenamePrefix,
  negativePrompt = "",
  loras = [],
  loraName = "",
  loraStrength = null,
  loraModelStrength = null,
  loraClipStrength = null,
}) {
  const checkpoint = requireCheckpoint(model);
  const usesQwenRapidAio = isQwenRapidAioCheckpoint(checkpoint);
  const qwenSettings = usesQwenRapidAio
    ? resolveQwenRapidAioSettings(checkpoint, "variant")
    : null;
  const generatorModelProfile = usesQwenRapidAio ? null : getGeneratorModelProfile(checkpoint);
  const effectiveNegativePrompt = combineNegativePrompt(negativePrompt, appConfig.comfyNegativePrompt);
  const [width, height] = aspectRatioToSize(aspectRatio);
  const optionalLoras = resolveOptionalLoraConfigs({
    loras,
    loraName,
    loraStrength,
    loraModelStrength,
    loraClipStrength,
  });
  const vaeName = usesQwenRapidAio ? "" : getGeneratorModelVae(checkpoint);
  const modelRef = optionalLoras.length ? ["90", 0] : ["4", 0];
  const clipRef = optionalLoras.length ? ["90", 1] : ["4", 1];
  const vaeRef = vaeName ? ["11", 0] : ["4", 2];
  const workflow = {
    "4": {
      inputs: { ckpt_name: checkpoint },
      class_type: "CheckpointLoaderSimple",
    },
    "5": {
      inputs: { width, height, batch_size: 1 },
      class_type: "EmptyLatentImage",
    },
    "6": {
      inputs: { text: prompt, clip: clipRef },
      class_type: "CLIPTextEncode",
    },
    "7": {
      inputs: { text: usesQwenRapidAio ? String(negativePrompt || "") : effectiveNegativePrompt, clip: clipRef },
      class_type: "CLIPTextEncode",
    },
    "3": {
      inputs: {
        seed: Math.floor(Math.random() * Number.MAX_SAFE_INTEGER),
        steps: usesQwenRapidAio
          ? qwenSettings.steps
          : sanitizeSteps(generatorModelProfile?.steps ?? appConfig.comfySteps, 20),
        cfg: usesQwenRapidAio
          ? qwenSettings.cfg
          : sanitizeCfg(generatorModelProfile?.cfg ?? appConfig.comfyCfg, 7),
        sampler_name: usesQwenRapidAio
          ? qwenSettings.samplerName
          : (generatorModelProfile?.samplerName || appConfig.comfySamplerName),
        scheduler: usesQwenRapidAio
          ? qwenSettings.schedulerName
          : (generatorModelProfile?.schedulerName || appConfig.comfySchedulerName),
        denoise: 1,
        model: modelRef,
        positive: ["6", 0],
        negative: ["7", 0],
        latent_image: ["5", 0],
      },
      class_type: "KSampler",
    },
    "8": {
      inputs: { samples: ["3", 0], vae: vaeRef },
      class_type: "VAEDecode",
    },
    "9": {
      inputs: { filename_prefix: filenamePrefix, images: ["8", 0] },
      class_type: "SaveImage",
    },
    ...(vaeName
      ? {
          "11": {
            inputs: {
              vae_name: vaeName,
            },
            class_type: "VAELoader",
          },
        }
      : {}),
  };
  if (optionalLoras.length) {
    appendModelAndClipLoraNodes(workflow, ["4", 0], ["4", 1], optionalLoras, 90);
  }
  return workflow;
}

function buildImageEditWorkflow({
  prompt,
  model,
  uploadedImage,
  filenamePrefix,
  negativePrompt = "",
  cfg = appConfig.comfyCfg,
  denoise = appConfig.comfyDenoise,
  loras = [],
  loraName = "",
  loraStrength = null,
  loraModelStrength = null,
  loraClipStrength = null,
}) {
  const checkpoint = requireCheckpoint(model);
  const safeCfg = sanitizeCfg(cfg, appConfig.comfyCfg);
  const safeDenoise = sanitizeDenoise(denoise, appConfig.comfyDenoise);
  const safeSteps = sanitizeSteps(appConfig.comfySteps, 20);
  const optionalLoras = resolveOptionalLoraConfigs({
    loras,
    loraName,
    loraStrength,
    loraModelStrength,
    loraClipStrength,
  });
  const modelRef = optionalLoras.length ? ["90", 0] : ["2", 0];
  const clipRef = optionalLoras.length ? ["90", 1] : ["2", 1];
  const profileVaeName = getGeneratorModelVae(checkpoint);
  const vaeRef = profileVaeName ? ["11", 0] : ["2", 2];
  const workflow = {
    "1": {
      inputs: { image: uploadedImage.name, upload: "image" },
      class_type: "LoadImage",
    },
    "2": {
      inputs: { ckpt_name: checkpoint },
      class_type: "CheckpointLoaderSimple",
    },
    "3": {
      inputs: { text: prompt, clip: clipRef },
      class_type: "CLIPTextEncode",
    },
    "4": {
      inputs: { text: combineNegativePrompt(negativePrompt, appConfig.comfyNegativePrompt), clip: clipRef },
      class_type: "CLIPTextEncode",
    },
    "5": {
      inputs: { pixels: ["1", 0], vae: vaeRef },
      class_type: "VAEEncode",
    },
    "6": {
      inputs: {
        seed: Math.floor(Math.random() * Number.MAX_SAFE_INTEGER),
        steps: safeSteps,
        cfg: safeCfg,
        sampler_name: appConfig.comfySamplerName,
        scheduler: appConfig.comfySchedulerName,
        denoise: safeDenoise,
        model: modelRef,
        positive: ["3", 0],
        negative: ["4", 0],
        latent_image: ["5", 0],
      },
      class_type: "KSampler",
    },
    "7": {
      inputs: { samples: ["6", 0], vae: vaeRef },
      class_type: "VAEDecode",
    },
    "8": {
      inputs: { filename_prefix: filenamePrefix, images: ["7", 0] },
      class_type: "SaveImage",
    },
  };
  if (profileVaeName) {
    workflow["11"] = {
      inputs: { vae_name: profileVaeName },
      class_type: "VAELoader",
    };
  }
  if (optionalLoras.length) {
    appendModelAndClipLoraNodes(workflow, ["2", 0], ["2", 1], optionalLoras, 90);
  }
  return workflow;
}

function buildQwenRapidAioEditWorkflow({
  prompt,
  model,
  uploadedImage,
  filenamePrefix,
  negativePrompt = "",
  phase = "variant",
  preserveSourceRatio = false,
  preserveNativeResolution = false,
  sourceWidth = 0,
  sourceHeight = 0,
  loras = [],
  loraName = "",
  loraStrength = null,
  loraModelStrength = null,
  loraClipStrength = null,
  cfgOverride = null,
  denoiseOverride = null,
}) {
  const settings = resolveQwenRapidAioSettings(model, phase);
  const dimensions = preserveNativeResolution
    ? resolveNativeEditSize({
        sourceWidth,
        sourceHeight,
      })
    : preserveSourceRatio
      ? resolveAspectPreservedSize({
          sourceWidth,
          sourceHeight,
          targetWidth: settings.width,
          targetHeight: settings.height,
        })
      : { width: settings.width, height: settings.height };
  const checkpoint = requireCheckpoint(settings.checkpoint);
  const optionalLoras = resolveOptionalLoraConfigs({
    loras,
    loraName,
    loraStrength,
    loraModelStrength,
    loraClipStrength,
  });
  const modelInput = optionalLoras.length ? ["90", 0] : ["1", 0];
  const clipInput = optionalLoras.length ? ["90", 1] : ["1", 1];

  const resolvedCfgOverride = parseOptionalFiniteNumber(cfgOverride);
  const resolvedDenoiseOverride = parseOptionalFiniteNumber(denoiseOverride);

  const workflow = {
    "1": {
      inputs: { ckpt_name: checkpoint },
      class_type: "CheckpointLoaderSimple",
    },
    "2": {
      inputs: { image: uploadedImage.name, upload: "image" },
      class_type: "LoadImage",
    },
    "3": {
      inputs: { width: dimensions.width, height: dimensions.height, batch_size: 1 },
      class_type: "EmptyLatentImage",
    },
    "4": {
      inputs: {
        clip: clipInput,
        prompt,
        vae: ["1", 2],
        image1: ["2", 0],
        target_latent: ["3", 0],
      },
      class_type: "TextEncodeQwenImageEditPlus",
    },
    "5": {
      inputs: {
        clip: clipInput,
        prompt: String(negativePrompt || ""),
        vae: ["1", 2],
      },
      class_type: "TextEncodeQwenImageEditPlus",
    },
    "6": {
      inputs: {
        model: modelInput,
        positive: ["4", 0],
        negative: ["5", 0],
        latent_image: ["3", 0],
        seed: Math.floor(Math.random() * Number.MAX_SAFE_INTEGER),
        control_after_generate: "fixed",
        steps: settings.steps,
        cfg: Math.max(
          0.1,
          (resolvedCfgOverride !== null ? resolvedCfgOverride : settings.cfg) || 1
        ),
        sampler_name: settings.samplerName,
        scheduler: settings.schedulerName,
        denoise: Math.max(
          0.05,
          Math.min(
            1,
            (resolvedDenoiseOverride !== null ? resolvedDenoiseOverride : settings.denoise) || 0.65
          )
        ),
      },
      class_type: "KSampler",
    },
    "7": {
      inputs: { samples: ["6", 0], vae: ["1", 2] },
      class_type: "VAEDecode",
    },
    "8": {
      inputs: { filename_prefix: filenamePrefix, images: ["7", 0] },
      class_type: "SaveImage",
    },
  };

  if (optionalLoras.length) {
    appendModelAndClipLoraNodes(workflow, ["1", 0], ["1", 1], optionalLoras, 90);
  }

  return workflow;
}

function extractOutputImage(historyEntry) {
  if (!historyEntry || typeof historyEntry !== "object") {
    return null;
  }
  const outputs = historyEntry.outputs || {};
  for (const value of Object.values(outputs)) {
    if (Array.isArray(value?.images) && value.images[0]) {
      return value.images[0];
    }
  }
  return null;
}

function extractOutputMedia(historyEntry) {
  if (!historyEntry || typeof historyEntry !== "object") {
    return null;
  }
  const outputs = historyEntry.outputs || {};
  for (const value of Object.values(outputs)) {
    for (const key of ["3d", "files", "videos", "audio", "images"]) {
      if (Array.isArray(value?.[key]) && value[key][0]) {
        return value[key][0];
      }
    }
  }
  return null;
}

function extractOutputText(historyEntry) {
  if (!historyEntry || typeof historyEntry !== "object") {
    return null;
  }
  const outputs = historyEntry.outputs || {};
  const candidateKeys = [
    "generated_text",
    "output",
    "text",
    "string",
    "STRING",
    "value",
    "filename",
  ];

  for (const value of Object.values(outputs)) {
    if (!value || typeof value !== "object") {
      continue;
    }
    const uiText = value?.ui?.text;
    if (Array.isArray(uiText)) {
      const firstUiString = uiText.find(
        (entry) => typeof entry === "string" && entry.trim()
      );
      if (firstUiString) {
        return firstUiString.trim();
      }
    }
    for (const key of candidateKeys) {
      const candidate = value[key];
      if (typeof candidate === "string" && candidate.trim()) {
        return candidate.trim();
      }
      if (Array.isArray(candidate)) {
        const firstString = candidate.find(
          (entry) => typeof entry === "string" && entry.trim()
        );
        if (firstString) {
          return firstString.trim();
        }
      }
    }
  }

  return null;
}

function extractExecutionError(historyEntry) {
  if (!historyEntry || typeof historyEntry !== "object") {
    return null;
  }
  const status = historyEntry.status || {};
  const messages = Array.isArray(status.messages) ? status.messages : [];
  for (const entry of messages) {
    if (!Array.isArray(entry) || entry[0] !== "execution_error") {
      continue;
    }
    const payload = entry[1] || {};
    const exceptionMessage = String(payload.exception_message || "").trim();
    const nodeType = String(payload.node_type || "").trim();
    const nodeId = String(payload.node_id || "").trim();
    const summary = exceptionMessage || String(status.status_str || "").trim() || "ComfyUI execution error.";
    return {
      message: nodeType
        ? `${nodeType}${nodeId ? ` (${nodeId})` : ""}: ${summary}`
        : summary,
      details: payload,
    };
  }
  if (String(status.status_str || "").trim().toLowerCase() === "error") {
    return {
      message: "ComfyUI execution failed.",
      details: status,
    };
  }
  return null;
}

function normalizeI2VAudioMode(audioMode) {
  const normalized = String(audioMode || "").trim().toLowerCase();
  if (normalized === "native_audio") {
    return "native_audio";
  }
  return "none";
}

function buildImageUrl(baseUrl, imageInfo) {
  const url = new URL(`${baseUrl}/view`);
  url.searchParams.set("filename", imageInfo.filename);
  if (imageInfo.subfolder) {
    url.searchParams.set("subfolder", imageInfo.subfolder);
  }
  url.searchParams.set("type", imageInfo.type || "output");
  return url.toString();
}

async function waitForPromptResult(baseUrl, promptId, options = {}) {
  const workload = resolveComfyWorkload(options.workload);
  const startedAt = Date.now();
  while (Date.now() - startedAt < appConfig.comfyPollTimeoutMs) {
    throwIfCanceled(options);
    const history = await requestJson(`${baseUrl}/history/${promptId}`, {
      method: "GET",
      abortSignal: options.abortSignal,
      shouldCancel: options.shouldCancel,
      headers: buildProviderHeaders(await getComfyApiKey(workload)),
      workload,
    });

    if (!history.ok) {
      throw new AppError(
        `ComfyUI history request failed with status ${history.status}.`,
        history.status || 502,
        history.text || null
      );
    }

    const historyEntry =
      history.json?.[promptId] ||
      history.json?.prompt ||
      history.json;
    const executionError = extractExecutionError(historyEntry);
    if (executionError) {
      throw new AppError(executionError.message, 502, executionError.details);
    }
    const imageInfo = extractOutputImage(historyEntry);
    if (imageInfo) {
      return {
        promptId,
        history: history.json,
        imageInfo,
      };
    }

    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, appConfig.comfyPollIntervalMs);
      if (!options.abortSignal) {
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        options.abortSignal.removeEventListener("abort", onAbort);
        reject(createAbortError("Job canceled by user."));
      };
      options.abortSignal.addEventListener("abort", onAbort, { once: true });
    });
  }

  throw new AppError("ComfyUI prompt timed out while waiting for output.", 504);
}

async function waitForPromptMediaResult(baseUrl, promptId, options = {}) {
  const workload = resolveComfyWorkload(options.workload);
  const startedAt = Date.now();
  while (Date.now() - startedAt < appConfig.comfyPollTimeoutMs) {
    throwIfCanceled(options);
    const history = await requestJson(`${baseUrl}/history/${promptId}`, {
      method: "GET",
      abortSignal: options.abortSignal,
      shouldCancel: options.shouldCancel,
      headers: buildProviderHeaders(await getComfyApiKey(workload)),
      workload,
    });

    if (!history.ok) {
      throw new AppError(
        `ComfyUI history request failed with status ${history.status}.`,
        history.status || 502,
        history.text || null
      );
    }

    const historyEntry =
      history.json?.[promptId] ||
      history.json?.prompt ||
      history.json;
    const executionError = extractExecutionError(historyEntry);
    if (executionError) {
      throw new AppError(executionError.message, 502, executionError.details);
    }
    const mediaInfo = extractOutputMedia(historyEntry);
    if (mediaInfo) {
      return {
        promptId,
        history: history.json,
        mediaInfo,
      };
    }

    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, appConfig.comfyPollIntervalMs);
      if (!options.abortSignal) {
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        options.abortSignal.removeEventListener("abort", onAbort);
        reject(createAbortError("Job canceled by user."));
      };
      options.abortSignal.addEventListener("abort", onAbort, { once: true });
    });
  }

  throw new AppError("ComfyUI prompt timed out while waiting for media output.", 504);
}

async function waitForPromptTextResult(baseUrl, promptId, options = {}) {
  const workload = resolveComfyWorkload(options.workload);
  const startedAt = Date.now();
  while (Date.now() - startedAt < appConfig.comfyPollTimeoutMs) {
    throwIfCanceled(options);
    const history = await requestJson(`${baseUrl}/history/${promptId}`, {
      method: "GET",
      abortSignal: options.abortSignal,
      shouldCancel: options.shouldCancel,
      headers: buildProviderHeaders(await getComfyApiKey(workload)),
      workload,
    });

    if (!history.ok) {
      throw new AppError(
        `ComfyUI history request failed with status ${history.status}.`,
        history.status || 502,
        history.text || null
      );
    }

    const historyEntry =
      history.json?.[promptId] ||
      history.json?.prompt ||
      history.json;
    const executionError = extractExecutionError(historyEntry);
    if (executionError) {
      throw new AppError(executionError.message, 502, executionError.details);
    }

    const outputText = extractOutputText(historyEntry);
    if (outputText) {
      return {
        promptId,
        history: history.json,
        outputText,
      };
    }

    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, appConfig.comfyPollIntervalMs);
      if (!options.abortSignal) {
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        options.abortSignal.removeEventListener("abort", onAbort);
        reject(createAbortError("Job canceled by user."));
      };
      options.abortSignal.addEventListener("abort", onAbort, { once: true });
    });
  }

  throw new AppError("ComfyUI prompt timed out while waiting for text output.", 504);
}

async function saveImageResult({
  prompt,
  finalPrompt,
  baseUrl,
  outputDir,
  labelPrefix,
  promptResponse,
  imageInfo,
  extraResponse = {},
  abortSignal,
  shouldCancel,
  workload = "image",
}) {
  await ensureDir(outputDir);
  const imageUrl = buildImageUrl(baseUrl, imageInfo);
  const imageResponse = await requestBuffer(imageUrl, {
    method: "GET",
    headers: buildProviderHeaders(await getComfyApiKey(workload)),
    abortSignal,
    shouldCancel,
  });

  if (imageResponse.statusCode < 200 || imageResponse.statusCode >= 300) {
    throw new AppError(
      `ComfyUI image download failed with status ${imageResponse.statusCode}.`,
      imageResponse.statusCode || 502
    );
  }

  const outputFile = path.join(outputDir, `${labelPrefix}_result.png`);
  const thumbnailOutputFile = path.join(outputDir, `${labelPrefix}_thumb.jpg`);
  const responseFile = path.join(outputDir, `${labelPrefix}_response.json`);
  const responsePayload = {
    provider: "comfyui",
    url: imageUrl,
    prompt,
    finalPrompt,
    promptId: promptResponse.promptId,
    image: imageInfo,
    history: promptResponse.history,
    ...extraResponse,
  };

  await Promise.all([
    fs.writeFile(outputFile, imageResponse.buffer),
    fs.writeFile(responseFile, JSON.stringify(responsePayload, null, 2), "utf8"),
  ]);
  await generateImageThumbnail(outputFile, thumbnailOutputFile, {
    width: 640,
    height: 640,
  });

  return {
    prompt,
    finalPrompt,
    imageUrl,
    outputFile,
    thumbnailOutputFile,
    responseFile,
  };
}

async function saveMediaResult({
  prompt,
  finalPrompt,
  baseUrl,
  outputDir,
  labelPrefix,
  promptResponse,
  mediaInfo,
  extraResponse = {},
  abortSignal,
  shouldCancel,
  workload = "image",
}) {
  await ensureDir(outputDir);
  const mediaUrl = buildImageUrl(baseUrl, mediaInfo);
  const mediaResponse = await requestBuffer(mediaUrl, {
    method: "GET",
    headers: buildProviderHeaders(await getComfyApiKey(workload)),
    abortSignal,
    shouldCancel,
  });

  if (mediaResponse.statusCode < 200 || mediaResponse.statusCode >= 300) {
    throw new AppError(
      `ComfyUI media download failed with status ${mediaResponse.statusCode}.`,
      mediaResponse.statusCode || 502
    );
  }

  const extension = path.extname(String(mediaInfo.filename || "").trim()).toLowerCase() || ".bin";
  const outputFile = path.join(outputDir, `${labelPrefix}_result${extension}`);
  const responseFile = path.join(outputDir, `${labelPrefix}_response.json`);
  const responsePayload = {
    provider: "comfyui",
    url: mediaUrl,
    prompt,
    finalPrompt,
    promptId: promptResponse.promptId,
    media: mediaInfo,
    history: promptResponse.history,
    ...extraResponse,
  };

  await Promise.all([
    fs.writeFile(outputFile, mediaResponse.buffer),
    fs.writeFile(responseFile, JSON.stringify(responsePayload, null, 2), "utf8"),
  ]);

  return {
    prompt,
    finalPrompt,
    mediaUrl,
    outputFile,
    responseFile,
  };
}

async function runWorkflow(workflow, options = {}) {
  const workload = resolveComfyWorkload(options.workload);
  const baseUrl = await getComfyBaseUrl(workload);
  const clientId = randomUUID();
  const queueResponse = await postJson(`${baseUrl}/prompt`, {
    prompt: workflow,
    client_id: clientId,
  }, { ...options, workload });
  const promptId =
    queueResponse.prompt_id ||
    queueResponse.promptId ||
    queueResponse.node_errors?.prompt_id;

  if (!promptId) {
    throw new AppError("ComfyUI did not return a prompt id.", 502, queueResponse);
  }

  const promptResponse = await waitForPromptResult(baseUrl, promptId, {
    ...options,
    workload,
  });
  return {
    baseUrl,
    promptId,
    ...promptResponse,
  };
}

async function runWorkflowForMedia(workflow, options = {}) {
  const workload = resolveComfyWorkload(options.workload);
  const baseUrl = await getComfyBaseUrl(workload);
  const clientId = randomUUID();
  const queueResponse = await postJson(`${baseUrl}/prompt`, {
    prompt: workflow,
    client_id: clientId,
  }, { ...options, workload });
  const promptId =
    queueResponse.prompt_id ||
    queueResponse.promptId ||
    queueResponse.node_errors?.prompt_id;

  if (!promptId) {
    throw new AppError("ComfyUI did not return a prompt id.", 502, queueResponse);
  }

  const promptResponse = await waitForPromptMediaResult(baseUrl, promptId, {
    ...options,
    workload,
  });
  return {
    baseUrl,
    promptId,
    ...promptResponse,
  };
}

async function runWorkflowForText(workflow, options = {}) {
  const workload = resolveComfyWorkload(options.workload);
  const baseUrl = await getComfyBaseUrl(workload);
  const clientId = randomUUID();
  const queueResponse = await postJson(`${baseUrl}/prompt`, {
    prompt: workflow,
    client_id: clientId,
  }, { ...options, workload });
  const promptId =
    queueResponse.prompt_id ||
    queueResponse.promptId ||
    queueResponse.node_errors?.prompt_id;

  if (!promptId) {
    throw new AppError("ComfyUI did not return a prompt id.", 502, queueResponse);
  }

  const promptResponse = await waitForPromptTextResult(baseUrl, promptId, {
    ...options,
    workload,
  });
  return {
    baseUrl,
    promptId,
    ...promptResponse,
  };
}

function normalizePromptIterationOutput(value) {
  let text = String(value || "").trim();
  if (!text) {
    return "";
  }
  text = text.replace(/^```[\w-]*\n?/i, "").replace(/\n?```$/i, "").trim();
  text = text.replace(/^prompt\s*:\s*/i, "").trim();
  return text;
}

function buildPromptIterationInstruction(prompt, iterationCount = 1, iterationProfile = "") {
  const rounds = Math.max(1, Math.floor(Number(iterationCount) || 1));
  const profile = String(iterationProfile || "").trim().toLowerCase();

  if (profile === "i2v_motion") {
    return [
      "You are an expert image-to-video motion prompt optimizer.",
      "Rewrite the prompt for stronger movement, animation clarity, and temporal continuity.",
      "Prioritize subject motion, camera trajectory, pacing, momentum, and scene evolution over still-image quality tags.",
      "Use precise motion verbs and concrete shot direction (for example dolly, pan, orbit, push-in, pull-back, drift, acceleration, slow-down).",
      "Keep identity, setting, and intent intact while making the action readable and dynamic.",
      "Avoid static-only wording and avoid long quality-style adjective lists unless they support motion.",
      "Use one single final prompt string only.",
      "Do not include explanation, markdown, JSON, labels, or safety disclaimers.",
      `This is refinement round ${rounds}.`,
      "",
      "USER PROMPT:",
      String(prompt || "").trim(),
    ].join("\n");
  }

  if (profile === "i2v_transition") {
    return [
      "You are an expert transition prompt optimizer for multi-shot image-to-video sequencing.",
      "Rewrite the prompt to produce a clear motion bridge between two keyframes/scenes.",
      "Prioritize direction of movement, transformation path, camera continuity, and timing beats from start state toward end state.",
      "Keep the original intent and content, but make the transition physically and temporally coherent.",
      "Use one single final prompt string only.",
      "Do not include explanation, markdown, JSON, labels, or safety disclaimers.",
      `This is refinement round ${rounds}.`,
      "",
      "USER PROMPT:",
      String(prompt || "").trim(),
    ].join("\n");
  }

  return [
    "You are an expert text-to-image prompt optimizer for diffusion-style generators.",
    "Rewrite the prompt for maximum creativity, visual richness, and strong composition.",
    "Keep the core user intent, subject, and scene meaning intact.",
    "Amplify detail for style, camera, lighting, atmosphere, materials, color, and cinematic depth.",
    "Use one single final prompt string only.",
    "Do not include explanation, markdown, JSON, labels, or safety disclaimers.",
    `This is refinement round ${rounds}.`,
    "",
    "USER PROMPT:",
    String(prompt || "").trim(),
  ].join("\n");
}

function buildPromptIterationWorkflow({
  instructionPrompt,
  checkpoint = "",
  textNodeName,
  maxLength,
  clipLoaderMode = "checkpoint",
  ggufTextEncoder = "",
  ggufTextProjection = "",
  ggufClipType = "ltxv",
}) {
  const randomSeed = Math.floor(Math.random() * Number.MAX_SAFE_INTEGER);

  const workflow =
    clipLoaderMode === "dual_gguf"
      ? {
          "1": {
            class_type: "DualCLIPLoaderGGUF",
            inputs: {
              clip_name1: String(ggufTextEncoder || "").trim(),
              clip_name2: String(ggufTextProjection || "").trim(),
              type: String(ggufClipType || "ltxv").trim() || "ltxv",
            },
          },
          "2": {
            class_type: textNodeName,
            inputs: {
              clip: ["1", 0],
              prompt: instructionPrompt,
              max_length: Math.max(64, Math.min(1536, Math.floor(Number(maxLength) || 512))),
              sampling_mode: "on",
              "sampling_mode.temperature": 1.12,
              "sampling_mode.top_k": 96,
              "sampling_mode.top_p": 0.97,
              "sampling_mode.min_p": 0.03,
              "sampling_mode.repetition_penalty": 1.01,
              "sampling_mode.seed": randomSeed,
            },
          },
          "3": {
            class_type: "PreviewAny",
            inputs: {
              source: ["2", 0],
            },
          },
        }
      : {
          "1": {
            inputs: { ckpt_name: checkpoint },
            class_type: "CheckpointLoaderSimple",
          },
          "2": {
            class_type: textNodeName,
            inputs: {
              clip: ["1", 1],
              prompt: instructionPrompt,
              max_length: Math.max(64, Math.min(1536, Math.floor(Number(maxLength) || 512))),
              sampling_mode: "on",
              "sampling_mode.temperature": 1.12,
              "sampling_mode.top_k": 96,
              "sampling_mode.top_p": 0.97,
              "sampling_mode.min_p": 0.03,
              "sampling_mode.repetition_penalty": 1.01,
              "sampling_mode.seed": randomSeed,
            },
          },
          "3": {
            class_type: "PreviewAny",
            inputs: {
              source: ["2", 0],
            },
          },
        };

  return workflow;
}

function resolvePromptIterationClipLoader(objectInfo, model = "") {
  if (objectInfo?.DualCLIPLoaderGGUF) {
    const profile = getI2VModelProfileById("ltx-gguf-dev") || getI2VModelProfileById();
    const textEncoder = String(profile?.ggufTextEncoder || "").trim();
    const textProjection = String(profile?.textProjection || "").trim();
    if (textEncoder && textProjection) {
      return {
        mode: "dual_gguf",
        ggufTextEncoder: textEncoder,
        ggufTextProjection: textProjection,
        ggufClipType: "ltxv",
        checkpoint: "",
      };
    }
  }

  return {
    mode: "checkpoint",
    checkpoint: requireCheckpoint(model),
    ggufTextEncoder: "",
    ggufTextProjection: "",
    ggufClipType: "ltxv",
  };
}

function getPromptIterationCheckpointLabel(clipLoaderConfig = {}) {
  if (String(clipLoaderConfig?.mode || "").trim() === "dual_gguf") {
    return "ltx-gguf-text-encoder";
  }
  return String(clipLoaderConfig?.checkpoint || "").trim();
}

function aspectRatioToVideoSize(aspectRatio) {
  const table = {
    "1:1": [1024, 1024],
    "16:9": [1024, 576],
    "9:16": [576, 1024],
    "4:3": [1024, 768],
    "3:4": [768, 1024],
    "3:2": [1152, 768],
    "2:3": [768, 1152],
    "2:1": [1152, 576],
    "1:2": [576, 1152],
    "19.5:9": [1248, 576],
    "9:19.5": [576, 1248],
    "20:9": [1280, 576],
    "9:20": [576, 1280],
  };
  return table[aspectRatio] || table["16:9"];
}

function buildImageToVideoWorkflowGguf({
  prompt,
  motionMode = "auto",
  uploadedImage,
  aspectRatio,
  renderWidth = null,
  renderHeight = null,
  filenamePrefix,
  durationSeconds = 1,
  fps = 8,
  frameCount = null,
  audioMode = "none",
  loras = [],
  loraName = "",
  loraStrength = null,
  modelProfile = null,
}) {
  const [defaultWidth, defaultHeight] = aspectRatioToVideoSize(aspectRatio);
  const width = Math.max(64, Math.floor(Number(renderWidth) || 0) || defaultWidth);
  const height = Math.max(64, Math.floor(Number(renderHeight) || 0) || defaultHeight);
  const latentWidth = Math.floor(width / 2);
  const latentHeight = Math.floor(height / 2);
  const resolvedFrameCount = Math.max(
    9,
    Math.floor(Number(frameCount) || 0) || Math.floor(durationSeconds * fps) + 1
  );
  const normalizedAudioMode = normalizeI2VAudioMode(audioMode);
  const profile = modelProfile || getI2VModelProfileById("ltx-gguf-dev");
  const negativePrompt = getI2VNegativePrompt();
  const conditioningStrength = resolveI2VConditioningStrength(profile, motionMode);
  const optionalLoras = resolveOptionalLoraConfigs({
    loras,
    loraName,
    loraStrength,
    loraModelStrength: loraStrength,
    loraClipStrength: 0,
  });

  const workflow = {
    "1": {
      class_type: "LoadImage",
      inputs: {
        image: uploadedImage.name,
        upload: "image",
      },
    },
    "2": {
      class_type: "ResizeImageMaskNode",
      inputs: {
        input: ["1", 0],
        resize_type: "scale dimensions",
        "resize_type.width": width,
        "resize_type.height": height,
        "resize_type.crop": "center",
        scale_method: "lanczos",
      },
    },
    "3": {
      class_type: "LTXVPreprocess",
      inputs: {
        image: ["2", 0],
        img_compression: 18,
      },
    },
    "4": {
      class_type: "DualCLIPLoaderGGUF",
      inputs: {
        clip_name1: String(profile?.ggufTextEncoder || "gemma-3-12b-it-qat-UD-Q4_K_XL.gguf"),
        clip_name2: String(
          profile?.textProjection || "ltx-2.3-22b-dev_embeddings_connectors.safetensors"
        ),
        type: "ltxv",
      },
    },
    "5": {
      class_type: "CLIPTextEncode",
      inputs: {
        text: prompt,
        clip: ["4", 0],
      },
    },
    "6": {
      class_type: "CLIPTextEncode",
      inputs: {
        text: negativePrompt,
        clip: ["4", 0],
      },
    },
    "7": {
      class_type: "LTXVConditioning",
      inputs: {
        positive: ["5", 0],
        negative: ["6", 0],
        frame_rate: Number(fps),
      },
    },
    "8": {
      class_type: "EmptyLTXVLatentVideo",
      inputs: {
        width: latentWidth,
        height: latentHeight,
        length: resolvedFrameCount,
        batch_size: 1,
      },
    },
    "9": {
      class_type: "VAELoaderKJ",
      inputs: {
        vae_name: String(profile?.videoVae || "ltx-2.3-22b-dev_video_vae.safetensors"),
        device: "main_device",
        weight_dtype: "bf16",
      },
    },
    "10": {
      class_type: "LTXVImgToVideoInplace",
      inputs: {
        vae: ["9", 0],
        image: ["3", 0],
        latent: ["8", 0],
        strength: conditioningStrength,
        bypass: false,
      },
    },
    "11": {
      class_type: "VAELoaderKJ",
      inputs: {
        vae_name: String(profile?.audioVae || "ltx-2.3-22b-dev_audio_vae.safetensors"),
        device: "main_device",
        weight_dtype: "bf16",
      },
    },
    "12": {
      class_type: "LTXVEmptyLatentAudio",
      inputs: {
        frames_number: resolvedFrameCount,
        frame_rate: Number(fps),
        batch_size: 1,
        audio_vae: ["11", 0],
      },
    },
    "13": {
      class_type: "LTXVConcatAVLatent",
      inputs: {
        video_latent: ["10", 0],
        audio_latent: ["12", 0],
      },
    },
    "14": {
      class_type: "UnetLoaderGGUF",
      inputs: {
        unet_name: String(profile?.ggufUnet || "ltx-2.3-22b-dev-Q4_K_M.gguf"),
      },
    },
    "15": {
      class_type: "LoraLoaderModelOnly",
      inputs: {
        model: ["14", 0],
        lora_name: String(
          profile?.distilledLora || "ltx-2.3-22b-distilled-lora-384-1.1.safetensors"
        ),
        strength_model: Number(profile?.distilledLoraStrength) || 0.5,
      },
    },
    "16": {
      class_type: "RandomNoise",
      inputs: {
        noise_seed: Math.floor(Math.random() * Number.MAX_SAFE_INTEGER),
      },
    },
    "17": {
      class_type: "KSamplerSelect",
      inputs: {
        sampler_name: "euler_ancestral_cfg_pp",
      },
    },
    "18": {
      class_type: "ManualSigmas",
      inputs: {
        sigmas: "1.0, 0.99375, 0.9875, 0.98125, 0.975, 0.909375, 0.725, 0.421875, 0.0",
      },
    },
    "19": {
      class_type: "CFGGuider",
      inputs: {
        model: ["15", 0],
        positive: ["7", 0],
        negative: ["7", 1],
        cfg: 1.0,
      },
    },
    "20": {
      class_type: "SamplerCustomAdvanced",
      inputs: {
        noise: ["16", 0],
        guider: ["19", 0],
        sampler: ["17", 0],
        sigmas: ["18", 0],
        latent_image: ["13", 0],
      },
    },
    "21": {
      class_type: "LTXVSeparateAVLatent",
      inputs: {
        av_latent: ["20", 0],
      },
    },
    "22": {
      class_type: "VAEDecodeTiled",
      inputs: {
        samples: ["21", 0],
        vae: ["9", 0],
        tile_size: 768,
        overlap: 64,
        temporal_size: 64,
        temporal_overlap: 8,
      },
    },
    "23": {
      class_type: "CreateVideo",
      inputs: {
        images: ["22", 0],
        fps: Number(fps),
        ...(normalizedAudioMode === "native_audio"
          ? {
              audio: ["25", 0],
            }
          : {}),
      },
    },
    "24": {
      class_type: "SaveVideo",
      inputs: {
        video: ["23", 0],
        filename_prefix: `video/${filenamePrefix}`,
        format: "mp4",
        codec: "h264",
      },
    },
    ...(normalizedAudioMode === "native_audio"
      ? {
          "25": {
            class_type: "LTXVAudioVAEDecode",
            inputs: {
              samples: ["21", 1],
              audio_vae: ["11", 0],
            },
          },
        }
      : {}),
  };
  const samplerModelRef = optionalLoras.length
    ? appendModelOnlyLoraNodes(workflow, ["15", 0], optionalLoras, 90)
    : ["15", 0];
  workflow["19"].inputs.model = samplerModelRef;
  return workflow;
}

function buildImageToVideoWorkflowCheckpointFp8({
  prompt,
  motionMode = "auto",
  uploadedImage,
  aspectRatio,
  renderWidth = null,
  renderHeight = null,
  filenamePrefix,
  durationSeconds = 1,
  fps = 8,
  frameCount = null,
  audioMode = "none",
  generationProfileId = "standard",
  loras = [],
  loraName = "",
  loraStrength = null,
  fp8ModelSource = "",
  fp8Sigmas = "",
  fp8DistilledLora = "",
  fp8DistilledLoraStrength = null,
  modelProfile = null,
}) {
  const profile = modelProfile || getI2VModelProfileById("ltx-custom-fp8");
  const workflowVariant = String(profile?.workflowVariant || "").trim();
  if (workflowVariant === "ltx_fp8_enhanced_i2v") {
    return buildImageToVideoWorkflowCheckpointFp8Enhanced({
      prompt,
      motionMode,
      uploadedImage,
      aspectRatio,
      renderWidth,
      renderHeight,
      filenamePrefix,
      durationSeconds,
      fps,
      frameCount,
      audioMode,
      generationProfileId,
      loras,
      loraName,
      loraStrength,
      fp8ModelSource,
      fp8Sigmas,
      fp8DistilledLora,
      fp8DistilledLoraStrength,
      modelProfile: profile,
    });
  }
  const [defaultWidth, defaultHeight] = aspectRatioToVideoSize(aspectRatio);
  const width = Math.max(64, Math.floor(Number(renderWidth) || 0) || defaultWidth);
  const height = Math.max(64, Math.floor(Number(renderHeight) || 0) || defaultHeight);
  const latentWidth = width;
  const latentHeight = height;
  const resolvedFrameCount = Math.max(
    9,
    Math.floor(Number(frameCount) || 0) || Math.floor(durationSeconds * fps) + 1
  );
  const normalizedAudioMode = normalizeI2VAudioMode(audioMode);
  const negativePrompt = getI2VNegativePrompt();
  const conditioningStrength = resolveI2VConditioningStrength(profile, motionMode);
  const optionalLoras = resolveOptionalLoraConfigs({
    loras,
    loraName,
    loraStrength,
    loraModelStrength: loraStrength,
    loraClipStrength: 0,
  });

  const workflow = {
    "1": {
      class_type: "LoadImage",
      inputs: {
        image: uploadedImage.name,
        upload: "image",
      },
    },
    "2": {
      class_type: "ResizeImageMaskNode",
      inputs: {
        input: ["1", 0],
        resize_type: "scale dimensions",
        "resize_type.width": width,
        "resize_type.height": height,
        "resize_type.crop": "center",
        scale_method: "lanczos",
      },
    },
    "3": {
      class_type: "LTXVPreprocess",
      inputs: {
        image: ["2", 0],
        img_compression: 18,
      },
    },
    "4": {
      class_type: "QuantizedModelLoader",
      inputs: {
        ckpt_name: String(profile?.checkpoint || "10Eros_v1-fp8mixed_learned.safetensors"),
        quant_format: String(profile?.quantFormat || "auto"),
        kernel_backend: String(profile?.kernelBackend || "pytorch"),
        disable_dynamic: Boolean(profile?.disableDynamic ?? true),
        low_memory: Boolean(profile?.lowMemory ?? true),
      },
    },
    "5": {
      class_type: "LTXAVTextEncoderLoader",
      inputs: {
        text_encoder: String(profile?.textEncoder || "gemma_3_12B_it.safetensors"),
        ckpt_name: String(profile?.checkpoint || "10Eros_v1-fp8mixed_learned.safetensors"),
        device: "default",
      },
    },
    "6": {
      class_type: "CLIPTextEncode",
      inputs: {
        text: prompt,
        clip: ["5", 0],
      },
    },
    "7": {
      class_type: "CLIPTextEncode",
      inputs: {
        text: negativePrompt,
        clip: ["5", 0],
      },
    },
    "8": {
      class_type: "LTXVConditioning",
      inputs: {
        positive: ["6", 0],
        negative: ["7", 0],
        frame_rate: Number(fps),
      },
    },
    "9": {
      class_type: "EmptyLTXVLatentVideo",
      inputs: {
        width: latentWidth,
        height: latentHeight,
        length: resolvedFrameCount,
        batch_size: 1,
      },
    },
    "10": {
      class_type: "LTXVImgToVideoInplace",
      inputs: {
        vae: ["4", 2],
        image: ["3", 0],
        latent: ["9", 0],
        strength: conditioningStrength,
        bypass: false,
      },
    },
    "11": {
      class_type: "LTXVAudioVAELoader",
      inputs: {
        ckpt_name: String(profile?.checkpoint || "10Eros_v1-fp8mixed_learned.safetensors"),
      },
    },
    "12": {
      class_type: "LTXVEmptyLatentAudio",
      inputs: {
        frames_number: resolvedFrameCount,
        frame_rate: Number(fps),
        batch_size: 1,
        audio_vae: ["11", 0],
      },
    },
    "13": {
      class_type: "LTXVConcatAVLatent",
      inputs: {
        video_latent: ["10", 0],
        audio_latent: ["12", 0],
      },
    },
    "15": {
      class_type: "RandomNoise",
      inputs: {
        noise_seed: Math.floor(Math.random() * Number.MAX_SAFE_INTEGER),
      },
    },
    "16": {
      class_type: "KSamplerSelect",
      inputs: {
        sampler_name: "euler_ancestral_cfg_pp",
      },
    },
    "17": {
      class_type: "ManualSigmas",
      inputs: {
        sigmas: "1.0, 0.99375, 0.9875, 0.98125, 0.975, 0.909375, 0.725, 0.421875, 0.0",
      },
    },
    "18": {
      class_type: "CFGGuider",
      inputs: {
        model: ["4", 0],
        positive: ["8", 0],
        negative: ["8", 1],
        cfg: 1.0,
      },
    },
    "19": {
      class_type: "SamplerCustomAdvanced",
      inputs: {
        noise: ["15", 0],
        guider: ["18", 0],
        sampler: ["16", 0],
        sigmas: ["17", 0],
        latent_image: ["13", 0],
      },
    },
    "20": {
      class_type: "LTXVSeparateAVLatent",
      inputs: {
        av_latent: ["19", 0],
      },
    },
    "21": {
      class_type: "VAEDecodeTiled",
      inputs: {
        samples: ["20", 0],
        vae: ["4", 2],
        tile_size: 768,
        overlap: 64,
        temporal_size: 64,
        temporal_overlap: 8,
      },
    },
    "22": {
      class_type: "CreateVideo",
      inputs: {
        images: ["21", 0],
        fps: Number(fps),
        ...(normalizedAudioMode === "native_audio"
          ? {
              audio: ["25", 0],
            }
          : {}),
      },
    },
    "23": {
      class_type: "SaveVideo",
      inputs: {
        video: ["22", 0],
        filename_prefix: `video/${filenamePrefix}`,
        format: "mp4",
        codec: "h264",
      },
    },
    ...(normalizedAudioMode === "native_audio"
      ? {
          "25": {
            class_type: "LTXVAudioVAEDecode",
            inputs: {
              samples: ["20", 1],
              audio_vae: ["11", 0],
            },
          },
        }
      : {}),
  };
  const samplerModelRef = optionalLoras.length
    ? appendLtxAdvancedLoraNodes(workflow, ["4", 0], optionalLoras, 90)
    : ["4", 0];
  workflow["18"].inputs.model = samplerModelRef;
  return workflow;
}

function buildImageToVideoWorkflowCheckpointFp8Enhanced({
  prompt,
  motionMode = "auto",
  uploadedImage,
  aspectRatio,
  renderWidth = null,
  renderHeight = null,
  filenamePrefix,
  durationSeconds = 1,
  fps = 8,
  frameCount = null,
  audioMode = "none",
  generationProfileId = "standard",
  loras = [],
  loraName = "",
  loraStrength = null,
  fp8ModelSource = "",
  fp8Sigmas = "",
  fp8DistilledLora = "",
  fp8DistilledLoraStrength = null,
  seed = null,
  modelProfile = null,
}) {
  const profile = modelProfile || getI2VModelProfileById("ltx-custom-fp8");
  const [defaultWidth, defaultHeight] = aspectRatioToVideoSize(aspectRatio);
  const width = Math.max(64, Math.floor(Number(renderWidth) || 0) || defaultWidth);
  const height = Math.max(64, Math.floor(Number(renderHeight) || 0) || defaultHeight);
  const resolvedFrameCount = Math.max(
    9,
    Math.floor(Number(frameCount) || 0) || Math.floor(durationSeconds * fps) + 1
  );
  const normalizedAudioMode = normalizeI2VAudioMode(audioMode);
  const negativePrompt = getI2VNegativePrompt();
  const conditioningStrength = resolveI2VConditioningStrength(profile, motionMode);
  const optionalLoras = resolveOptionalLoraConfigs({
    loras,
    loraName,
    loraStrength,
    loraModelStrength: loraStrength,
    loraClipStrength: 0,
  });
  const normalizedGenerationProfileId = String(generationProfileId || "standard")
    .trim()
    .toLowerCase();
  const supportsHighFps = doesI2VProfileSupportGenerationProfile(profile, "high_fps");
  const enableRifeInterpolation = profile?.enableRifeInterpolation === true;
  const shouldUseRife =
    enableRifeInterpolation &&
    supportsHighFps &&
    normalizedGenerationProfileId === "high_fps" &&
    Number(profile?.highFpsInterpolationTargetFps) > Number(fps);
  const finalFps = shouldUseRife
    ? Number(profile?.highFpsInterpolationTargetFps) || 30
    : Number(fps) || 8;
  const finalImagesRef = shouldUseRife ? ["32", 0] : ["31", 0];
  const normalizedModelSource = String(
    fp8ModelSource || profile?.fp8ModelSource || "unet"
  )
    .trim()
    .toLowerCase();
  const useDiffusionModelLoaderKJ = normalizedModelSource === "diffusion_model_kj";
  const normalizedSigmas =
    String(fp8Sigmas || "").trim() ||
    "1.0, 0.99375, 0.9875, 0.98125, 0.975, 0.909375, 0.725, 0.421875, 0.0";
  const normalizedDistilledLora = String(
    fp8DistilledLora || profile?.distilledLora || "ltx-2.3-22b-distilled-lora-dynamic_fro09_avg_rank_105_bf16.safetensors"
  ).trim();
  const normalizedDistilledLoraStrength = Number.isFinite(Number(fp8DistilledLoraStrength))
    ? Number(fp8DistilledLoraStrength)
    : Number(profile?.distilledLoraStrength) || 0.6;
  const normalizedSeed =
    Number.isFinite(Number(seed)) && Number(seed) >= 0
      ? Math.floor(Math.min(Number.MAX_SAFE_INTEGER, Number(seed)))
      : Math.floor(Math.random() * Number.MAX_SAFE_INTEGER);
  const workflow = {
    "1": {
      class_type: "LoadImage",
      inputs: {
        image: uploadedImage.name,
        upload: "image",
      },
    },
    "2": {
      class_type: "ResizeImageMaskNode",
      inputs: {
        input: ["1", 0],
        resize_type: "scale dimensions",
        "resize_type.width": width,
        "resize_type.height": height,
        "resize_type.crop": "center",
        scale_method: "lanczos",
      },
    },
    "3": {
      class_type: "LTXVPreprocess",
      inputs: {
        image: ["2", 0],
        img_compression: 18,
      },
    },
    "4": useDiffusionModelLoaderKJ
      ? {
          class_type: "DiffusionModelLoaderKJ",
          inputs: {
            model_name: String(
              profile?.checkpoint || "10Eros_v1-fp8mixed_learned.safetensors"
            ),
            weight_dtype: "default",
            compute_dtype: "default",
            patch_cublaslinear: false,
            sage_attention: "auto",
            enable_fp16_accumulation: false,
          },
        }
      : {
          class_type: "UNETLoader",
          inputs: {
            unet_name: String(
              profile?.unet || "ltx-2.3-22b-distilled_transformer_only_fp8_input_scaled_v3.safetensors"
            ),
            weight_dtype: "default",
          },
        },
    "5": {
      class_type: "LTXVChunkFeedForward",
      inputs: {
        model: ["4", 0],
        chunks: Number(profile?.chunkFeedForwardCount) || 2,
        dim_threshold: Number(profile?.chunkFeedForwardThreshold) || 4096,
      },
    },
    "6": {
      class_type: "LatentUpscaleModelLoader",
      inputs: {
        model_name: String(
          profile?.latentUpscaleModel || "ltx-2.3-spatial-upscaler-x2-1.1.safetensors"
        ),
      },
    },
    "7": {
      class_type: "VAELoader",
      inputs: {
        vae_name: String(profile?.previewVae || "taeltx2_3.safetensors"),
      },
    },
    "8": {
      class_type: "LTX2SamplingPreviewOverride",
      inputs: {
        model: ["5", 0],
        preview_rate: Number(profile?.previewRate) || Number(fps) || 8,
        latent_upscale_model: ["6", 0],
        vae: ["7", 0],
      },
    },
    "9": {
      class_type: "DualCLIPLoader",
      inputs: {
        clip_name1: String(profile?.textEncoder || "gemma_3_12B_it_fp8_e4m3fn.safetensors"),
        clip_name2: String(profile?.textProjection || "ltx-2.3_text_projection_bf16.safetensors"),
        type: "ltxv",
        device: "default",
      },
    },
    "10": {
      class_type: "CLIPTextEncode",
      inputs: {
        text: prompt,
        clip: ["9", 0],
      },
    },
    "11": {
      class_type: "CLIPTextEncode",
      inputs: {
        text: negativePrompt,
        clip: ["9", 0],
      },
    },
    "12": {
      class_type: "LTXVConditioning",
      inputs: {
        positive: ["10", 0],
        negative: ["11", 0],
        frame_rate: Number(fps),
      },
    },
    "13": {
      class_type: "EmptyLTXVLatentVideo",
      inputs: {
        width,
        height,
        length: resolvedFrameCount,
        batch_size: 1,
      },
    },
    "14": {
      class_type: "VAELoader",
      inputs: {
        vae_name: String(profile?.videoVae || "LTX23_video_vae_bf16.safetensors"),
      },
    },
    "15": {
      class_type: "LTXVImgToVideoInplace",
      inputs: {
        vae: ["14", 0],
        image: ["3", 0],
        latent: ["13", 0],
        strength: conditioningStrength,
        bypass: false,
      },
    },
    "16": {
      class_type: "LTXVAudioVAELoader",
      inputs: {
        ckpt_name: String(profile?.checkpoint || "10Eros_v1-fp8mixed_learned.safetensors"),
      },
    },
    "17": {
      class_type: "LTXVEmptyLatentAudio",
      inputs: {
        frames_number: resolvedFrameCount,
        frame_rate: Number(fps),
        batch_size: 1,
        audio_vae: ["16", 0],
      },
    },
    "18": {
      class_type: "LoraLoaderModelOnly",
      inputs: {
        model: ["8", 0],
        lora_name: normalizedDistilledLora,
        strength_model: normalizedDistilledLoraStrength,
      },
    },
    "19": {
      class_type: "LTXVConcatAVLatent",
      inputs: {
        video_latent: ["15", 0],
        audio_latent: ["17", 0],
      },
    },
    "20": {
      class_type: "RandomNoise",
      inputs: {
        noise_seed: normalizedSeed,
      },
    },
    "21": {
      class_type: "KSamplerSelect",
      inputs: {
        sampler_name: "euler_ancestral_cfg_pp",
      },
    },
    "22": {
      class_type: "ManualSigmas",
      inputs: {
        sigmas: normalizedSigmas,
      },
    },
    "23": {
      class_type: "CFGGuider",
      inputs: {
        model: ["18", 0],
        positive: ["12", 0],
        negative: ["12", 1],
        cfg: 1.0,
      },
    },
    "24": {
      class_type: "SamplerCustomAdvanced",
      inputs: {
        noise: ["20", 0],
        guider: ["23", 0],
        sampler: ["21", 0],
        sigmas: ["22", 0],
        latent_image: ["19", 0],
      },
    },
    "25": {
      class_type: "LTXVSeparateAVLatent",
      inputs: {
        av_latent: ["24", 0],
      },
    },
    ...(normalizedAudioMode === "native_audio"
      ? {
          "26": {
            class_type: "LTXVAudioVAEDecode",
            inputs: {
              samples: ["25", 1],
              audio_vae: ["16", 0],
            },
          },
        }
      : {}),
    "31": {
      class_type: "VAEDecodeTiled",
      inputs: {
        samples: ["25", 0],
        vae: ["14", 0],
        tile_size: 768,
        overlap: 64,
        temporal_size: 64,
        temporal_overlap: 8,
      },
    },
    ...(shouldUseRife
      ? {
          "32": {
            class_type: "RIFEInterpolation",
            inputs: {
              images: ["31", 0],
              source_fps: Number(fps),
              target_fps: finalFps,
              scale: 1,
              model_name: String(profile?.rifeModel || "flownet.pkl"),
              batch_size: 6,
              use_fp16: true,
            },
          },
        }
      : {}),
    "33": {
      class_type: "CreateVideo",
      inputs: {
        images: finalImagesRef,
        fps: finalFps,
        ...(normalizedAudioMode === "native_audio"
          ? {
              audio: ["26", 0],
            }
          : {}),
      },
    },
    "34": {
      class_type: "SaveVideo",
      inputs: {
        video: ["33", 0],
        filename_prefix: `video/${filenamePrefix}`,
        format: "mp4",
        codec: "h264",
      },
    },
  };
  const samplerModelRef = optionalLoras.length
    ? appendLtxAdvancedLoraNodes(workflow, ["18", 0], optionalLoras, 90)
    : ["18", 0];
  workflow["23"].inputs.model = samplerModelRef;
  return workflow;
}

function buildImageToVideoWorkflow(options) {
  const modelProfile = getI2VModelProfileById(options?.modelProfileId || "");
  const kind = String(modelProfile?.kind || "gguf_dev").trim();
  if (kind === "checkpoint_fp8") {
    return buildImageToVideoWorkflowCheckpointFp8({
      ...options,
      modelProfile,
    });
  }
  return buildImageToVideoWorkflowGguf({
    ...options,
    modelProfile,
  });
}

function buildFirstLastImageToVideoWorkflow({
  prompt,
  uploadedStartImage,
  uploadedEndImage,
  aspectRatio,
  renderWidth = null,
  renderHeight = null,
  filenamePrefix,
  durationSeconds = 1,
  fps = 8,
  frameCount = null,
  audioMode = "none",
  modelProfile = null,
  loras = [],
  loraName = "",
}) {
  const [defaultWidth, defaultHeight] = aspectRatioToVideoSize(aspectRatio);
  const width = Math.max(64, Math.floor(Number(renderWidth) || 0) || defaultWidth);
  const height = Math.max(64, Math.floor(Number(renderHeight) || 0) || defaultHeight);
  const latentWidth = Math.floor(width / 2);
  const latentHeight = Math.floor(height / 2);
  const resolvedFrameCount = Math.max(
    9,
    Math.floor(Number(frameCount) || 0) || Math.floor(durationSeconds * fps) + 1
  );
  const snappedFrameCount =
    resolvedFrameCount % 4 === 1
      ? resolvedFrameCount
      : resolvedFrameCount + ((1 - (resolvedFrameCount % 4) + 4) % 4);
  const normalizedAudioMode = normalizeI2VAudioMode(audioMode);
  const profile = modelProfile || getI2VModelProfileById("ltx-gguf-dev");
  const negativePrompt = getI2VNegativePrompt();
  const optionalLoras = resolveOptionalLoraConfigs({
    loras,
    loraName,
    loraStrength: null,
    loraModelStrength: null,
    loraClipStrength: 0,
  });

  const workflow = {
    "1": {
      class_type: "LoadImage",
      inputs: {
        image: uploadedStartImage.name,
        upload: "image",
      },
    },
    "2": {
      class_type: "LoadImage",
      inputs: {
        image: uploadedEndImage.name,
        upload: "image",
      },
    },
    "3": {
      class_type: "ResizeImageMaskNode",
      inputs: {
        input: ["1", 0],
        resize_type: "scale dimensions",
        "resize_type.width": width,
        "resize_type.height": height,
        "resize_type.crop": "center",
        scale_method: "lanczos",
      },
    },
    "4": {
      class_type: "ResizeImageMaskNode",
      inputs: {
        input: ["2", 0],
        resize_type: "scale dimensions",
        "resize_type.width": width,
        "resize_type.height": height,
        "resize_type.crop": "center",
        scale_method: "lanczos",
      },
    },
    "5": {
      class_type: "LTXVPreprocess",
      inputs: {
        image: ["3", 0],
        img_compression: 18,
      },
    },
    "6": {
      class_type: "LTXVPreprocess",
      inputs: {
        image: ["4", 0],
        img_compression: 18,
      },
    },
    "7": {
      class_type: "DualCLIPLoaderGGUF",
      inputs: {
        clip_name1: String(profile?.ggufTextEncoder || "gemma-3-12b-it-qat-UD-Q4_K_XL.gguf"),
        clip_name2: String(
          profile?.textProjection || "ltx-2.3-22b-dev_embeddings_connectors.safetensors"
        ),
        type: "ltxv",
      },
    },
    "8": {
      class_type: "CLIPTextEncode",
      inputs: {
        text: prompt,
        clip: ["7", 0],
      },
    },
    "9": {
      class_type: "CLIPTextEncode",
      inputs: {
        text: negativePrompt,
        clip: ["7", 0],
      },
    },
    "10": {
      class_type: "LTXVConditioning",
      inputs: {
        positive: ["8", 0],
        negative: ["9", 0],
        frame_rate: Number(fps),
      },
    },
    "11": {
      class_type: "EmptyLTXVLatentVideo",
      inputs: {
        width: latentWidth,
        height: latentHeight,
        length: snappedFrameCount,
        batch_size: 1,
      },
    },
    "12": {
      class_type: "VAELoaderKJ",
      inputs: {
        vae_name: String(profile?.videoVae || "ltx-2.3-22b-dev_video_vae.safetensors"),
        device: "main_device",
        weight_dtype: "bf16",
      },
    },
    "13": {
      class_type: "LTXVAddGuideMulti",
      inputs: {
        positive: ["10", 0],
        negative: ["10", 1],
        vae: ["12", 0],
        latent: ["11", 0],
        num_guides: "2",
        "num_guides.image_1": ["5", 0],
        "num_guides.frame_idx_1": 0,
        "num_guides.strength_1": 1.0,
        "num_guides.image_2": ["6", 0],
        "num_guides.frame_idx_2": -1,
        "num_guides.strength_2": 1.0,
      },
    },
    "14": {
      class_type: "UnetLoaderGGUF",
      inputs: {
        unet_name: String(profile?.ggufUnet || "ltx-2.3-22b-dev-Q4_K_M.gguf"),
      },
    },
    "15": {
      class_type: "LoraLoaderModelOnly",
      inputs: {
        model: ["14", 0],
        lora_name: String(
          profile?.distilledLora || "ltx-2.3-22b-distilled-lora-384-1.1.safetensors"
        ),
        strength_model: Number(profile?.distilledLoraStrength) || 0.5,
      },
    },
    "16": {
      class_type: "RandomNoise",
      inputs: {
        noise_seed: Math.floor(Math.random() * Number.MAX_SAFE_INTEGER),
      },
    },
    "17": {
      class_type: "KSamplerSelect",
      inputs: {
        sampler_name: "euler_ancestral_cfg_pp",
      },
    },
    "18": {
      class_type: "ManualSigmas",
      inputs: {
        sigmas: "1.0, 0.99375, 0.9875, 0.98125, 0.975, 0.909375, 0.725, 0.421875, 0.0",
      },
    },
    "19": {
      class_type: "CFGGuider",
      inputs: {
        model: ["15", 0],
        positive: ["13", 0],
        negative: ["13", 1],
        cfg: 1.0,
      },
    },
    "20": {
      class_type: "SamplerCustomAdvanced",
      inputs: {
        noise: ["16", 0],
        guider: ["19", 0],
        sampler: ["17", 0],
        sigmas: ["18", 0],
        latent_image: ["26", 0],
      },
    },
    "24": {
      class_type: "VAELoaderKJ",
      inputs: {
        vae_name: String(profile?.audioVae || "ltx-2.3-22b-dev_audio_vae.safetensors"),
        device: "main_device",
        weight_dtype: "bf16",
      },
    },
    "25": {
      class_type: "LTXVEmptyLatentAudio",
      inputs: {
        frames_number: snappedFrameCount,
        frame_rate: Number(fps),
        batch_size: 1,
        audio_vae: ["24", 0],
      },
    },
    "26": {
      class_type: "LTXVConcatAVLatent",
      inputs: {
        video_latent: ["13", 2],
        audio_latent: ["25", 0],
      },
    },
    "27": {
      class_type: "LTXVSeparateAVLatent",
      inputs: {
        av_latent: ["20", 0],
      },
    },
    "21": {
      class_type: "VAEDecodeTiled",
      inputs: {
        samples: ["27", 0],
        vae: ["12", 0],
        tile_size: 768,
        overlap: 64,
        temporal_size: 64,
        temporal_overlap: 8,
      },
    },
    "22": {
      class_type: "CreateVideo",
      inputs: {
        images: ["21", 0],
        fps: Number(fps),
        ...(normalizedAudioMode === "native_audio"
          ? {
              audio: ["28", 0],
            }
          : {}),
      },
    },
    "23": {
      class_type: "SaveVideo",
      inputs: {
        video: ["22", 0],
        filename_prefix: `video/${filenamePrefix}`,
        format: "mp4",
        codec: "h264",
      },
    },
    ...(normalizedAudioMode === "native_audio"
      ? {
          "28": {
            class_type: "LTXVAudioVAEDecode",
            inputs: {
              samples: ["27", 1],
              audio_vae: ["24", 0],
            },
          },
        }
      : {}),
  };
  const samplerModelRef = optionalLoras.length
    ? appendModelOnlyLoraNodes(workflow, ["15", 0], optionalLoras, 90)
    : ["15", 0];
  workflow["19"].inputs.model = samplerModelRef;
  return workflow;
}

function buildImageTo3DWorkflow({
  uploadedImage,
  filenamePrefix,
  modelProfile = null,
  shapeResolution = null,
  meshDetail = null,
  surfaceThreshold = null,
}) {
  const profile = modelProfile || getI23DModelProfileById("hunyuan3d-v2");
  const resolvedShapeResolution = Math.max(1, Math.floor(Number(shapeResolution) || Number(profile?.latentResolution) || 3072));
  const resolvedMeshDetail = Math.max(16, Math.min(512, Math.floor(Number(meshDetail) || Number(profile?.octreeResolution) || 256)));
  const resolvedSurfaceThreshold = Number.isFinite(Number(surfaceThreshold))
    ? Number(surfaceThreshold)
    : Number(profile?.meshThreshold) || 0.6;
  return {
    "1": {
      class_type: "LoadImage",
      inputs: {
        image: uploadedImage.name,
        upload: "image",
      },
    },
    "2": {
      class_type: "ImageOnlyCheckpointLoader",
      inputs: {
        ckpt_name: String(profile?.checkpoint || "hunyuan3d-dit-v2_fp16.safetensors"),
      },
    },
    "3": {
      class_type: "CLIPVisionEncode",
      inputs: {
        clip_vision: ["2", 1],
        image: ["1", 0],
        crop: "none",
      },
    },
    "4": {
      class_type: "Hunyuan3Dv2Conditioning",
      inputs: {
        clip_vision_output: ["3", 0],
      },
    },
    "5": {
      class_type: "EmptyLatentHunyuan3Dv2",
      inputs: {
        resolution: resolvedShapeResolution,
        batch_size: 1,
      },
    },
    "6": {
      class_type: "ModelSamplingAuraFlow",
      inputs: {
        model: ["2", 0],
        shift: Number(profile?.modelSamplingShift ?? 1.0),
      },
    },
    "7": {
      class_type: "KSampler",
      inputs: {
        model: ["6", 0],
        positive: ["4", 0],
        negative: ["4", 1],
        latent_image: ["5", 0],
        seed: Math.floor(Math.random() * Number.MAX_SAFE_INTEGER),
        control_after_generate: "randomize",
        steps: Number(profile?.steps) || 20,
        cfg: Number(profile?.cfg) || 8,
        sampler_name: String(profile?.samplerName || "euler"),
        scheduler: String(profile?.schedulerName || "normal"),
        denoise: 1,
      },
    },
    "8": {
      class_type: "VAEDecodeHunyuan3D",
      inputs: {
        samples: ["7", 0],
        vae: ["2", 2],
        num_chunks: Number(profile?.vaeNumChunks) || 8000,
        octree_resolution: resolvedMeshDetail,
      },
    },
    "9": {
      class_type: "VoxelToMesh",
      inputs: {
        voxel: ["8", 0],
        algorithm: String(profile?.meshAlgorithm || "surface net"),
        threshold: resolvedSurfaceThreshold,
      },
    },
    "10": {
      class_type: "SaveGLB",
      inputs: {
        mesh: ["9", 0],
        filename_prefix: `mesh/${filenamePrefix}`,
      },
    },
  };
}

function buildTextTo3DWorkflow({
  prompt,
}) {
  throw new AppError(
    "Direct T23D cloud/API node workflow is disabled. Use local T2I -> I23D pipeline.",
    400,
    { prompt: String(prompt || "").trim() }
  );
}

function resolveLocalT23DTextToImageModel() {
  const configuredDefault = String(
    appConfig.qwenRapidAioDefaultCheckpoint || appConfig.singleModelCheckpoint || appConfig.comfyDefaultCheckpoint || ""
  ).trim();
  const registryDefault = getDefaultCheckpointForPipelineSync("t23d", configuredDefault);
  const eligible = getPipelineEntriesSync("t23d", { activeOnly: true });
  if (!eligible.length) {
    return registryDefault || configuredDefault || "";
  }
  const availableEligible = eligible.filter((entry) => entry.isAvailable === true);
  const candidates = availableEligible.length > 0 ? availableEligible : eligible;
  const selected = candidates.find((entry) => entry.checkpointName === registryDefault);
  return selected?.checkpointName || candidates[0]?.checkpointName || registryDefault || configuredDefault || "";
}

async function freeComfyRuntime(options = {}) {
  const workload = resolveComfyWorkload(options.workload, "image");
  const provider = await fetchProviderInfo(workload);
  if (provider.kind === "qwen-edit") {
    return;
  }
  const baseUrl = await getComfyBaseUrl(workload);
  await postJson(
    `${baseUrl}/free`,
    {
      unload_models: true,
      free_memory: true,
    },
    { ...options, workload }
  ).catch(() => null);
}

async function generateTextToImage({
  prompt,
  outputDir,
  aspectRatio,
  stylePrompt = "",
  negativePrompt = "",
  loraTrigger = "",
  customTag,
  model,
  loras = [],
  loraName = "",
  labelPrefix,
  abortSignal,
  shouldCancel,
}) {
  const provider = await fetchProviderInfo("image");
  if (provider.kind === "qwen-edit") {
    throw new AppError(
      "The current backend supports image editing only. Solo generation requires a text-to-image backend.",
      400
    );
  }
  throwIfCanceled({ abortSignal, shouldCancel });
  if (!ASPECT_RATIO_CHOICES.includes(aspectRatio)) {
    throw new AppError("Invalid aspect ratio.");
  }

  const checkpoint = requireCheckpoint(model);
  const finalPrompt = applyGeneratorPromptAnchors(
    combinePrompt(stylePrompt, loraTrigger, customTag, prompt),
    checkpoint
  );
  const safePrefix = labelPrefix || slugify(prompt, 50);
  const workflow = buildTextToImageWorkflow({
    prompt: finalPrompt,
    aspectRatio,
    model: checkpoint,
    filenamePrefix: safePrefix,
    negativePrompt,
    loras,
    loraName,
  });
  await setCurrentLoadedCheckpoint(checkpoint);
  const workflowResult = await runWorkflow(workflow, { abortSignal, shouldCancel });

  const result = await saveImageResult({
    prompt,
    finalPrompt,
    baseUrl: workflowResult.baseUrl,
    outputDir,
    labelPrefix: safePrefix,
    promptResponse: workflowResult,
    imageInfo: workflowResult.imageInfo,
    abortSignal,
    shouldCancel,
  });

  return {
    ...result,
    aspectRatio,
  };
}

async function iterateT2IPrompt({
  prompt,
  model = "",
  iterationCount = 1,
  iterationProfile = "",
  maxLength = 512,
  abortSignal,
  shouldCancel,
}) {
  throwIfCanceled({ abortSignal, shouldCancel });
  const sourcePrompt = String(prompt || "").trim();
  if (!sourcePrompt) {
    throw new AppError("Prompt is required for iteration.", 400);
  }

  const provider = await fetchProviderInfo("image");
  if (provider.kind === "qwen-edit") {
    throw new AppError(
      "Prompt iteration requires a ComfyUI backend with text generation nodes.",
      400
    );
  }

  const objectInfo = await fetchComfyObjectInfo("image").catch(() => null);
  const supportedTextNodes = ["TextGenerate", "TextGenerateLTX2Prompt"].filter(
    (nodeName) => Boolean(objectInfo?.[nodeName])
  );
  if (supportedTextNodes.length === 0) {
    throw new AppError(
      "No ComfyUI text generation node found (expected TextGenerate or TextGenerateLTX2Prompt).",
      400
    );
  }

  const clipLoader = resolvePromptIterationClipLoader(objectInfo, model);
  const instructionPrompt = buildPromptIterationInstruction(
    sourcePrompt,
    iterationCount,
    iterationProfile
  );

  let lastError = null;
  for (const nodeName of supportedTextNodes) {
    try {
      const workflow = buildPromptIterationWorkflow({
        instructionPrompt,
        checkpoint: clipLoader.checkpoint,
        textNodeName: nodeName,
        maxLength,
        clipLoaderMode: clipLoader.mode,
        ggufTextEncoder: clipLoader.ggufTextEncoder,
        ggufTextProjection: clipLoader.ggufTextProjection,
        ggufClipType: clipLoader.ggufClipType,
      });
      const checkpointLabel = getPromptIterationCheckpointLabel(clipLoader);
      if (checkpointLabel) {
        await setCurrentLoadedCheckpoint(checkpointLabel);
      }
      const workflowResult = await runWorkflowForText(workflow, {
        abortSignal,
        shouldCancel,
        workload: "image",
      });
      const refinedPrompt = normalizePromptIterationOutput(workflowResult.outputText);
      if (!refinedPrompt) {
        throw new AppError(`${nodeName} returned empty text output.`, 502);
      }
      return {
        prompt: sourcePrompt,
        refinedPrompt,
        node: nodeName,
        promptId: String(workflowResult.promptId || "").trim(),
      };
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError || new AppError("Prompt iteration failed.", 500);
}

async function createImageToVideo({
  prompt,
  imagePath,
  outputDir,
  aspectRatio,
  keepInputResolution = false,
  labelPrefix = "i2v",
  durationSeconds = 1,
  fps = 8,
  frameCount = null,
  audioMode = "none",
  generationProfileId = "standard",
  modelProfileId = "",
  loras = [],
  loraName = "",
  loraTrigger = "",
  fp8ModelSource = "",
  fp8Sigmas = "",
  fp8DistilledLora = "",
  fp8DistilledLoraStrength = null,
  seed = null,
  onStage = null,
  abortSignal,
  shouldCancel,
}) {
  throwIfCanceled({ abortSignal, shouldCancel });
  const provider = await fetchProviderInfo("video");
  if (provider.kind === "qwen-edit") {
    throw new AppError("The current backend is configured for image edit only.", 400);
  }
  const renderConfig = await resolveI2VRenderConfig({
    aspectRatio,
    imagePath,
    keepInputResolution,
    fallback: "16:9",
  });

  if (typeof onStage === "function") {
    await onStage("prepare_input");
  }
  const uploadedImage = await uploadImageToComfy(imagePath, {
    abortSignal,
    shouldCancel,
    workload: "video",
  });
  const motionPrompt = resolveI2VMotionPrompt(prompt);
  const finalPrompt = combinePrompt(
    String(loraTrigger || "").trim(),
    "",
    String(motionPrompt.effectivePrompt || "").trim()
  );
  if (typeof onStage === "function") {
    await onStage("backend_generation");
  }
  const workflow = buildImageToVideoWorkflow({
    prompt: finalPrompt,
    motionMode: motionPrompt.motionMode,
    uploadedImage,
    aspectRatio: renderConfig.aspectRatio,
    renderWidth: renderConfig.width,
    renderHeight: renderConfig.height,
    filenamePrefix: labelPrefix,
    durationSeconds,
    fps,
    frameCount,
    audioMode,
    generationProfileId,
    modelProfileId,
    loras,
    loraName,
    fp8ModelSource,
    fp8Sigmas,
    fp8DistilledLora,
    fp8DistilledLoraStrength,
    seed,
  });

  const workflowResult = await runWorkflowForMedia(workflow, {
    abortSignal,
    shouldCancel,
    workload: "video",
  });
  if (typeof onStage === "function") {
    await onStage("download_result");
  }
  return saveMediaResult({
    prompt,
    motionMode: motionPrompt.motionMode,
    finalPrompt,
    baseUrl: workflowResult.baseUrl,
    outputDir,
    labelPrefix,
    promptResponse: workflowResult,
    mediaInfo: workflowResult.mediaInfo,
    extraResponse: {
      audioMode: normalizeI2VAudioMode(audioMode),
      durationSeconds,
      fps,
      aspectRatio: renderConfig.aspectRatio,
      renderWidth: renderConfig.width,
      renderHeight: renderConfig.height,
      keepInputResolution: renderConfig.keepInputResolution,
      generationProfileId: String(generationProfileId || "").trim(),
      modelProfileId: String(modelProfileId || "").trim(),
      loraName: String(loraName || "").trim(),
      loraTrigger: String(loraTrigger || "").trim(),
      fp8ModelSource: String(fp8ModelSource || "").trim(),
      fp8Sigmas: String(fp8Sigmas || "").trim(),
      fp8DistilledLora: String(fp8DistilledLora || "").trim(),
      fp8DistilledLoraStrength:
        Number.isFinite(Number(fp8DistilledLoraStrength))
          ? Number(fp8DistilledLoraStrength)
          : null,
      seed:
        Number.isFinite(Number(seed)) && Number(seed) >= 0
          ? Math.floor(Math.min(Number.MAX_SAFE_INTEGER, Number(seed)))
          : null,
      motionMode: motionPrompt.motionMode,
    },
    abortSignal,
    shouldCancel,
    workload: "video",
  });
}

async function createFirstLastImageToVideo({
  prompt,
  startImagePath,
  endImagePath,
  outputDir,
  aspectRatio,
  keepInputResolution = false,
  labelPrefix = "i2v-scenary",
  durationSeconds = 1,
  fps = 8,
  frameCount = null,
  audioMode = "none",
  modelProfileId = "",
  loras = [],
  loraName = "",
  loraTrigger = "",
  onStage = null,
  abortSignal,
  shouldCancel,
}) {
  throwIfCanceled({ abortSignal, shouldCancel });
  const provider = await fetchProviderInfo("video");
  if (provider.kind === "qwen-edit") {
    throw new AppError("The current backend is configured for image edit only.", 400);
  }
  const renderConfig = await resolveI2VRenderConfig({
    aspectRatio,
    imagePath: startImagePath,
    keepInputResolution,
    fallback: "16:9",
  });

  if (typeof onStage === "function") {
    await onStage("prepare_input");
  }
  const uploadedStartImage = await uploadImageToComfy(startImagePath, {
    abortSignal,
    shouldCancel,
    workload: "video",
  });
  const uploadedEndImage = await uploadImageToComfy(endImagePath, {
    abortSignal,
    shouldCancel,
    workload: "video",
  });

  if (typeof onStage === "function") {
    await onStage("backend_generation");
  }
  const finalPrompt = combinePrompt(
    String(loraTrigger || "").trim(),
    "",
    String(prompt || "").trim()
  );
  const workflow = buildFirstLastImageToVideoWorkflow({
    prompt: finalPrompt,
    uploadedStartImage,
    uploadedEndImage,
    aspectRatio: renderConfig.aspectRatio,
    renderWidth: renderConfig.width,
    renderHeight: renderConfig.height,
    filenamePrefix: labelPrefix,
    durationSeconds,
    fps,
    frameCount,
    audioMode,
    modelProfile: getI2VModelProfileById(modelProfileId || "ltx-gguf-dev"),
    loras,
    loraName,
  });
  const workflowResult = await runWorkflowForMedia(workflow, {
    abortSignal,
    shouldCancel,
    workload: "video",
  });

  if (typeof onStage === "function") {
    await onStage("download_result");
  }
  return saveMediaResult({
    prompt,
    finalPrompt,
    baseUrl: workflowResult.baseUrl,
    outputDir,
    labelPrefix,
    promptResponse: workflowResult,
    mediaInfo: workflowResult.mediaInfo,
    extraResponse: {
      durationSeconds,
      fps,
      audioMode: normalizeI2VAudioMode(audioMode),
      aspectRatio: renderConfig.aspectRatio,
      renderWidth: renderConfig.width,
      renderHeight: renderConfig.height,
      keepInputResolution: renderConfig.keepInputResolution,
      modelProfileId: String(modelProfileId || "").trim(),
      loraName: String(loraName || "").trim(),
      loraTrigger: String(loraTrigger || "").trim(),
      transitionMode: "first_last_frame",
    },
    abortSignal,
    shouldCancel,
    workload: "video",
  });
}

async function createImageTo3D({
  imagePath,
  outputDir,
  labelPrefix = "i23d",
  modelProfileId = "",
  shapeResolution = null,
  meshDetail = null,
  surfaceThreshold = null,
  onStage = null,
  abortSignal,
  shouldCancel,
}) {
  throwIfCanceled({ abortSignal, shouldCancel });
  const provider = await fetchProviderInfo("image");
  if (provider.kind === "qwen-edit") {
    throw new AppError("The current backend is configured for image edit only.", 400);
  }

  if (typeof onStage === "function") {
    await onStage("prepare_input");
  }
  const uploadedImage = await uploadImageToComfy(imagePath, { abortSignal, shouldCancel });
  if (typeof onStage === "function") {
    await onStage("backend_generation");
  }
  const modelProfile = getI23DModelProfileById(modelProfileId);
  const workflow = buildImageTo3DWorkflow({
    uploadedImage,
    filenamePrefix: labelPrefix,
    modelProfile,
    shapeResolution,
    meshDetail,
    surfaceThreshold,
  });

  const workflowResult = await runWorkflowForMedia(workflow, {
    abortSignal,
    shouldCancel,
    workload: "image",
  });
  if (typeof onStage === "function") {
    await onStage("download_result");
  }
  return saveMediaResult({
    prompt: "",
    finalPrompt: "",
    baseUrl: workflowResult.baseUrl,
    outputDir,
    labelPrefix,
    promptResponse: workflowResult,
    mediaInfo: workflowResult.mediaInfo,
    extraResponse: {
      modelProfileId: String(modelProfileId || "").trim(),
      shapeResolution: Number(shapeResolution) || Number(modelProfile?.latentResolution) || 3072,
      meshDetail: Number(meshDetail) || Number(modelProfile?.octreeResolution) || 256,
      surfaceThreshold:
        Number.isFinite(Number(surfaceThreshold))
          ? Number(surfaceThreshold)
          : Number(modelProfile?.meshThreshold) || 0.6,
    },
    abortSignal,
    shouldCancel,
    workload: "image",
  });
}

async function createTextTo3D({
  prompt,
  negativePrompt = "",
  outputDir,
  labelPrefix = "t23d",
  modelProfileId = "",
  shapeResolution = null,
  meshDetail = null,
  surfaceThreshold = null,
  onStage = null,
  abortSignal,
  shouldCancel,
}) {
  throwIfCanceled({ abortSignal, shouldCancel });
  const provider = await fetchProviderInfo("audio");
  if (provider.kind === "qwen-edit") {
    throw new AppError("The current backend is configured for image edit only.", 400);
  }
  const sourcePrompt = String(prompt || "").trim();
  if (!sourcePrompt) {
    throw new AppError("Prompt is required for text-to-3D generation.", 400);
  }

  if (typeof onStage === "function") {
    await onStage("prepare_input");
  }
  if (typeof onStage === "function") {
    await onStage("backend_generation");
  }
  const resolvedNegativePrompt = String(
    negativePrompt || appConfig.comfyNegativePrompt || ""
  ).trim();
  const textToImageModel = resolveLocalT23DTextToImageModel();
  if (!textToImageModel) {
    throw new AppError("No local text-to-image checkpoint configured for T23D.", 500);
  }
  const sourceImageDir = path.join(outputDir, "source-image");
  const sourceImageResult = await generateTextToImage({
    prompt: sourcePrompt,
    outputDir: sourceImageDir,
    aspectRatio: "1:1",
    stylePrompt: "",
    negativePrompt: resolvedNegativePrompt,
    loraTrigger: "",
    customTag: "",
    model: textToImageModel,
    loraName: "",
    labelPrefix: `${labelPrefix}-source`,
    abortSignal,
    shouldCancel,
  });
  const modelProfile = getI23DModelProfileById(modelProfileId);
  const meshResult = await createImageTo3D({
    imagePath: sourceImageResult.outputFile,
    outputDir,
    labelPrefix,
    modelProfileId: String(modelProfileId || "").trim(),
    shapeResolution,
    meshDetail,
    surfaceThreshold,
    abortSignal,
    shouldCancel,
    onStage: null,
  });
  if (typeof onStage === "function") {
    await onStage("download_result");
  }

  try {
    const responseRaw = await fs.readFile(meshResult.responseFile, "utf8");
    const responsePayload = JSON.parse(responseRaw);
    responsePayload.prompt = sourcePrompt;
    responsePayload.finalPrompt = sourcePrompt;
    responsePayload.sourceMode = "text_local_t2i";
    responsePayload.sourceImage = {
      outputFile: sourceImageResult.outputFile,
      responseFile: sourceImageResult.responseFile,
      model: textToImageModel,
    };
    responsePayload.i23d = {
      modelProfileId: String(modelProfileId || "").trim(),
      shapeResolution: Number(shapeResolution) || Number(modelProfile?.latentResolution) || 3072,
      meshDetail: Number(meshDetail) || Number(modelProfile?.octreeResolution) || 256,
      surfaceThreshold:
        Number.isFinite(Number(surfaceThreshold))
          ? Number(surfaceThreshold)
          : Number(modelProfile?.meshThreshold) || 0.6,
    };
    await fs.writeFile(meshResult.responseFile, JSON.stringify(responsePayload, null, 2), "utf8");
  } catch {
    // non-fatal: keep mesh output even if response enrichment fails
  }

  return {
    ...meshResult,
    prompt: sourcePrompt,
    finalPrompt: sourcePrompt,
  };
}

const ACE_STEP_AUDIO_LANGUAGES = new Set([
  "en", "ja", "zh", "es", "de", "fr", "pt", "ru", "it", "nl", "pl", "tr",
  "vi", "cs", "fa", "id", "ko", "uk", "hu", "ar", "sv", "ro", "el",
]);

function clampNumber(value, min, max, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, parsed));
}

function normalizeAceStepLanguage(value) {
  const normalized = String(value || "").trim().toLowerCase();
  if (!normalized) {
    return "en";
  }
  return ACE_STEP_AUDIO_LANGUAGES.has(normalized) ? normalized : "en";
}

function normalizeAceStepSeed(value) {
  const maxSeed = 2147483647;
  const parsed = Number(value);
  if (Number.isFinite(parsed) && parsed >= 0) {
    return Math.floor(Math.min(maxSeed, parsed));
  }
  return Math.floor(Math.random() * maxSeed);
}

function normalizeAceStepSpeed(value) {
  const normalized = String(value || "").trim().toLowerCase();
  if (normalized === "slow" || normalized === "normal" || normalized === "fast") {
    return normalized;
  }
  return "normal";
}

function buildAceStepMusicTags({ tags, speed }) {
  const normalizedTags = String(tags || "").trim();
  const normalizedSpeed = normalizeAceStepSpeed(speed);
  const speedTag =
    normalizedSpeed === "slow"
      ? "tempo feel: slow, relaxed groove"
      : normalizedSpeed === "fast"
        ? "tempo feel: energetic, driving groove"
        : "tempo feel: balanced, steady groove";
  return [normalizedTags, speedTag].filter(Boolean).join("\n");
}

function buildAceStepAudioWorkflow({
  checkpoint,
  tags,
  lyrics,
  seed,
  bpm,
  duration,
  language,
}) {
  return {
    "3": {
      inputs: {
        seed,
        steps: 8,
        cfg: 1,
        sampler_name: "euler",
        scheduler: "simple",
        denoise: 1,
        model: ["78", 0],
        positive: ["94", 0],
        negative: ["47", 0],
        latent_image: ["98", 0],
      },
      class_type: "KSampler",
    },
    "18": {
      inputs: {
        samples: ["3", 0],
        vae: ["97", 2],
      },
      class_type: "VAEDecodeAudio",
    },
    "47": {
      inputs: {
        conditioning: ["94", 0],
      },
      class_type: "ConditioningZeroOut",
    },
    "78": {
      inputs: {
        shift: 3,
        model: ["97", 0],
      },
      class_type: "ModelSamplingAuraFlow",
    },
    "94": {
      inputs: {
        tags,
        lyrics,
        seed,
        bpm,
        duration,
        timesignature: "4",
        language,
        keyscale: "E minor",
        generate_audio_codes: true,
        cfg_scale: 2,
        temperature: 0.85,
        top_p: 0.9,
        top_k: 0,
        min_p: 0,
        clip: ["97", 1],
      },
      class_type: "TextEncodeAceStepAudio1.5",
    },
    "97": {
      inputs: {
        ckpt_name: checkpoint,
      },
      class_type: "CheckpointLoaderSimple",
    },
    "98": {
      inputs: {
        seconds: duration,
        batch_size: 1,
      },
      class_type: "EmptyAceStep1.5LatentAudio",
    },
    "104": {
      inputs: {
        filename_prefix: "audio/ComfyUI",
        quality: "V0",
        audioUI: "",
        audio: ["18", 0],
      },
      class_type: "SaveAudioMP3",
    },
  };
}

async function createAceStepAudio({
  tags,
  lyrics,
  outputDir,
  labelPrefix = "ace-step-audio",
  durationSeconds = 120,
  bpm = 120,
  language = "en",
  speed = "normal",
  seed = null,
  checkpoint = "",
  abortSignal,
  shouldCancel,
}) {
  throwIfCanceled({ abortSignal, shouldCancel });
  const provider = await fetchProviderInfo("audio");
  if (provider.kind === "qwen-edit") {
    throw new AppError("The current backend is configured for image edit only.", 400);
  }

  const normalizedTags = String(tags || "").trim();
  const normalizedLyrics = String(lyrics || "").trim();
  if (!normalizedTags) {
    throw new AppError("Music style tags are required.", 400);
  }
  if (!normalizedLyrics) {
    throw new AppError("Lyrics are required.", 400);
  }

  const normalizedDuration = Math.floor(clampNumber(durationSeconds, 10, 600, 120));
  const normalizedBpm = Math.floor(clampNumber(bpm, 10, 300, 120));
  const normalizedLanguage = normalizeAceStepLanguage(language);
  const normalizedSpeed = normalizeAceStepSpeed(speed);
  const normalizedSeed = normalizeAceStepSeed(seed);
  const selectedCheckpoint =
    String(checkpoint || "").trim() ||
    String(appConfig.aceStepAudioCheckpoint || "").trim() ||
    "ace_step_1.5_turbo_aio.safetensors";
  const availableCheckpoints = await listAvailableCheckpoints("audio");
  if (
    availableCheckpoints.length > 0 &&
    !availableCheckpoints.includes(selectedCheckpoint)
  ) {
    throw new AppError(
      `ACE-Step checkpoint is not available in ComfyUI: ${selectedCheckpoint}`,
      400
    );
  }

  const workflow = buildAceStepAudioWorkflow({
    checkpoint: selectedCheckpoint,
    tags: buildAceStepMusicTags({ tags: normalizedTags, speed: normalizedSpeed }),
    lyrics: normalizedLyrics,
    seed: normalizedSeed,
    bpm: normalizedBpm,
    duration: normalizedDuration,
    language: normalizedLanguage,
  });

  const workflowResult = await runWorkflowForMedia(workflow, {
    abortSignal,
    shouldCancel,
    workload: "audio",
  });
  const mediaResult = await saveMediaResult({
    prompt: normalizedTags,
    finalPrompt: normalizedTags,
    baseUrl: workflowResult.baseUrl,
    outputDir,
    labelPrefix,
    promptResponse: workflowResult,
    mediaInfo: workflowResult.mediaInfo,
    extraResponse: {
      model: selectedCheckpoint,
      speed: normalizedSpeed,
      language: normalizedLanguage,
      bpm: normalizedBpm,
      durationSeconds: normalizedDuration,
      seed: normalizedSeed,
      lyrics: normalizedLyrics,
    },
    abortSignal,
    shouldCancel,
    workload: "audio",
  });

  return {
    ...mediaResult,
    seed: normalizedSeed,
    speed: normalizedSpeed,
    language: normalizedLanguage,
    bpm: normalizedBpm,
    durationSeconds: normalizedDuration,
    checkpoint: selectedCheckpoint,
  };
}

async function createImageEdit({
  prompt,
  imagePath,
  outputDir,
  labelPrefix,
  model,
  negativePrompt = "",
  phase = "variant",
  preserveSourceRatio = false,
  preserveNativeResolution = false,
  sourceWidth = 0,
  sourceHeight = 0,
  loras = [],
  loraName = "",
  loraStrength = null,
  loraModelStrength = null,
  loraClipStrength = null,
  stylePresetId = "",
  abortSignal,
  shouldCancel,
}) {
  throwIfCanceled({ abortSignal, shouldCancel });
  const provider = await fetchProviderInfo("image");
  if (provider.kind === "qwen-edit") {
    return createQwenEdit({
      prompt,
      imagePath,
      outputDir,
      labelPrefix,
      abortSignal,
      shouldCancel,
    });
  }
  const uploadedImage = await uploadImageToComfy(imagePath, { abortSignal, shouldCancel });
  const checkpoint = requireCheckpoint(model);
  const styleOverrides = resolveOriginalStyleEditOverrides({ stylePresetId, phase });
  const qwenCheckpoint = isQwenRapidAioCheckpoint(checkpoint);
  const styleNegativeGuard = String(styleOverrides?.negativeGuard || "").trim();
  const effectiveNegativePrompt = qwenCheckpoint
    ? styleNegativeGuard
    : [String(negativePrompt || "").trim(), styleNegativeGuard].filter(Boolean).join(", ");
  const standardDenoise = styleOverrides?.standardDenoise ?? appConfig.comfyDenoise;
  const workflow = qwenCheckpoint
    ? buildQwenRapidAioEditWorkflow({
        prompt,
        model: checkpoint,
        uploadedImage,
        filenamePrefix: labelPrefix,
        negativePrompt: effectiveNegativePrompt,
        phase,
        preserveSourceRatio,
        preserveNativeResolution,
        sourceWidth,
        sourceHeight,
        loras,
        loraName,
        loraStrength,
        loraModelStrength,
        loraClipStrength,
        cfgOverride: styleOverrides?.qwenCfg ?? null,
        denoiseOverride: styleOverrides?.qwenDenoise ?? null,
      })
    : buildImageEditWorkflow({
        prompt,
        model: checkpoint,
        uploadedImage,
        filenamePrefix: labelPrefix,
        negativePrompt: effectiveNegativePrompt,
        cfg: styleOverrides?.standardCfg ?? appConfig.comfyCfg,
        denoise: standardDenoise,
        loras,
        loraName,
        loraStrength,
        loraModelStrength,
        loraClipStrength,
      });
  await setCurrentLoadedCheckpoint(checkpoint);
  const workflowResult = await runWorkflow(workflow, { abortSignal, shouldCancel });

  return saveImageResult({
    prompt,
    finalPrompt: prompt,
    baseUrl: workflowResult.baseUrl,
    outputDir,
    labelPrefix,
    promptResponse: workflowResult,
    imageInfo: workflowResult.imageInfo,
    extraResponse: { uploadedImage },
    abortSignal,
    shouldCancel,
  });
}

async function createQwenEdit({
  prompt,
  imagePath,
  outputDir,
  labelPrefix,
  abortSignal,
  shouldCancel,
}) {
  const baseUrl = await getComfyBaseUrl("image");
  const apiKey = await getComfyApiKey("image");
  const fileBuffer = await fs.readFile(imagePath);
  const fileName = path.basename(imagePath);
  const boundary = `----dso-qwen-${randomUUID()}`;
  const fields = [
    ["prompt", prompt],
    ["steps", String(Math.max(1, Number(appConfig.comfySteps) || 20))],
    ["true_cfg_scale", String(Number(appConfig.comfyCfg) || 4)],
    ["max_sequence_length", "256"],
  ];

  const chunks = [];
  for (const [name, value] of fields) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${String(value)}\r\n`,
        "utf8"
      )
    );
  }
  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="${fileName}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
      "utf8"
    )
  );
  chunks.push(fileBuffer);
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`, "utf8"));
  const body = Buffer.concat(chunks);

  const response = await requestBuffer(`${baseUrl}/api/edit`, {
    method: "POST",
    headers: buildProviderHeaders(apiKey, {
      "Content-Type": `multipart/form-data; boundary=${boundary}`,
      "Content-Length": body.length,
    }),
    body,
    abortSignal,
    shouldCancel,
  });

  const responseText = response.buffer.toString("utf8");
  let payload = null;
  try {
    payload = responseText ? JSON.parse(responseText) : null;
  } catch {
    payload = null;
  }

  if (response.statusCode < 200 || response.statusCode >= 300 || !payload?.ok || !payload?.result?.imageUrl) {
    throw new AppError(
      `Qwen edit request failed with status ${response.statusCode}.`,
      response.statusCode || 502,
      responseText || null
    );
  }

  await ensureDir(outputDir);
  const imageResponse = await requestBuffer(payload.result.imageUrl, {
    method: "GET",
    headers: buildProviderHeaders(apiKey),
    abortSignal,
    shouldCancel,
  });
  if (imageResponse.statusCode < 200 || imageResponse.statusCode >= 300) {
    throw new AppError(
      `Qwen result download failed with status ${imageResponse.statusCode}.`,
      imageResponse.statusCode || 502
    );
  }

  const outputFile = path.join(outputDir, `${labelPrefix}_result.png`);
  const thumbnailOutputFile = path.join(outputDir, `${labelPrefix}_thumb.jpg`);
  const responseFile = path.join(outputDir, `${labelPrefix}_response.json`);
  await Promise.all([
    fs.writeFile(outputFile, imageResponse.buffer),
    fs.writeFile(
      responseFile,
      JSON.stringify(
        {
          provider: "qwen-edit",
          prompt,
          finalPrompt: prompt,
          imageUrl: payload.result.imageUrl,
          result: payload.result,
        },
        null,
        2
      ),
      "utf8"
    ),
  ]);
  await generateImageThumbnail(outputFile, thumbnailOutputFile, {
    width: 640,
    height: 640,
  });

  return {
    prompt,
    finalPrompt: prompt,
    imageUrl: payload.result.imageUrl,
    outputFile,
    thumbnailOutputFile,
    responseFile,
  };
}

async function retryExpandVariant({
  prompt,
  imagePath,
  outputDir,
  index,
  stylePrompt = "",
  negativePrompt = "",
  systemPrompt,
  loraTrigger = "",
  customTag,
  model,
  loras = [],
  loraName = "",
  stylePresetId = "",
  labelSuffix = "",
  abortSignal,
  shouldCancel,
}) {
  const finalPrompt = combineExpandPrompt(stylePrompt, systemPrompt, loraTrigger, customTag, prompt);
  const baseLabelPrefix = `${String(index).padStart(3, "0")}_${classifyPrompt(prompt)}_${slugify(prompt, 50)}`;
  const labelPrefix = labelSuffix ? `${baseLabelPrefix}_${labelSuffix}` : baseLabelPrefix;
  const result = await createImageEdit({
    prompt: finalPrompt,
    imagePath,
    outputDir,
    labelPrefix,
    model,
    loras,
    negativePrompt,
    loraName,
    stylePresetId,
    abortSignal,
    shouldCancel,
  });

  return {
    index,
    prompt,
    finalPrompt,
    category: classifyPrompt(prompt),
    imageUrl: result.imageUrl,
    outputFile: result.outputFile,
    thumbnailOutputFile: result.thumbnailOutputFile,
    responseFile: result.responseFile,
  };
}

async function cleanupImage({
  imagePath,
  outputDir,
  model,
  loras = [],
  loraName = "",
  stylePrompt = "",
  negativePrompt = "",
  loraTrigger = "",
  cleanupPrompt,
  stylePresetId = "",
  preserveSourceRatio = false,
  sourceWidth = 0,
  sourceHeight = 0,
  labelPrefix = "cleanup",
  abortSignal,
  shouldCancel,
}) {
  const cleanupDir = path.join(outputDir, "cleanup");
  const effectiveCleanupPrompt = String(cleanupPrompt || "").trim() || appConfig.cleanupPrompt;
  return createImageEdit({
    prompt: combinePrompt(stylePrompt, loraTrigger, "", effectiveCleanupPrompt),
    imagePath,
    outputDir: cleanupDir,
    labelPrefix,
    model,
    loras,
    negativePrompt,
    loraName,
    stylePresetId,
    phase: "cleanup",
    preserveSourceRatio,
    sourceWidth,
    sourceHeight,
    abortSignal,
    shouldCancel,
  });
}

async function expandDataset({
  imagePath,
  prompts,
  outputDir,
  stylePrompt = "",
  negativePrompt = "",
  systemPrompt,
  loraTrigger = "",
  customTag,
  stylePresetId = "",
  model,
  loras = [],
  loraName = "",
  cleanupPrompt,
  expandOnly = false,
  preserveSourceRatio = false,
  sourceWidth = 0,
  sourceHeight = 0,
  onProgress,
  startIndex = 0,
  initialVariants = [],
  cleanupResult: existingCleanupResult = null,
  abortSignal,
  shouldCancel,
}) {
  const safeStartIndex = Math.max(0, Number(startIndex) || 0);
  throwIfCanceled({ abortSignal, shouldCancel });
  try {
    const cleanupResult =
      existingCleanupResult && existingCleanupResult.outputFile
        ? existingCleanupResult
        : expandOnly
          ? null
          : await cleanupImage({
              imagePath,
              outputDir,
              model,
              loras,
              loraName,
              stylePrompt,
              negativePrompt,
              loraTrigger,
              cleanupPrompt,
              stylePresetId,
              preserveSourceRatio,
              sourceWidth,
              sourceHeight,
              abortSignal,
              shouldCancel,
            });
    const cleanedImagePath = cleanupResult?.outputFile || imagePath;
    const variantsDir = path.join(outputDir, "variants");
    await ensureDir(variantsDir);

    const manifest = Array.isArray(initialVariants) ? [...initialVariants] : [];
    const skipped = [];

    for (let index = safeStartIndex; index < prompts.length; index += 1) {
      throwIfCanceled({ abortSignal, shouldCancel });
      const prompt = prompts[index];
      const finalPrompt = combineExpandPrompt(stylePrompt, systemPrompt, loraTrigger, customTag, prompt);
      const label = `${String(index + 1).padStart(3, "0")}_${classifyPrompt(prompt)}_${slugify(prompt, 50)}`;

      const result = await createImageEdit({
        prompt: finalPrompt,
        imagePath: cleanedImagePath,
          outputDir: variantsDir,
          labelPrefix: label,
          model,
          loras,
          negativePrompt,
          loraName,
        stylePresetId,
        preserveSourceRatio,
        sourceWidth,
        sourceHeight,
        abortSignal,
        shouldCancel,
      });

      manifest.push({
        index: index + 1,
        prompt,
        finalPrompt,
        category: classifyPrompt(prompt),
        imageUrl: result.imageUrl,
        outputFile: result.outputFile,
        thumbnailOutputFile: result.thumbnailOutputFile,
        responseFile: result.responseFile,
      });

      if (onProgress) {
        await onProgress({
          current: index + 1,
          total: prompts.length,
          message: `Optimized prompt ${index + 1}/${prompts.length}`,
        });
      }
    }

    const manifestPath = path.join(outputDir, "manifest.expand.json");
    await fs.writeFile(
      manifestPath,
      JSON.stringify(
        {
          cleanup: cleanupResult,
          variants: manifest,
          skipped,
        },
        null,
        2
      ),
      "utf8"
    );

    return {
      cleanup: cleanupResult,
      variants: manifest,
      skipped,
      manifestPath,
    };
  } finally {
    await freeComfyRuntime({ abortSignal, shouldCancel });
  }
}

async function generateBatch({
  prompts,
  outputDir,
  aspectRatio,
  stylePrompt = "",
  negativePrompt = "",
  loraTrigger = "",
  customTag,
  model,
  loras = [],
  loraName = "",
  onProgress,
  startIndex = 0,
  initialItems = [],
  abortSignal,
  shouldCancel,
}) {
  const provider = await fetchProviderInfo("image");
  if (provider.kind === "qwen-edit") {
    throw new AppError(
      "The current backend supports image editing only. Batch generation requires a text-to-image backend.",
      400
    );
  }
  const safeStartIndex = Math.max(0, Number(startIndex) || 0);
  const items = Array.isArray(initialItems) ? [...initialItems] : [];
  const skipped = [];

  for (let index = safeStartIndex; index < prompts.length; index += 1) {
    throwIfCanceled({ abortSignal, shouldCancel });
    const prompt = prompts[index];
    const label = `${String(index + 1).padStart(3, "0")}_${slugify(prompt, 50)}`;
    const result = await generateTextToImage({
      prompt,
      outputDir,
      aspectRatio,
      stylePrompt,
      negativePrompt,
      loraTrigger,
      customTag,
      model,
      loras,
      loraName,
      labelPrefix: label,
      abortSignal,
      shouldCancel,
    });

    items.push({ index: index + 1, ...result });
    if (onProgress) {
      await onProgress({
        current: index + 1,
        total: prompts.length,
        message: `Generated prompt ${index + 1}/${prompts.length}`,
      });
    }
  }

  const manifestPath = path.join(outputDir, "manifest.generate.json");
  await fs.writeFile(
    manifestPath,
    JSON.stringify({ aspectRatio, items, skipped }, null, 2),
    "utf8"
  );

  return {
    aspectRatio,
    items,
    skipped,
    manifestPath,
  };
}

module.exports = {
  ASPECT_RATIO_CHOICES,
  createImageEdit,
  createFirstLastImageToVideo,
  createImageToVideo,
  detectNearestAspectRatioFromImage,
  expandDataset,
  cleanupImage,
  freeComfyRuntime,
  generateTextToImage,
  iterateT2IPrompt,
  generateBatch,
  createImageTo3D,
  createAceStepAudio,
  createTextTo3D,
  getI2VModelProfileById,
  getI23DModelProfileById,
  isQwenRapidAioCheckpoint,
  listAvailableI2VModelProfiles,
  listAvailableI23DModelProfiles,
  resolveAspectPreservedSize,
  resolveQwenRapidAioSettings,
  resolveNativeEditSize,
  resolveI2VRenderConfig,
  resolveVideoAspectRatioChoice,
  retryExpandVariant,
};

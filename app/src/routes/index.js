const nodeFs = require("fs");
const fs = require("fs/promises");
const path = require("path");
const express = require("express");
const multer = require("multer");
const sharp = require("sharp");
const { z } = require("zod");
const appConfig = require("../config/app");
const paths = require("../config/paths");
const { AppError } = require("../lib/errors");
const { formatDate, writeJson } = require("../lib/fs-utils");
const {
  listPromptLists,
  listPromptListsForUser,
  getPromptListForUser,
  createPromptList,
  updatePromptListForUser,
  deletePromptListForUser,
} = require("../services/prompt-list-service");
const {
  listLoras,
  listLorasForUser,
  listSelectableLorasForUser,
  getLoraForUser,
  getReadyLoraForUser,
  resolveSelectedLoraForUser,
  resolveSelectedLorasForUser,
  createLora,
  updateLora,
  deleteLoraForUser,
  ALLOWED_LORA_EXTENSIONS,
} = require("../services/lora-service");
const {
  listJobs,
  getJob,
  createExpandJob,
  createSoloOptimizeJob,
  createManualExpandJob,
  createSoloGenerateJob,
  createBatchGenerateJob,
  createManualGenerateJob,
  createI2VJob,
  createI2VScenaryJob,
  createI23DJob,
  createT23DJob,
  I23D_SHAPE_RESOLUTION_OPTIONS,
  I23D_MESH_DETAIL_OPTIONS,
  createExpandJobFromExistingImage,
  deleteJob,
  nukeJob,
  cancelJob,
  deleteJobImage,
  replaceJobImageFromCanvas,
  retryCleanupReview,
  getCleanupReviewStatus,
  acceptCleanupReview,
  requestJobReviewSession,
  retryJobImage,
  getRetryJobImageStatus,
  cancelRetryJobImage,
  resolveRetryJobImage,
  releaseJobRetention,
  ensureArchiveForJob,
  resumeFailedJob,
  getAllowedI2VGenerationProfiles,
  normalizeI2VGenerationProfileSelection,
} = require("../services/job-service");
const {
  getSettings,
  updateSettings,
  getResolvedPromptSettingsForUser,
  updateUserSettings,
} = require("../services/settings-service");
const { invalidateComfyIndicatorCache, isBackendMaintenanceActive } = require("../services/comfy-status-service");
const {
  getAvailableCheckpoints,
  invalidateCheckpointCache,
} = require("../services/comfy-model-service");
const {
  ASPECT_RATIO_CHOICES,
  getI2VModelProfileById,
  getI23DModelProfileById,
  listAvailableI2VModelProfiles,
  listAvailableI23DModelProfiles,
} = require("../services/comfy-service");
const {
  listCheckpointRegistry,
  refreshCheckpointAvailability,
  setDefaultCheckpointForPipeline,
  updateCheckpointRegistryEntry,
  createCheckpointRegistryEntry,
  getCheckpointRegistrySnapshot,
  getPipelineEntriesSync,
  getDefaultCheckpointForPipelineSync,
  resolveRequestedCheckpointForPipelineSync,
} = require("../services/checkpoint-registry-service");
const {
  authenticateUser,
  canUseCanvasEditor,
  canUseImageFusion,
  canUseI2V,
  canUseI23D,
  changeOwnPassword,
  createSession,
  destroySession,
  setSessionCookie,
  clearSessionCookie,
  requireAuth,
  requireAdmin,
  requireCanvasAccess,
  requireImageFusionAccess,
  requireI2VAccess,
  requireI23DAccess,
  listUsers,
  createUser,
  updateUser,
} = require("../services/auth-service");
const { filterJobsForUser, requireJobAccess } = require("../services/job-ownership-service");
const {
  getRuntimeState,
  setCanvasReservation,
  clearCanvasReservation,
  setAdminOnlyMode,
} = require("../services/runtime-state-service");
const {
  ensureLocalJobSourceFile,
  ensureLocalJobAssetFile,
  streamJobAssetFromS3,
  streamObjectKeyFromS3,
  deleteObjectKeyFromS3,
  mirrorCaseArtifactFile,
  getMimeType,
} = require("../services/s3-artifact-service");
const {
  listCasesForUser,
  getCaseById,
  getCaseForUser,
  listCaseArtifacts,
  getCaseArtifact,
  deleteCaseArtifact,
  recordCaseArtifacts,
} = require("../services/case-service");
const {
  ensureCanvasStorage,
  createCanvasSourceSession,
  createCanvasEditSession,
  createCanvasAspectChangeSession,
  readCanvasSession,
  buildInlineCanvasSourcePayload,
  getCanvasAssetPath,
  buildCanvasAssetUrl,
  updateCanvasWorkspaceSource,
  revertCanvasWorkspaceToPreviousVersion,
  revertCanvasWorkspaceToOriginal,
} = require("../services/canvas-service");
const {
  ensureCanvasV2Storage,
  createCanvasV2Workspace,
  readCanvasV2Workspace,
  getCanvasV2AssetPath,
  buildInlineCanvasV2SourcePayload,
  buildInlineCanvasV2MaskPayload,
  updateCanvasV2Mask,
  clearCanvasV2Mask,
  updateCanvasV2WorkspaceImage,
  undoCanvasV2Workspace,
  redoCanvasV2Workspace,
  revertCanvasV2WorkspaceToOriginal,
  extendCanvasV2Workspace,
} = require("../services/canvas-v2-service");
const {
  readFusionSession,
  getFusionAssetPath,
  buildFusionAssetUrl,
  FUSION_ASPECT_RATIO_CHOICES,
} = require("../services/fusion-service");
const {
  getQwenQualityAssetPath,
} = require("../services/qwen-quality-service");
const { createZipArchive } = require("../services/zip-service");
const {
  readI2VSession,
  getI2VAssetPath,
  I2V_ASPECT_RATIO_CHOICES,
} = require("../services/i2v-service");
const {
  readAudioSession,
  getAudioAssetPath,
} = require("../services/audio-service");
const {
  I2V_SCENARY_MIN_SOURCE_IMAGES,
  I2V_SCENARY_MAX_SOURCE_IMAGES,
  createI2VScenaryDraft,
  getI2VScenaryDraft,
  getI2VScenaryDraftFramePath,
  updateI2VScenaryDraft,
  deleteI2VScenaryDraft,
} = require("../services/i2v-scenary-draft-service");
const {
  isReportButtonEnabled,
  createBoardReport,
} = require("../services/report-service");
const {
  ensureUploadCenterStorage,
  readUploadCenterAsset,
  readUploadCenterFolder,
  listUploadCenterAssetsForUser,
  listUploadCenterFoldersForUser,
  createUploadCenterFolder,
  createUploadCenterAssets,
  deleteUploadCenterAsset,
  deleteUploadCenterAssets,
  moveUploadCenterAssetToFolder,
  renameUploadCenterAsset,
  getUploadCenterAssetOriginalPath,
  getUploadCenterAssetThumbPath,
  copyUploadCenterAssetToTemp,
} = require("../services/upload-center-service");

const router = express.Router();
const ALLOWED_ASSET_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".bmp", ".mp4", ".glb"]);
const IMAGE_UPLOAD_LIMIT_BYTES = 50 * 1024 * 1024;
const I2V_GENERATION_PROFILE_OPTIONS = [
  { id: "standard", label: "Standard · 25 / 49 / 81 / 121 / 161 total frames" },
  { id: "high_fps", label: "High Frame Count · 49 / 97 / 161 / 241 / 321 total frames" },
  { id: "fast_gen_8", label: "Fast Gen · 8 fps based" },
  { id: "fast_gen_16", label: "Fast Gen · 16 fps based" },
];
const AUDIO_LANGUAGE_OPTIONS = [
  { id: "en", label: "English" },
  { id: "ja", label: "Japanese" },
  { id: "zh", label: "Chinese" },
  { id: "es", label: "Spanish" },
  { id: "de", label: "German" },
  { id: "fr", label: "French" },
  { id: "pt", label: "Portuguese" },
  { id: "ru", label: "Russian" },
  { id: "it", label: "Italian" },
  { id: "nl", label: "Dutch" },
  { id: "pl", label: "Polish" },
  { id: "tr", label: "Turkish" },
  { id: "vi", label: "Vietnamese" },
  { id: "cs", label: "Czech" },
  { id: "fa", label: "Persian (Farsi)" },
  { id: "id", label: "Indonesian" },
  { id: "ko", label: "Korean" },
  { id: "uk", label: "Ukrainian" },
  { id: "hu", label: "Hungarian" },
  { id: "ar", label: "Arabic" },
  { id: "sv", label: "Swedish" },
  { id: "ro", label: "Romanian" },
  { id: "el", label: "Greek" },
];
const AUDIO_SPEED_OPTIONS = [
  { id: "slow", label: "Slow" },
  { id: "normal", label: "Normal" },
  { id: "fast", label: "Fast" },
];

const upload = multer({
  dest: paths.tempDir,
  limits: {
    fileSize: IMAGE_UPLOAD_LIMIT_BYTES,
    files: 1,
  },
});

const multiImageUpload = multer({
  dest: paths.tempDir,
  limits: {
    fileSize: IMAGE_UPLOAD_LIMIT_BYTES,
    files: 6,
  },
});

const canvasUpload = multer({
  dest: paths.tempDir,
  limits: {
    fileSize: IMAGE_UPLOAD_LIMIT_BYTES,
    files: 2,
  },
});

const canvasPrefillUpload = multer({
  dest: paths.tempDir,
  limits: {
    fileSize: IMAGE_UPLOAD_LIMIT_BYTES,
    files: 1,
  },
});

const uploadCenterUpload = multer({
  dest: paths.tempDir,
  limits: {
    fileSize: IMAGE_UPLOAD_LIMIT_BYTES,
    files: 24,
  },
});

function parseCheckboxValue(value) {
  if (value === true || value === 1) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.some((entry) => parseCheckboxValue(entry));
  }
  const normalized = String(value || "").trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "on" || normalized === "yes";
}

const loraUpload = multer({
  dest: paths.tempDir,
  limits: {
    fileSize: 4 * 1024 * 1024 * 1024,
    files: 1,
  },
  fileFilter: (_req, file, callback) => {
    const extension = path.extname(String(file.originalname || "").trim()).toLowerCase();
    if (!ALLOWED_LORA_EXTENSIONS.has(extension)) {
      callback(new AppError("Only .safetensors LoRA files are supported.", 400));
      return;
    }
    callback(null, true);
  },
});

function asyncHandler(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function isFetchRequest(req) {
  return String(req.get("X-Requested-With") || "").toLowerCase() === "fetch";
}

function getSiteBase(req) {
  return req?.baseUrl === "/m" ? "/m" : "";
}

function sitePath(req, target = "/") {
  const normalized = String(target || "").trim() || "/";
  if (!normalized.startsWith("/")) {
    return normalized;
  }
  const base = getSiteBase(req);
  if (!base) {
    return normalized;
  }
  if (normalized === base || normalized.startsWith(`${base}/`)) {
    return normalized;
  }
  return `${base}${normalized}`;
}

function getBaseViewModel(req) {
  return {
    appName: appConfig.appName,
    shortName: appConfig.shortName,
    formatDate,
    currentUser: req?.currentUser || null,
    canUseCanvasEditor: canUseCanvasEditor(req?.currentUser || null),
    canUseImageFusion: canUseImageFusion(req?.currentUser || null),
    canUseI2V: canUseI2V(req?.currentUser || null),
    canUseI23D: canUseI23D(req?.currentUser || null),
    isMobileSite: getSiteBase(req) === "/m",
    siteBase: getSiteBase(req),
    sitePath: (target = "/") => sitePath(req, target),
  };
}

async function assertBackendNotInMaintenanceMode() {
  if (await isBackendMaintenanceActive()) {
    throw new AppError("Maintenance Mode active.", 503);
  }
}

async function assertAdminOnlyModeAllowsGeneration(user) {
  const runtimeState = await getRuntimeState();
  const adminOnlyMode = runtimeState.adminOnlyMode || { active: false };
  if (adminOnlyMode.active && user?.role !== "admin") {
    throw new AppError(
      `Admin-only mode active. Generative actions are reserved for ${adminOnlyMode.enabledByUsername || "the administrator"}.`,
      423
    );
  }
}

async function assertGenerativeActionAllowed(user) {
  await assertBackendNotInMaintenanceMode();
  await assertAdminOnlyModeAllowsGeneration(user);
  await assertCanvasReservationAllowsGeneration(user);
}

async function assertCanvasPipelineIdle() {
  const jobs = await listJobs();
  const blockingJob = jobs.find((job) =>
    job &&
    (job.status === "running" || job.status === "queued" || job.status === "queued_for_review")
  );
  if (!blockingJob) {
    return null;
  }
  throw new AppError(
    `Canvas is temporarily unavailable while ${blockingJob.title || blockingJob.type || "another job"} is using the generation queue.`,
    423
  );
}

async function getCanvasReservationForRequest() {
  const runtimeState = await getRuntimeState();
  return runtimeState.canvasReservation || {
    active: false,
    ownerUserId: "",
    ownerUsername: "",
    reservedAt: "",
  };
}

async function assertCanvasReservationAllowsGeneration(user) {
  const reservation = await getCanvasReservationForRequest();
  if (!reservation.active) {
    return reservation;
  }
  if (String(reservation.ownerUserId || "").trim() === String(user?.id || "").trim()) {
    return reservation;
  }
  throw new AppError(
    `Canvas session reserved by ${reservation.ownerUsername || "another user"}.`,
    423
  );
}

function getSingleModelCheckpoint() {
  const fallback =
    String(appConfig.singleModelCheckpoint || "").trim() ||
    String(appConfig.qwenRapidAioDefaultCheckpoint || "").trim() ||
    String(appConfig.comfyDefaultCheckpoint || "").trim();
  return getDefaultCheckpointForPipelineSync("i2i", fallback);
}

function getGeneratorModelOptions() {
  const pipelineEntries = getPipelineEntriesSync("t2i", { activeOnly: true });
  if (!pipelineEntries.length) {
    return Array.isArray(appConfig.generatorModelProfiles)
      ? appConfig.generatorModelProfiles
          .filter((item) => String(item?.checkpoint || "").trim())
          .map((item) => ({
            ...item,
            category: String(item?.category || "").trim().toLowerCase(),
          }))
      : [];
  }

  const availableEntries = pipelineEntries.filter((entry) => entry.isAvailable === true);
  const displayEntries = availableEntries.length > 0 ? availableEntries : pipelineEntries;

  return displayEntries.map((entry) => ({
    id: entry.modelProfileId || entry.checkpointName,
    label: entry.displayName || entry.checkpointName,
    checkpoint: entry.checkpointName,
    category: String(entry.category || "").trim().toLowerCase(),
    isAvailable: entry.isAvailable === true,
    priority: entry.priority,
  }));
}

function resolveRequestedGeneratorModel(requestedCheckpoint) {
  try {
    const fallback = getGeneratorModelOptions()[0]?.checkpoint || getSingleModelCheckpoint();
    return resolveRequestedCheckpointForPipelineSync("t2i", requestedCheckpoint, fallback);
  } catch {
    throw new AppError("Invalid generator model.", 400);
  }
}

function getSingleModelCategory() {
  const checkpoint = getSingleModelCheckpoint();
  const snapshot = getCheckpointRegistrySnapshot();
  const entry = snapshot.entries.find(
    (item) => String(item.checkpointName || "").trim() === String(checkpoint || "").trim()
  );
  return (
    String(entry?.category || "").trim().toLowerCase() ||
    String(appConfig.singleModelCategory || "").trim().toLowerCase()
  );
}

function getI2VModelCategory() {
  return "ltx";
}

function assertSelectedLorasMatchCategory(selectedLoras, expectedCategory, errorMessage) {
  const normalizedExpected = String(expectedCategory || "").trim().toLowerCase();
  if (!normalizedExpected) {
    return;
  }
  const entries = Array.isArray(selectedLoras) ? selectedLoras : [];
  if (
    entries.some((item) => String(item?.category || "").trim().toLowerCase() !== normalizedExpected)
  ) {
    throw new AppError(errorMessage, 400);
  }
}

function normalizeFormValueArray(value) {
  if (Array.isArray(value)) {
    return value;
  }
  if (value === undefined || value === null) {
    return [];
  }
  return [value];
}

function parseRequestedI2VLoraSelections(body, suffix = "") {
  const normalizedSuffix = String(suffix || "");
  const loraIds = normalizeFormValueArray(
    normalizedSuffix
      ? body?.[`loraIds${normalizedSuffix}`]
      : body?.loraIds ?? body?.loraId
  );
  const loraWeights = normalizeFormValueArray(
    normalizedSuffix ? body?.[`loraWeights${normalizedSuffix}`] : body?.loraWeights
  );
  const loraTriggerSelections = normalizeFormValueArray(
    normalizedSuffix
      ? body?.[`loraTriggerSelections${normalizedSuffix}`]
      : body?.loraTriggerSelections ?? body?.loraTriggerSelection
  );

  return loraIds.map((id, index) => ({
    id: String(id || "").trim(),
    weight: loraWeights[index],
    selectedTrigger: loraTriggerSelections[index],
  }));
}

async function requireI2VScenaryDraftAccess(req, draftId) {
  const draft = await getI2VScenaryDraft(draftId);
  if (!draft) {
    throw new AppError("Scenary draft not found.", 404);
  }
  if (
    req.currentUser?.role !== "admin" &&
    String(draft.ownerUserId || "").trim() !== String(req.currentUser?.id || "").trim()
  ) {
    throw new AppError("Scenary draft not found.", 404);
  }
  return draft;
}

function getGeneratorModelCategory(checkpoint) {
  const normalizedCheckpoint = String(checkpoint || "").trim();
  const selected = getGeneratorModelOptions().find(
    (item) => String(item.checkpoint || "").trim() === normalizedCheckpoint
  );
  if (selected) {
    return String(selected.category || "").trim().toLowerCase();
  }

  const snapshot = getCheckpointRegistrySnapshot();
  const registryEntry = snapshot.entries.find(
    (entry) => String(entry.checkpointName || "").trim() === normalizedCheckpoint
  );
  return String(registryEntry?.category || "").trim().toLowerCase();
}

function getStyleOptions() {
  return Array.isArray(appConfig.stylePresets) ? appConfig.stylePresets : [];
}

function resolveSelectedStylePreset(stylePresetId) {
  const requestedId = String(stylePresetId || "").trim();
  return getStyleOptions().find((item) => String(item.id || "") === requestedId) || getStyleOptions()[0] || { id: "", label: "No Style Preset", prompt: "" };
}

function parsePositiveIntegerInput(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return 0;
  }
  return Math.floor(parsed);
}

function parseJsonInput(value, fallback = null) {
  if (typeof value !== "string") {
    return fallback;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return fallback;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return fallback;
  }
}

function encodeReusePayload(payload) {
  try {
    const json = JSON.stringify(payload && typeof payload === "object" ? payload : {});
    return Buffer.from(json, "utf8").toString("base64url");
  } catch {
    return "";
  }
}

function decodeReusePayload(value) {
  const encoded = String(value || "").trim();
  if (!encoded) {
    return null;
  }
  try {
    const json = Buffer.from(encoded, "base64url").toString("utf8");
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function normalizeReusableLorasFromMetadata(metadata) {
  const source = Array.isArray(metadata?.loras)
    ? metadata.loras
    : metadata?.loraId && metadata?.loraBackendFileName
      ? [
          {
            id: metadata.loraId,
            backendFileName: metadata.loraBackendFileName,
            trigger: metadata.loraTrigger,
            weight: 1,
          },
        ]
      : [];
  return source
    .map((item) => ({
      id: String(item?.id || "").trim(),
      weight: Number.isFinite(Number(item?.weight)) ? Number(item.weight) : 1,
      trigger: String(item?.trigger || "").trim(),
    }))
    .filter((item) => item.id);
}

function splitLoraTriggers(value) {
  return String(value || "")
    .split(",")
    .map((item) => String(item || "").trim())
    .filter(Boolean);
}

function clampReusableLoraWeight(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return 1;
  }
  return Math.max(0, Math.min(2, Math.round(numeric * 100) / 100));
}

function buildReuseRedirectFromJob(job) {
  const metadata = job?.metadata && typeof job.metadata === "object" ? job.metadata : {};
  const loras = normalizeReusableLorasFromMetadata(metadata);

  if (job.type === "generate-solo" || job.type === "generate-batch") {
    const prompts = Array.isArray(metadata.prompts)
      ? metadata.prompts.map((item) => String(item || "").trim()).filter(Boolean)
      : [];
    const hasManualPrompt = String(metadata.prompt || "").trim().length > 0;
    const hasPromptList = String(metadata.promptListId || "").trim().length > 0;
    const promptSource =
      job.type === "generate-solo" ||
      String(metadata.promptSource || "").trim() === "manual" ||
      prompts.length > 0 ||
      (hasManualPrompt && !hasPromptList)
        ? "manual"
        : "prompt-list";
    return {
      targetPath: "/generate",
      payload: {
        promptSource,
        promptListId: String(metadata.promptListId || "").trim(),
        prompt: promptSource === "manual" ? String(metadata.prompt || prompts[0] || "").trim() : "",
        imageCount: promptSource === "manual" ? Math.max(1, prompts.length || 1) : 1,
        stylePresetId: String(metadata.stylePresetId || "").trim(),
        customTag: String(metadata.customTag || "").trim(),
        aspectRatio: String(metadata.aspectRatio || "").trim(),
        model: String(metadata.model || "").trim(),
        loras,
      },
    };
  }

  if (job.type === "expand") {
    const prompts = Array.isArray(metadata.prompts)
      ? metadata.prompts.map((item) => String(item || "").trim()).filter(Boolean)
      : [];
    const hasManualPrompt = String(metadata.prompt || "").trim().length > 0;
    const hasPromptList = String(metadata.promptListId || "").trim().length > 0;
    const promptSource =
      String(metadata.promptSource || "").trim() === "manual" ||
      prompts.length > 0 ||
      (hasManualPrompt && !hasPromptList)
        ? "manual"
        : "prompt-list";
    return {
      targetPath: "/expand",
      payload: {
        promptSource,
        promptListId: String(metadata.promptListId || "").trim(),
        prompt: promptSource === "manual" ? String(metadata.prompt || prompts[0] || "").trim() : "",
        imageCount: promptSource === "manual" ? Math.max(1, prompts.length || 1) : 1,
        stylePresetId: String(metadata.stylePresetId || "").trim(),
        customTag: String(metadata.customTag || "").trim(),
        expandOnly: metadata.expandOnly === true,
        preserveSourceRatio: metadata.preserveSourceRatio === true,
        sourceWidth: Number.isFinite(Number(metadata.sourceWidth)) ? Number(metadata.sourceWidth) : "",
        sourceHeight: Number.isFinite(Number(metadata.sourceHeight)) ? Number(metadata.sourceHeight) : "",
        loras,
      },
    };
  }

  if (job.type === "i2v") {
    return {
      targetPath: "/i2v",
      payload: {
        prompt: String(metadata.prompt || "").trim(),
        modelProfileId: String(metadata.modelProfileId || "").trim(),
        targetAspectRatio:
          String(metadata.requestedAspectRatio || "").trim() ||
          String(metadata.aspectRatio || "").trim(),
        keepInputResolution: metadata.keepInputResolution === true,
        durationPreset: String(metadata.durationPreset || "short").trim(),
        generationProfileId: String(metadata.generationProfileId || "standard").trim(),
        audioMode: String(metadata.audioMode || "none").trim(),
        loras,
      },
    };
  }

  if (job.type === "i23d") {
    return {
      targetPath: "/i23d",
      payload: {
        modelProfileId: String(metadata.modelProfileId || "").trim(),
        shapeResolution: Number(metadata.shapeResolution) || 3072,
        meshDetail: Number(metadata.meshDetail) || 256,
        surfaceThreshold: Number.isFinite(Number(metadata.surfaceThreshold))
          ? Number(metadata.surfaceThreshold)
          : 0.6,
      },
    };
  }

  if (job.type === "t23d") {
    return {
      targetPath: "/t23d",
      payload: {
        prompt: String(metadata.prompt || "").trim(),
        modelProfileId: String(metadata.modelProfileId || "").trim(),
        shapeResolution: Number(metadata.shapeResolution) || 3072,
        meshDetail: Number(metadata.meshDetail) || 256,
        surfaceThreshold: Number.isFinite(Number(metadata.surfaceThreshold))
          ? Number(metadata.surfaceThreshold)
          : 0.6,
      },
    };
  }

  return null;
}

function isImageAssetPath(filePath) {
  const extension = path.extname(String(filePath || "").trim()).toLowerCase();
  return [".png", ".jpg", ".jpeg", ".webp", ".bmp"].includes(extension);
}

function isVideoAssetPath(filePath) {
  const extension = path.extname(String(filePath || "").trim()).toLowerCase();
  return extension === ".mp4";
}

function getAssetMimeType(filePath) {
  const extension = path.extname(String(filePath || "").trim()).toLowerCase();
  switch (extension) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".bmp":
      return "image/bmp";
    case ".mp4":
      return "video/mp4";
    case ".glb":
      return "model/gltf-binary";
    default:
      return "application/octet-stream";
  }
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildGalleryPlaceholderDataUrl(kind = "asset") {
  const label = kind === "video" ? "VIDEO" : kind === "3d" ? "3D" : "ASSET";
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="640" height="640" viewBox="0 0 640 640">
      <defs>
        <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="#20262d"/>
          <stop offset="100%" stop-color="#39424d"/>
        </linearGradient>
      </defs>
      <rect width="640" height="640" fill="url(#bg)"/>
      <rect x="172" y="250" width="296" height="140" rx="24" fill="rgba(255,255,255,0.9)"/>
      <text x="320" y="335" text-anchor="middle" font-family="Arial, sans-serif" font-size="54" font-weight="700" fill="#111">${label}</text>
    </svg>
  `.trim();
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

async function readStableImageAsset(filePath, options = {}) {
  const attempts = Number.isInteger(options.attempts) ? options.attempts : 8;
  const delayMs = Number.isFinite(options.delayMs) ? Math.max(0, options.delayMs) : 180;
  let lastError = null;

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const initialStats = await fs.stat(filePath);
      if (!Number.isFinite(Number(initialStats?.size)) || Number(initialStats.size) <= 0) {
        throw new Error("Image asset size is not stable yet.");
      }
      await wait(Math.min(delayMs, 120));
      const confirmStats = await fs.stat(filePath);
      if (Number(confirmStats?.size) !== Number(initialStats?.size)) {
        throw new Error("Image asset is still growing.");
      }
      const buffer = await fs.readFile(filePath);
      // Force a full decode pass. Metadata-only checks can succeed while the file
      // is still being written, which leads to transient 500s when the browser
      // requests the image immediately after it appears in the gallery.
      await sharp(buffer).toBuffer();
      return buffer;
    } catch (error) {
      lastError = error;
      if (attempt < attempts - 1) {
        await wait(delayMs);
      }
    }
  }

  throw lastError || new Error("Unable to read stable image asset.");
}

async function statStableFileAsset(filePath, options = {}) {
  const attempts = Number.isInteger(options.attempts) ? options.attempts : 3;
  const delayMs = Number.isFinite(options.delayMs) ? Math.max(0, options.delayMs) : 80;
  let lastError = null;

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const initialStats = await fs.stat(filePath);
      const initialSize = Number(initialStats?.size);
      if (!Number.isFinite(initialSize) || initialSize <= 0) {
        throw new Error("Asset file is empty.");
      }
      await wait(Math.min(delayMs, 80));
      const confirmStats = await fs.stat(filePath);
      if (
        Number(confirmStats?.size) !== initialSize ||
        Math.floor(Number(confirmStats?.mtimeMs) || 0) !== Math.floor(Number(initialStats?.mtimeMs) || 0)
      ) {
        throw new Error("Asset file is still changing.");
      }
      return confirmStats;
    } catch (error) {
      lastError = error;
      if (attempt < attempts - 1) {
        await wait(delayMs);
      }
    }
  }

  throw lastError || new Error("Asset file is not stable.");
}

async function isStableFileAsset(filePath, options = {}) {
  try {
    await statStableFileAsset(filePath, options);
    return true;
  } catch {
    return false;
  }
}

function setAssetCacheHeaders(res, { cacheable = false } = {}) {
  res.set(
    "Cache-Control",
    cacheable
      ? "public, max-age=31536000, immutable"
      : "private, no-cache, max-age=0, must-revalidate"
  );
}

async function sendStableMediaAsset(res, filePath, options = {}) {
  const stats = await statStableFileAsset(filePath, {
    attempts: options.attempts,
    delayMs: options.delayMs,
  });
  res.type(getAssetMimeType(filePath));
  setAssetCacheHeaders(res, { cacheable: options.cacheable === true });
  if (Number.isFinite(Number(stats?.size))) {
    res.set("Content-Length", String(Number(stats.size)));
  }
  if (Number.isFinite(Number(stats?.mtimeMs))) {
    res.set("Last-Modified", new Date(Number(stats.mtimeMs)).toUTCString());
    res.set("ETag", `"${Number(stats.size)}-${Math.floor(Number(stats.mtimeMs))}"`);
  }
  await new Promise((resolve, reject) => {
    const stream = nodeFs.createReadStream(filePath);
    stream.on("error", reject);
    res.on("close", resolve);
    res.on("finish", resolve);
    stream.pipe(res);
  });
}

async function sendStableImageAsset(res, filePath, options = {}) {
  await sendStableMediaAsset(res, filePath, options);
}

async function isStableImageAsset(filePath, options = {}) {
  try {
    await readStableImageAsset(filePath, options);
    return true;
  } catch {
    return false;
  }
}

function buildResponseFileNameFromImage(fileName) {
  return String(fileName || "").replace(
    /_result\.(png|jpg|jpeg|webp|bmp)$/i,
    "_response.json"
  );
}

async function listJobsForRequest(req, options = {}) {
  const includeArchived = options.includeArchived === true;
  const jobs = await filterJobsForUser(req.currentUser, await listJobs());
  return includeArchived ? jobs : jobs.filter((job) => !job.isArchived);
}

async function enrichJobsForAdminDisplay(req, jobs) {
  if (req.currentUser?.role !== "admin") {
    return jobs;
  }

  const users = await listUsers();
  const usersById = new Map(users.map((user) => [String(user.id || ""), user.username || "unknown"]));
  return jobs.map((job) => ({
    ...job,
    ownerUsername:
      job.ownerUserId && usersById.has(String(job.ownerUserId))
        ? usersById.get(String(job.ownerUserId))
        : "",
  }));
}

async function resolveUploadCenterAssetForRequest(req, assetId) {
  const normalizedAssetId = String(assetId || "").trim();
  if (!normalizedAssetId) {
    return null;
  }
  const asset = await readUploadCenterAsset(normalizedAssetId);
  if (
    req.currentUser?.role !== "admin" &&
    String(asset.ownerUserId || "").trim() !== String(req.currentUser?.id || "").trim()
  ) {
    throw new AppError("Upload Center asset not found.", 404);
  }
  return asset;
}

async function importCanvasSourceToUploadCenter(req, { sourceImagePath, sourceImageName, sourceMimeType = "", sourceFileSize = 0 }) {
  const ownerUserId = String(req.currentUser?.id || "").trim();
  if (!ownerUserId) {
    throw new AppError("Canvas source owner is missing.", 400);
  }
  const normalizedName = String(sourceImageName || "").trim() || "canvas-source.png";
  const extension = path.extname(normalizedName).toLowerCase() || ".png";
  const tempImportPath = path.join(
    paths.tempDir,
    `canvas-source-import-${Date.now()}-${Math.random().toString(16).slice(2)}${extension}`
  );
  await fs.copyFile(sourceImagePath, tempImportPath);
  let effectiveSize = Number(sourceFileSize) || 0;
  if (!effectiveSize) {
    const stats = await fs.stat(tempImportPath).catch(() => null);
    effectiveSize = Number(stats?.size || 0);
  }
  try {
    const createdAssets = await createUploadCenterAssets({
      ownerUserId,
      imageFiles: [
        {
          path: tempImportPath,
          originalname: normalizedName,
          mimetype: String(sourceMimeType || "").trim() || "image/png",
          size: effectiveSize,
        },
      ],
      folderId: "",
    });
    const createdAsset = createdAssets?.[0] || null;
    if (!createdAsset?.id) {
      throw new AppError("Failed to import canvas source into File Center.", 500);
    }
    return {
      sourceUploadCenterAssetId: String(createdAsset.id || "").trim(),
      sourceCaseId: String(createdAsset.caseId || "").trim(),
    };
  } finally {
    await fs.rm(tempImportPath, { force: true }).catch(() => null);
  }
}

async function resolveCanvasSourceCaseContext(req, { sourceUploadCenterAssetId, sourceImagePath, sourceImageName, sourceMimeType = "", sourceFileSize = 0 }) {
  const normalizedAssetId = String(sourceUploadCenterAssetId || "").trim();
  if (normalizedAssetId) {
    const asset = await resolveUploadCenterAssetForRequest(req, normalizedAssetId);
    return {
      sourceUploadCenterAssetId: normalizedAssetId,
      sourceCaseId: String(asset?.caseId || "").trim(),
    };
  }
  return importCanvasSourceToUploadCenter(req, {
    sourceImagePath,
    sourceImageName,
    sourceMimeType,
    sourceFileSize,
  });
}

async function resolveUploadCenterFolderForRequest(req, folderId) {
  const normalizedFolderId = String(folderId || "").trim();
  if (!normalizedFolderId) {
    return null;
  }
  const folder = await readUploadCenterFolder(normalizedFolderId);
  if (
    req.currentUser?.role !== "admin" &&
    String(folder.ownerUserId || "").trim() !== String(req.currentUser?.id || "").trim()
  ) {
    throw new AppError("Upload Center folder not found.", 404);
  }
  return folder;
}

function getUploadCenterRedirectQuery(req, ownerUserId = "") {
  const query = new URLSearchParams();
  if (
    req.currentUser?.role === "admin" &&
    ownerUserId &&
    String(ownerUserId || "").trim() !== String(req.currentUser?.id || "").trim()
  ) {
    query.set("userId", String(ownerUserId || "").trim());
  }
  const folderId = typeof req.query.folderId === "string" ? String(req.query.folderId || "").trim() : "";
  if (folderId) {
    query.set("folderId", folderId);
  }
  const queryString = query.toString();
  return queryString ? `?${queryString}` : "";
}

function parseUploadCenterAssetIdsFromBody(body = {}) {
  const asArray = (value) => {
    if (Array.isArray(value)) {
      return value;
    }
    if (typeof value === "string") {
      return [value];
    }
    return [];
  };
  const commaSeparated = asArray(body.assetIds).flatMap((value) => String(value || "").split(","));
  const repeated = asArray(body.assetId);
  return [...commaSeparated, ...repeated]
    .map((value) => String(value || "").trim())
    .filter(Boolean);
}

async function buildUploadCenterPrefillSource(req, queryKey = "uploadCenterAssetId") {
  const uploadCenterAssetId =
    typeof req.query[queryKey] === "string" ? String(req.query[queryKey] || "").trim() : "";
  if (!uploadCenterAssetId) {
    return null;
  }
  const asset = await resolveUploadCenterAssetForRequest(req, uploadCenterAssetId);
  if (!asset) {
    return null;
  }
  return {
    uploadCenterAssetId: asset.id,
    fileName: asset.originalName,
    previewUrl: sitePath(req, `/upload-center/assets/${encodeURIComponent(asset.id)}`),
    thumbUrl: sitePath(req, `/upload-center/assets/${encodeURIComponent(asset.id)}?variant=thumb`),
    assetUrl: sitePath(req, `/upload-center/assets/${encodeURIComponent(asset.id)}`),
    ownerUserId: asset.ownerUserId,
  };
}

async function buildFusionPrefillSources(req) {
  const [basePrefillSource, referencePrefillSource] = await Promise.all([
    buildUploadCenterPrefillSource(req, "baseUploadCenterAssetId"),
    buildUploadCenterPrefillSource(req, "referenceUploadCenterAssetId"),
  ]);
  return {
    basePrefillSource,
    referencePrefillSource,
  };
}

async function getUploadCenterViewUser(req) {
  const users = await listUsers();
  const currentUserId = String(req.currentUser?.id || "").trim();
  const requestedUserId =
    req.currentUser?.role === "admin" && typeof req.query.userId === "string"
      ? String(req.query.userId || "").trim()
      : currentUserId;
  const currentUserRecord =
    users.find((user) => String(user.id || "").trim() === currentUserId) || null;
  const targetUser =
    users.find((user) => String(user.id || "").trim() === requestedUserId) ||
    currentUserRecord ||
    (currentUserId ? { id: currentUserId, username: req.currentUser?.username || "user" } : null);
  if (!targetUser) {
    throw new AppError("Upload Center user not found.", 404);
  }
  return {
    targetUser,
    users,
    isForeignView:
      req.currentUser?.role === "admin" &&
      String(targetUser.id || "").trim() !== currentUserId,
  };
}

async function resolveCaseForRequest(req, caseId) {
  const normalizedCaseId = String(caseId || "").trim();
  if (!normalizedCaseId) {
    throw new AppError("Case not found.", 404);
  }

  if (req.currentUser?.role === "admin") {
    const caseEntry = await getCaseById(normalizedCaseId);
    if (!caseEntry) {
      throw new AppError("Case not found.", 404);
    }
    return caseEntry;
  }

  const caseEntry = await getCaseForUser(normalizedCaseId, req.currentUser?.id);
  if (!caseEntry) {
    throw new AppError("Case not found.", 404);
  }
  return caseEntry;
}

async function buildExpandPrefillSource(req) {
  const uploadCenterPrefill = await buildUploadCenterPrefillSource(req);
  if (uploadCenterPrefill) {
    return uploadCenterPrefill;
  }
  const sourceJobId = typeof req.query.sourceJobId === "string" ? req.query.sourceJobId : "";
  const sourcePath = typeof req.query.sourcePath === "string" ? req.query.sourcePath : "";
  const sourceCanvasSessionId =
    typeof req.query.sourceCanvasSessionId === "string" ? req.query.sourceCanvasSessionId : "";
  const sourceCanvasFile =
    typeof req.query.sourceCanvasFile === "string" ? req.query.sourceCanvasFile : "";

  if (sourceCanvasSessionId && sourceCanvasFile) {
    const session = await readCanvasSession(sourceCanvasSessionId);
    if (
      req.currentUser?.role !== "admin" &&
      String(session.ownerUserId || "").trim() !== String(req.currentUser?.id || "").trim()
    ) {
      return null;
    }
    return {
      sourceCanvasSessionId,
      sourceCanvasFile,
      previewUrl: sitePath(req, buildCanvasAssetUrl(sourceCanvasSessionId, sourceCanvasFile)),
      fileName: path.posix.basename(sourceCanvasFile),
    };
  }

  if (!sourceJobId || !sourcePath) {
    return null;
  }

  await requireJobAccess(req.currentUser, sourceJobId);
  const sourceJob = await getJob(sourceJobId);
  const resolvedAsset = resolveAssetPath(sourceJob.outputDir, sourcePath);
  if (!resolvedAsset) {
    return null;
  }

  const preview = await buildPreviewAsset(req, sourceJob, {
    outputFile: resolvedAsset.absolutePath,
    prompt: "",
    finalPrompt: "",
    index: null,
  });
  if (!preview) {
    return null;
  }

  return {
    sourceJobId,
    sourcePath: resolvedAsset.relativePath,
    previewUrl: preview.url,
    fileName: path.posix.basename(resolvedAsset.relativePath),
  };
}

async function getAuthorizedJob(req, jobId) {
  await requireJobAccess(req.currentUser, jobId);
  return getJob(jobId);
}

async function rebuildI2VScenaryDraftFromJob(req, job) {
  const metadata = job?.metadata && typeof job.metadata === "object" ? job.metadata : {};
  const frameFileNames = Array.isArray(metadata.frameFileNames)
    ? metadata.frameFileNames.map((item) => String(item || "").trim()).filter(Boolean)
    : [];
  if (frameFileNames.length < I2V_SCENARY_MIN_SOURCE_IMAGES) {
    throw new AppError("Scenary job is missing source frame metadata.", 400);
  }

  const tempCopies = [];
  try {
    const imageFiles = [];
    for (const fileName of frameFileNames) {
      const sourcePath = path.join(paths.uploadsDir, job.id, fileName);
      try {
        await fs.access(sourcePath);
      } catch {
        const restored = await ensureLocalJobSourceFile(job.id, fileName, sourcePath);
        if (!restored) {
          throw new AppError(`Scenary source frame not found: ${fileName}`, 404);
        }
      }
      const extension = path.extname(fileName) || ".png";
      const tempPath = path.join(
        paths.tempDir,
        `reuse-${job.id}-${Date.now()}-${Math.random().toString(16).slice(2)}${extension}`
      );
      await fs.copyFile(sourcePath, tempPath);
      tempCopies.push(tempPath);
      imageFiles.push({
        path: tempPath,
        originalname: path.basename(fileName),
        mimetype: getAssetMimeType(fileName),
      });
    }

    const draft = await createI2VScenaryDraft({
      imageFiles,
      ownerUserId: req.currentUser.id,
    });
    const transitions = Array.isArray(metadata.transitions) ? metadata.transitions : [];
    const transitionPayload = {};
    transitions.forEach((transition, index) => {
      const fieldIndex = index + 1;
      transitionPayload[`duration_${fieldIndex}`] = Number(transition?.durationSeconds) || 6;
      transitionPayload[`prompt_${fieldIndex}`] = String(transition?.prompt || "").trim();
      transitionPayload[`loras_${fieldIndex}`] = normalizeReusableLorasFromMetadata({
        loras: transition?.loras,
      }).map((item) => ({
        id: item.id,
        weight: clampReusableLoraWeight(item.weight),
        trigger: splitLoraTriggers(item.trigger).join(", "),
      }));
    });
    await updateI2VScenaryDraft(draft.id, {
      modelProfileId: String(metadata.modelProfileId || "").trim(),
      targetAspectRatio:
        String(metadata.requestedAspectRatio || "").trim() ||
        String(metadata.aspectRatio || "").trim() ||
        "auto",
      keepInputResolution: metadata.keepInputResolution === true,
      audioMode: String(metadata.audioMode || "none").trim(),
      fps: Number(metadata.fps) || 8,
      interpolationTargetFps: Number(metadata.interpolationTargetFps) || 0,
      ...transitionPayload,
    });
    return draft;
  } finally {
    await Promise.all(
      tempCopies.map((filePath) => fs.rm(filePath, { force: true }).catch(() => null))
    );
  }
}

async function buildCanvasPrefillSource(req) {
  const uploadCenterPrefill = await buildUploadCenterPrefillSource(req);
  if (uploadCenterPrefill) {
    return uploadCenterPrefill;
  }
  const sourceJobId = typeof req.query.sourceJobId === "string" ? req.query.sourceJobId : "";
  const sourcePath = typeof req.query.sourcePath === "string" ? req.query.sourcePath : "";
  const sourceFusionSessionId =
    typeof req.query.sourceFusionSessionId === "string" ? req.query.sourceFusionSessionId : "";
  const sourceFusionFile =
    typeof req.query.sourceFusionFile === "string" ? req.query.sourceFusionFile : "";
  if (!sourceJobId || !sourcePath) {
    if (sourceFusionSessionId && sourceFusionFile) {
      const session = await readFusionSession(sourceFusionSessionId);
      if (
        req.currentUser?.role !== "admin" &&
        String(session.ownerUserId || "").trim() !== String(req.currentUser?.id || "").trim()
      ) {
        return null;
      }
      return {
        sourceFusionSessionId,
        sourceFusionFile,
        assetUrl: sitePath(req, buildFusionAssetUrl(sourceFusionSessionId, sourceFusionFile, session.updatedAt || session.createdAt)),
        fileName: path.posix.basename(sourceFusionFile),
      };
    }
    return null;
  }

  await requireJobAccess(req.currentUser, sourceJobId);
  const sourceJob = await getJob(sourceJobId);
  const resolvedAsset = resolveAssetPath(sourceJob.outputDir, sourcePath);
  if (!resolvedAsset) {
    return null;
  }

  return {
    sourceJobId,
    sourcePath: resolvedAsset.relativePath,
    assetUrl: sitePath(
      req,
      `/jobs/${sourceJob.id}/assets?path=${encodeURIComponent(resolvedAsset.relativePath)}`
    ),
    fileName: path.posix.basename(resolvedAsset.relativePath),
  };
}

async function attachInlineCanvasSource(session) {
  if (!session?.id) {
    return session;
  }
  return {
    ...session,
    inlineSource: await buildInlineCanvasSourcePayload(session.id),
  };
}

async function attachInlineCanvasV2Workspace(workspace) {
  if (!workspace?.id) {
    return workspace;
  }
  return {
    ...workspace,
    inlineSource: await buildInlineCanvasV2SourcePayload(workspace.id),
    inlineMask: await buildInlineCanvasV2MaskPayload(workspace.id),
  };
}

async function requireCanvasV2WorkspaceAccess(req, sessionId) {
  const workspace = await readCanvasV2Workspace(sessionId);
  if (
    req.currentUser?.role !== "admin" &&
    String(workspace.ownerUserId || "").trim() !== String(req.currentUser?.id || "").trim()
  ) {
    throw new AppError("Canvas v2 workspace not found.", 404);
  }
  return workspace;
}

async function resolveCanvasV2CaseEntry(req, workspace) {
  if (!workspace || typeof workspace !== "object") {
    return null;
  }

  const explicitCaseId = String(workspace.sourceCaseId || "").trim();
  if (explicitCaseId) {
    return resolveCaseForRequest(req, explicitCaseId).catch(() => null);
  }

  const uploadCenterAssetId = String(workspace.sourceUploadCenterAssetId || "").trim();
  if (uploadCenterAssetId) {
    const asset = await resolveUploadCenterAssetForRequest(req, uploadCenterAssetId).catch(() => null);
    const caseId = String(asset?.caseId || "").trim();
    if (caseId) {
      return resolveCaseForRequest(req, caseId).catch(() => null);
    }
  }

  const sourceJobId = String(workspace.sourceJobId || "").trim();
  if (sourceJobId) {
    await requireJobAccess(req.currentUser, sourceJobId).catch(() => null);
    const sourceJob = await getJob(sourceJobId).catch(() => null);
    const caseId = String(sourceJob?.metadata?.caseId || "").trim();
    if (caseId) {
      return resolveCaseForRequest(req, caseId).catch(() => null);
    }
  }

  return null;
}

async function recordCanvasV2CaseArtifact(req, workspace, { action = "", kind = "canvas_edit" } = {}) {
  const sessionId = String(workspace?.id || "").trim();
  if (!sessionId) {
    return null;
  }
  const caseEntry = await resolveCanvasV2CaseEntry(req, workspace);
  if (!caseEntry?.id) {
    return null;
  }

  const sourcePath = getCanvasV2AssetPath(sessionId, "source.png");
  const sourceJobId = String(workspace?.sourceJobId || "").trim();
  const objectKey = await mirrorCaseArtifactFile(caseEntry.id, sourcePath, {
    jobId: sourceJobId,
    kind,
    fileName: `${sessionId}.png`,
  });
  if (!objectKey) {
    return null;
  }

  let sizeBytes = 0;
  try {
    const stats = await fs.stat(sourcePath);
    sizeBytes = Number(stats?.size || 0);
  } catch {
    sizeBytes = 0;
  }

  await recordCaseArtifacts({
    caseId: caseEntry.id,
    jobId: sourceJobId,
    artifacts: [
      {
        kind,
        s3Key: objectKey,
        fileName: path.basename(sourcePath),
        mimeType: getMimeType(sourcePath),
        sizeBytes,
        metadata: {
          scope: "canvas-v2",
          sessionId,
          action: String(action || "").trim() || null,
          sourceJobId: sourceJobId || null,
          sourceUploadCenterAssetId: String(workspace?.sourceUploadCenterAssetId || "").trim() || null,
        },
      },
    ],
  });

  return objectKey;
}

function mapCanvasV2TaskTypeToCommand(taskType) {
  const normalizedTaskType = String(taskType || "").trim();
  return normalizedTaskType === "change-aspect" ? "canvas-v2-change-aspect" : "canvas-v2-apply";
}

function mapWorkerCommandTaskToCanvasV2Task(task) {
  const type = String(task?.type || "").trim();
  return {
    id: String(task?.id || "").trim(),
    type: type === "canvas-v2-change-aspect" ? "change-aspect" : "apply",
    status: String(task?.status || "queued").trim(),
    sessionId: String(task?.sessionId || task?.result?.sessionId || "").trim(),
    workspaceId: String(task?.workspaceId || task?.result?.workspaceId || "").trim(),
    error: String(task?.error || "").trim(),
    createdAt: String(task?.createdAt || "").trim(),
    updatedAt: String(task?.updatedAt || "").trim(),
    startedAt: String(task?.startedAt || "").trim(),
    finishedAt: String(task?.finishedAt || "").trim(),
  };
}

async function startWorkerCommandTask(commandType, payload) {
  const response = await fetch(
    `${appConfig.workerInternalUrl.replace(/\/$/, "")}/internal/commands`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-MDSO-Internal-Token": appConfig.internalApiToken,
      },
      body: JSON.stringify({
        type: String(commandType || "").trim(),
        user: payload?.user || {},
        payload: payload && typeof payload === "object" ? payload : {},
      }),
    }
  );
  const body = await response.json().catch(() => null);
  if (!response.ok || !body?.ok || !body?.task?.id) {
    throw new AppError(body?.error || "Worker task start failed.", response.status || 500);
  }
  return body.task;
}

async function readWorkerCommandTaskStatusWithRetry(taskId, userId) {
  const normalizedTaskId = String(taskId || "").trim();
  const normalizedUserId = String(userId || "").trim();
  if (!normalizedTaskId || !normalizedUserId) {
    throw new AppError("Worker task status context is incomplete.", 500);
  }

  let lastError = null;
  const attempts = 4;
  const delayMs = 250;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(
        `${appConfig.workerInternalUrl.replace(/\/$/, "")}/internal/commands/${encodeURIComponent(normalizedTaskId)}/status?userId=${encodeURIComponent(normalizedUserId)}`,
        {
          method: "GET",
          headers: {
            "X-MDSO-Internal-Token": appConfig.internalApiToken,
          },
        }
      );

      const payload = await response.json().catch(() => null);
      if (!response.ok || !payload?.ok || !payload?.task) {
        throw new AppError(payload?.error || "Worker task status failed.", response.status || 500);
      }
      return payload.task;
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        await wait(delayMs * attempt);
      }
    }
  }

  if (lastError instanceof AppError) {
    throw lastError;
  }
  throw new AppError(String(lastError?.message || "Worker task status fetch failed."), 503);
}

async function callWorkerInternalApi(method, endpoint, payload = null) {
  const baseUrl = String(appConfig.workerInternalUrl || "").trim().replace(/\/$/, "");
  const internalToken = String(appConfig.internalApiToken || "").trim();
  if (!baseUrl || !internalToken) {
    throw new AppError("Worker internal API is not configured.", 503);
  }

  const requestHeaders = {
    "X-MDSO-Internal-Token": internalToken,
  };
  const requestOptions = {
    method: String(method || "GET").toUpperCase(),
    headers: requestHeaders,
  };
  if (payload && typeof payload === "object") {
    requestHeaders["Content-Type"] = "application/json";
    requestOptions.body = JSON.stringify(payload);
  }

  const response = await fetch(`${baseUrl}${endpoint}`, requestOptions);
  const body = await response.json().catch(() => null);
  if (!response.ok || !body?.ok) {
    throw new AppError(body?.error || "Worker internal request failed.", response.status || 500);
  }
  return body;
}

async function fetchWorkerQueueState() {
  const body = await callWorkerInternalApi("GET", "/internal/jobs/queue-state");
  return body.state || {
    queue: [],
    running: null,
    retained: null,
    counts: { queued: 0, activeRuntime: 0, running: 0, retained: 0 },
    generatedAt: new Date().toISOString(),
  };
}

async function hardRemoveWorkerQueueJob(jobId) {
  const normalizedJobId = String(jobId || "").trim();
  if (!normalizedJobId) {
    throw new AppError("Job id is required.", 400);
  }
  await callWorkerInternalApi(
    "POST",
    `/internal/jobs/${encodeURIComponent(normalizedJobId)}/queue-remove`
  );
}

async function resetWorkerQueueState() {
  await callWorkerInternalApi("POST", "/internal/jobs/queue-reset");
}

async function startCanvasV2WorkerTask(taskType, payload) {
  const task = await startWorkerCommandTask(mapCanvasV2TaskTypeToCommand(taskType), payload);
  return mapWorkerCommandTaskToCanvasV2Task(task);
}

async function readCanvasV2WorkerTaskStatusWithRetry(taskId, userId) {
  const task = await readWorkerCommandTaskStatusWithRetry(taskId, userId);
  return mapWorkerCommandTaskToCanvasV2Task(task);
}

async function waitForWorkerCommandTask(taskId, userId, options = {}) {
  const timeoutMs = Math.max(10000, Number(options.timeoutMs) || appConfig.comfyPollTimeoutMs || 600000);
  const pollIntervalMs = Math.max(250, Number(options.pollIntervalMs) || 1000);
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const task = await readWorkerCommandTaskStatusWithRetry(taskId, userId);
      if (task.status === "succeeded") {
        return task;
      }
      if (task.status === "failed") {
        throw new AppError(String(task.error || "Worker task failed.").trim() || "Worker task failed.", 500);
      }
    } catch (error) {
      const statusCode = Number(error?.statusCode || 0);
      if (statusCode !== 404 && statusCode !== 503) {
        throw error;
      }
    }
    await wait(pollIntervalMs);
  }
  throw new AppError("Worker task timed out while waiting for completion.", 504);
}

function getDocsSections(req) {
  return [
    {
      title: "I2I Optimizer",
      href: sitePath(req, "/expand"),
      summary: "Source-driven image optimization with either a manual prompt or a prompt list.",
      rows: [
        { label: "Input", value: "One source image plus either one manual prompt or one prompt list." },
        { label: "Manual Mode", value: "Set 'How many images?' to repeat the same prompt multiple times." },
        { label: "Prompt List Mode", value: "Prompt lists run once per entry and ignore the image counter." },
        { label: "Cleanup", value: "Enabled by default. 'Optimize Only' skips cleanup and uses the source image directly." },
        { label: "Prompt Order", value: "LoRA trigger, system prompt, custom tag, then manual prompt or prompt-list entry." },
        { label: "Retry", value: "Per-image retry with prompt edit and side-by-side decision flow." },
        { label: "ZIP", value: "Archive is refreshed after delete, retry resolution or job completion." },
        { label: "Model", value: "Uses the checkpoint default from the central registry (pipeline: I2I)." },
      ],
    },
    {
      title: "T2I Generator",
      href: sitePath(req, "/generate"),
      summary: "Text-to-image generation with either a manual prompt or a prompt list.",
      rows: [
        { label: "Input", value: "No source image. Use either one manual prompt or one prompt list." },
        { label: "Manual Mode", value: "Set 'How many images?' to repeat the same prompt multiple times." },
        { label: "Prompt List Mode", value: "Prompt lists run once per entry and ignore the image counter." },
        { label: "Runtime", value: "Uses the central checkpoint registry for defaults and available T2I model options." },
      ],
    },
    {
      title: "ImageFusion",
      href: sitePath(req, "/fusion"),
      summary: "Fuse a base image with a reference image through prompt-driven Qwen edit using the I2I default from the central checkpoint registry.",
      rows: [
        { label: "Input", value: "One base image plus one reference image and a single prompt." },
        { label: "Mode", value: "Prompt-first semantic fusion. No masking or brush editing." },
        { label: "Result", value: "Creates a new fused image that can be downloaded or sent into Canvas Edit." },
      ],
    },
    {
      title: "Prompt Lists",
      href: sitePath(req, "/prompt-lists"),
      summary: "Reusable prompt collections for optimize runs.",
      rows: [
        { label: "Purpose", value: "Store prompts once and reuse them across runs." },
        { label: "Optimize", value: "Used to expand one source image into multiple variants." },
      ],
    },
    {
      title: "Config",
      href: sitePath(req, "/config"),
      summary: "Global runtime settings for the provider connection and default prompts.",
      rows: [
        { label: "Host / IP", value: "Target Qwen Edit backend used by the optimizer." },
        { label: "API Key", value: "Optional. Sent only when configured." },
        { label: "Prompt Defaults", value: "Cleanup and system prompts affect only newly created jobs." },
      ],
    },
    {
      title: "Jobs And Recovery",
      href: sitePath(req, "/jobs"),
      summary: "Operational behavior for running and finished jobs.",
      rows: [
        { label: "Resume", value: "Available for failed and canceled jobs where continuation is possible." },
        { label: "Download", value: "Available for every non-running job. Existing outputs are re-packed if needed." },
        { label: "Cleanup", value: "Orphan ZIP files are removed by a daily cleanup pass." },
      ],
    },
  ];
}

function normalizeAssetRelativePath(filePath) {
  if (typeof filePath !== "string") {
    return null;
  }
  const normalized = path.posix.normalize(String(filePath).trim().replace(/\\/g, "/"));
  if (!normalized || normalized === "." || normalized.startsWith("/") || normalized.startsWith("../")) {
    return null;
  }
  if (normalized.split("/").some((segment) => segment === "..")) {
    return null;
  }
  const extension = path.posix.extname(path.posix.basename(normalized)).toLowerCase();
  if (!ALLOWED_ASSET_EXTENSIONS.has(extension)) {
    return null;
  }
  return normalized;
}

function resolveAssetPath(outputDir, filePath) {
  const relativePath = normalizeAssetRelativePath(filePath);
  if (!relativePath) {
    return null;
  }
  const outputDirResolved = path.resolve(outputDir);
  const absolutePath = path.resolve(path.join(outputDirResolved, relativePath));
  if (!absolutePath.startsWith(`${outputDirResolved}${path.sep}`)) {
    return null;
  }
  return {
    relativePath,
    absolutePath,
  };
}

async function buildPreviewAsset(req, job, item) {
  if (!job || !item?.outputFile) {
    return null;
  }

  const fileName = toRelativeAssetPath(job.outputDir, item.outputFile);
  if (!fileName) {
    return null;
  }

  const resolvedAsset = resolveAssetPath(job.outputDir, fileName);
  if (!resolvedAsset) {
    return null;
  }

  try {
    await fs.access(resolvedAsset.absolutePath);
  } catch {
    await ensureLocalJobAssetFile(job.id, resolvedAsset.relativePath, resolvedAsset.absolutePath);
  }

  const fileStats = await fs.stat(resolvedAsset.absolutePath);
  const assetVersion = fileStats?.mtimeMs ? Math.floor(fileStats.mtimeMs) : Date.now();
  const previewFileName = toRelativeAssetPath(job.outputDir, item.thumbnailOutputFile);
  let previewUrl = "";
  if (previewFileName && previewFileName !== fileName) {
    const resolvedPreviewAsset = resolveAssetPath(job.outputDir, previewFileName);
    if (resolvedPreviewAsset) {
      try {
        await fs.access(resolvedPreviewAsset.absolutePath);
      } catch {
        await ensureLocalJobAssetFile(job.id, resolvedPreviewAsset.relativePath, resolvedPreviewAsset.absolutePath);
      }
      const previewStats = await fs.stat(resolvedPreviewAsset.absolutePath).catch(() => null);
      const previewVersion = previewStats?.mtimeMs ? Math.floor(previewStats.mtimeMs) : assetVersion;
      previewUrl = sitePath(
        req,
        `/jobs/${job.id}/assets?path=${encodeURIComponent(resolvedPreviewAsset.relativePath)}&v=${previewVersion}`
      );
    }
  }

  return {
    fileName,
    previewFileName: previewFileName || "",
    candidateId: String(item.id || item.candidateId || "").trim() || null,
    commandId: String(item.commandId || "").trim() || null,
    createdAt: String(item.createdAt || "").trim() || null,
    prompt: item.prompt || "",
    finalPrompt: item.finalPrompt || "",
    index: Number.isInteger(item.index) ? item.index : null,
    url: sitePath(
      req,
      `/jobs/${job.id}/assets?path=${encodeURIComponent(resolvedAsset.relativePath)}&v=${assetVersion}`
    ),
    previewUrl,
  };
}

async function buildSourcePreviewAsset(req, job) {
  const sourceImageName = String(job?.metadata?.sourceImageName || "").trim();
  if (!job?.id || !sourceImageName) {
    return null;
  }

  const absolutePath = path.join(paths.uploadsDir, job.id, sourceImageName);
  try {
    await fs.access(absolutePath);
  } catch {
    await ensureLocalJobSourceFile(job.id, sourceImageName, absolutePath);
  }
  const fileStats = await fs.stat(absolutePath);
  const assetVersion = fileStats?.mtimeMs ? Math.floor(fileStats.mtimeMs) : Date.now();

  return {
    fileName: sourceImageName,
    prompt: "source",
    finalPrompt: "",
    index: null,
    url: sitePath(req, `/jobs/${job.id}/source-image?v=${assetVersion}`),
  };
}

async function buildCleanupReviewPayload(req, job) {
  if (job?.type !== "expand") {
    return null;
  }

  const status = await getCleanupReviewStatus(job.id);
  const source =
    status?.sourceImagePath && (await pathExists(status.sourceImagePath))
      ? await buildSourcePreviewAsset(req, job)
      : null;
  const candidate =
    status?.candidate ? await buildPreviewAsset(req, job, status.candidate) : null;
  const candidates = Array.isArray(status?.candidates)
    ? (await Promise.all(status.candidates.map((item) => buildPreviewAsset(req, job, item)))).filter(Boolean)
    : candidate
      ? [candidate]
      : [];

  return {
    status: status?.status || "idle",
    state: status?.state || "idle",
    activeCommandId: status?.activeCommandId || "",
    prompt: status?.prompt || "",
    error: status?.error || null,
    details: status?.details || null,
    source,
    candidate,
    candidates,
  };
}

async function pathExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function toRelativeAssetPath(outputDir, absolutePath) {
  if (typeof absolutePath !== "string" || !absolutePath) {
    return null;
  }
  const relativePath = path.relative(outputDir, absolutePath).split(path.sep).join("/");
  return normalizeAssetRelativePath(relativePath);
}

function inferPromptFromFileName(filePath) {
  const baseName = path.posix.basename(filePath).replace(/_result\.(png|jpg|jpeg|webp|bmp)$/i, "");
  const parts = baseName.split("_");
  if (parts.length >= 3 && /^\d+$/.test(parts[0])) {
    return parts.slice(2).join(" ").replace(/-/g, " ");
  }
  if (parts.length >= 2 && /^\d+$/.test(parts[0])) {
    return parts.slice(1).join(" ").replace(/-/g, " ");
  }
  return baseName.replace(/[_-]+/g, " ");
}

async function collectResultImagesFromDir(directoryPath, relativePrefix = "") {
  const files = [];
  let entries = [];
  try {
    entries = await fs.readdir(directoryPath, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") {
      return files;
    }
    throw error;
  }

  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }
    if (!/_result\.(png|jpg|jpeg|webp|bmp)$/i.test(entry.name)) {
      continue;
    }

    const candidatePath = relativePrefix
      ? `${relativePrefix}/${entry.name}`
      : entry.name;
    const normalizedPath = normalizeAssetRelativePath(candidatePath);
    if (!normalizedPath) {
      continue;
    }

    const responseFileName = buildResponseFileNameFromImage(entry.name);
    if (!responseFileName || responseFileName === entry.name) {
      continue;
    }
    const responsePath = path.join(directoryPath, responseFileName);
    try {
      await fs.access(responsePath);
    } catch {
      continue;
    }

    const absoluteImagePath = path.join(directoryPath, entry.name);
    const stable = await isStableFileAsset(absoluteImagePath, {
      attempts: 2,
      delayMs: 40,
    });
    if (!stable) {
      continue;
    }

    const indexMatch = /^(\d+)_/.exec(entry.name);
    files.push({
      fileName: normalizedPath,
      prompt: inferPromptFromFileName(normalizedPath),
      index: indexMatch ? Number(indexMatch[1]) : null,
    });
  }

  return files;
}

async function buildGalleryItems(req, job) {
  if (
    !job ||
    (job.type !== "generate-solo" &&
      job.type !== "generate-batch" &&
      job.type !== "expand" &&
      job.type !== "i2v" &&
      job.type !== "i23d")
  ) {
    return [];
  }

  const files = [];
  const filePromptMap = new Map();
  const pendingRetryIndexes = new Set();

  if (job.type === "expand") {
    const pendingRetries = Array.isArray(job.result?.pendingRetries)
      ? job.result.pendingRetries
      : [];
    for (const entry of pendingRetries) {
      const index = Number(entry?.index);
      if (Number.isInteger(index) && index > 0) {
        pendingRetryIndexes.add(index);
      }
    }

    const retryCandidatesDir = path.join(job.outputDir, "retry-candidates");
    try {
      const entries = await fs.readdir(retryCandidatesDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile()) {
          continue;
        }
        const match = /^(\d+)_.*_result\.(png|jpg|jpeg|webp|bmp)$/i.exec(entry.name);
        if (!match) {
          continue;
        }
        const index = Number(match[1]);
        if (Number.isInteger(index) && index > 0) {
          pendingRetryIndexes.add(index);
        }
      }
    } catch {
      // No retry-candidates directory yet.
    }
  }

  if (job.type === "i2v" && job.result?.outputFile) {
    const fileName = toRelativeAssetPath(job.outputDir, job.result.outputFile);
    if (fileName) {
      files.push({
        fileName,
        previewFileName: String(job.result?.thumbnailRelativePath || "").trim(),
        prompt: job.result.finalPrompt || job.result.prompt || job.metadata?.prompt || "",
        index: 1,
        mediaType: "video",
      });
      filePromptMap.set(fileName, job.result.finalPrompt || job.result.prompt || job.metadata?.prompt || "");
    }
  }

  if (job.type === "i2v-scenary" && job.result?.outputRelativePath) {
    const finalVideoPath = String(job.result.outputRelativePath || "").trim();
    if (finalVideoPath) {
      files.push({
        fileName: finalVideoPath,
        previewFileName: String(job.result?.thumbnailRelativePath || "").trim(),
        prompt: "Final scenary output",
        index: 1,
        mediaType: "video",
      });
      filePromptMap.set(finalVideoPath, "Final scenary output");
    }

    const segments = Array.isArray(job.result?.segments) ? job.result.segments : [];
    segments.forEach((segment, index) => {
      const fileName = String(segment?.outputRelativePath || "").trim();
      if (!fileName) {
        return;
      }
      const prompt = String(segment?.prompt || "").trim() || `Segment ${index + 1}`;
      files.push({
        fileName,
        previewFileName: String(segment?.thumbnailRelativePath || "").trim(),
        prompt,
        index: index + 2,
        mediaType: "video",
      });
      filePromptMap.set(fileName, prompt);
    });
  }

  if ((job.type === "i23d" || job.type === "t23d") && job.result?.assetRelativePath) {
    files.push({
      fileName: String(job.result.assetRelativePath || "").trim(),
      previewFileName: String(job.result?.thumbnailRelativePath || "").trim(),
      prompt:
        job.type === "t23d"
          ? String(job.metadata?.prompt || "").trim() || "3D asset"
          : job.metadata?.sourceImageName || "3D asset",
      index: 1,
      mediaType: "3d",
    });
  }

  if (job.type === "generate-solo" && job.result?.outputFile) {
    const fileName = toRelativeAssetPath(job.outputDir, job.result.outputFile);
    const previewFileName = toRelativeAssetPath(job.outputDir, job.result?.thumbnailOutputFile);
    if (!fileName) {
      // ignore invalid path entries
    } else {
      files.push({
        fileName,
        previewFileName: previewFileName || "",
        prompt: job.result.finalPrompt || job.result.prompt || "",
        index: 1,
      });
      filePromptMap.set(fileName, job.result.finalPrompt || job.result.prompt || "");
    }
  }

  if (job.type === "generate-batch" && Array.isArray(job.result?.items)) {
    for (const item of job.result.items) {
      if (!item?.outputFile) {
        continue;
      }
      const fileName = toRelativeAssetPath(job.outputDir, item.outputFile);
      if (!fileName) {
        continue;
      }
      files.push({
        fileName,
        previewFileName: toRelativeAssetPath(job.outputDir, item.thumbnailOutputFile) || "",
        prompt: item.finalPrompt || item.prompt || "",
        index: item.index || null,
      });
      filePromptMap.set(fileName, item.finalPrompt || item.prompt || "");
    }
  }

  if (job.type === "expand") {
    const pendingRetries = Array.isArray(job.result?.pendingRetries) ? job.result.pendingRetries : [];
    if (job.result?.cleanup?.outputFile) {
      const cleanupFile = toRelativeAssetPath(job.outputDir, job.result.cleanup.outputFile);
      if (cleanupFile) {
        files.push({
          fileName: cleanupFile,
          previewFileName: toRelativeAssetPath(job.outputDir, job.result.cleanup.thumbnailOutputFile) || "",
          prompt: job.result.cleanup.prompt || "cleanup",
          index: 0,
        });
        filePromptMap.set(cleanupFile, job.result.cleanup.prompt || "cleanup");
      }
    }

    if (Array.isArray(job.result?.variants)) {
      for (const item of job.result.variants) {
        if (!item?.outputFile) {
          continue;
        }
        const fileName = toRelativeAssetPath(job.outputDir, item.outputFile);
        if (!fileName) {
          continue;
        }
        files.push({
          fileName,
          previewFileName: toRelativeAssetPath(job.outputDir, item.thumbnailOutputFile) || "",
          prompt: item.prompt || "",
          finalPrompt: item.finalPrompt || "",
          index: item.index || null,
          pendingRetry: pendingRetryIndexes.has(Number(item.index)),
        });
        filePromptMap.set(fileName, item.prompt || "");
      }
    }
  }

  // Fallback for running/partial jobs: include existing *_result images from disk.
  const fallbackFileCandidates = [];
  if (job.type === "expand") {
    fallbackFileCandidates.push(
      ...(await collectResultImagesFromDir(path.join(job.outputDir, "cleanup"), "cleanup")),
      ...(await collectResultImagesFromDir(path.join(job.outputDir, "variants"), "variants"))
    );
  } else {
    fallbackFileCandidates.push(...(await collectResultImagesFromDir(job.outputDir)));
  }

  const known = new Set(files.map((item) => item.fileName));
  for (const candidate of fallbackFileCandidates) {
    if (known.has(candidate.fileName)) {
      continue;
    }
    known.add(candidate.fileName);
    files.push({
      fileName: candidate.fileName,
      prompt: filePromptMap.get(candidate.fileName) || candidate.prompt || "",
      index: candidate.index,
    });
  }

  files.sort((a, b) => {
    const aIndex = typeof a.index === "number" ? a.index : Number.MAX_SAFE_INTEGER;
    const bIndex = typeof b.index === "number" ? b.index : Number.MAX_SAFE_INTEGER;
    if (aIndex !== bIndex) {
      return aIndex - bIndex;
    }
    return a.fileName.localeCompare(b.fileName);
  });

  const galleryItems = [];
  const canQuickExpand = job.type === "generate-solo" || job.type === "generate-batch";
  for (const item of files) {
    const resolvedAsset = resolveAssetPath(job.outputDir, item.fileName);
    if (!resolvedAsset) {
      continue;
    }

    const resolvedPreviewAsset =
      item.previewFileName && item.previewFileName !== item.fileName
        ? resolveAssetPath(job.outputDir, item.previewFileName)
        : resolvedAsset;

    try {
      if (resolvedAsset && isImageAssetPath(resolvedAsset.absolutePath)) {
        try {
          await fs.access(resolvedAsset.absolutePath);
        } catch {
          await ensureLocalJobAssetFile(
            job.id,
            resolvedAsset.relativePath,
            resolvedAsset.absolutePath
          );
        }
        const stableOriginal = await isStableFileAsset(resolvedAsset.absolutePath, {
          attempts: 2,
          delayMs: 40,
        });
        if (!stableOriginal) {
          continue;
        }
      }

      if (
        resolvedPreviewAsset &&
        isImageAssetPath(resolvedPreviewAsset.absolutePath) &&
        resolvedPreviewAsset.relativePath !== resolvedAsset.relativePath
      ) {
        try {
          await fs.access(resolvedPreviewAsset.absolutePath);
        } catch {
          await ensureLocalJobAssetFile(
            job.id,
            resolvedPreviewAsset.relativePath,
            resolvedPreviewAsset.absolutePath
          );
        }
        const stablePreview = await isStableFileAsset(resolvedPreviewAsset.absolutePath, {
          attempts: 2,
          delayMs: 40,
        });
        if (!stablePreview) {
          continue;
        }
      }
      const assetStats = await fs.stat(resolvedAsset.absolutePath).catch(() => null);
      const previewAssetStats =
        resolvedPreviewAsset && resolvedPreviewAsset.relativePath !== resolvedAsset.relativePath
          ? await fs.stat(resolvedPreviewAsset.absolutePath).catch(() => null)
          : assetStats;
      if (!assetStats) {
        continue;
      }
      const assetVersion = assetStats?.mtimeMs ? Math.floor(assetStats.mtimeMs) : 0;
      const previewAssetVersion = previewAssetStats?.mtimeMs
        ? Math.floor(previewAssetStats.mtimeMs)
        : assetVersion;
      galleryItems.push({
        ...item,
        url: sitePath(
          req,
          `/jobs/${job.id}/assets?path=${encodeURIComponent(resolvedAsset.relativePath)}&v=${assetVersion}`
        ),
        previewUrl:
          resolvedPreviewAsset && item.previewFileName
            ? sitePath(
                req,
                `/jobs/${job.id}/assets?path=${encodeURIComponent(
                  resolvedPreviewAsset.relativePath
                )}&v=${previewAssetVersion}`
              )
            : String(item.mediaType || "") === "video" || String(item.mediaType || "") === "3d"
              ? buildGalleryPlaceholderDataUrl(String(item.mediaType || "").trim())
              : sitePath(
                  req,
                  `/jobs/${job.id}/assets?path=${encodeURIComponent(resolvedAsset.relativePath)}&v=${assetVersion}`
                ),
        deletePath:
          job.status === "retained" || job.status === "completed"
            ? sitePath(
                req,
                `/jobs/${job.id}/images/delete?path=${encodeURIComponent(resolvedAsset.relativePath)}`
              )
            : null,
        pendingRetry: Boolean(item.pendingRetry),
        mediaType: String(
          item.mediaType ||
            (isVideoAssetPath(resolvedAsset.absolutePath)
              ? "video"
              : path.extname(resolvedAsset.absolutePath).toLowerCase() === ".glb"
                ? "3d"
                : "image")
        ),
        retryPath:
          job.type === "expand" && job.status === "retained" && item.index > 0
            ? sitePath(
                req,
                `/jobs/${job.id}/images/retry?path=${encodeURIComponent(resolvedAsset.relativePath)}`
              )
            : null,
        expandPath: canQuickExpand
          ? sitePath(
              req,
              `/expand?sourceJobId=${encodeURIComponent(job.id)}&sourcePath=${encodeURIComponent(resolvedAsset.relativePath)}`
            )
          : null,
        canvasPath:
          job.status === "retained"
            ? sitePath(
                req,
                `/canvas-v2?sourceJobId=${encodeURIComponent(job.id)}&sourcePath=${encodeURIComponent(resolvedAsset.relativePath)}`
              )
            : null,
      });
    } catch {
      // Skip missing files in gallery output.
    }
  }

  return galleryItems;
}

router.get(
  "/login",
  asyncHandler(async (req, res) => {
    if (req.currentUser) {
      res.redirect("/");
      return;
    }
    res.render("pages/login", {
      ...getBaseViewModel(req),
      pageTitle: "Login",
      errorMessage: "",
      nextPath: typeof req.query.next === "string" && req.query.next.startsWith("/") ? req.query.next : "/",
    });
  })
);

router.post(
  "/login",
  asyncHandler(async (req, res) => {
    const schema = z.object({
      login: z.string().min(1),
      password: z.string().min(1),
      next: z.string().optional().default("/"),
    });
    const body = schema.parse(req.body);
    const user = await authenticateUser(body.login, body.password);
    const nextPath = body.next.startsWith("/") ? body.next : "/";
    if (!user) {
      res.status(401).render("pages/login", {
        ...getBaseViewModel(req),
        pageTitle: "Login",
        errorMessage: "Invalid credentials.",
        nextPath,
      });
      return;
    }
    const session = await createSession(user.id);
    setSessionCookie(res, session.token, session.expiresAt);
    res.redirect(nextPath);
  })
);

router.post(
  "/logout",
  asyncHandler(async (req, res) => {
    await destroySession(req.sessionToken || "");
    clearSessionCookie(res);
    res.redirect("/login");
  })
);

router.get("/health", (req, res) => {
  res.json({
    ok: true,
    app: appConfig.appName,
    features: {
      configPage: true,
      darkTheme: true,
    },
  });
});

router.use((req, res, next) => requireAuth(req, res, next));

router.post(
  "/reports/submit",
  asyncHandler(async (req, res) => {
    if (!isReportButtonEnabled()) {
      throw new AppError("Report integration is currently unavailable.", 503);
    }

    const schema = z.object({
      reportType: z.enum(["request", "issue", "bug"]),
      title: z.string().trim().min(3).max(180),
      message: z.string().trim().min(3).max(5000),
      sourcePath: z.string().trim().max(512).optional().default(""),
      pageTitle: z.string().trim().max(256).optional().default(""),
    });

    const body = schema.parse(req.body);
    const created = await createBoardReport({
      reporterUsername: req.currentUser?.username || "unknown-user",
      reportType: body.reportType,
      reportTitle: body.title,
      message: body.message,
      sourcePath: body.sourcePath,
      pageTitle: body.pageTitle,
    });

    res.json({
      ok: true,
      taskId: created.id,
      identifier: created.identifier,
      title: created.title,
      bucketId: created.bucketId,
      labels: created.labels || [],
    });
  })
);

router.get(
  "/account/config",
  asyncHandler(async (req, res) => {
    const promptSettings = await getResolvedPromptSettingsForUser(req.currentUser.id);
    res.render("pages/account-config", {
      ...getBaseViewModel(req),
      pageTitle: "My Prompt Defaults",
      saved: req.query.saved === "1",
      promptSettings,
    });
  })
);

router.post(
  "/account/config",
  asyncHandler(async (req, res) => {
    const schema = z.object({
      cleanupPrompt: z.string().optional().default(""),
      systemPrompt: z.string().optional().default(""),
    });
    const body = schema.parse(req.body);
    await updateUserSettings(req.currentUser.id, {
      cleanupPrompt: body.cleanupPrompt,
      systemPrompt: body.systemPrompt,
    });
    res.redirect("/account/config?saved=1");
  })
);

router.get(
  "/account/password",
  asyncHandler(async (req, res) => {
    res.render("pages/change-password", {
      ...getBaseViewModel(req),
      pageTitle: "Change Password",
      changed: req.query.changed === "1",
      errorMessage: "",
    });
  })
);

router.post(
  "/account/password",
  asyncHandler(async (req, res) => {
    const schema = z
      .object({
        currentPassword: z.string().min(1),
        newPassword: z.string().min(8),
        confirmPassword: z.string().min(8),
      })
      .superRefine((value, ctx) => {
        if (value.newPassword !== value.confirmPassword) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "New passwords do not match.",
            path: ["confirmPassword"],
          });
        }
      });

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      res.status(400).render("pages/change-password", {
        ...getBaseViewModel(req),
        pageTitle: "Change Password",
        changed: false,
        errorMessage: firstIssue?.message || "Invalid password input.",
      });
      return;
    }
    const body = parsed.data;

    try {
      await changeOwnPassword({
        userId: req.currentUser.id,
        currentPassword: body.currentPassword,
        newPassword: body.newPassword,
        currentSessionToken: req.sessionToken || "",
      });
    } catch (error) {
      if (error instanceof AppError && error.statusCode < 500) {
        res.status(error.statusCode).render("pages/change-password", {
          ...getBaseViewModel(req),
          pageTitle: "Change Password",
          changed: false,
          errorMessage: error.message,
        });
        return;
      }
      throw error;
    }

    res.redirect("/account/password?changed=1");
  })
);

router.get(
  "/",
  asyncHandler(async (req, res) => {
    const [promptLists, jobs] = await Promise.all([
      req.currentUser?.role === "admin"
        ? listPromptLists()
        : listPromptListsForUser(req.currentUser),
      listJobsForRequest(req),
    ]);
    const runningJobs = jobs.filter((job) => job.status === "running");
    const queuedJobs = jobs.filter((job) => job.status === "queued" || job.status === "queued_for_review");
    const retainedJobs = jobs.filter((job) => job.status === "retained");
    const failedJobs = jobs.filter((job) => job.status === "failed");
    const canceledJobs = jobs.filter((job) => job.status === "canceled");

    res.render("pages/home", {
      ...getBaseViewModel(req),
      pageTitle: "Dashboard",
      stats: {
        runningJobs: runningJobs.length,
        queuedJobs: queuedJobs.length,
        retainedJobs: retainedJobs.length,
        jobs: jobs.length,
        completedJobs: jobs.filter((job) => job.status === "completed").length,
        failedJobs: failedJobs.length,
        canceledJobs: canceledJobs.length,
        promptLists: promptLists.length,
      },
      activeJobs: [...runningJobs, ...retainedJobs, ...queuedJobs].slice(0, 8),
      recentJobs: jobs.slice(0, 5),
    });
  })
);

router.get(
  "/upload-center",
  asyncHandler(async (req, res) => {
    await ensureUploadCenterStorage();
    const { targetUser, users, isForeignView } = await getUploadCenterViewUser(req);
    const [assets, folders] = await Promise.all([
      listUploadCenterAssetsForUser(targetUser.id),
      listUploadCenterFoldersForUser(targetUser.id),
    ]);
    const sendTo = typeof req.query.sendTo === "string" ? String(req.query.sendTo || "").trim() : "";
    const sendRole = typeof req.query.sendRole === "string" ? String(req.query.sendRole || "").trim() : "";
    const activeFolderId = typeof req.query.folderId === "string" ? String(req.query.folderId || "").trim() : "";
    const explorerAssets = assets.filter((asset) => {
      const lineage = asset?.lineage && typeof asset.lineage === "object" ? asset.lineage : null;
      return !String(lineage?.sourceCaseArtifactId || "").trim();
    });
    const assetsForView =
      activeFolderId === "__unfiled__"
        ? explorerAssets.filter((asset) => !String(asset.folderId || "").trim())
        : activeFolderId
          ? explorerAssets.filter((asset) => String(asset.folderId || "").trim() === activeFolderId)
          : explorerAssets;
    const returnQuery = {
      baseUploadCenterAssetId:
        typeof req.query.baseUploadCenterAssetId === "string"
          ? String(req.query.baseUploadCenterAssetId || "").trim()
          : "",
      referenceUploadCenterAssetId:
        typeof req.query.referenceUploadCenterAssetId === "string"
          ? String(req.query.referenceUploadCenterAssetId || "").trim()
          : "",
    };

    res.render("pages/upload-center", {
      ...getBaseViewModel(req),
      pageTitle: "File Center",
      assets: assetsForView,
      allAssetsCount: explorerAssets.length,
      folders,
      activeFolderId,
      targetUser,
      adminVisibleUsers: req.currentUser?.role === "admin" ? users : [],
      isForeignView,
      sendTo,
      sendRole,
      returnQuery,
    });
  })
);

router.get(
  "/file-center",
  asyncHandler(async (req, res) => {
    await ensureUploadCenterStorage();
    const { targetUser, users, isForeignView } = await getUploadCenterViewUser(req);
    const [assets, folders] = await Promise.all([
      listUploadCenterAssetsForUser(targetUser.id),
      listUploadCenterFoldersForUser(targetUser.id),
    ]);
    const sendTo = typeof req.query.sendTo === "string" ? String(req.query.sendTo || "").trim() : "";
    const sendRole = typeof req.query.sendRole === "string" ? String(req.query.sendRole || "").trim() : "";
    const activeFolderId = typeof req.query.folderId === "string" ? String(req.query.folderId || "").trim() : "";
    const explorerAssets = assets.filter((asset) => {
      const lineage = asset?.lineage && typeof asset.lineage === "object" ? asset.lineage : null;
      return !String(lineage?.sourceCaseArtifactId || "").trim();
    });
    const assetsForView =
      activeFolderId === "__unfiled__"
        ? explorerAssets.filter((asset) => !String(asset.folderId || "").trim())
        : activeFolderId
          ? explorerAssets.filter((asset) => String(asset.folderId || "").trim() === activeFolderId)
          : explorerAssets;
    const returnQuery = {
      baseUploadCenterAssetId:
        typeof req.query.baseUploadCenterAssetId === "string"
          ? String(req.query.baseUploadCenterAssetId || "").trim()
          : "",
      referenceUploadCenterAssetId:
        typeof req.query.referenceUploadCenterAssetId === "string"
          ? String(req.query.referenceUploadCenterAssetId || "").trim()
          : "",
    };

    res.render("pages/upload-center", {
      ...getBaseViewModel(req),
      pageTitle: "File Center",
      assets: assetsForView,
      allAssetsCount: explorerAssets.length,
      folders,
      activeFolderId,
      targetUser,
      adminVisibleUsers: req.currentUser?.role === "admin" ? users : [],
      isForeignView,
      sendTo,
      sendRole,
      returnQuery,
    });
  })
);

router.get(
  "/cases",
  asyncHandler(async (req, res) => {
    const { targetUser, users, isForeignView } = await getUploadCenterViewUser(req);
    const cases = await listCasesForUser(targetUser.id);
    const requestedCaseId = typeof req.query.caseId === "string" ? String(req.query.caseId || "").trim() : "";

    let activeCase = null;
    let caseArtifacts = [];
    let activeCaseId = "";

    if (requestedCaseId) {
      activeCase = cases.find((entry) => String(entry.id || "").trim() === requestedCaseId) || null;
      if (!activeCase) {
        throw new AppError("Case not found.", 404);
      }
      caseArtifacts = await listCaseArtifacts(activeCase.id);
      activeCaseId = String(activeCase.id || "");
    } else if (cases.length > 0) {
      activeCase = cases[0];
      caseArtifacts = await listCaseArtifacts(activeCase.id);
      activeCaseId = String(activeCase.id || "");
    }

    res.render("pages/cases", {
      ...getBaseViewModel(req),
      pageTitle: "Cases",
      cases,
      activeCase,
      activeCaseId,
      caseArtifacts,
      targetUser,
      adminVisibleUsers: req.currentUser?.role === "admin" ? users : [],
      isForeignView,
    });
  })
);

router.get(
  "/cases/:caseId",
  asyncHandler(async (req, res) => {
    const caseEntry = await resolveCaseForRequest(req, req.params.caseId);
    const query = new URLSearchParams();
    query.set("caseId", caseEntry.id);
    if (
      req.currentUser?.role === "admin" &&
      String(caseEntry.owner_user_id || "").trim() &&
      String(caseEntry.owner_user_id || "").trim() !== String(req.currentUser?.id || "").trim()
    ) {
      query.set("userId", String(caseEntry.owner_user_id || "").trim());
    }
    res.redirect(sitePath(req, `/cases?${query.toString()}`));
  })
);

router.get(
  "/cases/:caseId/artifacts/:artifactId",
  asyncHandler(async (req, res) => {
    const caseEntry = await resolveCaseForRequest(req, req.params.caseId);
    const artifact = await getCaseArtifact(caseEntry.id, req.params.artifactId);
    if (!artifact) {
      throw new AppError("Case artifact not found.", 404);
    }

    const download = parseCheckboxValue(req.query.download);
    const streamed = await streamObjectKeyFromS3(artifact.s3_key, req, res, {
      forceDownload: download,
      downloadName: artifact.file_name || "artifact",
    });
    if (!streamed) {
      throw new AppError("Case artifact not available in storage.", 404);
    }
  })
);

router.post(
  "/cases/:caseId/artifacts/:artifactId/delete",
  asyncHandler(async (req, res) => {
    const caseEntry = await resolveCaseForRequest(req, req.params.caseId);
    const artifact = await getCaseArtifact(caseEntry.id, req.params.artifactId);
    if (!artifact) {
      throw new AppError("Case artifact not found.", 404);
    }

    const deleted = await deleteCaseArtifact(caseEntry.id, artifact.id);
    if (deleted?.s3_key) {
      try {
        await deleteObjectKeyFromS3(deleted.s3_key);
      } catch (error) {
        console.warn(`[cases] failed to delete s3 object ${deleted.s3_key}`, error);
      }
    }

    const query = new URLSearchParams();
    query.set("caseId", caseEntry.id);
    const requestedUserId = String(req.body?.userId || "").trim();
    if (
      req.currentUser?.role === "admin" &&
      requestedUserId &&
      requestedUserId !== String(req.currentUser?.id || "").trim()
    ) {
      query.set("userId", requestedUserId);
    } else if (
      req.currentUser?.role === "admin" &&
      String(caseEntry.owner_user_id || "").trim() &&
      String(caseEntry.owner_user_id || "").trim() !== String(req.currentUser?.id || "").trim()
    ) {
      query.set("userId", String(caseEntry.owner_user_id || "").trim());
    }

    res.redirect(sitePath(req, `/cases?${query.toString()}`));
  })
);

router.post(
  "/upload-center/upload",
  uploadCenterUpload.array("images", 24),
  asyncHandler(async (req, res) => {
    const { targetUser } = await getUploadCenterViewUser(req);
    const ownerUserId = String(targetUser?.id || req.currentUser?.id || "").trim();
    const imageFiles = Array.isArray(req.files) ? req.files : [];
    if (!imageFiles.length) {
      throw new AppError("At least one image is required.", 400);
    }
    await createUploadCenterAssets({
      ownerUserId,
      imageFiles,
      folderId: req.body?.folderId,
    });
    const redirectQuery = getUploadCenterRedirectQuery(req, ownerUserId);
    res.redirect(sitePath(req, `/file-center${redirectQuery}`));
  })
);

router.post(
  "/upload-center/folders",
  asyncHandler(async (req, res) => {
    const { targetUser } = await getUploadCenterViewUser(req);
    const folder = await createUploadCenterFolder({
      ownerUserId: targetUser.id,
      name: req.body?.name,
    });
    const redirectQuery = new URLSearchParams();
    if (
      req.currentUser?.role === "admin" &&
      String(targetUser.id || "").trim() !== String(req.currentUser?.id || "").trim()
    ) {
      redirectQuery.set("userId", String(targetUser.id || "").trim());
    }
    redirectQuery.set("folderId", folder.id);
    const queryString = redirectQuery.toString();
    res.redirect(sitePath(req, `/file-center${queryString ? `?${queryString}` : ""}`));
  })
);

router.get(
  "/upload-center/assets/:assetId",
  asyncHandler(async (req, res) => {
    const asset = await resolveUploadCenterAssetForRequest(req, req.params.assetId);
    const variant = String(req.query.variant || "").trim().toLowerCase();
    const thumbPath = getUploadCenterAssetThumbPath(asset.id);
    const assetPath =
      variant === "thumb" && nodeFs.existsSync(thumbPath)
        ? thumbPath
        : getUploadCenterAssetOriginalPath(asset);
    res.set({
      "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
      Pragma: "no-cache",
      Expires: "0",
      "Surrogate-Control": "no-store",
    });
    res.sendFile(assetPath);
  })
);

router.post(
  "/upload-center/:assetId/rename",
  asyncHandler(async (req, res) => {
    const asset = await resolveUploadCenterAssetForRequest(req, req.params.assetId);
    await renameUploadCenterAsset(asset.id, req.body?.name);
    const redirectQuery = getUploadCenterRedirectQuery(req, asset.ownerUserId);
    res.redirect(sitePath(req, `/file-center${redirectQuery}`));
  })
);

router.post(
  "/upload-center/:assetId/move",
  asyncHandler(async (req, res) => {
    const asset = await resolveUploadCenterAssetForRequest(req, req.params.assetId);
    const targetFolderId = typeof req.body?.folderId === "string" ? String(req.body.folderId || "").trim() : "";
    if (targetFolderId) {
      const folder = await resolveUploadCenterFolderForRequest(req, targetFolderId);
      if (String(folder.ownerUserId || "").trim() !== String(asset.ownerUserId || "").trim()) {
        throw new AppError("Upload Center folder not found.", 404);
      }
    }
    await moveUploadCenterAssetToFolder(asset.id, targetFolderId);
    const redirectQuery = getUploadCenterRedirectQuery(req, asset.ownerUserId);
    res.redirect(sitePath(req, `/file-center${redirectQuery}`));
  })
);

router.post(
  "/upload-center/assets/bulk-move",
  asyncHandler(async (req, res) => {
    const assetIds = parseUploadCenterAssetIdsFromBody(req.body);
    const targetFolderId = typeof req.body?.folderId === "string" ? String(req.body.folderId || "").trim() : "";
    if (!assetIds.length) {
      throw new AppError("Select at least one image.", 400);
    }
    let ownerUserId = "";
    if (targetFolderId) {
      const folder = await resolveUploadCenterFolderForRequest(req, targetFolderId);
      ownerUserId = String(folder.ownerUserId || "").trim();
    }
    for (const assetId of assetIds) {
      const asset = await resolveUploadCenterAssetForRequest(req, assetId);
      if (ownerUserId && ownerUserId !== String(asset.ownerUserId || "").trim()) {
        throw new AppError("Folder and image owner mismatch.", 400);
      }
      ownerUserId = ownerUserId || String(asset.ownerUserId || "").trim();
      await moveUploadCenterAssetToFolder(asset.id, targetFolderId);
    }
    const redirectQuery = getUploadCenterRedirectQuery(req, ownerUserId);
    res.redirect(sitePath(req, `/file-center${redirectQuery}`));
  })
);

router.post(
  "/upload-center/assets/bulk-delete",
  asyncHandler(async (req, res) => {
    const assetIds = parseUploadCenterAssetIdsFromBody(req.body);
    if (!assetIds.length) {
      throw new AppError("Select at least one image.", 400);
    }
    const ownedAssetIds = [];
    let ownerUserId = "";
    for (const assetId of assetIds) {
      const asset = await resolveUploadCenterAssetForRequest(req, assetId);
      if (ownerUserId && ownerUserId !== String(asset.ownerUserId || "").trim()) {
        throw new AppError("Bulk delete can only target one user library at a time.", 400);
      }
      ownerUserId = ownerUserId || String(asset.ownerUserId || "").trim();
      ownedAssetIds.push(asset.id);
    }
    await deleteUploadCenterAssets(ownedAssetIds);
    const redirectQuery = getUploadCenterRedirectQuery(req, ownerUserId);
    res.redirect(sitePath(req, `/file-center${redirectQuery}`));
  })
);

router.post(
  "/upload-center/:assetId/delete",
  asyncHandler(async (req, res) => {
    const asset = await resolveUploadCenterAssetForRequest(req, req.params.assetId);
    await deleteUploadCenterAsset(asset.id);
    const redirectQuery = getUploadCenterRedirectQuery(req, asset.ownerUserId);
    res.redirect(sitePath(req, `/file-center${redirectQuery}`));
  })
);

router.get(
  "/docs",
  asyncHandler(async (req, res) => {
    res.render("pages/docs", {
      ...getBaseViewModel(req),
      pageTitle: "Documentation",
      docsSections: getDocsSections(req),
    });
  })
);

router.get(
  "/config",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const settings = await getSettings();
    res.render("pages/config", {
      ...getBaseViewModel(req),
      pageTitle: "Config",
      settings,
      saved: req.query.saved === "1",
      runtimeState: await getRuntimeState(),
    });
  })
);

router.post(
  "/config",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const schema = z.object({
      comfyHost: z.string().optional().default(""),
      comfyApiKey: z.string().optional().default(""),
      comfyBackendsJson: z.string().optional().default(""),
      comfyRoutingJson: z.string().optional().default(""),
      cleanupPrompt: z.string().optional().default(""),
      systemPrompt: z.string().optional().default(""),
      reviewRetentionMinutes: z.string().optional().default(""),
      adminOnlyMode: z.union([z.literal("1"), z.literal("0"), z.literal("on")]).optional(),
    });
    const body = schema.parse(req.body);
    const comfyBackends = parseJsonInput(body.comfyBackendsJson, []);
    const comfyRouting = parseJsonInput(body.comfyRoutingJson, {});
    if (!Array.isArray(comfyBackends)) {
      throw new AppError("Invalid Comfy backend configuration payload.", 400);
    }
    if (!comfyRouting || typeof comfyRouting !== "object") {
      throw new AppError("Invalid Comfy routing configuration payload.", 400);
    }
    await updateSettings({
      comfyHost: body.comfyHost.trim(),
      comfyApiKey: body.comfyApiKey.trim(),
      comfyBackends,
      comfyRouting,
      cleanupPrompt: body.cleanupPrompt,
      systemPrompt: body.systemPrompt,
      reviewRetentionMinutes: parsePositiveIntegerInput(body.reviewRetentionMinutes) || 0,
    });
    await setAdminOnlyMode(body.adminOnlyMode === "1" || body.adminOnlyMode === "on", req.currentUser);
    invalidateComfyIndicatorCache();
    invalidateCheckpointCache();
    await refreshCheckpointAvailability().catch(() => null);
    res.redirect("/config?saved=1");
  })
);

router.get(
  "/admin/users",
  requireAdmin,
  asyncHandler(async (req, res) => {
    res.render("pages/admin-users", {
      ...getBaseViewModel(req),
      pageTitle: "User Management",
      users: await listUsers(),
      created: req.query.created === "1",
      updated: req.query.updated === "1",
    });
  })
);

router.post(
  "/admin/users",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const schema = z.object({
      username: z.string().min(1),
      email: z.string().email(),
      password: z.string().min(8),
      role: z.enum(["admin", "user"]).default("user"),
      canUseCanvasEditor: z.union([z.literal("1"), z.literal("0"), z.literal("on")]).optional(),
      canUseImageFusion: z.union([z.literal("1"), z.literal("0"), z.literal("on")]).optional(),
      canUseI2V: z.union([z.literal("1"), z.literal("0"), z.literal("on")]).optional(),
      canUseI23D: z.union([z.literal("1"), z.literal("0"), z.literal("on")]).optional(),
    });
    const body = schema.parse(req.body);
    await createUser({
      ...body,
      canUseCanvasEditor: body.canUseCanvasEditor === "1" || body.canUseCanvasEditor === "on",
      canUseImageFusion: body.canUseImageFusion === "1" || body.canUseImageFusion === "on",
      canUseI2V: body.canUseI2V === "1" || body.canUseI2V === "on",
      canUseI23D: body.canUseI23D === "1" || body.canUseI23D === "on",
    });
    res.redirect("/admin/users?created=1");
  })
);

router.post(
  "/admin/users/:id",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const schema = z.object({
      role: z.enum(["admin", "user"]),
      isActive: z.union([z.literal("1"), z.literal("0"), z.literal("on")]).optional(),
      canUseCanvasEditor: z.union([z.literal("1"), z.literal("0"), z.literal("on")]).optional(),
      canUseImageFusion: z.union([z.literal("1"), z.literal("0"), z.literal("on")]).optional(),
      canUseI2V: z.union([z.literal("1"), z.literal("0"), z.literal("on")]).optional(),
      canUseI23D: z.union([z.literal("1"), z.literal("0"), z.literal("on")]).optional(),
    });
    const body = schema.parse(req.body);
    await updateUser(req.params.id, {
      role: body.role,
      isActive: body.isActive === "1" || body.isActive === "on",
      canUseCanvasEditor: body.canUseCanvasEditor === "1" || body.canUseCanvasEditor === "on",
      canUseImageFusion: body.canUseImageFusion === "1" || body.canUseImageFusion === "on",
      canUseI2V: body.canUseI2V === "1" || body.canUseI2V === "on",
      canUseI23D: body.canUseI23D === "1" || body.canUseI23D === "on",
    });
    res.redirect("/admin/users?updated=1");
  })
);

router.get(
  "/admin/queue-manager",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const queueState = await fetchWorkerQueueState();
    res.render("pages/admin-queue-manager", {
      ...getBaseViewModel(req),
      pageTitle: "Queue Manager",
      queueState,
      reset: req.query.reset === "1",
      removed: req.query.removed === "1",
    });
  })
);

router.get(
  "/admin/queue-manager.json",
  requireAdmin,
  asyncHandler(async (_req, res) => {
    const queueState = await fetchWorkerQueueState();
    res.json({
      ok: true,
      state: queueState,
    });
  })
);

router.post(
  "/admin/queue-manager/jobs/:jobId/hard-remove",
  requireAdmin,
  asyncHandler(async (req, res) => {
    await hardRemoveWorkerQueueJob(req.params.jobId);
    if (isFetchRequest(req)) {
      res.json({ ok: true });
      return;
    }
    res.redirect("/admin/queue-manager?removed=1");
  })
);

router.post(
  "/admin/queue-manager/reset",
  requireAdmin,
  asyncHandler(async (req, res) => {
    await resetWorkerQueueState();
    if (isFetchRequest(req)) {
      res.json({ ok: true });
      return;
    }
    res.redirect("/admin/queue-manager?reset=1");
  })
);

router.get(
  "/admin/checkpoints",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const entries = await listCheckpointRegistry({ includeInactive: true });
    const snapshot = getCheckpointRegistrySnapshot();
    res.render("pages/admin-checkpoints", {
      ...getBaseViewModel(req),
      pageTitle: "Checkpoint Manager",
      entries,
      defaults: snapshot.defaults || {},
      saved: req.query.saved === "1",
      refreshed: req.query.refreshed === "1",
      created: req.query.created === "1",
    });
  })
);

router.post(
  "/admin/checkpoints/defaults",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const schema = z.object({
      t2i: z.string().optional().default(""),
      i2i: z.string().optional().default(""),
      t23d: z.string().optional().default(""),
      i23d: z.string().optional().default(""),
    });
    const body = schema.parse(req.body);

    if (body.t2i) {
      await setDefaultCheckpointForPipeline("t2i", body.t2i);
    }
    if (body.i2i) {
      await setDefaultCheckpointForPipeline("i2i", body.i2i);
    }
    if (body.t23d) {
      await setDefaultCheckpointForPipeline("t23d", body.t23d);
    }
    if (body.i23d) {
      await setDefaultCheckpointForPipeline("i23d", body.i23d);
    }

    res.redirect("/admin/checkpoints?saved=1");
  })
);

router.post(
  "/admin/checkpoints/refresh",
  requireAdmin,
  asyncHandler(async (_req, res) => {
    invalidateCheckpointCache();
    await refreshCheckpointAvailability();
    res.redirect("/admin/checkpoints?refreshed=1");
  })
);

router.post(
  "/admin/checkpoints",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const schema = z.object({
      checkpointName: z.string().min(1),
      displayName: z.string().optional().default(""),
      category: z.string().optional().default(""),
      modelProfileId: z.string().optional().default(""),
      priority: z.string().optional().default("100"),
      supportsT2I: z.union([z.literal("on"), z.literal("1"), z.literal("0")]).optional(),
      supportsI2I: z.union([z.literal("on"), z.literal("1"), z.literal("0")]).optional(),
      supportsT23D: z.union([z.literal("on"), z.literal("1"), z.literal("0")]).optional(),
      supportsI23D: z.union([z.literal("on"), z.literal("1"), z.literal("0")]).optional(),
      isActive: z.union([z.literal("on"), z.literal("1"), z.literal("0")]).optional(),
    });
    const body = schema.parse(req.body);

    await createCheckpointRegistryEntry({
      checkpointName: body.checkpointName,
      displayName: body.displayName,
      category: body.category,
      modelProfileId: body.modelProfileId,
      priority: Number(body.priority) || 100,
      supportsT2I: body.supportsT2I === "on" || body.supportsT2I === "1",
      supportsI2I: body.supportsI2I === "on" || body.supportsI2I === "1",
      supportsT23D: body.supportsT23D === "on" || body.supportsT23D === "1",
      supportsI23D: body.supportsI23D === "on" || body.supportsI23D === "1",
      isActive: body.isActive === "on" || body.isActive === "1",
    });

    res.redirect("/admin/checkpoints?created=1");
  })
);

router.post(
  "/admin/checkpoints/:id",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const schema = z.object({
      displayName: z.string().optional().default(""),
      category: z.string().optional().default(""),
      modelProfileId: z.string().optional().default(""),
      priority: z.string().optional().default("100"),
      supportsT2I: z.union([z.literal("on"), z.literal("1"), z.literal("0")]).optional(),
      supportsI2I: z.union([z.literal("on"), z.literal("1"), z.literal("0")]).optional(),
      supportsT23D: z.union([z.literal("on"), z.literal("1"), z.literal("0")]).optional(),
      supportsI23D: z.union([z.literal("on"), z.literal("1"), z.literal("0")]).optional(),
      isActive: z.union([z.literal("on"), z.literal("1"), z.literal("0")]).optional(),
    });
    const body = schema.parse(req.body);

    await updateCheckpointRegistryEntry(req.params.id, {
      displayName: body.displayName,
      category: body.category,
      modelProfileId: body.modelProfileId,
      priority: Number(body.priority) || 100,
      supportsT2I: body.supportsT2I === "on" || body.supportsT2I === "1",
      supportsI2I: body.supportsI2I === "on" || body.supportsI2I === "1",
      supportsT23D: body.supportsT23D === "on" || body.supportsT23D === "1",
      supportsI23D: body.supportsI23D === "on" || body.supportsI23D === "1",
      isActive: body.isActive === "on" || body.isActive === "1",
    });

    res.redirect("/admin/checkpoints?saved=1");
  })
);

router.get(
  "/i23d",
  requireI23DAccess,
  asyncHandler(async (req, res) => {
    const reusePrefill = decodeReusePayload(req.query.reuse);
    const i23dModelProfiles = await listAvailableI23DModelProfiles();
    const defaultI23DModelProfile =
      i23dModelProfiles[0] || getI23DModelProfileById();
    const prefillSource = await buildUploadCenterPrefillSource(req);
    const preferredModelProfileId = String(reusePrefill?.modelProfileId || "").trim();
    const defaultModelProfileId =
      i23dModelProfiles.find(
        (profile) => String(profile?.id || "").trim() === preferredModelProfileId
      )?.id || String(defaultI23DModelProfile?.id || "").trim();
    const defaultShapeResolution =
      Number(reusePrefill?.shapeResolution) || Number(defaultI23DModelProfile?.latentResolution) || 3072;
    const defaultMeshDetail =
      Number(reusePrefill?.meshDetail) || Number(defaultI23DModelProfile?.octreeResolution) || 256;
    const defaultSurfaceThreshold = Number.isFinite(Number(reusePrefill?.surfaceThreshold))
      ? Number(reusePrefill.surfaceThreshold)
      : Number(defaultI23DModelProfile?.meshThreshold) || 0.6;
    res.render("pages/i23d", {
      ...getBaseViewModel(req),
      pageTitle: "I23D",
      i23dModelProfiles,
      defaultI23DModelProfileId: defaultModelProfileId,
      i23dShapeResolutionOptions: I23D_SHAPE_RESOLUTION_OPTIONS,
      i23dMeshDetailOptions: I23D_MESH_DETAIL_OPTIONS,
      defaultI23DShapeResolution: defaultShapeResolution,
      defaultI23DMeshDetail: defaultMeshDetail,
      defaultI23DSurfaceThreshold: defaultSurfaceThreshold,
      prefillSource,
      showLegacyUploader: req.query.legacyUploader === "1",
    });
  })
);

router.post(
  "/i23d",
  requireI23DAccess,
  upload.single("sourceImage"),
  asyncHandler(async (req, res) => {
    await assertGenerativeActionAllowed(req.currentUser);
    const availableI23DModelProfiles = await listAvailableI23DModelProfiles();
    const defaultI23DModelProfile =
      availableI23DModelProfiles[0] || getI23DModelProfileById();
    const schema = z.object({
      modelProfileId: z.string().optional().default(String(defaultI23DModelProfile?.id || "").trim()),
      shapeResolution: z.coerce.number().optional().default(Number(defaultI23DModelProfile?.latentResolution) || 3072),
      meshDetail: z.coerce.number().optional().default(Number(defaultI23DModelProfile?.octreeResolution) || 256),
      surfaceThreshold: z.coerce.number().optional().default(Number(defaultI23DModelProfile?.meshThreshold) || 0.6),
    });
    const body = schema.parse(req.body);
    const selectedI23DModelProfile =
      availableI23DModelProfiles.find(
        (profile) => String(profile?.id || "").trim() === String(body.modelProfileId || "").trim()
      ) || defaultI23DModelProfile;
    const uploadCenterAssetId = String(req.body?.uploadCenterAssetId || "").trim();
    let sourceImageFile = req.file || null;
    if (!sourceImageFile && uploadCenterAssetId) {
      const asset = await resolveUploadCenterAssetForRequest(req, uploadCenterAssetId);
      sourceImageFile = await copyUploadCenterAssetToTemp(asset, asset.originalName);
    }
    if (!sourceImageFile) {
      throw new AppError("A source image is required.", 400);
    }
    if (!selectedI23DModelProfile) {
      throw new AppError("No compatible I23D model profile is available.", 503);
    }
    try {
      const job = await createI23DJob({
        imageFile: sourceImageFile,
        modelProfileId: String(selectedI23DModelProfile.id || "").trim(),
        shapeResolution: body.shapeResolution,
        meshDetail: body.meshDetail,
        surfaceThreshold: body.surfaceThreshold,
        ownerUserId: req.currentUser.id,
        sourceUploadCenterAssetId: uploadCenterAssetId,
      });
      res.redirect(sitePath(req, `/jobs/${job.id}`));
    } finally {
      if (sourceImageFile?.path) {
        await fs.rm(sourceImageFile.path, { force: true }).catch(() => null);
      }
    }
  })
);

router.get(
  "/t23d",
  requireI23DAccess,
  asyncHandler(async (req, res) => {
    const reusePrefill = decodeReusePayload(req.query.reuse);
    const i23dModelProfiles = await listAvailableI23DModelProfiles();
    const defaultI23DModelProfile =
      i23dModelProfiles[0] || getI23DModelProfileById();
    const preferredModelProfileId = String(reusePrefill?.modelProfileId || "").trim();
    const defaultModelProfileId =
      i23dModelProfiles.find(
        (profile) => String(profile?.id || "").trim() === preferredModelProfileId
      )?.id || String(defaultI23DModelProfile?.id || "").trim();
    const defaultShapeResolution =
      Number(reusePrefill?.shapeResolution) || Number(defaultI23DModelProfile?.latentResolution) || 3072;
    const defaultMeshDetail =
      Number(reusePrefill?.meshDetail) || Number(defaultI23DModelProfile?.octreeResolution) || 256;
    const defaultSurfaceThreshold = Number.isFinite(Number(reusePrefill?.surfaceThreshold))
      ? Number(reusePrefill.surfaceThreshold)
      : Number(defaultI23DModelProfile?.meshThreshold) || 0.6;
    res.render("pages/t23d", {
      ...getBaseViewModel(req),
      pageTitle: "T23D",
      i23dModelProfiles,
      defaultI23DModelProfileId: defaultModelProfileId,
      i23dShapeResolutionOptions: I23D_SHAPE_RESOLUTION_OPTIONS,
      i23dMeshDetailOptions: I23D_MESH_DETAIL_OPTIONS,
      defaultI23DShapeResolution: defaultShapeResolution,
      defaultI23DMeshDetail: defaultMeshDetail,
      defaultI23DSurfaceThreshold: defaultSurfaceThreshold,
      reusePrompt: String(reusePrefill?.prompt || "").trim(),
    });
  })
);

router.post(
  "/t23d",
  requireI23DAccess,
  asyncHandler(async (req, res) => {
    await assertGenerativeActionAllowed(req.currentUser);
    const availableI23DModelProfiles = await listAvailableI23DModelProfiles();
    const defaultI23DModelProfile =
      availableI23DModelProfiles[0] || getI23DModelProfileById();
    const schema = z.object({
      prompt: z.string().min(1).max(4000),
      modelProfileId: z.string().optional().default(String(defaultI23DModelProfile?.id || "").trim()),
      shapeResolution: z.coerce.number().optional().default(Number(defaultI23DModelProfile?.latentResolution) || 3072),
      meshDetail: z.coerce.number().optional().default(Number(defaultI23DModelProfile?.octreeResolution) || 256),
      surfaceThreshold: z.coerce.number().optional().default(Number(defaultI23DModelProfile?.meshThreshold) || 0.6),
    });
    const body = schema.parse(req.body);
    const selectedI23DModelProfile =
      availableI23DModelProfiles.find(
        (profile) => String(profile?.id || "").trim() === String(body.modelProfileId || "").trim()
      ) || defaultI23DModelProfile;
    if (!selectedI23DModelProfile) {
      throw new AppError("No compatible T23D model profile is available.", 503);
    }
    const job = await createT23DJob({
      prompt: body.prompt,
      modelProfileId: String(selectedI23DModelProfile.id || "").trim(),
      shapeResolution: body.shapeResolution,
      meshDetail: body.meshDetail,
      surfaceThreshold: body.surfaceThreshold,
      ownerUserId: req.currentUser.id,
    });
    res.redirect(sitePath(req, `/jobs/${job.id}`));
  })
);

router.get(
  "/i2v",
  requireI2VAccess,
  asyncHandler(async (req, res) => {
    const reusePrefill = decodeReusePayload(req.query.reuse);
    const i2vModelProfiles = await listAvailableI2VModelProfiles();
    const defaultI2VModelProfile =
      i2vModelProfiles[0] || getI2VModelProfileById();
    const prefillSource = await buildUploadCenterPrefillSource(req);
    const preferredModelProfileId = String(reusePrefill?.modelProfileId || "").trim();
    const selectedModelProfile =
      i2vModelProfiles.find(
        (profile) => String(profile?.id || "").trim() === preferredModelProfileId
      ) || defaultI2VModelProfile;
    const defaultGenerationProfileOptions = I2V_GENERATION_PROFILE_OPTIONS.filter((option) =>
      Array.isArray(selectedModelProfile?.supportedGenerationProfiles)
        ? selectedModelProfile.supportedGenerationProfiles.includes(option.id)
        : true
    );
    const preferredGenerationProfileId = String(reusePrefill?.generationProfileId || "").trim();
    const defaultGenerationProfileId =
      defaultGenerationProfileOptions.find((option) => option.id === preferredGenerationProfileId)?.id ||
      defaultGenerationProfileOptions[0]?.id ||
      "standard";
    const requestedAspectRatio = String(reusePrefill?.targetAspectRatio || "").trim();
    const normalizedAspectRatio = I2V_ASPECT_RATIO_CHOICES.includes(requestedAspectRatio)
      ? requestedAspectRatio
      : "auto";
    res.render("pages/i2v", {
      ...getBaseViewModel(req),
      pageTitle: "I2V",
      aspectRatioChoices: I2V_ASPECT_RATIO_CHOICES,
      loras: await listSelectableLorasForUser(req.currentUser, {
        modelCategory: getI2VModelCategory(),
      }),
      i2vModelProfiles,
      i2vGenerationProfileOptions: I2V_GENERATION_PROFILE_OPTIONS,
      defaultI2VModelProfileId: String(selectedModelProfile?.id || "").trim(),
      defaultAspectRatio: normalizedAspectRatio,
      defaultDurationPreset: String(reusePrefill?.durationPreset || "short").trim() || "short",
      defaultAudioMode:
        String(reusePrefill?.audioMode || "").trim().toLowerCase() === "native_audio"
          ? "native_audio"
          : "none",
      defaultGenerationProfileId,
      defaultKeepInputResolution: reusePrefill?.keepInputResolution === true,
      submittedPrompt: String(reusePrefill?.prompt || "").trim(),
      reuseLoras: Array.isArray(reusePrefill?.loras) ? reusePrefill.loras : [],
      prefillSource,
      showLegacyUploader: req.query.legacyUploader === "1",
    });
  })
);

router.post(
  "/i2v",
  requireI2VAccess,
  upload.single("sourceImage"),
  asyncHandler(async (req, res) => {
    await assertGenerativeActionAllowed(req.currentUser);
    const availableI2VModelProfiles = await listAvailableI2VModelProfiles();
    const defaultI2VModelProfile =
      availableI2VModelProfiles[0] || getI2VModelProfileById();
    const schema = z.object({
      prompt: z.string().optional().default(""),
      modelProfileId: z.string().optional().default(String(defaultI2VModelProfile?.id || "").trim()),
      targetAspectRatio: z.enum(I2V_ASPECT_RATIO_CHOICES),
      durationPreset: z.enum(["short", "medium", "long", "xlong", "xxlong"]).optional().default("short"),
      generationProfileId: z
        .enum(["standard", "high_fps", "fast_gen_8", "fast_gen_16"])
        .optional()
        .default("standard"),
      audioMode: z.enum(["none", "native_audio"]).optional().default("none"),
      keepInputResolution: z.string().optional().default(""),
    });
    const body = schema.parse(req.body);
    const keepInputResolution = parseCheckboxValue(body.keepInputResolution);
    const selectedI2VModelProfile =
      availableI2VModelProfiles.find(
        (profile) => String(profile?.id || "").trim() === String(body.modelProfileId || "").trim()
      ) || defaultI2VModelProfile;
    if (!selectedI2VModelProfile) {
      throw new AppError("No compatible I2V model profile is available.", 503);
    }
    const supportedGenerationProfiles = getAllowedI2VGenerationProfiles(
      String(selectedI2VModelProfile.id || "").trim(),
      body.durationPreset
    );
    const normalizedGenerationProfileId = normalizeI2VGenerationProfileSelection(
      String(selectedI2VModelProfile.id || "").trim(),
      body.durationPreset,
      body.generationProfileId
    );
    const selectedLoras = await resolveSelectedLorasForUser(
      req.currentUser,
      parseRequestedI2VLoraSelections(req.body)
    );
    if (
      selectedLoras.some(
        (item) => String(item.category || "").trim().toLowerCase() !== getI2VModelCategory()
      )
    ) {
      throw new AppError("Selected LoRA is not compatible with the I2V LTX model.", 400);
    }
    const uploadCenterAssetId = String(req.body?.uploadCenterAssetId || "").trim();
    let sourceImageFile = req.file || null;
    if (!sourceImageFile && uploadCenterAssetId) {
      const asset = await resolveUploadCenterAssetForRequest(req, uploadCenterAssetId);
      sourceImageFile = await copyUploadCenterAssetToTemp(asset, asset.originalName);
    }
    if (!sourceImageFile) {
      throw new AppError("A source image is required.", 400);
    }
    try {
      const job = await createI2VJob({
        imageFile: sourceImageFile,
        prompt: body.prompt,
        modelProfileId: String(selectedI2VModelProfile.id || "").trim(),
        aspectRatio: body.targetAspectRatio,
        keepInputResolution,
        durationPreset: body.durationPreset,
        generationProfileId: normalizedGenerationProfileId,
        audioMode: body.audioMode,
        loras: selectedLoras,
        ownerUserId: req.currentUser.id,
        sourceUploadCenterAssetId: uploadCenterAssetId,
      });
      res.redirect(sitePath(req, `/jobs/${job.id}`));
    } finally {
      if (sourceImageFile?.path) {
        await fs.rm(sourceImageFile.path, { force: true }).catch(() => null);
      }
    }
  })
);

router.get(
  "/i2v-scenary",
  requireI2VAccess,
  asyncHandler(async (req, res) => {
    res.render("pages/i2v-scenary", {
      ...getBaseViewModel(req),
      pageTitle: "I2V Scenary",
      minSourceImages: I2V_SCENARY_MIN_SOURCE_IMAGES,
      maxSourceImages: I2V_SCENARY_MAX_SOURCE_IMAGES,
    });
  })
);

router.post(
  "/i2v-scenary/drafts",
  requireI2VAccess,
  multiImageUpload.array("sourceImages", I2V_SCENARY_MAX_SOURCE_IMAGES),
  asyncHandler(async (req, res) => {
    const sourceImages = Array.isArray(req.files) ? req.files : [];
    if (
      sourceImages.length < I2V_SCENARY_MIN_SOURCE_IMAGES ||
      sourceImages.length > I2V_SCENARY_MAX_SOURCE_IMAGES
    ) {
      throw new AppError(
        `Provide between ${I2V_SCENARY_MIN_SOURCE_IMAGES} and ${I2V_SCENARY_MAX_SOURCE_IMAGES} source images.`,
        400
      );
    }
    const draft = await createI2VScenaryDraft({
      imageFiles: sourceImages,
      ownerUserId: req.currentUser.id,
    });
    res.redirect(sitePath(req, `/i2v-scenary/drafts/${draft.id}`));
  })
);

router.get(
  "/i2v-scenary/drafts/:draftId",
  requireI2VAccess,
  asyncHandler(async (req, res) => {
    const draft = await requireI2VScenaryDraftAccess(req, req.params.draftId);
    const i2vModelProfiles = await listAvailableI2VModelProfiles();
    const defaultI2VModelProfile = i2vModelProfiles[0] || getI2VModelProfileById();
    res.render("pages/i2v-scenary-editor", {
      ...getBaseViewModel(req),
      pageTitle: "I2V Scenary Editor",
      draft,
      aspectRatioChoices: I2V_ASPECT_RATIO_CHOICES,
      loras: await listSelectableLorasForUser(req.currentUser, {
        modelCategory: getI2VModelCategory(),
      }),
      i2vModelProfiles,
      defaultI2VModelProfileId:
        String(draft.modelProfileId || "").trim() || String(defaultI2VModelProfile?.id || "").trim(),
      defaultAspectRatio: String(draft.targetAspectRatio || "").trim() || "auto",
      defaultKeepInputResolution: draft.keepInputResolution === true,
      defaultAudioMode:
        String(draft.audioMode || "").trim().toLowerCase() === "native_audio"
          ? "native_audio"
          : "none",
      defaultFps: Number(draft.fps) === 16 ? 16 : 8,
      defaultInterpolationTargetFps:
        Number(draft.interpolationTargetFps) === 24 || Number(draft.interpolationTargetFps) === 30
          ? Number(draft.interpolationTargetFps)
          : 0,
    });
  })
);

router.get(
  "/i2v-scenary/drafts/:draftId/frames/:frameIndex",
  requireI2VAccess,
  asyncHandler(async (req, res) => {
    const draft = await requireI2VScenaryDraftAccess(req, req.params.draftId);
    const framePath = getI2VScenaryDraftFramePath(draft, Number(req.params.frameIndex));
    if (!framePath) {
      throw new AppError("Frame not found.", 404);
    }
    res.sendFile(framePath);
  })
);

router.post(
  "/i2v-scenary/drafts/:draftId",
  requireI2VAccess,
  asyncHandler(async (req, res) => {
    await assertGenerativeActionAllowed(req.currentUser);
    const draft = await requireI2VScenaryDraftAccess(req, req.params.draftId);
    const availableI2VModelProfiles = await listAvailableI2VModelProfiles();
    const defaultI2VModelProfile =
      availableI2VModelProfiles[0] || getI2VModelProfileById();
    const schema = z.object({
      modelProfileId: z.string().optional().default(String(defaultI2VModelProfile?.id || "").trim()),
      targetAspectRatio: z.enum(I2V_ASPECT_RATIO_CHOICES),
      fps: z.enum(["8", "16"]).optional().default("8"),
      interpolationTargetFps: z.enum(["0", "24", "30"]).optional().default("0"),
      keepInputResolution: z.string().optional().default(""),
      audioModeNative: z.string().optional().default(""),
    });
    const body = schema.parse(req.body);
    const keepInputResolution = parseCheckboxValue(body.keepInputResolution);
    const audioMode = parseCheckboxValue(body.audioModeNative) ? "native_audio" : "none";
    const selectedI2VModelProfile =
      availableI2VModelProfiles.find(
        (profile) => String(profile?.id || "").trim() === String(body.modelProfileId || "").trim()
      ) || defaultI2VModelProfile;
    if (!selectedI2VModelProfile) {
      throw new AppError("No compatible I2V model profile is available.", 503);
    }
    const transitionCount = Array.isArray(draft.transitions) ? draft.transitions.length : 0;
    if (transitionCount < 1) {
      throw new AppError("Scenary draft must include at least one transition.", 400);
    }
    const requestBody = req.body && typeof req.body === "object" ? req.body : {};
    const hasTransitionLoraFields = (suffix) =>
      Object.keys(requestBody).some(
        (key) =>
          key.endsWith(suffix) &&
          (key.startsWith("loraIds") ||
            key.startsWith("loraWeights") ||
            key.startsWith("loraTriggerSelections"))
      );
    const readTransitionField = (baseKey, modernIndex, legacyIndex) => {
      const modernKey = `${baseKey}_${modernIndex}`;
      if (Object.prototype.hasOwnProperty.call(requestBody, modernKey)) {
        return requestBody[modernKey];
      }
      return requestBody[`${baseKey}_${legacyIndex}`];
    };
    const selectedTransitionLoras = await Promise.all(
      Array.from({ length: transitionCount }, (_, index) => {
        const fieldIndex = index + 1;
        const modernSuffix = `_${fieldIndex}`;
        const legacySuffix = `_${index}`;
        const requestedSelections = hasTransitionLoraFields(modernSuffix)
          ? parseRequestedI2VLoraSelections(requestBody, modernSuffix)
          : parseRequestedI2VLoraSelections(requestBody, legacySuffix);
        return resolveSelectedLorasForUser(req.currentUser, requestedSelections);
      })
    );
    if (
      selectedTransitionLoras.some((transitionLoras) =>
        transitionLoras.some(
          (item) => String(item.category || "").trim().toLowerCase() !== getI2VModelCategory()
        )
      )
    ) {
      throw new AppError("Selected LoRA is not compatible with the I2V LTX model.", 400);
    }
    const transitionPayload = {};
    for (let index = 0; index < transitionCount; index += 1) {
      const fieldIndex = index + 1;
      transitionPayload[`duration_${fieldIndex}`] = readTransitionField(
        "duration",
        fieldIndex,
        index
      );
      transitionPayload[`prompt_${fieldIndex}`] = readTransitionField(
        "prompt",
        fieldIndex,
        index
      );
      transitionPayload[`loras_${fieldIndex}`] = selectedTransitionLoras[index];
    }
    const updatedDraft = await updateI2VScenaryDraft(draft.id, {
      modelProfileId: body.modelProfileId,
      targetAspectRatio: body.targetAspectRatio,
      keepInputResolution,
      audioMode,
      fps: Number(body.fps) || 8,
      interpolationTargetFps: Number(body.interpolationTargetFps) || 0,
      ...transitionPayload,
    });
    const imageFiles = (updatedDraft?.frames || []).map((frame) => ({
      path: getI2VScenaryDraftFramePath(updatedDraft, frame.index),
      originalname: frame.originalName,
      mimetype: frame.mimeType,
    }));
    const job = await createI2VScenaryJob({
      imageFiles,
      modelProfileId: String(selectedI2VModelProfile.id || "").trim(),
      aspectRatio: body.targetAspectRatio,
      keepInputResolution,
      audioMode,
      fps: Number(body.fps) || 8,
      interpolationTargetFps: Number(body.interpolationTargetFps) || 0,
      transitionInputs: updatedDraft.transitions.map((transition) => ({
        durationSeconds: transition.durationSeconds,
        prompt: transition.prompt,
        loras: Array.isArray(transition.loras) ? transition.loras : [],
      })),
      ownerUserId: String(updatedDraft.ownerUserId || "").trim() || req.currentUser.id,
    });
    await deleteI2VScenaryDraft(draft.id);
    res.redirect(sitePath(req, `/jobs/${job.id}`));
  })
);

router.get(
  "/i2v/assets/:sessionId/:fileName",
  requireI2VAccess,
  asyncHandler(async (req, res) => {
    const session = await readI2VSession(req.params.sessionId);
    if (
      req.currentUser?.role !== "admin" &&
      String(session.ownerUserId || "").trim() !== String(req.currentUser?.id || "").trim()
    ) {
      throw new AppError("I2V asset not found.", 404);
    }
    res.set({
      "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
      Pragma: "no-cache",
      Expires: "0",
      "Surrogate-Control": "no-store",
    });
    res.sendFile(getI2VAssetPath(req.params.sessionId, req.params.fileName));
  })
);

router.get(
  "/audio",
  requireAdmin,
  asyncHandler(async (req, res) => {
    let resultSession = null;
    const requestedSessionId = String(req.query?.sessionId || "").trim();
    if (requestedSessionId) {
      const session = await readAudioSession(requestedSessionId);
      if (
        req.currentUser?.role !== "admin" &&
        String(session.ownerUserId || "").trim() !== String(req.currentUser?.id || "").trim()
      ) {
        throw new AppError("Audio session not found.", 404);
      }
      resultSession = session;
    }

    res.render("pages/audio", {
      ...getBaseViewModel(req),
      pageTitle: "Audio",
      audioLanguageOptions: AUDIO_LANGUAGE_OPTIONS,
      audioSpeedOptions: AUDIO_SPEED_OPTIONS,
      defaultDurationSeconds: 120,
      defaultBpm: 120,
      defaultLanguage: "en",
      defaultSpeed: "normal",
      submittedTags: "",
      submittedLyrics: "",
      submittedDurationSeconds: 120,
      submittedBpm: 120,
      submittedLanguage: "en",
      submittedSpeed: "normal",
      submittedSeed: "",
      resultSession,
    });
  })
);

router.post(
  "/audio",
  requireAdmin,
  asyncHandler(async (req, res) => {
    await assertGenerativeActionAllowed(req.currentUser);
    const schema = z.object({
      tags: z.string().min(1),
      lyrics: z.string().min(1),
      durationSeconds: z.coerce.number().min(10).max(600).optional().default(120),
      speed: z.enum(["slow", "normal", "fast"]).optional().default("normal"),
      bpm: z.coerce.number().min(10).max(300).optional().default(120),
      language: z.string().optional().default("en"),
      seed: z.string().optional().default(""),
    });
    const body = schema.parse(req.body);

    const rawSeed = String(body.seed || "").trim();
    const parsedSeed = rawSeed ? Number(rawSeed) : NaN;
    const normalizedSeed =
      Number.isFinite(parsedSeed) && parsedSeed >= 0 ? Math.floor(parsedSeed) : null;

    const response = await fetch(
      `${appConfig.workerInternalUrl.replace(/\/$/, "")}/internal/audio/generate`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-MDSO-Internal-Token": appConfig.internalApiToken,
        },
        body: JSON.stringify({
          user: {
            id: req.currentUser.id,
            username: req.currentUser.username,
          },
          tags: body.tags,
          lyrics: body.lyrics,
          durationSeconds: body.durationSeconds,
          speed: body.speed,
          bpm: body.bpm,
          language: body.language,
          seed: normalizedSeed,
        }),
      }
    );

    const payload = await response.json().catch(() => null);
    if (!response.ok || !payload?.ok || !payload?.session?.id) {
      throw new AppError(payload?.error || "Audio generation failed.", response.status || 500);
    }

    res.render("pages/audio", {
      ...getBaseViewModel(req),
      pageTitle: "Audio",
      audioLanguageOptions: AUDIO_LANGUAGE_OPTIONS,
      audioSpeedOptions: AUDIO_SPEED_OPTIONS,
      defaultDurationSeconds: 120,
      defaultBpm: 120,
      defaultLanguage: "en",
      defaultSpeed: "normal",
      submittedTags: body.tags,
      submittedLyrics: body.lyrics,
      submittedDurationSeconds: body.durationSeconds,
      submittedBpm: body.bpm,
      submittedLanguage: body.language,
      submittedSpeed: body.speed,
      submittedSeed: rawSeed,
      resultSession: payload.session,
    });
  })
);

router.get(
  "/audio/assets/:sessionId/:fileName",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const session = await readAudioSession(req.params.sessionId);
    if (
      req.currentUser?.role !== "admin" &&
      String(session.ownerUserId || "").trim() !== String(req.currentUser?.id || "").trim()
    ) {
      throw new AppError("Audio asset not found.", 404);
    }
    res.set({
      "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
      Pragma: "no-cache",
      Expires: "0",
      "Surrogate-Control": "no-store",
    });
    res.sendFile(getAudioAssetPath(req.params.sessionId, req.params.fileName));
  })
);

router.get(
  "/canvas",
  requireCanvasAccess,
  asyncHandler(async (req, res) => {
    const params = new URLSearchParams();
    for (const [key, rawValue] of Object.entries(req.query || {})) {
      if (Array.isArray(rawValue)) {
        for (const value of rawValue) {
          params.append(key, String(value));
        }
        continue;
      }
      if (rawValue !== undefined && rawValue !== null) {
        params.set(key, String(rawValue));
      }
    }
    const redirectPath = `/canvas-v2${params.toString() ? `?${params.toString()}` : ""}`;
    res.redirect(sitePath(req, redirectPath));
  })
);

router.get(
  "/canvas-v2",
  requireCanvasAccess,
  asyncHandler(async (req, res) => {
    const prefillSource = await buildCanvasPrefillSource(req);
    const reservation = await getCanvasReservationForRequest();
    const reservedByCurrentUser =
      reservation.active &&
      String(reservation.ownerUserId || "").trim() === String(req.currentUser?.id || "").trim();
    const blockedByOtherUser = reservation.active && !reservedByCurrentUser;

    res.render("pages/canvas-v2", {
      ...getBaseViewModel(req),
      pageTitle: "Canvas Edit",
      reservation,
      reservedByCurrentUser,
      blockedByOtherUser,
      canManageCanvasReservation: req.currentUser?.role === "admin",
      reserved: req.query.reserved === "1",
      released: req.query.released === "1",
      styleOptions: getStyleOptions(),
      canvasAspectRatioOptions: ASPECT_RATIO_CHOICES.filter((item) => item !== "auto"),
      loras: await listSelectableLorasForUser(req.currentUser, {
        modelCategory: getSingleModelCategory(),
      }),
      defaultModel: getSingleModelCheckpoint(),
      defaultUseNsfw: false,
      prefillSource,
    });
  })
);

router.post(
  "/canvas/reserve",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const reservation = await getCanvasReservationForRequest();
    if (
      reservation.active &&
      String(reservation.ownerUserId || "").trim() !== String(req.currentUser?.id || "").trim()
    ) {
      throw new AppError(
        `Canvas session already reserved by ${reservation.ownerUsername || "another user"}.`,
        409
      );
    }
    await setCanvasReservation(req.currentUser);
    res.redirect(sitePath(req, "/canvas-v2?reserved=1"));
  })
);

router.post(
  "/canvas/release",
  requireAdmin,
  asyncHandler(async (req, res) => {
    await clearCanvasReservation();
    res.redirect(sitePath(req, "/canvas-v2?released=1"));
  })
);

router.post(
  "/canvas/prefill-expand",
  requireCanvasAccess,
  canvasPrefillUpload.single("image"),
  asyncHandler(async (req, res) => {
    if (!req.file) {
      throw new AppError("A canvas image is required.", 400);
    }

    try {
      const session = await createCanvasSourceSession({
        user: req.currentUser,
        sourceImagePath: req.file.path,
        sourceImageName: req.file.originalname || "canvas-source.png",
      });
      res.json({
        ok: true,
        redirectUrl: `/expand?sourceCanvasSessionId=${encodeURIComponent(session.id)}&sourceCanvasFile=${encodeURIComponent("source.png")}`,
      });
    } finally {
      await fs.rm(req.file.path, { force: true }).catch(() => null);
    }
  })
);

router.post(
  "/canvas/workspace/init",
  requireCanvasAccess,
  canvasPrefillUpload.single("image"),
  asyncHandler(async (req, res) => {
    if (!req.file) {
      throw new AppError("A canvas image is required.", 400);
    }

    const sourceJobId = String(req.body?.sourceJobId || "").trim();
    const sourceJobPath = String(req.body?.sourceJobPath || "").trim();
    const requestedUploadCenterAssetId = String(req.body?.uploadCenterAssetId || "").trim();
    if (sourceJobId && sourceJobPath) {
      await requireJobAccess(req.currentUser, sourceJobId);
      const sourceJob = await getJob(sourceJobId);
      const resolvedAsset = resolveAssetPath(sourceJob.outputDir, sourceJobPath);
      if (!resolvedAsset) {
        throw new AppError("Source asset not found.", 404);
      }
    }

    try {
      const sourceContext = await resolveCanvasSourceCaseContext(req, {
        sourceUploadCenterAssetId: requestedUploadCenterAssetId,
        sourceImagePath: req.file.path,
        sourceImageName: req.file.originalname || "canvas-source.png",
        sourceMimeType: req.file.mimetype || "image/png",
        sourceFileSize: Number(req.file.size) || 0,
      });
      const session = await createCanvasSourceSession({
        user: req.currentUser,
        sourceImagePath: req.file.path,
        sourceImageName: req.file.originalname || "canvas-source.png",
        sourceJobId,
        sourceJobPath,
        sourceUploadCenterAssetId: sourceContext.sourceUploadCenterAssetId,
        sourceCaseId: sourceContext.sourceCaseId,
      });
      res.json({ ok: true, session });
    } finally {
      await fs.rm(req.file.path, { force: true }).catch(() => null);
    }
  })
);

router.post(
  "/canvas/workspace/:sessionId/save-to-job",
  requireCanvasAccess,
  asyncHandler(async (req, res) => {
    const session = await readCanvasSession(req.params.sessionId);
    if (
      req.currentUser?.role !== "admin" &&
      String(session.ownerUserId || "").trim() !== String(req.currentUser?.id || "").trim()
    ) {
      throw new AppError("Canvas session not found.", 404);
    }

    const sourceJobId = String(session.sourceJobId || "").trim();
    const sourceJobPath = String(session.sourceJobPath || "").trim();
    if (!sourceJobId || !sourceJobPath) {
      throw new AppError("This canvas session is not linked to a job asset.", 400);
    }

    await requireJobAccess(req.currentUser, sourceJobId);
    const updatedJob = await replaceJobImageFromCanvas(
      sourceJobId,
      sourceJobPath,
      getCanvasAssetPath(req.params.sessionId, "source.png"),
      {
        username: req.currentUser?.username || "",
        allowDuringActiveSession: true,
      }
    );

    res.json({
      ok: true,
      jobId: updatedJob.id,
      redirectedAssetPath: sourceJobPath,
    });
  })
);

router.post(
  "/canvas/workspace/:sessionId/undo",
  requireCanvasAccess,
  asyncHandler(async (req, res) => {
    const session = await readCanvasSession(req.params.sessionId);
    if (
      req.currentUser?.role !== "admin" &&
      String(session.ownerUserId || "").trim() !== String(req.currentUser?.id || "").trim()
    ) {
      throw new AppError("Canvas session not found.", 404);
    }
    const updatedSession = await revertCanvasWorkspaceToPreviousVersion(req.params.sessionId);
    res.json({ ok: true, session: await attachInlineCanvasSource(updatedSession) });
  })
);

router.post(
  "/canvas/workspace/:sessionId/original",
  requireCanvasAccess,
  asyncHandler(async (req, res) => {
    const session = await readCanvasSession(req.params.sessionId);
    if (
      req.currentUser?.role !== "admin" &&
      String(session.ownerUserId || "").trim() !== String(req.currentUser?.id || "").trim()
    ) {
      throw new AppError("Canvas session not found.", 404);
    }
    const updatedSession = await revertCanvasWorkspaceToOriginal(req.params.sessionId);
    res.json({ ok: true, session: await attachInlineCanvasSource(updatedSession) });
  })
);

router.post(
  "/canvas/extend",
  requireCanvasAccess,
  asyncHandler(async (req, res) => {
    await assertGenerativeActionAllowed(req.currentUser);
    await assertCanvasPipelineIdle();
    const schema = z.object({
      sessionId: z.string().min(1),
      extendAll: z.string().optional().default("0"),
      extendTop: z.string().optional().default("0"),
      extendRight: z.string().optional().default("0"),
      extendBottom: z.string().optional().default("0"),
      extendLeft: z.string().optional().default("0"),
    });
    const body = schema.parse(req.body);
    const workspaceSession = await readCanvasSession(body.sessionId);
    if (
      req.currentUser?.role !== "admin" &&
      String(workspaceSession.ownerUserId || "").trim() !== String(req.currentUser?.id || "").trim()
    ) {
      throw new AppError("Canvas session not found.", 404);
    }

    const extendAll = Math.max(0, Math.floor(Number(body.extendAll) || 0));
    const rawTop = Math.max(0, Math.floor(Number(body.extendTop) || 0));
    const rawRight = Math.max(0, Math.floor(Number(body.extendRight) || 0));
    const rawBottom = Math.max(0, Math.floor(Number(body.extendBottom) || 0));
    const rawLeft = Math.max(0, Math.floor(Number(body.extendLeft) || 0));
    const hasSideSpecificValue = rawTop > 0 || rawRight > 0 || rawBottom > 0 || rawLeft > 0;

    const extendTop = hasSideSpecificValue ? rawTop : extendAll;
    const extendRight = hasSideSpecificValue ? rawRight : extendAll;
    const extendBottom = hasSideSpecificValue ? rawBottom : extendAll;
    const extendLeft = hasSideSpecificValue ? rawLeft : extendAll;

    if (!extendTop && !extendRight && !extendBottom && !extendLeft) {
      throw new AppError("Provide at least one canvas extension value.", 400);
    }

    const commandTask = await startWorkerCommandTask("canvas-extend", {
      user: {
        id: req.currentUser.id,
        username: req.currentUser.username,
      },
      sessionId: body.sessionId,
      extendTop,
      extendRight,
      extendBottom,
      extendLeft,
    });
    const finalTask = await waitForWorkerCommandTask(commandTask.id, req.currentUser.id);
    const session = finalTask?.result?.session || null;
    if (!session) {
      throw new AppError("Canvas extension failed.", 500);
    }

    res.json({
      ok: true,
      session,
    });
  })
);

router.post(
  "/canvas/change-aspect",
  requireCanvasAccess,
  canvasUpload.fields([{ name: "image", maxCount: 1 }]),
  asyncHandler(async (req, res) => {
    await assertGenerativeActionAllowed(req.currentUser);
    await assertCanvasPipelineIdle();
    await ensureCanvasStorage();

    const schema = z.object({
      sessionId: z.string().min(1),
      targetAspectRatio: z.enum(ASPECT_RATIO_CHOICES.filter((item) => item !== "auto")),
      stylePresetId: z.string().optional().default(""),
      loraId: z.string().optional().default(""),
      loraTriggerSelection: z.union([z.string(), z.array(z.string())]).optional().default(""),
    });
    const body = schema.parse(req.body);
    const files = req.files || {};
    const sourceFile = Array.isArray(files.image) ? files.image[0] : null;

    if (!sourceFile) {
      throw new AppError("A source image is required.", 400);
    }

    const workspaceSession = await readCanvasSession(body.sessionId);
    if (
      req.currentUser?.role !== "admin" &&
      String(workspaceSession.ownerUserId || "").trim() !== String(req.currentUser?.id || "").trim()
    ) {
      throw new AppError("Canvas session not found.", 404);
    }

    const selectedStylePreset = resolveSelectedStylePreset(body.stylePresetId);
    const selectedLora = body.loraId
      ? await resolveSelectedLoraForUser(req.currentUser, body.loraId, body.loraTriggerSelection)
      : null;
    assertSelectedLorasMatchCategory(
      selectedLora ? [selectedLora] : [],
      getSingleModelCategory(),
      "Selected LoRA is not compatible with the Qwen image edit model."
    );
    const promptSettings = await getResolvedPromptSettingsForUser(req.currentUser.id);
    let editSessionId = "";

    try {
      const editSession = await createCanvasAspectChangeSession({
        user: req.currentUser,
        sourceImagePath: sourceFile.path,
        sourceImageName: sourceFile.originalname,
        targetAspectRatio: body.targetAspectRatio,
        systemPrompt: promptSettings.systemPrompt,
        stylePrompt: String(selectedStylePreset?.prompt || "").trim(),
        stylePresetId: String(selectedStylePreset?.id || "").trim(),
        negativePrompt: String(selectedStylePreset?.negativePrompt || "").trim(),
        model: getSingleModelCheckpoint(),
        lora: selectedLora,
      });
      editSessionId = editSession.id;
      const session = await updateCanvasWorkspaceSource({
        sessionId: body.sessionId,
        nextSourceImagePath: getCanvasAssetPath(editSession.id, "result.png"),
        pushCurrentToHistory: true,
      });
      res.json({ ok: true, session: await attachInlineCanvasSource(session) });
    } finally {
      await fs.rm(sourceFile.path, { force: true }).catch(() => null);
      if (editSessionId) {
        await fs.rm(path.join(paths.canvasSessionsDir, editSessionId), { recursive: true, force: true }).catch(() => null);
      }
    }
  })
);

router.post(
  "/canvas/apply",
  requireCanvasAccess,
  canvasUpload.fields([
    { name: "image", maxCount: 1 },
    { name: "mask", maxCount: 1 },
  ]),
  asyncHandler(async (req, res) => {
    await assertGenerativeActionAllowed(req.currentUser);
    await assertCanvasPipelineIdle();
    await ensureCanvasStorage();

    const schema = z.object({
      sessionId: z.string().min(1),
      prompt: z.string().min(1),
      stylePresetId: z.string().optional().default(""),
      loraId: z.string().optional().default(""),
      loraTriggerSelection: z.union([z.string(), z.array(z.string())]).optional().default(""),
      customTag: z.string().optional().default(""),
    });
    const body = schema.parse(req.body);
    const files = req.files || {};
    const sourceFile = Array.isArray(files.image) ? files.image[0] : null;
    const maskFile = Array.isArray(files.mask) ? files.mask[0] : null;

    if (!sourceFile) {
      throw new AppError("A source image is required.", 400);
    }

    const workspaceSession = await readCanvasSession(body.sessionId);
    if (
      req.currentUser?.role !== "admin" &&
      String(workspaceSession.ownerUserId || "").trim() !== String(req.currentUser?.id || "").trim()
    ) {
      throw new AppError("Canvas session not found.", 404);
    }

    const selectedStylePreset = resolveSelectedStylePreset(body.stylePresetId);
    const selectedLora = body.loraId
      ? await resolveSelectedLoraForUser(req.currentUser, body.loraId, body.loraTriggerSelection)
      : null;
    assertSelectedLorasMatchCategory(
      selectedLora ? [selectedLora] : [],
      getSingleModelCategory(),
      "Selected LoRA is not compatible with the Qwen image edit model."
    );
    const promptSettings = await getResolvedPromptSettingsForUser(req.currentUser.id);
    let editSessionId = "";

    try {
      const editSession = await createCanvasEditSession({
        user: req.currentUser,
        sourceImagePath: sourceFile.path,
        sourceImageName: sourceFile.originalname,
        maskImagePath: maskFile?.path || "",
        prompt: body.prompt,
        systemPrompt: promptSettings.systemPrompt,
        stylePrompt: String(selectedStylePreset?.prompt || "").trim(),
        stylePresetId: String(selectedStylePreset?.id || "").trim(),
        negativePrompt: String(selectedStylePreset?.negativePrompt || "").trim(),
        customTag: body.customTag,
        model: getSingleModelCheckpoint(),
        lora: selectedLora,
      });
      editSessionId = editSession.id;
      const session = await updateCanvasWorkspaceSource({
        sessionId: body.sessionId,
        nextSourceImagePath: getCanvasAssetPath(editSession.id, "result.png"),
        pushCurrentToHistory: true,
      });
      res.json({ ok: true, session: await attachInlineCanvasSource(session) });
    } finally {
      await fs.rm(sourceFile.path, { force: true }).catch(() => null);
      if (maskFile?.path) {
        await fs.rm(maskFile.path, { force: true }).catch(() => null);
      }
      if (editSessionId) {
        await fs.rm(path.join(paths.canvasSessionsDir, editSessionId), { recursive: true, force: true }).catch(() => null);
      }
    }
  })
);

router.get(
  "/canvas/assets/:sessionId/:fileName",
  requireCanvasAccess,
  asyncHandler(async (req, res) => {
    const session = await readCanvasSession(req.params.sessionId);
    if (
      req.currentUser?.role !== "admin" &&
      String(session.ownerUserId || "").trim() !== String(req.currentUser?.id || "").trim()
    ) {
      throw new AppError("Canvas asset not found.", 404);
    }
    const assetPath = getCanvasAssetPath(req.params.sessionId, req.params.fileName);
    res.set({
      "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
      Pragma: "no-cache",
      Expires: "0",
      "Surrogate-Control": "no-store",
    });
    res.sendFile(assetPath);
  })
);

router.post(
  "/canvas-v2/workspace/init",
  requireCanvasAccess,
  canvasPrefillUpload.single("image"),
  asyncHandler(async (req, res) => {
    if (!req.file) {
      throw new AppError("A canvas image is required.", 400);
    }

    const sourceJobId = String(req.body?.sourceJobId || "").trim();
    const sourceJobPath = String(req.body?.sourceJobPath || "").trim();
    const requestedUploadCenterAssetId = String(req.body?.uploadCenterAssetId || "").trim();
    if (sourceJobId && sourceJobPath) {
      await requireJobAccess(req.currentUser, sourceJobId);
      const sourceJob = await getJob(sourceJobId);
      const resolvedAsset = resolveAssetPath(sourceJob.outputDir, sourceJobPath);
      if (!resolvedAsset) {
        throw new AppError("Source asset not found.", 404);
      }
    }

    try {
      const sourceContext = await resolveCanvasSourceCaseContext(req, {
        sourceUploadCenterAssetId: requestedUploadCenterAssetId,
        sourceImagePath: req.file.path,
        sourceImageName: req.file.originalname || "canvas-source.png",
        sourceMimeType: req.file.mimetype || "image/png",
        sourceFileSize: Number(req.file.size) || 0,
      });
      const workspace = await createCanvasV2Workspace({
        user: req.currentUser,
        sourceImagePath: req.file.path,
        sourceImageName: req.file.originalname || "canvas-source.png",
        sourceJobId,
        sourceJobPath,
        sourceUploadCenterAssetId: sourceContext.sourceUploadCenterAssetId,
        sourceCaseId: sourceContext.sourceCaseId,
      });
      res.json({ ok: true, workspace: await attachInlineCanvasV2Workspace(workspace) });
    } finally {
      await fs.rm(req.file.path, { force: true }).catch(() => null);
    }
  })
);

router.get(
  "/canvas-v2/workspace/:sessionId/state",
  requireCanvasAccess,
  asyncHandler(async (req, res) => {
    const workspace = await requireCanvasV2WorkspaceAccess(req, req.params.sessionId);
    res.json({ ok: true, workspace: await attachInlineCanvasV2Workspace(workspace) });
  })
);

router.put(
  "/canvas-v2/workspace/:sessionId/mask",
  requireCanvasAccess,
  canvasPrefillUpload.single("mask"),
  asyncHandler(async (req, res) => {
    await requireCanvasV2WorkspaceAccess(req, req.params.sessionId);
    const brushPatch = {
      size: req.body?.brushSize,
      hardness: req.body?.brushHardness,
      flow: req.body?.brushFlow,
      spacing: req.body?.brushSpacing,
      smoothing: req.body?.brushSmoothing,
    };
    try {
      const workspace = await updateCanvasV2Mask(req.params.sessionId, req.file?.path || "", brushPatch);
      res.json({
        ok: true,
        workspace: {
          id: workspace.id,
          updatedAt: workspace.updatedAt,
          brush: workspace.brush,
        },
      });
    } finally {
      if (req.file?.path) {
        await fs.rm(req.file.path, { force: true }).catch(() => null);
      }
    }
  })
);

router.post(
  "/canvas-v2/workspace/:sessionId/clear-mask",
  requireCanvasAccess,
  asyncHandler(async (req, res) => {
    await requireCanvasV2WorkspaceAccess(req, req.params.sessionId);
    const workspace = await clearCanvasV2Mask(req.params.sessionId, { pushHistory: true });
    res.json({ ok: true, workspace: await attachInlineCanvasV2Workspace(workspace) });
  })
);

router.post(
  "/canvas-v2/workspace/:sessionId/undo",
  requireCanvasAccess,
  asyncHandler(async (req, res) => {
    await requireCanvasV2WorkspaceAccess(req, req.params.sessionId);
    const workspace = await undoCanvasV2Workspace(req.params.sessionId);
    await recordCanvasV2CaseArtifact(req, workspace, { action: "undo" }).catch(() => null);
    res.json({ ok: true, workspace: await attachInlineCanvasV2Workspace(workspace) });
  })
);

router.post(
  "/canvas-v2/workspace/:sessionId/redo",
  requireCanvasAccess,
  asyncHandler(async (req, res) => {
    await requireCanvasV2WorkspaceAccess(req, req.params.sessionId);
    const workspace = await redoCanvasV2Workspace(req.params.sessionId);
    await recordCanvasV2CaseArtifact(req, workspace, { action: "redo" }).catch(() => null);
    res.json({ ok: true, workspace: await attachInlineCanvasV2Workspace(workspace) });
  })
);

router.post(
  "/canvas-v2/workspace/:sessionId/original",
  requireCanvasAccess,
  asyncHandler(async (req, res) => {
    await requireCanvasV2WorkspaceAccess(req, req.params.sessionId);
    const workspace = await revertCanvasV2WorkspaceToOriginal(req.params.sessionId, { pushHistory: true });
    await recordCanvasV2CaseArtifact(req, workspace, { action: "original" }).catch(() => null);
    res.json({ ok: true, workspace: await attachInlineCanvasV2Workspace(workspace) });
  })
);

router.post(
  "/canvas-v2/workspace/:sessionId/save-to-job",
  requireCanvasAccess,
  asyncHandler(async (req, res) => {
    const workspace = await requireCanvasV2WorkspaceAccess(req, req.params.sessionId);
    const sourceJobId = String(workspace.sourceJobId || "").trim();
    const sourceJobPath = String(workspace.sourceJobPath || "").trim();
    if (!sourceJobId || !sourceJobPath) {
      throw new AppError("This canvas workspace is not linked to a job asset.", 400);
    }

    await requireJobAccess(req.currentUser, sourceJobId);
    const updatedJob = await replaceJobImageFromCanvas(
      sourceJobId,
      sourceJobPath,
      getCanvasV2AssetPath(req.params.sessionId, "source.png"),
      {
        username: req.currentUser?.username || "",
        allowDuringActiveSession: true,
      }
    );

    res.json({
      ok: true,
      jobId: updatedJob.id,
      redirectedAssetPath: sourceJobPath,
    });
  })
);

router.post(
  "/canvas-v2/extend",
  requireCanvasAccess,
  asyncHandler(async (req, res) => {
    await assertGenerativeActionAllowed(req.currentUser);
    await assertCanvasPipelineIdle();
    const schema = z.object({
      sessionId: z.string().min(1),
      extendAll: z.string().optional().default("0"),
      extendTop: z.string().optional().default("0"),
      extendRight: z.string().optional().default("0"),
      extendBottom: z.string().optional().default("0"),
      extendLeft: z.string().optional().default("0"),
    });
    const body = schema.parse(req.body);
    await requireCanvasV2WorkspaceAccess(req, body.sessionId);

    const extendAll = Math.max(0, Math.floor(Number(body.extendAll) || 0));
    const rawTop = Math.max(0, Math.floor(Number(body.extendTop) || 0));
    const rawRight = Math.max(0, Math.floor(Number(body.extendRight) || 0));
    const rawBottom = Math.max(0, Math.floor(Number(body.extendBottom) || 0));
    const rawLeft = Math.max(0, Math.floor(Number(body.extendLeft) || 0));
    const hasSideSpecificValue = rawTop > 0 || rawRight > 0 || rawBottom > 0 || rawLeft > 0;

    const extendTop = hasSideSpecificValue ? rawTop : extendAll;
    const extendRight = hasSideSpecificValue ? rawRight : extendAll;
    const extendBottom = hasSideSpecificValue ? rawBottom : extendAll;
    const extendLeft = hasSideSpecificValue ? rawLeft : extendAll;

    if (!extendTop && !extendRight && !extendBottom && !extendLeft) {
      throw new AppError("Provide at least one canvas extension value.", 400);
    }

    const workspace = await extendCanvasV2Workspace(body.sessionId, {
      extendTop,
      extendRight,
      extendBottom,
      extendLeft,
    });
    await recordCanvasV2CaseArtifact(req, workspace, { action: "extend" }).catch(() => null);
    res.json({ ok: true, workspace: await attachInlineCanvasV2Workspace(workspace) });
  })
);

router.post(
  "/canvas-v2/change-aspect",
  requireCanvasAccess,
  asyncHandler(async (req, res) => {
    await assertGenerativeActionAllowed(req.currentUser);
    await assertCanvasPipelineIdle();
    await ensureCanvasV2Storage();

    const schema = z.object({
      sessionId: z.string().min(1),
      targetAspectRatio: z.enum(ASPECT_RATIO_CHOICES.filter((item) => item !== "auto")),
      stylePresetId: z.string().optional().default(""),
      loraIds: z.union([z.string(), z.array(z.string())]).optional().default(""),
      loraWeights: z.union([z.string(), z.array(z.string())]).optional().default(""),
      loraTriggerSelections: z.union([z.string(), z.array(z.string())]).optional().default(""),
      loraId: z.string().optional().default(""),
      loraTriggerSelection: z.union([z.string(), z.array(z.string())]).optional().default(""),
    });
    const body = schema.parse(req.body);
    await requireCanvasV2WorkspaceAccess(req, body.sessionId);

    const selectedStylePreset = resolveSelectedStylePreset(body.stylePresetId);
    const selectedLoras = await resolveSelectedLorasForUser(
      req.currentUser,
      parseRequestedI2VLoraSelections(body),
      { minWeight: -1, maxWeight: 1, defaultWeight: 1 }
    );
    assertSelectedLorasMatchCategory(
      selectedLoras,
      getSingleModelCategory(),
      "Selected LoRA is not compatible with the Qwen image edit model."
    );
    const promptSettings = await getResolvedPromptSettingsForUser(req.currentUser.id);
    const task = await startCanvasV2WorkerTask("change-aspect", {
      user: {
        id: req.currentUser.id,
        username: req.currentUser.username,
      },
      sessionId: body.sessionId,
      targetAspectRatio: body.targetAspectRatio,
      systemPrompt: promptSettings.systemPrompt,
      stylePrompt: String(selectedStylePreset?.prompt || "").trim(),
      stylePresetId: String(selectedStylePreset?.id || "").trim(),
      negativePrompt: String(selectedStylePreset?.negativePrompt || "").trim(),
      model: getSingleModelCheckpoint(),
      loras: selectedLoras.map((item) => ({
        displayName: String(item.displayName || "").trim(),
        backendFileName: String(item.backendFileName || "").trim(),
        trigger: String(item.trigger || "").trim(),
        weight: Number(item.weight),
        modelStrength: Number(item.modelStrength),
        clipStrength: Number(item.clipStrength),
      })),
    });
    res.json({ ok: true, taskId: task.id, task });
  })
);

router.post(
  "/canvas-v2/quality",
  requireCanvasAccess,
  asyncHandler(async (req, res) => {
    await assertGenerativeActionAllowed(req.currentUser);
    await assertCanvasPipelineIdle();
    await ensureCanvasV2Storage();

    const schema = z.object({
      sessionId: z.string().min(1),
      toolPreset: z.enum(["upscale", "denoise", "repair", "full"]).optional().default("full"),
      targetMode: z.enum(["source", "2x", "4x", "custom"]).optional().default("2x"),
      customWidth: z.string().optional().default(""),
      customHeight: z.string().optional().default(""),
      fidelityPreset: z.enum(["strict", "balanced", "aggressive"]).optional().default("strict"),
      artifactPreset: z.enum(["light", "medium", "heavy"]).optional().default("medium"),
      sharpnessPreset: z.enum(["soft", "standard", "crisp"]).optional().default("standard"),
      preserveAspectRatio: z.union([z.literal("1"), z.literal("on")]).optional(),
    });

    const body = schema.parse(req.body);
    const workspace = await requireCanvasV2WorkspaceAccess(req, body.sessionId);

    const sourcePath = getCanvasV2AssetPath(body.sessionId, "source.png");
    let sourceWidth = Number(workspace?.sourceWidth) || 0;
    let sourceHeight = Number(workspace?.sourceHeight) || 0;
    if (!sourceWidth || !sourceHeight) {
      const sourceMeta = await sharp(sourcePath).metadata();
      sourceWidth = Number(sourceMeta.width) || 0;
      sourceHeight = Number(sourceMeta.height) || 0;
    }
    if (!sourceWidth || !sourceHeight) {
      throw new AppError("Unable to read source image dimensions.", 400);
    }

    const customWidth = parsePositiveIntegerInput(body.customWidth);
    const customHeight = parsePositiveIntegerInput(body.customHeight);
    let targetWidth = sourceWidth;
    let targetHeight = sourceHeight;

    if (body.targetMode === "2x") {
      targetWidth = sourceWidth * 2;
      targetHeight = sourceHeight * 2;
    } else if (body.targetMode === "4x") {
      targetWidth = sourceWidth * 4;
      targetHeight = sourceHeight * 4;
    } else if (body.targetMode === "custom") {
      if (!customWidth || !customHeight) {
        throw new AppError("Custom target width and height are required.", 400);
      }
      targetWidth = customWidth;
      targetHeight = customHeight;
    }

    if (targetWidth > 8192 || targetHeight > 8192) {
      throw new AppError("Maximum target size is 8192 x 8192.", 400);
    }

    const commandTask = await startWorkerCommandTask("qwen-quality-run", {
      user: {
        id: req.currentUser.id,
        username: req.currentUser.username,
      },
      sourceImagePath: sourcePath,
      sourceImageName: String(workspace?.sourceImageName || "canvas-source.png").trim() || "canvas-source.png",
      model: getSingleModelCheckpoint(),
      toolPreset: body.toolPreset,
      fidelityPreset: body.fidelityPreset,
      artifactPreset: body.artifactPreset,
      sharpnessPreset: body.sharpnessPreset,
      targetWidth,
      targetHeight,
      preserveAspectRatio: parseCheckboxValue(body.preserveAspectRatio),
    });
    const finalTask = await waitForWorkerCommandTask(commandTask.id, req.currentUser.id);
    const qualitySession = finalTask?.result?.session || null;
    const qualitySessionId = String(qualitySession?.id || "").trim();
    if (!qualitySessionId) {
      throw new AppError("Qwen Quality session id is missing.", 500);
    }

    const resultPath = getQwenQualityAssetPath(qualitySessionId, "result.png");
    const updatedWorkspace = await updateCanvasV2WorkspaceImage(body.sessionId, resultPath, {
      pushHistory: true,
      historyAction: `quality-${body.toolPreset}`,
    });
    await recordCanvasV2CaseArtifact(req, updatedWorkspace, {
      action: `quality-${body.toolPreset}`,
      kind: "canvas_quality",
    }).catch(() => null);

    res.json({
      ok: true,
      qualitySessionId,
      workspace: await attachInlineCanvasV2Workspace(updatedWorkspace),
    });
  })
);

router.post(
  "/canvas-v2/apply",
  requireCanvasAccess,
  asyncHandler(async (req, res) => {
    await assertGenerativeActionAllowed(req.currentUser);
    await assertCanvasPipelineIdle();
    await ensureCanvasV2Storage();

    const schema = z.object({
      sessionId: z.string().min(1),
      prompt: z.string().min(1),
      stylePresetId: z.string().optional().default(""),
      loraIds: z.union([z.string(), z.array(z.string())]).optional().default(""),
      loraWeights: z.union([z.string(), z.array(z.string())]).optional().default(""),
      loraTriggerSelections: z.union([z.string(), z.array(z.string())]).optional().default(""),
      loraId: z.string().optional().default(""),
      loraTriggerSelection: z.union([z.string(), z.array(z.string())]).optional().default(""),
      customTag: z.string().optional().default(""),
    });
    const body = schema.parse(req.body);
    await requireCanvasV2WorkspaceAccess(req, body.sessionId);

    const selectedStylePreset = resolveSelectedStylePreset(body.stylePresetId);
    const selectedLoras = await resolveSelectedLorasForUser(
      req.currentUser,
      parseRequestedI2VLoraSelections(body),
      { minWeight: -1, maxWeight: 1, defaultWeight: 1 }
    );
    assertSelectedLorasMatchCategory(
      selectedLoras,
      getSingleModelCategory(),
      "Selected LoRA is not compatible with the Qwen image edit model."
    );
    const promptSettings = await getResolvedPromptSettingsForUser(req.currentUser.id);
    const task = await startCanvasV2WorkerTask("apply", {
      user: {
        id: req.currentUser.id,
        username: req.currentUser.username,
      },
      sessionId: body.sessionId,
      prompt: body.prompt,
      systemPrompt: promptSettings.systemPrompt,
      stylePrompt: String(selectedStylePreset?.prompt || "").trim(),
      stylePresetId: String(selectedStylePreset?.id || "").trim(),
      negativePrompt: String(selectedStylePreset?.negativePrompt || "").trim(),
      customTag: body.customTag,
      model: getSingleModelCheckpoint(),
      loras: selectedLoras.map((item) => ({
        displayName: String(item.displayName || "").trim(),
        backendFileName: String(item.backendFileName || "").trim(),
        trigger: String(item.trigger || "").trim(),
        weight: Number(item.weight),
        modelStrength: Number(item.modelStrength),
        clipStrength: Number(item.clipStrength),
      })),
    });
    res.json({ ok: true, taskId: task.id, task });
  })
);

router.get(
  "/canvas-v2/tasks/:taskId/status",
  requireCanvasAccess,
  asyncHandler(async (req, res) => {
    const taskId = String(req.params?.taskId || "").trim();
    const sessionId = String(req.query?.sessionId || "").trim();
    if (!taskId || !sessionId) {
      throw new AppError("Canvas v2 task id and session id are required.", 400);
    }

    await requireCanvasV2WorkspaceAccess(req, sessionId);

    const task = await readCanvasV2WorkerTaskStatusWithRetry(taskId, req.currentUser.id);
    if (String(task.sessionId || "").trim() !== sessionId) {
      throw new AppError("Canvas v2 task session mismatch.", 409);
    }
    res.json({ ok: true, task });
  })
);

router.post(
  "/canvas-v2/prefill-expand",
  requireCanvasAccess,
  asyncHandler(async (req, res) => {
    const schema = z.object({
      sessionId: z.string().min(1),
    });
    const body = schema.parse(req.body);
    await requireCanvasV2WorkspaceAccess(req, body.sessionId);

    const sourcePath = getCanvasV2AssetPath(body.sessionId, "source.png");
    const workspace = await readCanvasV2Workspace(body.sessionId);
    const sourceSession = await createCanvasSourceSession({
      user: req.currentUser,
      sourceImagePath: sourcePath,
      sourceImageName: workspace.sourceImageName || "canvas-v2-source.png",
    });

    res.json({
      ok: true,
      redirectUrl: `/expand?sourceCanvasSessionId=${encodeURIComponent(sourceSession.id)}&sourceCanvasFile=${encodeURIComponent("source.png")}`,
    });
  })
);

router.get(
  "/canvas-v2/assets/:sessionId/:fileName",
  requireCanvasAccess,
  asyncHandler(async (req, res) => {
    await requireCanvasV2WorkspaceAccess(req, req.params.sessionId);
    const assetPath = getCanvasV2AssetPath(req.params.sessionId, req.params.fileName);
    res.set({
      "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
      Pragma: "no-cache",
      Expires: "0",
      "Surrogate-Control": "no-store",
    });
    res.sendFile(assetPath);
  })
);

router.get(
  "/fusion",
  requireImageFusionAccess,
  asyncHandler(async (req, res) => {
    const runtimeState = await getRuntimeState();
    const { basePrefillSource, referencePrefillSource } = await buildFusionPrefillSources(req);
    res.render("pages/fusion", {
      ...getBaseViewModel(req),
      pageTitle: "ImageFusion",
      aspectRatioChoices: FUSION_ASPECT_RATIO_CHOICES,
      defaultAspectRatio: "1:1",
      defaultModel: getSingleModelCheckpoint(),
      loadedCheckpoint: runtimeState.currentLoadedCheckpoint || "",
      resultSession: null,
      submittedPrompt: "",
      basePrefillSource,
      referencePrefillSource,
      showLegacyUploader: req.query.legacyUploader === "1",
    });
  })
);

router.post(
  "/fusion",
  requireImageFusionAccess,
  canvasUpload.fields([
    { name: "baseImage", maxCount: 1 },
    { name: "referenceImage", maxCount: 1 },
  ]),
  asyncHandler(async (req, res) => {
    await assertGenerativeActionAllowed(req.currentUser);
    const schema = z.object({
      prompt: z.string().min(1),
      targetAspectRatio: z.enum(FUSION_ASPECT_RATIO_CHOICES),
    });
    const body = schema.parse(req.body);
    const files = req.files || {};
    let baseImage = Array.isArray(files.baseImage) ? files.baseImage[0] : null;
    let referenceImage = Array.isArray(files.referenceImage) ? files.referenceImage[0] : null;
    const baseUploadCenterAssetId = String(req.body?.baseUploadCenterAssetId || "").trim();
    const referenceUploadCenterAssetId = String(req.body?.referenceUploadCenterAssetId || "").trim();
    if (!baseImage && baseUploadCenterAssetId) {
      const asset = await resolveUploadCenterAssetForRequest(req, baseUploadCenterAssetId);
      baseImage = await copyUploadCenterAssetToTemp(asset, asset.originalName);
    }
    if (!referenceImage && referenceUploadCenterAssetId) {
      const asset = await resolveUploadCenterAssetForRequest(req, referenceUploadCenterAssetId);
      referenceImage = await copyUploadCenterAssetToTemp(asset, asset.originalName);
    }
    if (!baseImage || !referenceImage) {
      throw new AppError("Base image and reference image are required.", 400);
    }

    const runtimeState = await getRuntimeState();
    const model = getSingleModelCheckpoint();

    try {
      const commandTask = await startWorkerCommandTask("fusion-generate", {
        user: {
          id: req.currentUser.id,
          username: req.currentUser.username,
        },
        baseImagePath: baseImage.path,
        baseImageName: baseImage.originalname || "base-image",
        referenceImagePath: referenceImage.path,
        referenceImageName: referenceImage.originalname || "reference-image",
        prompt: body.prompt,
        model,
        targetAspectRatio: body.targetAspectRatio,
      });
      const finalTask = await waitForWorkerCommandTask(commandTask.id, req.currentUser.id);
      const fusionSession = finalTask?.result?.session || null;
      if (!fusionSession) {
        throw new AppError("ImageFusion failed.", 500);
      }

      res.render("pages/fusion", {
        ...getBaseViewModel(req),
        pageTitle: "ImageFusion",
        aspectRatioChoices: FUSION_ASPECT_RATIO_CHOICES,
        defaultAspectRatio: body.targetAspectRatio,
        defaultModel: model,
        loadedCheckpoint: runtimeState.currentLoadedCheckpoint || "",
        resultSession: fusionSession,
        submittedPrompt: body.prompt,
        basePrefillSource: null,
        referencePrefillSource: null,
        showLegacyUploader: false,
      });
    } finally {
      await fs.rm(baseImage.path, { force: true }).catch(() => null);
      await fs.rm(referenceImage.path, { force: true }).catch(() => null);
    }
  })
);

router.get(
  "/fusion/assets/:sessionId/:fileName",
  requireImageFusionAccess,
  asyncHandler(async (req, res) => {
    const session = await readFusionSession(req.params.sessionId);
    if (
      req.currentUser?.role !== "admin" &&
      String(session.ownerUserId || "").trim() !== String(req.currentUser?.id || "").trim()
    ) {
      throw new AppError("Fusion asset not found.", 404);
    }
    res.set({
      "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
      Pragma: "no-cache",
      Expires: "0",
      "Surrogate-Control": "no-store",
    });
    res.sendFile(getFusionAssetPath(req.params.sessionId, req.params.fileName));
  })
);

router.get(
  "/expand",
  asyncHandler(async (req, res) => {
    const reusePrefill = decodeReusePayload(req.query.reuse);
    const runtimeState = await getRuntimeState();
    const prefillSource = await buildExpandPrefillSource(req);
    res.render("pages/expand", {
      ...getBaseViewModel(req),
      pageTitle: "I2I Optimizer",
      promptLists: await listPromptListsForUser(req.currentUser),
      loras: await listSelectableLorasForUser(req.currentUser, {
        modelCategory: getSingleModelCategory(),
      }),
      prefillSource,
      styleOptions: getStyleOptions(),
      defaultModel: getSingleModelCheckpoint(),
      loadedCheckpoint: runtimeState.currentLoadedCheckpoint || "",
      showLegacyUploader: req.query.legacyUploader === "1",
      reusePrefill,
    });
  })
);

router.get(
  "/optimize/solo",
  asyncHandler(async (req, res) => {
    res.redirect("/expand");
  })
);

router.post(
  "/expand",
  upload.single("image"),
  asyncHandler(async (req, res) => {
    await assertGenerativeActionAllowed(req.currentUser);

    const schema = z.object({
      promptSource: z.enum(["manual", "prompt-list"]).optional().default("prompt-list"),
      promptListId: z.string().optional().default(""),
      prompt: z.string().optional().default(""),
      imageCount: z.string().optional().default("1"),
      sourceJobId: z.string().optional().default(""),
      sourcePath: z.string().optional().default(""),
      sourceCanvasSessionId: z.string().optional().default(""),
      sourceCanvasFile: z.string().optional().default(""),
      loraId: z.string().optional().default(""),
      loraTriggerSelection: z.union([z.string(), z.array(z.string())]).optional().default(""),
      stylePresetId: z.string().optional().default(""),
      customTag: z.string().optional().default(""),
      expandOnly: z.any().optional(),
      preserveSourceRatio: z.any().optional(),
      sourceWidth: z.string().optional().default(""),
      sourceHeight: z.string().optional().default(""),
    });

    const body = schema.parse(req.body);
    const expandOnly = parseCheckboxValue(body.expandOnly);
    const preserveSourceRatio = parseCheckboxValue(body.preserveSourceRatio);
    let sourceWidth = parsePositiveIntegerInput(body.sourceWidth);
    let sourceHeight = parsePositiveIntegerInput(body.sourceHeight);
    const uploadCenterAssetId = String(req.body?.uploadCenterAssetId || "").trim();
    let sourceImageFile = req.file || null;
    if (!sourceImageFile && uploadCenterAssetId) {
      const asset = await resolveUploadCenterAssetForRequest(req, uploadCenterAssetId);
      sourceImageFile = await copyUploadCenterAssetToTemp(asset, asset.originalName);
    }
    if (
      !sourceImageFile &&
      !(body.sourceJobId && body.sourcePath) &&
      !(body.sourceCanvasSessionId && body.sourceCanvasFile)
    ) {
      throw new AppError("An image upload is required.");
    }
    if ((!sourceWidth || !sourceHeight) && sourceImageFile?.path) {
      const sourceMeta = await sharp(sourceImageFile.path).metadata().catch(() => null);
      if (!sourceWidth) {
        const metaWidth = Number(sourceMeta?.width) || 0;
        if (metaWidth > 0) {
          sourceWidth = Math.floor(metaWidth);
        }
      }
      if (!sourceHeight) {
        const metaHeight = Number(sourceMeta?.height) || 0;
        if (metaHeight > 0) {
          sourceHeight = Math.floor(metaHeight);
        }
      }
    }
    try {
      const selectedStylePreset = resolveSelectedStylePreset(body.stylePresetId);
      const selectedLoras = await resolveSelectedLorasForUser(
        req.currentUser,
        parseRequestedI2VLoraSelections(req.body)
      );
      if (
        selectedLoras.some((item) => String(item.category || "").trim() !== getSingleModelCategory())
      ) {
        throw new AppError("Selected LoRA is not compatible with the Qwen optimizer model.", 400);
      }
      let job;
      const manualPrompts =
        body.promptSource === "manual"
          ? [body.prompt]
              .flatMap((item) => Array(parsePositiveIntegerInput(body.imageCount) || 1).fill(item))
          : [];
      const selectedPromptList =
        body.promptSource === "prompt-list" && body.promptListId
          ? await getPromptListForUser(req.currentUser, body.promptListId)
          : null;

      if (sourceImageFile) {
        if (body.promptSource === "manual") {
          job = await createManualExpandJob({
            imageFile: sourceImageFile,
            prompt: body.prompt,
            imageCount: parsePositiveIntegerInput(body.imageCount) || 1,
            loras: selectedLoras,
            stylePreset: selectedStylePreset,
            customTag: body.customTag,
            model: getSingleModelCheckpoint(),
            ownerUserId: req.currentUser.id,
            useNsfw: false,
            expandOnly,
            preserveSourceRatio,
            sourceWidth,
            sourceHeight,
            sourceUploadCenterAssetId: uploadCenterAssetId,
          });
        } else {
          job = await createExpandJob({
            imageFile: sourceImageFile,
            promptListId: body.promptListId,
            loras: selectedLoras,
            stylePreset: selectedStylePreset,
            customTag: body.customTag,
            model: getSingleModelCheckpoint(),
            ownerUserId: req.currentUser.id,
            useNsfw: false,
            expandOnly,
            preserveSourceRatio,
            sourceWidth,
            sourceHeight,
            sourceUploadCenterAssetId: uploadCenterAssetId,
          });
        }
      } else if (body.sourceJobId && body.sourcePath && body.promptSource === "manual") {
        job = await createExpandJobFromExistingImage(body.sourceJobId, body.sourcePath, {
          ownerUserId: req.currentUser.id,
          prompts: manualPrompts,
          loras: selectedLoras,
          stylePreset: selectedStylePreset,
          customTag: body.customTag,
          model: getSingleModelCheckpoint(),
          expandOnly,
          preserveSourceRatio,
          sourceWidth,
          sourceHeight,
        });
      } else if (body.sourceJobId && body.sourcePath) {
        job = await createExpandJobFromExistingImage(body.sourceJobId, body.sourcePath, {
          ownerUserId: req.currentUser.id,
          promptList: selectedPromptList,
          loras: selectedLoras,
          stylePreset: selectedStylePreset,
          customTag: body.customTag,
          model: getSingleModelCheckpoint(),
          expandOnly,
          preserveSourceRatio,
          sourceWidth,
          sourceHeight,
        });
      } else {
        const canvasSession = await readCanvasSession(body.sourceCanvasSessionId);
        if (
          req.currentUser?.role !== "admin" &&
          String(canvasSession.ownerUserId || "").trim() !== String(req.currentUser?.id || "").trim()
        ) {
          throw new AppError("Canvas source not found.", 404);
        }
        const canvasSourcePath = getCanvasAssetPath(body.sourceCanvasSessionId, body.sourceCanvasFile);
        const canvasImageFile = {
          path: canvasSourcePath,
          originalname: path.basename(body.sourceCanvasFile),
        };
        if (body.promptSource === "manual") {
          job = await createManualExpandJob({
            imageFile: canvasImageFile,
            prompt: body.prompt,
            imageCount: parsePositiveIntegerInput(body.imageCount) || 1,
            loras: selectedLoras,
            stylePreset: selectedStylePreset,
            customTag: body.customTag,
            model: getSingleModelCheckpoint(),
            ownerUserId: req.currentUser.id,
            useNsfw: false,
            expandOnly,
            preserveSourceRatio,
            sourceWidth,
            sourceHeight,
            moveSourceFile: false,
            sourceCanvasSessionId: body.sourceCanvasSessionId,
          });
        } else {
          job = await createExpandJob({
            imageFile: canvasImageFile,
            promptListId: body.promptListId,
            loras: selectedLoras,
            stylePreset: selectedStylePreset,
            customTag: body.customTag,
            model: getSingleModelCheckpoint(),
            ownerUserId: req.currentUser.id,
            useNsfw: false,
            expandOnly,
            preserveSourceRatio,
            sourceWidth,
            sourceHeight,
            moveSourceFile: false,
            sourceCanvasSessionId: body.sourceCanvasSessionId,
          });
        }
      }
      res.redirect(`/jobs/${job.id}`);
    } finally {
      if (sourceImageFile?.path) {
        await fs.rm(sourceImageFile.path, { force: true }).catch(() => null);
      }
    }
  })
);

router.post(
  "/optimize/solo",
  asyncHandler(async (req, res) => {
    res.redirect(307, "/expand");
  })
);

router.get(
  "/generate",
  asyncHandler(async (req, res) => {
    const reusePrefill = decodeReusePayload(req.query.reuse);
    const runtimeState = await getRuntimeState();
    res.render("pages/generate", {
      ...getBaseViewModel(req),
      pageTitle: "T2I Generator",
      promptLists: await listPromptListsForUser(req.currentUser),
      loras: await listSelectableLorasForUser(req.currentUser),
      styleOptions: getStyleOptions(),
      modelOptions: getGeneratorModelOptions(),
      defaultModel: getGeneratorModelOptions()[0]?.checkpoint || getSingleModelCheckpoint(),
      loadedCheckpoint: runtimeState.currentLoadedCheckpoint || "",
      aspectRatioChoices: ASPECT_RATIO_CHOICES,
      reusePrefill,
    });
  })
);

router.post(
  "/generate",
  asyncHandler(async (req, res) => {
    await assertGenerativeActionAllowed(req.currentUser);
    const schema = z.object({
      promptSource: z.enum(["manual", "prompt-list"]).optional().default("prompt-list"),
      promptListId: z.string().optional().default(""),
      prompt: z.string().optional().default(""),
      imageCount: z.string().optional().default("1"),
      loraId: z.string().optional().default(""),
      loraTriggerSelection: z.union([z.string(), z.array(z.string())]).optional().default(""),
      stylePresetId: z.string().optional().default(""),
      customTag: z.string().optional().default(""),
      aspectRatio: z.enum(ASPECT_RATIO_CHOICES),
      model: z.string().optional().default(""),
    });

    const body = schema.parse(req.body);
    const selectedStylePreset = resolveSelectedStylePreset(body.stylePresetId);
    const selectedModel = resolveRequestedGeneratorModel(body.model);
    const selectedModelCategory = getGeneratorModelCategory(selectedModel);
    const selectedLoras = await resolveSelectedLorasForUser(
      req.currentUser,
      parseRequestedI2VLoraSelections(req.body)
    );
    if (
      selectedLoras.some(
        (item) => String(item.category || "").trim().toLowerCase() !== selectedModelCategory
      )
    ) {
      throw new AppError("Selected LoRA is not compatible with the chosen generator model.", 400);
    }
    let job;
    if (body.promptSource === "manual") {
      job = await createManualGenerateJob({
        prompt: body.prompt,
        imageCount: parsePositiveIntegerInput(body.imageCount) || 1,
        loras: selectedLoras,
        stylePreset: selectedStylePreset,
        customTag: body.customTag,
        aspectRatio: body.aspectRatio,
        model: selectedModel,
        ownerUserId: req.currentUser.id,
        useNsfw: false,
      });
    } else {
      await getPromptListForUser(req.currentUser, body.promptListId);
      job = await createBatchGenerateJob({
        promptListId: body.promptListId,
        loras: selectedLoras,
        stylePreset: selectedStylePreset,
        customTag: body.customTag,
        aspectRatio: body.aspectRatio,
        model: selectedModel,
        ownerUserId: req.currentUser.id,
        useNsfw: false,
      });
    }
    res.redirect(`/jobs/${job.id}`);
  })
);

router.post(
  "/generate/iterate",
  asyncHandler(async (req, res) => {
    const schema = z.object({
      prompt: z.string().min(1),
      model: z.string().optional().default(""),
      iterationCount: z.union([z.string(), z.number()]).optional().default("1"),
      iterationProfile: z.string().optional().default(""),
    });
    const body = schema.parse(req.body);
    const selectedModel = resolveRequestedGeneratorModel(body.model);
    const normalizedIterationCount = Math.max(
      1,
      Math.min(8, Math.floor(Number(body.iterationCount) || 1))
    );

    const commandTask = await startWorkerCommandTask("t2i-prompt-iterate", {
      user: {
        id: req.currentUser.id,
        username: req.currentUser.username,
      },
      prompt: body.prompt,
      model: selectedModel,
      iterationCount: normalizedIterationCount,
      iterationProfile: String(body.iterationProfile || "").trim(),
      maxLength: 640,
    });
    const finalTask = await waitForWorkerCommandTask(commandTask.id, req.currentUser.id, {
      timeoutMs: Math.max(120000, appConfig.comfyPollTimeoutMs || 600000),
      pollIntervalMs: 1000,
    });
    const iterateResult = finalTask?.result?.result || null;
    if (!iterateResult?.refinedPrompt) {
      throw new AppError("Prompt iteration failed.", 500);
    }

    res.json({
      ok: true,
      refinedPrompt: String(iterateResult.refinedPrompt || "").trim(),
      sourcePrompt: String(iterateResult.prompt || "").trim(),
      promptId: String(iterateResult.promptId || "").trim(),
      node: String(iterateResult.node || "").trim(),
      iterationCount: normalizedIterationCount,
    });
  })
);

router.get(
  "/generate/solo",
  asyncHandler(async (req, res) => {
    res.redirect("/generate");
  })
);

router.post(
  "/generate/solo",
  asyncHandler(async (req, res) => {
    res.redirect(307, "/generate");
  })
);

router.get(
  "/generate/batch",
  asyncHandler(async (req, res) => {
    res.redirect("/generate");
  })
);

router.post(
  "/generate/batch",
  asyncHandler(async (req, res) => {
    res.redirect(307, "/generate");
  })
);

router.get(
  "/loras",
  asyncHandler(async (req, res) => {
    res.render("pages/loras", {
      ...getBaseViewModel(req),
      pageTitle: "LoRA Manager",
      loras:
        req.currentUser?.role === "admin"
          ? await listLoras()
          : await listLorasForUser(req.currentUser),
      editItem: null,
    });
  })
);

router.get(
  "/loras/:id",
  asyncHandler(async (req, res) => {
    res.render("pages/loras", {
      ...getBaseViewModel(req),
      pageTitle: "LoRA Manager",
      loras:
        req.currentUser?.role === "admin"
          ? await listLoras()
          : await listLorasForUser(req.currentUser),
      editItem: await getLoraForUser(req.currentUser, req.params.id),
    });
  })
);

router.post(
  "/loras",
  loraUpload.single("loraFile"),
  asyncHandler(async (req, res) => {
    let created = null;
    if (!req.file) {
      throw new AppError("A LoRA file upload is required.");
    }

    try {
      console.info("[lora:upload:start]", {
        userId: req.currentUser?.id || null,
        username: req.currentUser?.username || null,
        originalName: req.file.originalname,
        sizeBytes: Number(req.file.size) || 0,
        bodyKeys: Object.keys(req.body || {}),
      });

      const schema = z.object({
        name: z.string().min(1),
        description: z.string().optional().default(""),
        trigger: z.string().optional().default(""),
        category: z.string().optional().default(""),
        isPublic: z.enum(["0", "1"]).optional().default("0"),
      });

      const body = schema.parse(req.body);
      created = await createLora(
        {
          ...body,
          file: req.file,
        },
        {
          ownerUserId: req.currentUser.id,
          ownerUsername: req.currentUser.username,
          isPublic: body.isPublic === "1",
        }
      );
      if (isFetchRequest(req)) {
        console.info("[lora:upload:queued]", {
          loraId: created.id,
          storedFileName: created.storedFileName,
          syncStatus: created.syncStatus,
        });
        res.json({
          ok: true,
          redirect: "/loras",
          loraId: created.id,
          syncStatus: created.syncStatus,
        });
        return;
      }
      res.redirect("/loras");
    } catch (error) {
      if (req.file?.path && !created) {
        await fs.rm(req.file.path, { force: true }).catch(() => null);
      }
      throw error;
    }
  })
);

router.post(
  "/loras/:id",
  asyncHandler(async (req, res) => {
    const schema = z.object({
      name: z.string().min(1),
      description: z.string().optional().default(""),
      trigger: z.string().optional().default(""),
      category: z.string().optional().default(""),
      isPublic: z.enum(["0", "1"]).optional().default("0"),
    });

    const body = schema.parse(req.body);
    await updateLora(
      req.params.id,
      {
        ...body,
        isPublic: body.isPublic === "1",
      },
      req.currentUser
    );
    res.redirect("/loras");
  })
);

router.post(
  "/loras/:id/delete",
  asyncHandler(async (req, res) => {
    await deleteLoraForUser(req.currentUser, req.params.id);
    res.redirect("/loras");
  })
);

router.get(
  "/prompt-lists",
  asyncHandler(async (req, res) => {
    res.render("pages/prompt-lists", {
      ...getBaseViewModel(req),
      pageTitle: "Prompt Lists",
      promptLists:
        req.currentUser?.role === "admin"
          ? await listPromptLists()
          : await listPromptListsForUser(req.currentUser),
      editItem: null,
      canMarkGlobal: req.currentUser?.role === "admin",
    });
  })
);

router.get(
  "/prompt-lists/:id",
  asyncHandler(async (req, res) => {
    res.render("pages/prompt-lists", {
      ...getBaseViewModel(req),
      pageTitle: "Prompt Lists",
      promptLists:
        req.currentUser?.role === "admin"
          ? await listPromptLists()
          : await listPromptListsForUser(req.currentUser),
      editItem: await getPromptListForUser(req.currentUser, req.params.id),
      canMarkGlobal: req.currentUser?.role === "admin",
    });
  })
);

router.post(
  "/prompt-lists",
  asyncHandler(async (req, res) => {
    const schema = z.object({
      name: z.string().min(1),
      description: z.string().optional().default(""),
      promptsText: z.string().min(1),
      isGlobal: z.union([z.literal("1"), z.literal("on")]).optional(),
    });

    const body = schema.parse(req.body);
    await createPromptList(body, {
      ownerUserId: req.currentUser.id,
      ownerUsername: req.currentUser.username,
      isGlobal: req.currentUser?.role === "admin" && Boolean(body.isGlobal),
    });
    res.redirect("/prompt-lists");
  })
);

router.post(
  "/prompt-lists/:id",
  asyncHandler(async (req, res) => {
    const schema = z.object({
      name: z.string().min(1),
      description: z.string().optional().default(""),
      promptsText: z.string().min(1),
      isGlobal: z.union([z.literal("1"), z.literal("on")]).optional(),
    });
    const body = schema.parse(req.body);
    await updatePromptListForUser(req.currentUser, req.params.id, body, {
      isGlobal: req.currentUser?.role === "admin" && Boolean(body.isGlobal),
    });
    res.redirect("/prompt-lists");
  })
);

router.post(
  "/prompt-lists/:id/delete",
  asyncHandler(async (req, res) => {
    await deletePromptListForUser(req.currentUser, req.params.id);
    res.redirect("/prompt-lists");
  })
);

router.get(
  "/jobs",
  asyncHandler(async (req, res) => {
    const jobs = await enrichJobsForAdminDisplay(req, await listJobsForRequest(req));
    res.render("pages/jobs", {
      ...getBaseViewModel(req),
      pageTitle: "Jobs",
      jobs,
    });
  })
);

router.get(
  "/jobs.json",
  asyncHandler(async (req, res) => {
    const jobs = await enrichJobsForAdminDisplay(req, await listJobsForRequest(req));
    res.json(jobs);
  })
);

router.get(
  "/jobs/:id",
  asyncHandler(async (req, res) => {
    const job = await getAuthorizedJob(req, req.params.id);
    const cleanupReview = await buildCleanupReviewPayload(req, job);
    res.render("pages/job-detail", {
      ...getBaseViewModel(req),
      pageTitle: "Job Detail",
      job,
      galleryItems: [],
      cleanupReview,
    });
  })
);

router.post(
  "/jobs/:id/request-review",
  asyncHandler(async (req, res) => {
    await assertBackendNotInMaintenanceMode();
    await assertCanvasReservationAllowsGeneration(req.currentUser);
    await requireJobAccess(req.currentUser, req.params.id);
    await requestJobReviewSession(req.params.id);
    res.redirect(`/jobs/${req.params.id}`);
  })
);

router.post(
  "/jobs/:id/delete",
  asyncHandler(async (req, res) => {
    await requireJobAccess(req.currentUser, req.params.id);
    await deleteJob(req.params.id);
    res.redirect("/jobs");
  })
);

router.post(
  "/jobs/:id/nuke",
  asyncHandler(async (req, res) => {
    await requireJobAccess(req.currentUser, req.params.id);
    await nukeJob(req.params.id);
    if (isFetchRequest(req)) {
      res.json({ ok: true });
      return;
    }
    res.redirect("/jobs");
  })
);

router.post(
  "/jobs/:id/cancel",
  asyncHandler(async (req, res) => {
    await requireJobAccess(req.currentUser, req.params.id);
    await cancelJob(req.params.id);
    res.redirect(`/jobs/${req.params.id}`);
  })
);

router.post(
  "/jobs/:id/release",
  asyncHandler(async (req, res) => {
    await requireJobAccess(req.currentUser, req.params.id);
    await releaseJobRetention(req.params.id);
    res.redirect(`/jobs/${req.params.id}`);
  })
);

router.post(
  "/jobs/:id/resume",
  asyncHandler(async (req, res) => {
    await assertGenerativeActionAllowed(req.currentUser);
    await requireJobAccess(req.currentUser, req.params.id);
    await resumeFailedJob(req.params.id);
    res.redirect(`/jobs/${req.params.id}`);
  })
);

router.get(
  "/jobs/:id/reuse",
  asyncHandler(async (req, res) => {
    const job = await getAuthorizedJob(req, req.params.id);
    if (!job) {
      throw new AppError("Job not found.", 404);
    }

    if (job.type === "i2v-scenary") {
      const draft = await rebuildI2VScenaryDraftFromJob(req, job);
      res.redirect(sitePath(req, `/i2v-scenary/drafts/${draft.id}`));
      return;
    }

    const reuseRedirect = buildReuseRedirectFromJob(job);
    if (!reuseRedirect?.targetPath) {
      throw new AppError("This job type does not support reusing settings.", 400);
    }
    const encodedPayload = encodeReusePayload(reuseRedirect.payload || {});
    const separator = reuseRedirect.targetPath.includes("?") ? "&" : "?";
    const target = encodedPayload
      ? `${reuseRedirect.targetPath}${separator}reuse=${encodeURIComponent(encodedPayload)}`
      : reuseRedirect.targetPath;
    res.redirect(sitePath(req, target));
  })
);

router.post(
  "/jobs/:id/images/expand",
  asyncHandler(async (req, res) => {
    const assetPath = typeof req.query.path === "string" ? req.query.path : "";
    const sourceJob = await getAuthorizedJob(req, req.params.id);
    const resolvedAsset = resolveAssetPath(sourceJob.outputDir, assetPath);
    if (!resolvedAsset) {
      throw new AppError("Asset not found.", 404);
    }
    res.redirect(
      `/expand?sourceJobId=${encodeURIComponent(req.params.id)}&sourcePath=${encodeURIComponent(resolvedAsset.relativePath)}`
    );
  })
);

router.post(
  "/jobs/:id/images/delete",
  asyncHandler(async (req, res) => {
    const assetPath = typeof req.query.path === "string" ? req.query.path : "";
    const job = await getAuthorizedJob(req, req.params.id);
    const resolvedAsset = resolveAssetPath(job.outputDir, assetPath);
    if (!resolvedAsset) {
      throw new AppError("Asset not found.", 404);
    }

    await deleteJobImage(req.params.id, resolvedAsset.relativePath);
    if (isFetchRequest(req)) {
      res.json({ ok: true });
      return;
    }
    res.redirect(`/jobs/${req.params.id}`);
  })
);

router.post(
  "/jobs/:id/cleanup-review",
  asyncHandler(async (req, res) => {
    await assertGenerativeActionAllowed(req.currentUser);
    await requireJobAccess(req.currentUser, req.params.id);
    const promptOverride =
      typeof req.body?.prompt === "string" ? req.body.prompt : "";
    const commandId =
      typeof req.body?.commandId === "string" ? req.body.commandId : "";

    const review = await retryCleanupReview(req.params.id, {
      prompt: promptOverride,
      commandId,
    });

    res.json({
      ok: review.status === "running",
      status: review.status,
    });
  })
);

router.get(
  "/jobs/:id/cleanup-review/status",
  asyncHandler(async (req, res) => {
    const job = await getAuthorizedJob(req, req.params.id);
    const cleanupReview = await buildCleanupReviewPayload(req, job);
    res.json({
      ok: cleanupReview?.status === "ready" || cleanupReview?.status === "running" || cleanupReview?.status === "idle",
      ...(cleanupReview || { status: "idle", source: null, candidate: null, prompt: "", error: null, details: null }),
    });
  })
);

router.post(
  "/jobs/:id/cleanup-review/accept",
  asyncHandler(async (req, res) => {
    await assertCanvasReservationAllowsGeneration(req.currentUser);
    await requireJobAccess(req.currentUser, req.params.id);
    const candidatePath =
      typeof req.body?.candidatePath === "string" ? req.body.candidatePath : "";
    const candidateId =
      typeof req.body?.candidateId === "string" ? req.body.candidateId : "";
    const commandId =
      typeof req.body?.commandId === "string" ? req.body.commandId : "";
    const job = await acceptCleanupReview(req.params.id, {
      candidatePath,
      candidateId,
      commandId,
    });
    res.json({
      ok: true,
      job,
      galleryItems: await buildGalleryItems(req, job),
      cleanupReview: await buildCleanupReviewPayload(req, job),
    });
  })
);

router.post(
  "/jobs/:id/images/retry",
  asyncHandler(async (req, res) => {
    await assertGenerativeActionAllowed(req.currentUser);
    const assetPath = typeof req.query.path === "string" ? req.query.path : "";
    const job = await getAuthorizedJob(req, req.params.id);
    const resolvedAsset = resolveAssetPath(job.outputDir, assetPath);
    if (!resolvedAsset) {
      throw new AppError("Asset not found.", 404);
    }

    const promptOverride =
      typeof req.body?.prompt === "string" ? req.body.prompt : "";

    const preview = await retryJobImage(req.params.id, resolvedAsset.relativePath, {
      prompt: promptOverride,
    });
    if (isFetchRequest(req)) {
      if (preview.status === "running" || preview.status === "failed" || preview.status === "canceled") {
        res.json({
          ok: preview.status === "running",
          status: preview.status,
          error: preview.error || null,
          details: preview.details || null,
        });
        return;
      }

      res.json({
        ok: true,
        status: "ready",
        original: await buildPreviewAsset(req, preview.job || job, preview.originalVariant),
        candidate: preview.candidateVariant
          ? await buildPreviewAsset(req, preview.job || job, preview.candidateVariant)
          : null,
        candidates: Array.isArray(preview.candidateVariants)
          ? (await Promise.all(
              preview.candidateVariants.map((item) => buildPreviewAsset(req, preview.job || job, item))
            )).filter(Boolean)
          : [],
      });
      return;
    }
    res.redirect(`/jobs/${req.params.id}`);
  })
);

router.get(
  "/jobs/:id/images/retry/status",
  asyncHandler(async (req, res) => {
    const assetPath = typeof req.query.path === "string" ? req.query.path : "";
    const job = await getAuthorizedJob(req, req.params.id);
    const resolvedAsset = resolveAssetPath(job.outputDir, assetPath);
    if (!resolvedAsset) {
      throw new AppError("Asset not found.", 404);
    }

    const preview = await getRetryJobImageStatus(req.params.id, resolvedAsset.relativePath);
    if (preview.status === "ready") {
      res.json({
        ok: true,
        status: "ready",
        original: await buildPreviewAsset(req, job, preview.originalVariant),
        candidate: preview.candidateVariant ? await buildPreviewAsset(req, job, preview.candidateVariant) : null,
        candidates: Array.isArray(preview.candidateVariants)
          ? (await Promise.all(preview.candidateVariants.map((item) => buildPreviewAsset(req, job, item)))).filter(Boolean)
          : [],
      });
      return;
    }

    res.json({
      ok: preview.status === "running" || preview.status === "idle",
      status: preview.status,
      error: preview.error || null,
      details: preview.details || null,
    });
  })
);

router.post(
  "/jobs/:id/images/retry/cancel",
  asyncHandler(async (req, res) => {
    const assetPath = typeof req.query.path === "string" ? req.query.path : "";
    const job = await getAuthorizedJob(req, req.params.id);
    const resolvedAsset = resolveAssetPath(job.outputDir, assetPath);
    if (!resolvedAsset) {
      throw new AppError("Asset not found.", 404);
    }

    const result = await cancelRetryJobImage(req.params.id, resolvedAsset.relativePath);
    res.json({
      ok: true,
      status: result.status,
    });
  })
);

router.post(
  "/jobs/:id/images/retry/resolve",
  asyncHandler(async (req, res) => {
    await assertCanvasReservationAllowsGeneration(req.currentUser);
    await requireJobAccess(req.currentUser, req.params.id);
    const schema = z.object({
      decision: z.enum(["keep-old", "use-new", "keep-both", "use-selected"]),
      originalPath: z.string().optional().default(""),
      candidatePath: z.string().optional().default(""),
      candidatePaths: z.union([z.array(z.string()), z.string()]).optional(),
      prompt: z.string().optional().default(""),
    });
    const body = schema.parse(req.body);

    const candidatePaths = Array.isArray(body.candidatePaths)
      ? body.candidatePaths
      : typeof body.candidatePaths === "string" && body.candidatePaths
        ? [body.candidatePaths]
        : [];

    const job = await resolveRetryJobImage(req.params.id, {
      ...body,
      candidatePaths,
    });
    if (isFetchRequest(req)) {
      res.json({
        ok: true,
        job,
        galleryItems: await buildGalleryItems(req, job),
      });
      return;
    }
    res.redirect(`/jobs/${req.params.id}`);
  })
);

router.post(
  "/jobs/:id/images/:fileName/delete",
  asyncHandler(async (req, res) => {
    const fileName = req.params.fileName;
    const job = await getAuthorizedJob(req, req.params.id);
    const resolvedAsset = resolveAssetPath(job.outputDir, fileName);
    if (!resolvedAsset) {
      throw new AppError("Asset not found.", 404);
    }

    await deleteJobImage(req.params.id, resolvedAsset.relativePath);
    res.redirect(`/jobs/${req.params.id}`);
  })
);

router.get(
  "/jobs/:id/source-image",
  asyncHandler(async (req, res) => {
    const job = await getAuthorizedJob(req, req.params.id);
    const sourceImageName = String(job.metadata?.sourceImageName || "").trim();
    if (!sourceImageName) {
      throw new AppError("Source image not found.", 404);
    }

    const sourceImagePath = path.join(paths.uploadsDir, job.id, sourceImageName);
    try {
      await fs.access(sourceImagePath);
    } catch {
      const restored = await ensureLocalJobSourceFile(job.id, sourceImageName, sourceImagePath);
      if (!restored) {
        throw new AppError("Source image not found.", 404);
      }
    }

    await sendStableImageAsset(res, sourceImagePath, { cacheable: Boolean(req.query.v) });
  })
);

router.get(
  "/jobs/:id/assets",
  asyncHandler(async (req, res) => {
    const job = await getAuthorizedJob(req, req.params.id);
    const assetPath = typeof req.query.path === "string" ? req.query.path : "";
    const resolvedAsset = resolveAssetPath(job.outputDir, assetPath);
    if (!resolvedAsset) {
      throw new AppError("Asset not found.", 404);
    }

    try {
      await fs.access(resolvedAsset.absolutePath);
    } catch {
      let restored = false;
      try {
        restored = await ensureLocalJobAssetFile(
          job.id,
          resolvedAsset.relativePath,
          resolvedAsset.absolutePath
        );
      } catch {
        restored = false;
      }
      if (!restored) {
        let streamedFromS3 = false;
        try {
          streamedFromS3 = await streamJobAssetFromS3(
            job.id,
            resolvedAsset.relativePath,
            req,
            res
          );
        } catch {
          streamedFromS3 = false;
        }
        if (streamedFromS3) {
          return;
        }
        throw new AppError("Asset not found.", 404);
      }
    }

    try {
      await sendStableMediaAsset(res, resolvedAsset.absolutePath, { cacheable: Boolean(req.query.v) });
    } catch (error) {
      if (isImageAssetPath(resolvedAsset.absolutePath)) {
        throw new AppError("Asset not ready.", 404);
      }
      throw error;
    }
  })
);

router.get(
  "/jobs/:id/assets/:fileName",
  asyncHandler(async (req, res) => {
    const job = await getAuthorizedJob(req, req.params.id);
    const fileName = req.params.fileName;
    const resolvedAsset = resolveAssetPath(job.outputDir, fileName);
    if (!resolvedAsset) {
      throw new AppError("Asset not found.", 404);
    }

    try {
      await fs.access(resolvedAsset.absolutePath);
    } catch {
      let restored = false;
      try {
        restored = await ensureLocalJobAssetFile(
          job.id,
          resolvedAsset.relativePath,
          resolvedAsset.absolutePath
        );
      } catch {
        restored = false;
      }
      if (!restored) {
        let streamedFromS3 = false;
        try {
          streamedFromS3 = await streamJobAssetFromS3(
            job.id,
            resolvedAsset.relativePath,
            req,
            res
          );
        } catch {
          streamedFromS3 = false;
        }
        if (streamedFromS3) {
          return;
        }
        throw new AppError("Asset not found.", 404);
      }
    }

    try {
      await sendStableMediaAsset(res, resolvedAsset.absolutePath, { cacheable: Boolean(req.query.v) });
    } catch (error) {
      if (isImageAssetPath(resolvedAsset.absolutePath)) {
        throw new AppError("Asset not ready.", 404);
      }
      throw error;
    }
  })
);

router.get(
  "/jobs/:id/gallery",
  asyncHandler(async (req, res) => {
    const job = await getAuthorizedJob(req, req.params.id);
    res.json({
      galleryItems: await buildGalleryItems(req, job),
    });
  })
);

router.get(
  "/jobs/:id/data",
  asyncHandler(async (req, res) => {
    const job = await getAuthorizedJob(req, req.params.id);
    res.json({
      job,
      cleanupReview: await buildCleanupReviewPayload(req, job),
    });
  })
);

router.get(
  "/jobs/:id/download",
  asyncHandler(async (req, res) => {
    await requireJobAccess(req.currentUser, req.params.id);
    const archivePath = await ensureArchiveForJob(req.params.id);
    res.download(archivePath);
  })
);

router.use((req, res) => {
  res.status(404).render("pages/not-found", {
    ...getBaseViewModel(req),
    pageTitle: "Not Found",
  });
});

module.exports = router;

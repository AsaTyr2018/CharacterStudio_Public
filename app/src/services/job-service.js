const fs = require("fs/promises");
const path = require("path");
const { randomUUID, createHash } = require("crypto");
const { execFile } = require("child_process");
const { promisify } = require("util");
const appConfig = require("../config/app");
const paths = require("../config/paths");
const { AppError } = require("../lib/errors");
const { ensureDir, readJson, writeJson, slugify } = require("../lib/fs-utils");
const {
  expandDataset,
  cleanupImage,
  createFirstLastImageToVideo,
  generateTextToImage,
  generateBatch,
  createImageToVideo,
  createImageTo3D,
  createTextTo3D,
  resolveVideoAspectRatioChoice,
  retryExpandVariant,
} = require("./comfy-service");
const {
  mirrorJobSourceFile,
  mirrorJobArchive,
  ensureLocalJobArchiveFile,
  deleteJobArtifactsFromS3,
  objectExistsInS3,
  mirrorArchivePreviewFile,
  mirrorCaseSourceFile,
  mirrorCaseArtifactFile,
  mirrorJobOutputsToCase,
  mirrorJobArchiveToCase,
  getMimeType,
} = require("./s3-artifact-service");
const { getPromptList, listPromptLists } = require("./prompt-list-service");
const { getResolvedPromptSettingsForUser, getSettings } = require("./settings-service");
const { createZipArchive } = require("./zip-service");
const { mirrorJobOutputs } = require("./s3-artifact-service");
const {
  ensureCaseForSource,
  hashFileSha256,
  recordCaseArtifacts,
} = require("./case-service");
const { markJobArtifactDeleted, registerReadyJobArtifacts } = require("./job-artifact-service");
const {
  generateVideoThumbnail,
  generateModelThumbnail,
  generateI23DFallbackThumbnail,
} = require("./asset-preview-service");
const { assignJobOwner } = require("./job-ownership-service");
const { listUsers } = require("./auth-service");
const { getRedis } = require("./cache");
const execFileAsync = promisify(execFile);

const activeJobs = new Map();
const queuedJobIds = [];
let runningJobId = null;
let runningQueueSlots = {
  image: null,
  video: null,
};
let retainedJobId = null;
let schedulerPromise = Promise.resolve();
const activeRetryPreviews = new Map();
const activeCleanupReviews = new Map();
const BATCH_RESULT_FILE_REGEX = /^(\d+)_.*_result\.(png|jpg|jpeg|webp|bmp)$/i;
const EXPAND_VARIANT_RESULT_FILE_REGEX = /^(\d+)_.*_result\.(png|jpg|jpeg|webp|bmp)$/i;
const RESULT_IMAGE_FILE_REGEX = /_result\.(png|jpg|jpeg|webp|bmp)$/i;
const RETRY_CANDIDATES_DIRNAME = "retry-candidates";
const CLEANUP_REVIEW_DIRNAME = "cleanup-review";
const CLEANUP_REVIEW_LOCK_PREFIX = "mdso:cleanup-review:lock:";
const CLEANUP_REVIEW_LOCK_TTL_MS = 30_000;
const QUEUE_LEADER_LOCK_KEY = "mdso:queue:leader";
const QUEUE_LEADER_ID = `worker-${process.pid}-${randomUUID().slice(0, 8)}`;
const QUEUE_LEADER_LOCK_TTL_MS = Math.max(2000, Number(appConfig.workerQueueLockTtlMs) || 8000);
const QUEUE_LIST_KEY = "mdso:queue:v1:list";
const QUEUE_RUNNING_KEY = "mdso:queue:v1:running";
const QUEUE_RUNNING_SLOTS_KEY = "mdso:queue:v2:running-slots";
const QUEUE_RETAINED_KEY = "mdso:queue:v1:retained";
const CLEANUP_REGENERATION_STOP_REASON = "cleanup-regeneration-requested";

function jobFilePath(jobId) {
  return path.join(paths.jobsDir, `${jobId}.json`);
}

function outputDirForJob(jobId) {
  return path.join(paths.outputsDir, jobId);
}

function archivePathForJob(jobOrId) {
  const jobId =
    typeof jobOrId === "string"
      ? String(jobOrId).trim()
      : String(jobOrId?.id || "").trim();
  return path.join(paths.outputsDir, `${jobId || "unknown-job"}.zip`);
}

function uploadDirForJob(jobId) {
  return path.join(paths.uploadsDir, jobId);
}

function archiveEntryPathForJob(jobId) {
  return path.join(paths.archiveEntriesDir, `${jobId}.json`);
}

function archivePreviewDirForJob(jobId) {
  return path.join(paths.archivePreviewsDir, jobId);
}

function archivePreviewPathForJob(jobId, fileName) {
  return path.join(archivePreviewDirForJob(jobId), path.basename(String(fileName || "").trim()));
}

async function notifyWorkerQueueKick() {
  if (appConfig.processRole === "worker" || appConfig.processRole === "all") {
    return;
  }

  const baseUrl = String(appConfig.workerInternalUrl || "").trim().replace(/\/$/, "");
  const token = String(appConfig.internalApiToken || "").trim();
  if (!baseUrl || !token) {
    return;
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    const response = await fetch(`${baseUrl}/internal/jobs/queue-kick`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-MDSO-Internal-Token": token,
      },
      body: JSON.stringify({ requestedAt: new Date().toISOString() }),
      signal: controller.signal,
    });
    clearTimeout(timeout);

    if (!response.ok) {
      console.warn(`[job-queue] worker queue kick failed with status ${response.status}.`);
    }
  } catch (error) {
    console.warn("[job-queue] worker queue kick request failed.");
    console.warn(error?.message || error);
  }
}

async function tryAcquireQueueLeadership() {
  try {
    const redis = getRedis();
    if (!redis.isOpen) {
      await redis.connect();
    }

    const lockAcquired = await redis.set(QUEUE_LEADER_LOCK_KEY, QUEUE_LEADER_ID, {
      NX: true,
      PX: QUEUE_LEADER_LOCK_TTL_MS,
    });
    if (lockAcquired === "OK") {
      return true;
    }

    const currentLeaderId = await redis.get(QUEUE_LEADER_LOCK_KEY);
    if (currentLeaderId === QUEUE_LEADER_ID) {
      await redis.pExpire(QUEUE_LEADER_LOCK_KEY, QUEUE_LEADER_LOCK_TTL_MS);
      return true;
    }
    return false;
  } catch (error) {
    console.warn("[job-queue] redis leader lock unavailable; continuing without distributed lock.");
    console.warn(error?.message || error);
    return true;
  }
}

async function withQueueRedis(operation, fallbackValue = null) {
  try {
    const redis = getRedis();
    if (!redis.isOpen) {
      await redis.connect();
    }
    return await operation(redis);
  } catch {
    return fallbackValue;
  }
}

function syncQueuedMirror(queueIds) {
  queuedJobIds.splice(0, queuedJobIds.length, ...(Array.isArray(queueIds) ? queueIds : []));
}

async function getQueuedJobIds() {
  const queueFromRedis = await withQueueRedis((redis) => redis.lRange(QUEUE_LIST_KEY, 0, -1), null);
  if (Array.isArray(queueFromRedis)) {
    syncQueuedMirror(queueFromRedis.filter(Boolean));
    return [...queuedJobIds];
  }
  return [...queuedJobIds];
}

async function enqueueJobId(jobId) {
  const normalizedJobId = String(jobId || "").trim();
  if (!normalizedJobId) {
    return;
  }

  if (!queuedJobIds.includes(normalizedJobId)) {
    queuedJobIds.push(normalizedJobId);
  }

  await withQueueRedis(async (redis) => {
    const currentQueue = await redis.lRange(QUEUE_LIST_KEY, 0, -1);
    if (!currentQueue.includes(normalizedJobId)) {
      await redis.rPush(QUEUE_LIST_KEY, normalizedJobId);
    }
  }, null);
}

async function prependQueuedJobId(jobId) {
  const normalizedJobId = String(jobId || "").trim();
  if (!normalizedJobId) {
    return;
  }

  if (!queuedJobIds.includes(normalizedJobId)) {
    queuedJobIds.unshift(normalizedJobId);
  } else {
    const index = queuedJobIds.indexOf(normalizedJobId);
    if (index > 0) {
      queuedJobIds.splice(index, 1);
      queuedJobIds.unshift(normalizedJobId);
    }
  }

  await withQueueRedis(async (redis) => {
    await redis.lRem(QUEUE_LIST_KEY, 0, normalizedJobId);
    await redis.lPush(QUEUE_LIST_KEY, normalizedJobId);
  }, null);
}

async function dequeueJobId(jobId) {
  const normalizedJobId = String(jobId || "").trim();
  if (!normalizedJobId) {
    return;
  }

  const index = queuedJobIds.indexOf(normalizedJobId);
  if (index >= 0) {
    queuedJobIds.splice(index, 1);
  }

  await withQueueRedis((redis) => redis.lRem(QUEUE_LIST_KEY, 0, normalizedJobId), null);
}

async function shiftNextQueuedJobId() {
  const nextFromRedis = await withQueueRedis((redis) => redis.lPop(QUEUE_LIST_KEY), null);
  if (typeof nextFromRedis === "string" && nextFromRedis.trim()) {
    const normalizedJobId = nextFromRedis.trim();
    const index = queuedJobIds.indexOf(normalizedJobId);
    if (index >= 0) {
      queuedJobIds.splice(index, 1);
    }
    return normalizedJobId;
  }
  return queuedJobIds.shift() || null;
}

async function getQueuePointerValue(key, fallbackValue = null) {
  const pointerFromRedis = await withQueueRedis((redis) => redis.get(key), null);
  if (typeof pointerFromRedis === "string") {
    const normalizedPointer = pointerFromRedis.trim();
    return normalizedPointer || null;
  }
  return fallbackValue;
}

async function setQueuePointerValue(key, value) {
  const normalizedValue = String(value || "").trim();
  await withQueueRedis((redis) => {
    if (normalizedValue) {
      return redis.set(key, normalizedValue);
    }
    return redis.del(key);
  }, null);
}

function normalizeQueueWorkload(value, fallback = "image") {
  const normalized = String(value || fallback || "image").trim().toLowerCase();
  if (normalized === "video") {
    return "video";
  }
  return "image";
}

function getQueueWorkloadForJobType(type) {
  const normalizedType = String(type || "").trim().toLowerCase();
  if (normalizedType === "i2v" || normalizedType === "i2v-scenary") {
    return "video";
  }
  return "image";
}

function getQueueWorkloadForJob(job, fallback = "image") {
  if (!job) {
    return normalizeQueueWorkload(fallback);
  }
  return getQueueWorkloadForJobType(job.type);
}

function normalizeRunningQueueSlots(slots) {
  const input = slots && typeof slots === "object" ? slots : {};
  const next = {
    image: String(input.image || "").trim() || null,
    video: String(input.video || "").trim() || null,
  };
  return next;
}

function getRunningQueueJobIdsFromSlots(slots) {
  const normalized = normalizeRunningQueueSlots(slots);
  return [normalized.image, normalized.video].filter(Boolean);
}

function findFirstRunningJobId(slots) {
  const ids = getRunningQueueJobIdsFromSlots(slots);
  return ids[0] || null;
}

async function setRunningQueueSlots(slots) {
  const normalizedSlots = normalizeRunningQueueSlots(slots);
  runningQueueSlots = normalizedSlots;
  runningJobId = findFirstRunningJobId(normalizedSlots);

  await withQueueRedis(async (redis) => {
    await redis.hSet(QUEUE_RUNNING_SLOTS_KEY, {
      image: normalizedSlots.image || "",
      video: normalizedSlots.video || "",
    });
  }, null);

  await setQueuePointerValue(QUEUE_RUNNING_KEY, runningJobId);
}

async function getRunningQueueSlots() {
  const slotsFromRedis = await withQueueRedis((redis) => redis.hGetAll(QUEUE_RUNNING_SLOTS_KEY), null);
  if (slotsFromRedis && typeof slotsFromRedis === "object" && !Array.isArray(slotsFromRedis)) {
    const normalized = normalizeRunningQueueSlots(slotsFromRedis);
    runningQueueSlots = normalized;
    runningJobId = findFirstRunningJobId(normalized);
    await setQueuePointerValue(QUEUE_RUNNING_KEY, runningJobId);
    return { ...normalized };
  }

  const legacyRunningId = await getQueuePointerValue(QUEUE_RUNNING_KEY, runningJobId);
  if (legacyRunningId) {
    const normalized = normalizeRunningQueueSlots({
      image: legacyRunningId,
      video: null,
    });
    runningQueueSlots = normalized;
    runningJobId = legacyRunningId;
    return { ...normalized };
  }

  runningQueueSlots = normalizeRunningQueueSlots(runningQueueSlots);
  runningJobId = findFirstRunningJobId(runningQueueSlots);
  return { ...runningQueueSlots };
}

async function getRunningQueueJobId() {
  const slots = await getRunningQueueSlots();
  return findFirstRunningJobId(slots);
}

async function setRunningQueueJobId(jobId) {
  const normalizedJobId = String(jobId || "").trim();
  const slots = await getRunningQueueSlots();
  await setRunningQueueSlots({
    ...slots,
    image: normalizedJobId || null,
  });
}

async function removeRunningQueueJobId(jobId) {
  const normalizedJobId = String(jobId || "").trim();
  if (!normalizedJobId) {
    return;
  }
  const slots = await getRunningQueueSlots();
  const next = { ...slots };
  if (next.image === normalizedJobId) {
    next.image = null;
  }
  if (next.video === normalizedJobId) {
    next.video = null;
  }
  await setRunningQueueSlots(next);
}

async function setRunningQueueJobForWorkload(jobId, workload = "image") {
  const normalizedJobId = String(jobId || "").trim();
  const normalizedWorkload = normalizeQueueWorkload(workload);
  const slots = await getRunningQueueSlots();
  await setRunningQueueSlots({
    ...slots,
    [normalizedWorkload]: normalizedJobId || null,
  });
}

async function getQueueParallelPolicy() {
  const settings = await getSettings();
  const backends = Array.isArray(settings?.comfyBackends) ? settings.comfyBackends : [];
  const backendById = new Map(
    backends.map((backend) => [String(backend?.id || "").trim(), backend])
  );
  const routing = settings?.comfyRouting && typeof settings.comfyRouting === "object"
    ? settings.comfyRouting
    : {};

  const imageBackendId = String(routing.imageBackendId || "").trim();
  const videoBackendId = String(routing.videoBackendId || "").trim();
  const imageBackend = backendById.get(imageBackendId);
  const videoBackend = backendById.get(videoBackendId);

  const hasImageBackend = Boolean(
    imageBackend &&
      imageBackend.enabled !== false &&
      String(imageBackend.host || "").trim()
  );
  const hasVideoBackend = Boolean(
    videoBackend &&
      videoBackend.enabled !== false &&
      String(videoBackend.host || "").trim()
  );

  const parallelImageVideoEnabled = Boolean(
    hasImageBackend &&
      hasVideoBackend &&
      imageBackendId &&
      videoBackendId &&
      imageBackendId !== videoBackendId
  );

  return {
    parallelImageVideoEnabled,
    imageBackendId,
    videoBackendId,
  };
}

async function canStartQueueWorkload(workload, slots, policy) {
  const normalizedWorkload = normalizeQueueWorkload(workload);
  const normalizedSlots = normalizeRunningQueueSlots(slots);
  const runningIds = getRunningQueueJobIdsFromSlots(normalizedSlots);

  if (!policy?.parallelImageVideoEnabled) {
    return runningIds.length === 0;
  }

  if (runningIds.length >= 2) {
    return false;
  }

  return !normalizedSlots[normalizedWorkload];
}

async function getRetainedQueueJobId() {
  const value = await getQueuePointerValue(QUEUE_RETAINED_KEY, retainedJobId);
  retainedJobId = value || null;
  return retainedJobId;
}

async function setRetainedQueueJobId(jobId) {
  const normalizedJobId = String(jobId || "").trim();
  retainedJobId = normalizedJobId || null;
  await setQueuePointerValue(QUEUE_RETAINED_KEY, retainedJobId);
}

function getArchiveFeatureType(job) {
  if (String(job?.metadata?.sourceCanvasSessionId || "").trim()) {
    return "canvas";
  }
  switch (String(job?.type || "").trim()) {
    case "generate-solo":
    case "generate-batch":
      return "t2i";
    case "expand":
      return "i2i";
    case "i2v":
    case "i2v-scenary":
      return "i2v";
    case "i23d":
    case "t23d":
      return "i23d";
    default:
      return "other";
  }
}

function getArchiveFeatureLabel(featureType) {
  switch (String(featureType || "").trim()) {
    case "canvas":
      return "Canvas";
    case "t2i":
      return "T2I";
    case "i2i":
      return "I2I";
    case "i2v":
      return "I2V";
    case "i23d":
      return "I23D/T23D";
    default:
      return "Other";
  }
}

function addMonthsIso(dateValue, months) {
  const date = new Date(dateValue || Date.now());
  date.setMonth(date.getMonth() + Number(months || 0));
  return date.toISOString();
}

function normalizeArchiveRelativePath(job, absolutePath) {
  const root = String(job?.outputDir || "").trim();
  if (!root || !absolutePath) {
    return "";
  }
  return path.relative(root, absolutePath).split(path.sep).join("/");
}

async function listFilesRecursive(directoryPath, options = {}) {
  const output = [];
  const rootDir = String(directoryPath || "").trim();
  if (!rootDir) {
    return output;
  }

  const filter = typeof options.filter === "function" ? options.filter : null;

  async function walk(currentPath) {
    let entries = [];
    try {
      entries = await fs.readdir(currentPath, { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT") {
        return;
      }
      throw error;
    }

    for (const entry of entries) {
      const absolutePath = path.join(currentPath, entry.name);
      if (entry.isDirectory()) {
        await walk(absolutePath);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      if (filter && !filter(absolutePath, entry.name)) {
        continue;
      }
      output.push(absolutePath);
    }
  }

  await walk(rootDir);
  return output;
}

async function buildArchiveManifest(job) {
  const sourceDir = uploadDirForJob(job.id);
  const sourceFiles = await listFilesRecursive(sourceDir);
  const resultFiles = await listFilesRecursive(job.outputDir);
  const sourceCanvasSessionId = String(job?.metadata?.sourceCanvasSessionId || "").trim();
  const canvasSessionDir = sourceCanvasSessionId ? path.join(paths.canvasSessionsDir, sourceCanvasSessionId) : "";
  const canvasSessionFiles = canvasSessionDir ? await listFilesRecursive(canvasSessionDir) : [];
  const archiveCreatedAt = new Date().toISOString();
  const primarySourceImageName = String(job?.metadata?.sourceImageName || "").trim();
  const previewPath = primarySourceImageName
    ? `source/${path.basename(primarySourceImageName)}`
    : sourceFiles[0]
      ? `source/${path.relative(sourceDir, sourceFiles[0]).split(path.sep).join("/")}`
      : resultFiles[0]
        ? `results/${normalizeArchiveRelativePath(job, resultFiles[0])}`
        : "";

  return {
    archiveVersion: 1,
    archivedAt: archiveCreatedAt,
    job: {
      id: job.id,
      title: String(job.title || "").trim(),
      type: String(job.type || "").trim(),
      status: String(job.status || "").trim(),
      createdAt: job.createdAt || null,
      updatedAt: job.updatedAt || null,
      ownerUserId: String(job.ownerUserId || "").trim(),
      ownerUsername: String(job.ownerUsername || "").trim(),
      archiveFeatureType: getArchiveFeatureType(job),
      archiveFeatureLabel: getArchiveFeatureLabel(getArchiveFeatureType(job)),
    },
    preview: {
      kind: primarySourceImageName ? "source" : resultFiles[0] ? "result" : "none",
      path: previewPath || null,
      fileName: primarySourceImageName || (resultFiles[0] ? path.basename(resultFiles[0]) : null),
    },
    source: {
      root: sourceFiles.length > 0 ? "source/" : null,
      files: sourceFiles.map((filePath) => ({
        path: `source/${path.relative(sourceDir, filePath).split(path.sep).join("/")}`,
        fileName: path.basename(filePath),
      })),
    },
    canvasSession: {
      id: sourceCanvasSessionId || null,
      root: canvasSessionFiles.length > 0 ? "canvas-session/" : null,
      files: canvasSessionFiles.map((filePath) => ({
        path: `canvas-session/${path.relative(canvasSessionDir, filePath).split(path.sep).join("/")}`,
        fileName: path.basename(filePath),
      })),
    },
    results: {
      root: resultFiles.length > 0 ? "results/" : null,
      files: resultFiles.map((filePath) => ({
        path: `results/${normalizeArchiveRelativePath(job, filePath)}`,
        fileName: path.basename(filePath),
      })),
    },
    metadata: job?.metadata && typeof job.metadata === "object" ? job.metadata : {},
  };
}

async function createArchiveManifestFile(job) {
  const manifestPath = path.join(paths.tempDir, `${job.id}-archive-manifest.json`);
  await writeJson(manifestPath, await buildArchiveManifest(job));
  return manifestPath;
}

function buildArchiveEntryFromJob(job) {
  if (!job?.id) {
    return null;
  }

  const archivedAt = job.archivedAt || job.completedAt || job.updatedAt || job.createdAt || new Date().toISOString();
  const sourceImageName = String(job.metadata?.sourceImageName || "").trim();
  return {
    id: job.id,
    jobId: job.id,
    ownerUserId: String(job.ownerUserId || "").trim(),
    ownerUsername: String(job.ownerUsername || "").trim(),
    archiveName: String(job.archiveName || job.title || "").trim(),
    jobTitle: String(job.title || "").trim(),
    jobType: String(job.type || "").trim(),
    featureType: getArchiveFeatureType(job),
    featureLabel: getArchiveFeatureLabel(getArchiveFeatureType(job)),
    archivedAt,
    expiresAt: addMonthsIso(archivedAt, 3),
    archivePath: String(job.result?.archivePath || archivePathForJob(job)).trim(),
    archiveObjectKey: String(job.result?.archiveObjectKey || "").trim(),
    sourceImageName,
    previewKind: sourceImageName ? "source" : "result",
    previewLabel: sourceImageName || String(job.title || "archive").trim(),
    previewFileName: sourceImageName ? path.basename(sourceImageName) : "",
    previewObjectKey: "",
    hasSourceAssets: Boolean(sourceImageName),
    sourceCanvasSessionId: String(job.metadata?.sourceCanvasSessionId || "").trim(),
    isArchived: Boolean(job.isArchived),
    deletedJob: false,
    createdAt: job.createdAt || archivedAt,
    updatedAt: job.updatedAt || archivedAt,
  };
}

async function saveArchiveEntry(entry) {
  await writeJson(archiveEntryPathForJob(entry.jobId), entry);
}

async function getArchiveEntry(jobId) {
  return readJson(archiveEntryPathForJob(jobId));
}

async function removeArchiveEntry(jobId) {
  await fs.rm(archiveEntryPathForJob(jobId), { force: true });
}

async function listArchiveEntries() {
  await ensureDir(paths.archiveEntriesDir);
  const entries = await fs.readdir(paths.archiveEntriesDir, { withFileTypes: true });
  const archiveEntries = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) {
      continue;
    }
    const item = await readJson(path.join(paths.archiveEntriesDir, entry.name));
    if (!item) {
      continue;
    }
    archiveEntries.push(item);
  }
  return archiveEntries;
}

let cachedUsersById = null;

async function getUsersById() {
  if (cachedUsersById) {
    return cachedUsersById;
  }
  const users = await listUsers();
  cachedUsersById = new Map(users.map((user) => [String(user.id || "").trim(), String(user.username || "").trim()]));
  return cachedUsersById;
}

async function resolveArchiveOwnerUsername(job) {
  const explicitUsername = String(job?.ownerUsername || "").trim();
  if (explicitUsername) {
    return explicitUsername;
  }
  const ownerUserId = String(job?.ownerUserId || "").trim();
  if (!ownerUserId) {
    return "";
  }
  const usersById = await getUsersById();
  return usersById.get(ownerUserId) || "";
}

async function ensureArchivePreviewForJob(job, existingEntry = null) {
  const sourceImageName = String(job?.metadata?.sourceImageName || "").trim();
  if (!job?.id || !sourceImageName) {
    return {
      previewFileName: String(existingEntry?.previewFileName || "").trim(),
      previewObjectKey: String(existingEntry?.previewObjectKey || "").trim(),
    };
  }

  const previewFileName = path.basename(sourceImageName);
  const existingPreviewObjectKey = String(existingEntry?.previewObjectKey || "").trim();
  const existingPreviewFileName = String(existingEntry?.previewFileName || "").trim();
  if (existingPreviewObjectKey && existingPreviewFileName === previewFileName) {
    return {
      previewFileName,
      previewObjectKey: existingPreviewObjectKey,
    };
  }

  const sourceImagePath = path.join(uploadDirForJob(job.id), sourceImageName);
  try {
    await fs.access(sourceImagePath);
  } catch {
    return {
      previewFileName: existingPreviewFileName || previewFileName,
      previewObjectKey: existingPreviewObjectKey,
    };
  }

  const previewPath = archivePreviewPathForJob(job.id, previewFileName);
  await ensureDir(path.dirname(previewPath));
  await fs.copyFile(sourceImagePath, previewPath);
  const previewObjectKey = (await mirrorArchivePreviewFile(job.id, previewFileName, previewPath)) || existingPreviewObjectKey;

  return {
    previewFileName,
    previewObjectKey,
  };
}

async function upsertArchiveEntryForJob(job, options = {}) {
  if (!job?.id || !(job.result?.archivePath || job.result?.archiveObjectKey || job.isArchived)) {
    return null;
  }

  const existingEntry = await getArchiveEntry(job.id);
  const baseEntry = buildArchiveEntryFromJob(job);
  if (!baseEntry) {
    return null;
  }

  let archiveObjectKey = String(job.result?.archiveObjectKey || existingEntry?.archiveObjectKey || "").trim();
  const archivePath = String(job.result?.archivePath || existingEntry?.archivePath || baseEntry.archivePath || "").trim();
  if (!archiveObjectKey && archivePath) {
    try {
      await fs.access(archivePath);
      archiveObjectKey = (await mirrorJobArchive(job.id, archivePath)) || "";
    } catch (error) {
      if (error?.code !== "ENOENT") {
        throw error;
      }
    }
  }

  const ownerUsername = await resolveArchiveOwnerUsername(job);
  const archivedAt =
    String(options.archivedAt || existingEntry?.archivedAt || baseEntry.archivedAt || "").trim() ||
    new Date().toISOString();
  const archivePreview = await ensureArchivePreviewForJob(job, existingEntry);

  const nextEntry = {
    ...baseEntry,
    ...(existingEntry || {}),
    ownerUsername,
    archiveName:
      String(options.archiveName || existingEntry?.archiveName || baseEntry.archiveName || "").trim() ||
      `Archive ${job.id}`,
    archivedAt,
    expiresAt: String(options.expiresAt || existingEntry?.expiresAt || addMonthsIso(archivedAt, 3)).trim(),
    archivePath,
    archiveObjectKey,
    previewFileName: archivePreview.previewFileName,
    previewObjectKey: archivePreview.previewObjectKey,
    previewKind: archivePreview.previewFileName ? "source" : baseEntry.previewKind,
    previewLabel: archivePreview.previewFileName || baseEntry.previewLabel,
    hasSourceAssets: Boolean(String(job.metadata?.sourceImageName || "").trim()),
    isArchived: Boolean(job.isArchived),
    deletedJob: Boolean(options.deletedJob ?? existingEntry?.deletedJob ?? false),
    deletedAt: options.deletedAt ?? existingEntry?.deletedAt ?? null,
    updatedAt: job.updatedAt || new Date().toISOString(),
  };

  await saveArchiveEntry(nextEntry);
  return nextEntry;
}

function retryCandidatesDirForJob(jobId) {
  return path.join(outputDirForJob(jobId), RETRY_CANDIDATES_DIRNAME);
}

function cleanupReviewDirForJob(jobId) {
  return path.join(outputDirForJob(jobId), CLEANUP_REVIEW_DIRNAME);
}

async function moveFileIntoPlace(sourcePath, destinationPath) {
  try {
    await fs.rename(sourcePath, destinationPath);
  } catch (error) {
    if (error?.code !== "EXDEV") {
      throw error;
    }
    await fs.copyFile(sourcePath, destinationPath);
    await fs.rm(sourcePath, { force: true });
  }
}

async function removeCandidateFilesByPath(candidateOutputFile) {
  const normalizedPath = String(candidateOutputFile || "").trim();
  if (!normalizedPath) {
    return;
  }
  const responseFile = responseFileNameFromImage(normalizedPath);
  const thumbnailFile = thumbnailFileNameFromImage(normalizedPath);
  await Promise.all([
    fs.rm(normalizedPath, { force: true }),
    responseFile && responseFile !== normalizedPath ? fs.rm(responseFile, { force: true }) : Promise.resolve(),
    thumbnailFile && thumbnailFile !== normalizedPath ? fs.rm(thumbnailFile, { force: true }) : Promise.resolve(),
  ]);
}

function getPendingRetries(result) {
  return Array.isArray(result?.pendingRetries) ? result.pendingRetries : [];
}

function isQueuedLikeStatus(status) {
  return status === "queued" || status === "queued_for_review";
}

function isBlockingQueueStatus(status) {
  return status === "running" || status === "awaiting_cleanup_review" || status === "retained";
}

function isAbortError(error) {
  return Boolean(
    error &&
      (error.name === "AbortError" ||
        error.code === "ABORT_ERR" ||
        /aborted|canceled/i.test(String(error.message || "")))
  );
}

function normalizeStoredJob(job) {
  if (!job || !job.id) {
    return { job, changed: false };
  }

  let changed = false;
  const nextJob = { ...job };

  const canonicalOutputDir = outputDirForJob(job.id);
  if (nextJob.outputDir !== canonicalOutputDir) {
    nextJob.outputDir = canonicalOutputDir;
    changed = true;
  }

  if (!Object.prototype.hasOwnProperty.call(nextJob, "retentionExpiresAt")) {
    nextJob.retentionExpiresAt = null;
    changed = true;
  }

  if (!Object.prototype.hasOwnProperty.call(nextJob, "isArchived")) {
    nextJob.isArchived = false;
    changed = true;
  }

  if (!Object.prototype.hasOwnProperty.call(nextJob, "archivedAt")) {
    nextJob.archivedAt = null;
    changed = true;
  }

  if (!Object.prototype.hasOwnProperty.call(nextJob, "archiveName")) {
    nextJob.archiveName = "";
    changed = true;
  }

  if (nextJob.result && typeof nextJob.result === "object" && nextJob.result.archivePath) {
    if (job.type === "generate-solo") {
      const { archivePath, ...resultWithoutArchive } = nextJob.result;
      nextJob.result = resultWithoutArchive;
      changed = true;
    } else {
      const canonicalArchivePath = archivePathForJob(nextJob);
      if (nextJob.result.archivePath !== canonicalArchivePath) {
        nextJob.result = {
          ...nextJob.result,
          archivePath: canonicalArchivePath,
        };
        changed = true;
      }
    }
  }

  return {
    job: changed ? nextJob : job,
    changed,
  };
}

async function listJobs() {
  await ensureDir(paths.jobsDir);
  const entries = await fs.readdir(paths.jobsDir, { withFileTypes: true });
  const jobs = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) {
      continue;
    }
    const filePath = path.join(paths.jobsDir, entry.name);
    const item = await readJson(filePath);
    if (item) {
      const { job: normalizedItem, changed } = normalizeStoredJob(item);
      if (changed) {
        await writeJson(filePath, normalizedItem);
      }
      jobs.push(normalizedItem);
    }
  }
  return jobs.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
}

async function getJob(jobId) {
  const filePath = jobFilePath(jobId);
  const job = await readJson(filePath);
  if (!job) {
    throw new AppError("Job not found.", 404);
  }
  const { job: normalizedJob, changed } = normalizeStoredJob(job);
  if (changed) {
    await writeJson(filePath, normalizedJob);
  }
  return normalizedJob;
}

function isJobNotFoundError(error) {
  return error instanceof AppError && error.statusCode === 404;
}

async function getJobIfExists(jobId) {
  try {
    return await getJob(jobId);
  } catch (error) {
    if (isJobNotFoundError(error)) {
      return null;
    }
    throw error;
  }
}

async function saveJob(job) {
  await writeJson(jobFilePath(job.id), job);
}

async function updateJob(jobId, patch) {
  let job = await getJob(jobId);
  const normalizedPatch = { ...patch };
  if (
    Object.prototype.hasOwnProperty.call(normalizedPatch, "status") &&
    !isQueuedLikeStatus(normalizedPatch.status) &&
    !Object.prototype.hasOwnProperty.call(normalizedPatch, "queuePosition")
  ) {
    normalizedPatch.queuePosition = null;
  }
  if (
    Object.prototype.hasOwnProperty.call(normalizedPatch, "status") &&
    normalizedPatch.status !== "retained" &&
    !Object.prototype.hasOwnProperty.call(normalizedPatch, "retentionExpiresAt")
  ) {
    normalizedPatch.retentionExpiresAt = null;
  }
  const updated = {
    ...job,
    ...normalizedPatch,
    updatedAt: new Date().toISOString(),
  };
  await saveJob(updated);
  await upsertArchiveEntryForJob(updated).catch((error) => {
    console.warn(`[archive] failed to upsert archive entry for job ${jobId}`, error);
  });
  return updated;
}

async function updateJobIfExists(jobId, patch) {
  const job = await getJobIfExists(jobId);
  if (!job) {
    return null;
  }
  const normalizedPatch = { ...patch };
  if (
    Object.prototype.hasOwnProperty.call(normalizedPatch, "status") &&
    !isQueuedLikeStatus(normalizedPatch.status) &&
    !Object.prototype.hasOwnProperty.call(normalizedPatch, "queuePosition")
  ) {
    normalizedPatch.queuePosition = null;
  }
  if (
    Object.prototype.hasOwnProperty.call(normalizedPatch, "status") &&
    normalizedPatch.status !== "retained" &&
    !Object.prototype.hasOwnProperty.call(normalizedPatch, "retentionExpiresAt")
  ) {
    normalizedPatch.retentionExpiresAt = null;
  }
  const updated = {
    ...job,
    ...normalizedPatch,
    updatedAt: new Date().toISOString(),
  };
  await saveJob(updated);
  await upsertArchiveEntryForJob(updated).catch((error) => {
    console.warn(`[archive] failed to upsert archive entry for job ${jobId}`, error);
  });
  return updated;
}

async function createBaseJob({ type, title, metadata, ownerUserId = "" }) {
  const id = randomUUID();
  const now = new Date().toISOString();
  const outputDir = outputDirForJob(id);
  await ensureDir(outputDir);
  const job = {
    id,
    type,
    title,
    status: "queued",
    queuePosition: null,
    progress: {
      current: 0,
      total: 0,
      message: "Waiting to start",
    },
    metadata,
    outputDir,
    createdAt: now,
    updatedAt: now,
    eta: null,
    result: null,
    error: null,
    ownerUserId: String(ownerUserId || "").trim() || null,
    retentionExpiresAt: null,
    isArchived: false,
    archivedAt: null,
  };
  await saveJob(job);
  if (job.ownerUserId) {
    await assignJobOwner(job.id, job.ownerUserId);
  }
  return job;
}

function normalizeCaseSourceFiles(sourceFiles = []) {
  const normalized = [];
  for (const item of Array.isArray(sourceFiles) ? sourceFiles : []) {
    const filePath = String(item?.path || "").trim();
    if (!filePath) {
      continue;
    }
    const fileName = path.basename(String(item?.name || item?.fileName || path.basename(filePath)).trim());
    normalized.push({
      path: filePath,
      name: fileName || path.basename(filePath),
    });
  }
  return normalized;
}

async function ensureCaseContextForJob({
  job,
  sourceFiles = [],
  sourceUploadCenterAssetId = "",
}) {
  const normalizedSourceFiles = normalizeCaseSourceFiles(sourceFiles);
  if (!job?.id || !job?.ownerUserId || normalizedSourceFiles.length === 0) {
    return null;
  }

  const sourceFingerprints = [];
  for (const file of normalizedSourceFiles) {
    const fingerprint = await hashFileSha256(file.path).catch(() => "");
    if (fingerprint) {
      sourceFingerprints.push(fingerprint);
    }
  }
  const combinedFingerprint = sourceFingerprints.length
    ? createHash("sha256")
        .update(sourceFingerprints.sort().join("|"))
        .digest("hex")
    : "";

  const caseRecord = await ensureCaseForSource({
    ownerUserId: job.ownerUserId,
    sourceUploadCenterAssetId,
    sourceFingerprint: combinedFingerprint,
    sourceOriginalName: normalizedSourceFiles[0]?.name || job.metadata?.sourceImageName || "",
  });
  if (!caseRecord?.id) {
    return null;
  }

  const caseArtifacts = [];
  for (const file of normalizedSourceFiles) {
    const caseSourceKey = await mirrorCaseSourceFile(caseRecord.id, file.name, file.path);
    if (!caseSourceKey) {
      continue;
    }
    let sizeBytes = 0;
    try {
      const stats = await fs.stat(file.path);
      sizeBytes = Number(stats?.size || 0);
    } catch {
      sizeBytes = 0;
    }
    caseArtifacts.push({
      kind: "source",
      s3Key: caseSourceKey,
      fileName: file.name,
      mimeType: getMimeType(file.path),
      sizeBytes,
      metadata: {
        jobId: job.id,
      },
    });
  }

  if (caseArtifacts.length > 0) {
    await recordCaseArtifacts({
      caseId: caseRecord.id,
      jobId: "",
      artifacts: caseArtifacts,
    });
  }

  const nextMetadata = {
    ...(job.metadata || {}),
    caseId: caseRecord.id,
    sourceFingerprint: combinedFingerprint || String(job.metadata?.sourceFingerprint || "").trim(),
  };
  if (sourceUploadCenterAssetId) {
    nextMetadata.sourceUploadCenterAssetId = String(sourceUploadCenterAssetId).trim();
  }
  await updateJob(job.id, { metadata: nextMetadata });

  return caseRecord;
}

async function mirrorCompletedJobArtifactsToCase(job, result) {
  const caseId = String(job?.metadata?.caseId || "").trim();
  if (!caseId || !job?.id || !job?.outputDir) {
    return [];
  }

  const outputKeys = await mirrorJobOutputsToCase(caseId, job.id, job.outputDir);
  const caseArtifacts = outputKeys.map((key) => ({
    kind: "result",
    s3Key: key,
    fileName: path.basename(String(key || "")),
    mimeType: getMimeType(key),
    sizeBytes: null,
    metadata: {
      jobId: job.id,
      scope: "output",
    },
  }));

  if (result?.archivePath) {
    const caseArchiveKey = await mirrorJobArchiveToCase(caseId, job.id, result.archivePath);
    if (caseArchiveKey) {
      let archiveSizeBytes = 0;
      try {
        const stats = await fs.stat(result.archivePath);
        archiveSizeBytes = Number(stats?.size || 0);
      } catch {
        archiveSizeBytes = 0;
      }
      caseArtifacts.push({
        kind: "job_archive",
        s3Key: caseArchiveKey,
        fileName: path.basename(String(result.archivePath || "")),
        mimeType: getMimeType(result.archivePath),
        sizeBytes: archiveSizeBytes,
        metadata: {
          jobId: job.id,
          scope: "archive",
        },
      });
    }
  }

  if (caseArtifacts.length > 0) {
    await recordCaseArtifacts({
      caseId,
      jobId: job.id,
      artifacts: caseArtifacts,
    });
  }

  return caseArtifacts;
}

async function recordCanvasCaseArtifact(job, {
  localPath = "",
  outputRelativePath = "",
  editedAt = "",
  editedBy = "",
} = {}) {
  const caseId = String(job?.metadata?.caseId || "").trim();
  const jobId = String(job?.id || "").trim();
  const normalizedLocalPath = String(localPath || "").trim();
  if (!caseId || !jobId || !normalizedLocalPath) {
    return null;
  }

  const objectKey = await mirrorCaseArtifactFile(caseId, normalizedLocalPath, {
    jobId,
    kind: "canvas_edit",
    fileName: path.basename(normalizedLocalPath),
  });
  if (!objectKey) {
    return null;
  }

  let sizeBytes = 0;
  try {
    const stats = await fs.stat(normalizedLocalPath);
    sizeBytes = Number(stats?.size || 0);
  } catch {
    sizeBytes = 0;
  }

  await recordCaseArtifacts({
    caseId,
    jobId,
    artifacts: [
      {
        kind: "canvas_edit",
        s3Key: objectKey,
        fileName: path.basename(normalizedLocalPath),
        mimeType: getMimeType(normalizedLocalPath),
        sizeBytes,
        metadata: {
          jobId,
          scope: "canvas",
          outputRelativePath: String(outputRelativePath || "").trim() || null,
          editedInCanvasAt: String(editedAt || "").trim() || null,
          editedInCanvasBy: String(editedBy || "").trim() || null,
        },
      },
    ],
  });

  return objectKey;
}

function getRetentionDurationMsFromMinutes(minutes) {
  const normalizedMinutes = Number(minutes);
  if (!Number.isFinite(normalizedMinutes) || normalizedMinutes <= 0) {
    return 0;
  }
  return Math.floor(normalizedMinutes * 60 * 1000);
}

async function getReviewRetentionDurationMs() {
  const settings = await getSettings();
  return getRetentionDurationMsFromMinutes(settings.reviewRetentionMinutes);
}

function isRetentionActive(job) {
  if (!job || job.status !== "retained" || !job.retentionExpiresAt) {
    return false;
  }
  const expiresAt = new Date(job.retentionExpiresAt).getTime();
  return Number.isFinite(expiresAt) && expiresAt > Date.now();
}

async function clearRunningRetryPreviewRuntimes(jobId, { abortRunning = false } = {}) {
  const jobIdPrefix = `${String(jobId || "")}:`;
  const runtimes = [...activeRetryPreviews.entries()].filter(([key]) => key.startsWith(jobIdPrefix));
  for (const [, runtime] of runtimes) {
    if (abortRunning && runtime?.status === "running") {
      try {
        runtime.abortController.abort();
      } catch {
        // ignore duplicate aborts
      }
    }
  }
  for (const [key] of runtimes) {
    activeRetryPreviews.delete(key);
  }
}

function clearCleanupReviewRuntime(jobId) {
  activeCleanupReviews.delete(buildCleanupReviewKey(jobId));
}

function normalizeInlineText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function truncateLabel(value, maxLength) {
  const normalized = normalizeInlineText(value);
  if (!normalized) {
    return "";
  }
  if (normalized.length <= maxLength) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(1, maxLength - 3)).trimEnd()}...`;
}

function buildExpandJobTitle(sourceImageName) {
  const fileName = path.basename(String(sourceImageName || "").trim()) || "source.png";
  return `I2I Optimizer - ${fileName}`;
}

function buildSoloOptimizeJobTitle(sourceImageName) {
  const fileName = path.basename(String(sourceImageName || "").trim()) || "source.png";
  return `I2I Optimizer - ${fileName}`;
}

function buildSoloGenerateJobTitle(prompt) {
  const promptLabel = truncateLabel(prompt, 15) || "Prompt";
  return `T2I Generator - ${promptLabel}`;
}

function buildBatchGenerateJobTitle(promptListName, prompts = []) {
  const listLabel = normalizeInlineText(promptListName) || "Prompt List";
  const firstPromptLabel = truncateLabel(Array.isArray(prompts) ? prompts[0] : "", 10);
  return firstPromptLabel
    ? `T2I Generator - ${listLabel} - ${firstPromptLabel}`
    : `T2I Generator - ${listLabel}`;
}

function buildI2VJobTitle(sourceImageName) {
  const fileName = path.basename(String(sourceImageName || "").trim()) || "source.png";
  return `I2V - ${fileName}`;
}

function buildI2VScenaryJobTitle(sourceImageName) {
  const fileName = path.basename(String(sourceImageName || "").trim()) || "frame-01.png";
  return `I2V Scenary - ${fileName}`;
}

const I2V_SCENARY_MIN_SOURCE_IMAGES = 2;
const I2V_SCENARY_MAX_SOURCE_IMAGES = 6;

function buildI23DJobTitle(sourceImageName) {
  const fileName = path.basename(String(sourceImageName || "").trim()) || "source.png";
  return `I23D - ${fileName}`;
}

function buildT23DJobTitle(prompt) {
  const normalizedPrompt = normalizeInlineText(prompt);
  const titlePart = normalizedPrompt ? normalizedPrompt.slice(0, 72) : "prompt";
  return `T23D - ${titlePart}`;
}

const I23D_SHAPE_RESOLUTION_OPTIONS = [2048, 2560, 3072, 3584, 4096];
const I23D_MESH_DETAIL_OPTIONS = [128, 192, 256, 384, 512];

function resolveI23DShapeResolution(value) {
  const parsed = Math.floor(Number(value) || 0);
  if (I23D_SHAPE_RESOLUTION_OPTIONS.includes(parsed)) {
    return parsed;
  }
  return 3072;
}

function resolveI23DMeshDetail(value) {
  const parsed = Math.floor(Number(value) || 0);
  if (I23D_MESH_DETAIL_OPTIONS.includes(parsed)) {
    return parsed;
  }
  return 256;
}

function resolveI23DSurfaceThreshold(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return 0.6;
  }
  return Math.max(-1, Math.min(1, Math.round(parsed * 100) / 100));
}

function resolveI2VDurationPreset(preset) {
  const normalized = String(preset || "").trim().toLowerCase();
  if (normalized === "xxlong") {
    return { preset: "xxlong", seconds: 20 };
  }
  if (normalized === "xlong") {
    return { preset: "xlong", seconds: 15 };
  }
  if (normalized === "long") {
    return { preset: "long", seconds: 10 };
  }
  if (normalized === "medium") {
    return { preset: "medium", seconds: 6 };
  }
  return { preset: "short", seconds: 3 };
}

function resolveI2VAudioMode(audioMode) {
  return String(audioMode || "").trim().toLowerCase() === "native_audio"
    ? "native_audio"
    : "none";
}

function normalizeI2VScenaryDurationSeconds(value) {
  const parsed = Math.floor(Number(value) || 0);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return 6;
  }
  if (parsed === 6 || parsed === 12 || parsed === 15) {
    return parsed;
  }
  return 6;
}

function buildI2VScenaryTransitionPrompt(prompt, fromFrame, toFrame) {
  const normalizedPrompt = normalizeInlineText(prompt);
  if (!normalizedPrompt) {
    return `Create a smooth, temporally stable transition from frame ${fromFrame} to frame ${toFrame}. Preserve identity, lighting, composition, and scene continuity while clearly progressing toward the final frame.`;
  }
  return `${normalizedPrompt} Preserve identity, lighting, composition, and temporal continuity while clearly progressing from frame ${fromFrame} to frame ${toFrame}.`;
}

function normalizeI2VScenaryJoinStyle(value) {
  return String(value || "").trim().toLowerCase() === "hard" ? "hard" : "smooth";
}

function normalizeI2VScenaryInterpolationTargetFps(value) {
  const parsed = Math.floor(Number(value) || 0);
  if (parsed === 24 || parsed === 30) {
    return parsed;
  }
  return 0;
}

function buildI2VScenaryBridgePrompt(previousSegment, nextSegment) {
  const previousPrompt = normalizeInlineText(previousSegment?.prompt || "");
  const nextPrompt = normalizeInlineText(nextSegment?.prompt || "");
  return [
    "Create a smooth, temporally stable bridge between these two scenary clips.",
    "Preserve identity, camera continuity, lighting, composition, and scene coherence.",
    "Do not introduce a reset, duplicate subject, or temporal loop at the join.",
    previousPrompt ? `Previous segment intent: ${previousPrompt}.` : "",
    nextPrompt ? `Next segment intent: ${nextPrompt}.` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

function shellEscape(value) {
  return `'${String(value || "").replace(/'/g, `'\"'\"'`)}'`;
}

function getI2VModelProfileConfig(modelProfileId = "") {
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

function isFp8EnhancedI2VModelProfile(modelProfileId = "") {
  const profile = getI2VModelProfileConfig(modelProfileId);
  return String(profile?.workflowVariant || "").trim() === "ltx_fp8_enhanced_i2v";
}

function getAllowedI2VGenerationProfiles(modelProfileId = "", durationPreset = "short") {
  const profile = getI2VModelProfileConfig(modelProfileId);
  const normalizedDuration = resolveI2VDurationPreset(durationPreset).preset;
  const supportedProfiles = Array.isArray(profile?.supportedGenerationProfiles)
    ? profile.supportedGenerationProfiles.map((value) => String(value || "").trim()).filter(Boolean)
    : ["standard", "high_fps", "fast_gen_8", "fast_gen_16"];

  if (
    isFp8EnhancedI2VModelProfile(modelProfileId) &&
    (normalizedDuration === "xlong" || normalizedDuration === "xxlong")
  ) {
    return supportedProfiles.filter((value) => value !== "high_fps");
  }

  return supportedProfiles;
}

function normalizeI2VGenerationProfileSelection(
  modelProfileId = "",
  durationPreset = "short",
  generationProfileId = "standard"
) {
  const allowedProfiles = getAllowedI2VGenerationProfiles(modelProfileId, durationPreset);
  const normalizedRequested = String(generationProfileId || "standard").trim().toLowerCase();
  if (allowedProfiles.includes(normalizedRequested)) {
    return normalizedRequested;
  }
  return allowedProfiles[0] || "standard";
}

function buildPostprocessBaseArgs() {
  const host = String(appConfig.postprocessSshHost || "").trim();
  const keyPath = String(appConfig.postprocessSshKeyPath || "").trim();
  const knownHostsPath = String(appConfig.postprocessSshKnownHostsPath || "").trim();
  if (!host || !keyPath) {
    return null;
  }
  const args = [
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=20",
    "-i",
    keyPath,
  ];
  if (knownHostsPath) {
    args.push("-o", `UserKnownHostsFile=${knownHostsPath}`);
  }
  return args;
}

function buildPostprocessSshArgs() {
  const host = String(appConfig.postprocessSshHost || "").trim();
  const user = String(appConfig.postprocessSshUser || "").trim();
  const port = String(appConfig.postprocessSshPort || "").trim();
  const args = buildPostprocessBaseArgs();
  if (!args || !user) {
    return null;
  }
  if (port) {
    args.push("-p", port);
  }
  args.push(`${user}@${host}`);
  return args;
}

function buildPostprocessScpArgs(localPath, remotePath, direction = "upload") {
  const host = String(appConfig.postprocessSshHost || "").trim();
  const user = String(appConfig.postprocessSshUser || "").trim();
  const port = String(appConfig.postprocessSshPort || "").trim();
  const args = buildPostprocessBaseArgs();
  if (!args || !host || !user) {
    return null;
  }
  if (port) {
    args.push("-P", port);
  }
  const remoteTarget = `${user}@${host}:${remotePath}`;
  if (direction === "download") {
    args.push(remoteTarget, localPath);
  } else {
    args.push(localPath, remoteTarget);
  }
  return args;
}

async function runRemotePostprocessCommand(command) {
  const sshArgs = buildPostprocessSshArgs();
  if (!sshArgs) {
    throw new AppError("Remote postprocess SSH is not configured.", 500);
  }
  await execFileAsync("ssh", [...sshArgs, command]);
}

async function copyFileToRemote(localPath, remotePath) {
  const scpArgs = buildPostprocessScpArgs(localPath, remotePath, "upload");
  if (!scpArgs) {
    throw new AppError("Remote postprocess SSH is not configured.", 500);
  }
  await execFileAsync("scp", scpArgs);
}

async function copyFileFromRemote(remotePath, localPath) {
  const scpArgs = buildPostprocessScpArgs(localPath, remotePath, "download");
  if (!scpArgs) {
    throw new AppError("Remote postprocess SSH is not configured.", 500);
  }
  await execFileAsync("scp", scpArgs);
}

async function ensureRemotePostprocessAgent() {
  const remoteRoot = String(appConfig.postprocessRemoteDir || "/tmp/character-studio-postprocess").trim();
  const localAgentPath = path.join(paths.tempDir, "character-studio-postprocess-agent.sh");
  const agentBody = [
    "#!/bin/sh",
    "set -eu",
    'mode=\"$1\"',
    "shift",
    'if [ \"$mode\" = \"interpolate\" ]; then',
    '  input=\"$1\"',
    '  output=\"$2\"',
    '  fps=\"$3\"',
    '  ffmpeg -y -i \"$input\" -vf \"minterpolate=fps=${fps}:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1\" -c:v libx264 -pix_fmt yuv420p \"$output\"',
    "  exit 0",
    "fi",
    'if [ \"$mode\" = \"enhance_video\" ]; then',
    '  input=\"$1\"',
    '  output=\"$2\"',
    '  scale=\"$3\"',
    '  ffmpeg -y -i \"$input\" -vf \"scale=trunc(iw*${scale}/2)*2:trunc(ih*${scale}/2)*2:flags=lanczos\" -c:v libx264 -preset slow -crf 16 -pix_fmt yuv420p \"$output\"',
    "  exit 0",
    "fi",
    'echo \"unsupported mode: $mode\" >&2',
    "exit 1",
    "",
  ].join("\n");
  await fs.writeFile(localAgentPath, agentBody, { mode: 0o755 });
  const remoteAgentDir = `${remoteRoot}/agent`;
  const remoteAgentPath = `${remoteAgentDir}/character-studio-postprocess-agent.sh`;
  try {
    await runRemotePostprocessCommand(`mkdir -p ${shellEscape(remoteAgentDir)}`);
    await copyFileToRemote(localAgentPath, `${remoteAgentPath}.tmp`);
    await runRemotePostprocessCommand(
      `chmod +x ${shellEscape(`${remoteAgentPath}.tmp`)} && mv ${shellEscape(`${remoteAgentPath}.tmp`)} ${shellEscape(remoteAgentPath)}`
    );
  } finally {
    await fs.rm(localAgentPath, { force: true }).catch(() => null);
  }
  return {
    remoteRoot,
    remoteAgentPath,
  };
}

async function getVideoDurationSeconds(videoPath) {
  const { stdout } = await execFileAsync("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "format=duration",
    "-of",
    "default=noprint_wrappers=1:nokey=1",
    videoPath,
  ]);
  const parsed = Number.parseFloat(String(stdout || "").trim());
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new AppError(`Unable to determine video duration for ${videoPath}.`, 500);
  }
  return parsed;
}

async function videoHasPrimaryAudioStream(videoPath) {
  try {
    const { stdout } = await execFileAsync("ffprobe", [
      "-v",
      "error",
      "-select_streams",
      "a:0",
      "-show_entries",
      "stream=index",
      "-of",
      "csv=p=0",
      videoPath,
    ]);
    return String(stdout || "").trim().length > 0;
  } catch {
    return false;
  }
}

async function getVideoDimensions(videoPath) {
  const { stdout } = await execFileAsync("ffprobe", [
    "-v",
    "error",
    "-select_streams",
    "v:0",
    "-show_entries",
    "stream=width,height",
    "-of",
    "csv=p=0:s=x",
    videoPath,
  ]);
  const [widthText, heightText] = String(stdout || "").trim().split("x");
  const width = Number.parseInt(widthText, 10);
  const height = Number.parseInt(heightText, 10);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new AppError(`Unable to determine video dimensions for ${videoPath}.`, 500);
  }
  return { width, height };
}

async function extractVideoFrameAtTime(videoPath, outputPath, seconds) {
  const safeSeconds = Math.max(0, Number(seconds) || 0);
  await execFileAsync("ffmpeg", [
    "-y",
    "-ss",
    String(safeSeconds),
    "-i",
    videoPath,
    "-frames:v",
    "1",
    "-q:v",
    "2",
    outputPath,
  ]);
}

async function trimScenarioVideoClip(inputPath, outputPath, startSeconds, endSeconds) {
  const safeStart = Math.max(0, Number(startSeconds) || 0);
  const safeEnd = Math.max(safeStart + 0.1, Number(endSeconds) || 0);
  try {
    await execFileAsync("ffmpeg", [
      "-y",
      "-ss",
      String(safeStart),
      "-to",
      String(safeEnd),
      "-i",
      inputPath,
      "-c",
      "copy",
      outputPath,
    ]);
  } catch {
    await execFileAsync("ffmpeg", [
      "-y",
      "-ss",
      String(safeStart),
      "-to",
      String(safeEnd),
      "-i",
      inputPath,
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      outputPath,
    ]);
  }
}

function chooseFp8VideoEnhancementProfile({ width, height }) {
  const safeWidth = Math.max(1, Number(width) || 1);
  const safeHeight = Math.max(1, Number(height) || 1);
  const longestEdge = Math.max(safeWidth, safeHeight);
  const shortestEdge = Math.min(safeWidth, safeHeight);
  let scaleMultiplier = 1.5;
  let quality = "ULTRA";

  if (longestEdge <= 704) {
    scaleMultiplier = 2.0;
    quality = "ULTRA";
  } else if (longestEdge <= 960) {
    scaleMultiplier = 1.75;
    quality = "ULTRA";
  } else if (longestEdge <= 1280) {
    scaleMultiplier = 1.5;
    quality = "HIGH";
  } else {
    scaleMultiplier = 1.25;
    quality = "HIGH";
  }

  const maxLongestEdge = 1920;
  const rawTargetWidth = Math.round(safeWidth * scaleMultiplier);
  const rawTargetHeight = Math.round(safeHeight * scaleMultiplier);
  const longestTarget = Math.max(rawTargetWidth, rawTargetHeight);
  const capScale = longestTarget > maxLongestEdge ? maxLongestEdge / longestTarget : 1;
  const targetWidth = Math.max(8, Math.round((rawTargetWidth * capScale) / 8) * 8);
  const targetHeight = Math.max(8, Math.round((rawTargetHeight * capScale) / 8) * 8);

  return {
    sourceWidth: safeWidth,
    sourceHeight: safeHeight,
    targetWidth,
    targetHeight,
    quality,
    requestedScaleMultiplier: scaleMultiplier,
    effectiveScaleMultiplier: Math.min(targetWidth / safeWidth, targetHeight / safeHeight),
    useEnhancement: targetWidth > safeWidth || targetHeight > safeHeight || shortestEdge < 720,
  };
}

async function concatScenarioVideos(videoPaths, outputPath, options = {}) {
  const joinStyle = normalizeI2VScenaryJoinStyle(options.joinStyle);
  const requestedCrossfadeSeconds = Number(options.crossfadeSeconds) || 0;
  if (joinStyle === "smooth" && videoPaths.length > 1 && requestedCrossfadeSeconds > 0) {
    const durations = [];
    for (const videoPath of videoPaths) {
      durations.push(await getVideoDurationSeconds(videoPath));
    }
    const hasAudioAllClips = (
      await Promise.all(videoPaths.map((videoPath) => videoHasPrimaryAudioStream(videoPath)))
    ).every(Boolean);
    const crossfadeSeconds = Math.max(
      0.1,
      Math.min(
        1.2,
        requestedCrossfadeSeconds,
        ...durations.map((duration) => Math.max(0.1, duration / 3))
      )
    );
    const args = ["-y"];
    for (const videoPath of videoPaths) {
      args.push("-i", videoPath);
    }
    const filterParts = videoPaths.map((_, index) => `[${index}:v]settb=AVTB[sv${index}]`);
    let cumulativeOffset = Math.max(0, durations[0] - crossfadeSeconds);
    filterParts.push(
      `[sv0][sv1]xfade=transition=fade:duration=${crossfadeSeconds}:offset=${cumulativeOffset}[x1]`
    );
    for (let index = 2; index < videoPaths.length; index += 1) {
      cumulativeOffset += Math.max(0, durations[index - 1] - crossfadeSeconds);
      filterParts.push(
        `[x${index - 1}][sv${index}]xfade=transition=fade:duration=${crossfadeSeconds}:offset=${cumulativeOffset}[x${index}]`
      );
    }
    if (hasAudioAllClips) {
      filterParts.push(
        `[0:a][1:a]acrossfade=d=${crossfadeSeconds}:c1=tri:c2=tri[a1]`
      );
      for (let index = 2; index < videoPaths.length; index += 1) {
        filterParts.push(
          `[a${index - 1}][${index}:a]acrossfade=d=${crossfadeSeconds}:c1=tri:c2=tri[a${index}]`
        );
      }
    }
    const outputVideoLabel = `[x${videoPaths.length - 1}]`;
    const outputAudioLabel = hasAudioAllClips ? `[a${videoPaths.length - 1}]` : null;
    await execFileAsync("ffmpeg", [
      ...args,
      "-filter_complex",
      filterParts.join(";"),
      "-map",
      outputVideoLabel,
      ...(outputAudioLabel
        ? [
            "-map",
            outputAudioLabel,
          ]
        : []),
      "-c:v",
      "libx264",
      ...(outputAudioLabel
        ? [
            "-c:a",
            "aac",
            "-b:a",
            "192k",
          ]
        : []),
      "-pix_fmt",
      "yuv420p",
      outputPath,
    ]);
    return;
  }

  const concatListPath = path.join(path.dirname(outputPath), "concat.txt");
  const concatBody = videoPaths
    .map((videoPath) => `file '${String(videoPath || "").replace(/'/g, "'\\''")}'`)
    .join("\n");
  await fs.writeFile(concatListPath, concatBody, "utf8");
  try {
    await execFileAsync("ffmpeg", [
      "-y",
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      concatListPath,
      "-c",
      "copy",
      outputPath,
    ]);
  } catch {
    await execFileAsync("ffmpeg", [
      "-y",
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      concatListPath,
      "-c:v",
      "libx264",
      "-c:a",
      "aac",
      "-b:a",
      "192k",
      "-pix_fmt",
      "yuv420p",
      outputPath,
    ]);
  } finally {
    await fs.rm(concatListPath, { force: true });
  }
}

async function interpolateScenarioVideo(inputPath, outputPath, targetFps) {
  const normalizedTargetFps = normalizeI2VScenaryInterpolationTargetFps(targetFps);
  if (!normalizedTargetFps) {
    if (inputPath !== outputPath) {
      await fs.copyFile(inputPath, outputPath);
    }
    return;
  }
  await execFileAsync("ffmpeg", [
    "-y",
    "-i",
    inputPath,
    "-vf",
    `minterpolate=fps=${normalizedTargetFps}:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1`,
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    outputPath,
  ]);
}

async function interpolateScenarioVideoRemotely(jobId, inputPath, outputPath, targetFps) {
  const normalizedTargetFps = normalizeI2VScenaryInterpolationTargetFps(targetFps);
  if (!normalizedTargetFps) {
    if (inputPath !== outputPath) {
      await fs.copyFile(inputPath, outputPath);
    }
    return;
  }
  const { remoteRoot, remoteAgentPath } = await ensureRemotePostprocessAgent();
  const remoteJobDir = `${remoteRoot}/jobs/${jobId}`;
  const remoteInputPath = `${remoteJobDir}/i2v-scenary-merged.mp4`;
  const remoteOutputPath = `${remoteJobDir}/i2v-scenary-final.mp4`;
  await runRemotePostprocessCommand(`mkdir -p ${shellEscape(remoteJobDir)}`);
  try {
    await copyFileToRemote(inputPath, remoteInputPath);
    await runRemotePostprocessCommand(
      `${shellEscape(remoteAgentPath)} interpolate ${shellEscape(remoteInputPath)} ${shellEscape(remoteOutputPath)} ${shellEscape(String(normalizedTargetFps))}`
    );
    await copyFileFromRemote(remoteOutputPath, outputPath);
  } finally {
    await runRemotePostprocessCommand(`rm -rf ${shellEscape(remoteJobDir)}`).catch(() => null);
  }
}

async function interpolateScenarioSegmentsRemotely(jobId, segments, targetFps, onProgress = null) {
  const normalizedTargetFps = normalizeI2VScenaryInterpolationTargetFps(targetFps);
  if (!normalizedTargetFps) {
    return Array.isArray(segments)
      ? segments.map((segment) => ({
          ...segment,
          mergeInputFile: segment.outputFile,
          mergeInputRelativePath: segment.outputRelativePath,
        }))
      : [];
  }

  const nextSegments = [];
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (typeof onProgress === "function") {
      await onProgress({
        index,
        total: segments.length,
        targetFps: normalizedTargetFps,
      });
    }
    const interpolatedFilePath = path.join(
      path.dirname(segment.outputFile),
      `${path.basename(segment.outputFile, path.extname(segment.outputFile))}-interp.mp4`
    );
    await interpolateScenarioVideoRemotely(
      `${jobId}-segment-${String(index + 1).padStart(2, "0")}`,
      segment.outputFile,
      interpolatedFilePath,
      normalizedTargetFps
    );
    nextSegments.push({
      ...segment,
      mergeInputFile: interpolatedFilePath,
      mergeInputRelativePath: path.relative(path.dirname(segment.outputFile), interpolatedFilePath),
    });
  }
  return nextSegments;
}

function buildAtempoFilterChain(tempoFactor) {
  let remaining = Number(tempoFactor) || 1;
  if (!Number.isFinite(remaining) || remaining <= 0) {
    return "atempo=1";
  }
  const filters = [];
  while (remaining < 0.5) {
    filters.push("atempo=0.5");
    remaining /= 0.5;
  }
  while (remaining > 2.0) {
    filters.push("atempo=2.0");
    remaining /= 2.0;
  }
  filters.push(`atempo=${remaining.toFixed(6)}`);
  return filters.join(",");
}

async function normalizeScenarioClipTiming({
  inputPath,
  outputPath,
  targetDurationSeconds,
  targetFps = 0,
  preserveAudio = true,
}) {
  const safeTargetDuration = Math.max(0.25, Number(targetDurationSeconds) || 0);
  if (!safeTargetDuration) {
    if (inputPath !== outputPath) {
      await fs.copyFile(inputPath, outputPath);
    }
    return;
  }

  const sourceDuration = await getVideoDurationSeconds(inputPath);
  const durationScale = safeTargetDuration / sourceDuration;
  const needsDurationAdjust = Math.abs(sourceDuration - safeTargetDuration) > 0.03;
  const normalizedTargetFps = Math.max(0, Math.floor(Number(targetFps) || 0));
  const needsFpsNormalize = normalizedTargetFps > 0;
  if (!needsDurationAdjust && !needsFpsNormalize) {
    if (inputPath !== outputPath) {
      await fs.copyFile(inputPath, outputPath);
    }
    return;
  }

  const videoFilters = [`setpts=${durationScale.toFixed(8)}*PTS`];
  if (needsFpsNormalize) {
    videoFilters.push(`fps=${normalizedTargetFps}`);
  }
  videoFilters.push(`trim=duration=${safeTargetDuration.toFixed(6)}`);

  const keepAudio = preserveAudio && (await videoHasPrimaryAudioStream(inputPath));
  if (keepAudio) {
    const audioTempoFactor = 1 / durationScale;
    const audioFilter = `${buildAtempoFilterChain(audioTempoFactor)},atrim=duration=${safeTargetDuration.toFixed(6)}`;
    await execFileAsync("ffmpeg", [
      "-y",
      "-i",
      inputPath,
      "-filter_complex",
      `[0:v]${videoFilters.join(",")}[v];[0:a]${audioFilter}[a]`,
      "-map",
      "[v]",
      "-map",
      "[a]",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-b:a",
      "192k",
      outputPath,
    ]);
    return;
  }

  await execFileAsync("ffmpeg", [
    "-y",
    "-i",
    inputPath,
    "-vf",
    videoFilters.join(","),
    "-an",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    outputPath,
  ]);
}

async function enhanceI2VVideoRemotely(jobId, inputPath, outputPath, scaleMultiplier = 1.5) {
  const safeScaleMultiplier = Math.max(1, Number(scaleMultiplier) || 1.5);
  if (safeScaleMultiplier <= 1) {
    if (inputPath !== outputPath) {
      await fs.copyFile(inputPath, outputPath);
    }
    return;
  }
  const { remoteRoot, remoteAgentPath } = await ensureRemotePostprocessAgent();
  const remoteJobDir = `${remoteRoot}/jobs/${jobId}`;
  const remoteInputPath = `${remoteJobDir}/i2v-final-pass.mp4`;
  const remoteOutputPath = `${remoteJobDir}/i2v-enhanced-final.mp4`;
  await runRemotePostprocessCommand(`mkdir -p ${shellEscape(remoteJobDir)}`);
  try {
    await copyFileToRemote(inputPath, remoteInputPath);
    await runRemotePostprocessCommand(
      `${shellEscape(remoteAgentPath)} enhance_video ${shellEscape(remoteInputPath)} ${shellEscape(remoteOutputPath)} ${shellEscape(String(safeScaleMultiplier))}`
    );
    await copyFileFromRemote(remoteOutputPath, outputPath);
  } finally {
    await runRemotePostprocessCommand(`rm -rf ${shellEscape(remoteJobDir)}`).catch(() => null);
  }
}

async function enhanceI2VVideoWithComfyRemotely(jobId, inputPath, outputPath, options = {}) {
  const sshArgs = buildPostprocessSshArgs();
  if (!sshArgs) {
    throw new AppError("Remote postprocess SSH is not configured.", 500);
  }
  const fps = Math.max(1, Number(options.fps) || 8);
  const targetWidth = Math.max(8, Math.round((Number(options.targetWidth) || 0) / 8) * 8);
  const targetHeight = Math.max(8, Math.round((Number(options.targetHeight) || 0) / 8) * 8);
  const quality = ["LOW", "MEDIUM", "HIGH", "ULTRA"].includes(String(options.quality || "").trim().toUpperCase())
    ? String(options.quality || "").trim().toUpperCase()
    : "HIGH";
  const sourceWidth = Math.max(1, Number(options.sourceWidth) || 1);
  const sourceHeight = Math.max(1, Number(options.sourceHeight) || 1);
  if (!targetWidth || !targetHeight) {
    if (inputPath !== outputPath) {
      await fs.copyFile(inputPath, outputPath);
    }
    return {
      execution: "skipped",
      targetWidth: 0,
      targetHeight: 0,
      quality,
    };
  }

  const remoteRoot = String(appConfig.postprocessRemoteDir || "/tmp/character-studio-postprocess").trim();
  const remoteJobDir = `${remoteRoot}/jobs/${jobId}`;
  const remoteInputPath = `${remoteJobDir}/input.mp4`;
  const remoteOutputPath = `${remoteJobDir}/enhanced.mp4`;
  const localScriptPath = path.join(paths.tempDir, `${jobId}-comfy-video-enhance.py`);
  const remoteScriptPath = `${remoteJobDir}/process.py`;
  const prefix = `character-studio-postprocess/${jobId}/enhanced`;
  const remoteComfyOutputDir = String(appConfig.comfyRemoteOutputDir || "/opt/comfyui/ComfyUI/output").trim();
  const remoteComfyPython = String(appConfig.comfyRemotePython || "/opt/comfyui/ComfyUI/venv/bin/python").trim();
  const postScale = Math.max(
    0.25,
    Math.min(4, Math.max(targetWidth / Math.max(1, sourceWidth * 2), targetHeight / Math.max(1, sourceHeight * 2)))
  );
  const scriptBody = [
    "import json",
    "import os",
    "import shutil",
    "import sys",
    "import time",
    "import urllib.request",
    "",
    "input_path = sys.argv[1]",
    "output_path = sys.argv[2]",
    "fps = float(sys.argv[3])",
    "target_width = int(sys.argv[4])",
    "target_height = int(sys.argv[5])",
    "quality = sys.argv[6]",
    `filename_prefix = ${JSON.stringify(prefix)}`,
    "base_url = 'http://127.0.0.1:8188'",
    "",
    "workflow = {",
    "  '1': {",
    "    'class_type': 'VHS_LoadVideoFFmpegPath',",
    "    'inputs': {",
    "      'video': input_path,",
    "      'force_rate': 0,",
    "      'custom_width': 0,",
    "      'custom_height': 0,",
    "      'frame_load_cap': 0,",
    "      'start_time': 0,",
    "      'format': 'None',",
    "    },",
    "  },",
    "  '2': {",
    "    'class_type': 'UpscaleModelLoader',",
    "    'inputs': {",
    `      'model_name': ${JSON.stringify(String(appConfig.i2vModelProfiles?.find((profile) => String(profile?.id || "").trim() === "ltx-custom-fp8")?.upscaleModel || "nmkdSiaxCX_200k.safetensors"))},`,
    "    },",
    "  },",
    "  '3': {",
    "    'class_type': 'ImageUpscaleWithModel',",
    "    'inputs': {",
    "      'upscale_model': ['2', 0],",
    "      'image': ['1', 0],",
    "    },",
    "  },",
    "  '4': {",
    "    'class_type': 'ImageScaleBy',",
    "    'inputs': {",
    "      'image': ['3', 0],",
    "      'upscale_method': 'lanczos',",
    `      'scale_by': ${JSON.stringify(postScale)},`,
    "    },",
    "  },",
    "  '5': {",
    "    'class_type': 'VHS_VideoCombine',",
    "    'inputs': {",
    "      'images': ['4', 0],",
    "      'audio': ['1', 2],",
    "      'frame_rate': fps,",
    "      'loop_count': 0,",
    "      'filename_prefix': filename_prefix,",
    "      'format': 'video/h264-mp4',",
    "      'pingpong': False,",
    "      'save_output': True,",
    "    },",
    "  },",
    "}",
    "",
    "request = urllib.request.Request(",
    "  f'{base_url}/prompt',",
    "  data=json.dumps({'prompt': workflow}).encode('utf-8'),",
    "  headers={'Content-Type': 'application/json'},",
    ")",
    "with urllib.request.urlopen(request, timeout=60) as response:",
    "  prompt_response = json.load(response)",
    "prompt_id = prompt_response['prompt_id']",
    "",
    "deadline = time.time() + 60 * 45",
    "history = None",
    "while time.time() < deadline:",
    "  try:",
    "    with urllib.request.urlopen(f'{base_url}/history/{prompt_id}', timeout=30) as response:",
    "      payload = json.load(response)",
    "    if payload and prompt_id in payload:",
    "      history = payload[prompt_id]",
    "      break",
    "  except Exception:",
    "    time.sleep(2)",
    "    continue",
    "  time.sleep(2)",
    "",
    "if history is None:",
    "  raise RuntimeError('Timed out waiting for Comfy video enhancement history.')",
    "",
    "def walk(value):",
    "  if isinstance(value, dict):",
    "    if 'filename' in value and str(value.get('filename', '')).lower().endswith('.mp4'):",
    "      yield value",
    "    for child in value.values():",
    "      yield from walk(child)",
    "  elif isinstance(value, list):",
    "    for item in value:",
    "      yield from walk(item)",
    "",
    "candidate = None",
    "for node_output in history.get('outputs', {}).values():",
    "  for item in walk(node_output):",
    "    candidate = item",
    "    break",
    "  if candidate is not None:",
    "    break",
    "",
    "if candidate is None:",
    "  raise RuntimeError('No MP4 output found in Comfy history.')",
    "",
    "fullpath = candidate.get('fullpath')",
    "if not fullpath:",
    "  subfolder = str(candidate.get('subfolder') or '').replace('\\\\', os.sep).replace('/', os.sep)",
    `  fullpath = os.path.join(${JSON.stringify(remoteComfyOutputDir)}, subfolder, candidate['filename'])`,
    "",
    "if not os.path.exists(fullpath):",
    "  raise RuntimeError(f'Expected enhanced video not found: {fullpath}')",
    "",
    "shutil.copy2(fullpath, output_path)",
    "print(json.dumps({",
    "  'prompt_id': prompt_id,",
    "  'fullpath': fullpath,",
    "  'output_path': output_path,",
    "  'target_width': target_width,",
    "  'target_height': target_height,",
    "  'quality': quality,",
    "}))",
    "",
  ].join("\n");

  await fs.writeFile(localScriptPath, scriptBody, { mode: 0o644 });
  await runRemotePostprocessCommand(`mkdir -p ${shellEscape(remoteJobDir)}`);
  try {
    await copyFileToRemote(inputPath, remoteInputPath);
    await copyFileToRemote(localScriptPath, remoteScriptPath);
    const { stdout } = await execFileAsync("ssh", [
      ...sshArgs,
      `${shellEscape(remoteComfyPython)} ${shellEscape(remoteScriptPath)} ${shellEscape(remoteInputPath)} ${shellEscape(remoteOutputPath)} ${shellEscape(String(fps))} ${shellEscape(String(targetWidth))} ${shellEscape(String(targetHeight))} ${shellEscape(quality)}`,
    ]);
    await copyFileFromRemote(remoteOutputPath, outputPath);
    let parsed = null;
    try {
      parsed = JSON.parse(String(stdout || "").trim().split(/\n/).filter(Boolean).pop() || "null");
    } catch {
      parsed = null;
    }
    return {
      execution: "comfy-rtx",
      targetWidth,
      targetHeight,
      quality,
      remote: parsed,
    };
  } finally {
    await fs.rm(localScriptPath, { force: true }).catch(() => null);
    await runRemotePostprocessCommand(`rm -rf ${shellEscape(remoteJobDir)}`).catch(() => null);
  }
}

function resolveI2VGenerationProfile(profileId, durationPreset) {
  const normalizedProfileId = String(profileId || "").trim().toLowerCase();
  const normalizedDuration = resolveI2VDurationPreset(durationPreset).preset;
  const durationSecondsMap = {
    short: 3,
    medium: 6,
    long: 10,
    xlong: 15,
    xxlong: 20,
  };
  const durationSeconds = durationSecondsMap[normalizedDuration] || 3;
  const frameCountMap = {
    short: 25,
    medium: 49,
    long: 81,
    xlong: 121,
    xxlong: 161,
  };
  const highFrameCountMap = {
    short: 49,
    medium: 97,
    long: 161,
    xlong: 241,
    xxlong: 321,
  };

  if (normalizedProfileId === "high_fps") {
    return {
      profileId: "high_fps",
      fps: 16,
      frameCount: highFrameCountMap[normalizedDuration],
      durationSeconds,
    };
  }

  if (normalizedProfileId === "fast_gen_16") {
    return {
      profileId: "fast_gen_16",
      fps: 16,
      frameCount: Math.max(9, Math.floor(durationSeconds * 16) + 1),
      durationSeconds,
    };
  }

  if (normalizedProfileId === "fast_gen_8") {
    return {
      profileId: "fast_gen_8",
      fps: 8,
      frameCount: Math.max(9, Math.floor(durationSeconds * 8) + 1),
      durationSeconds,
    };
  }

  return {
    profileId: "standard",
    fps: 8,
    frameCount: frameCountMap[normalizedDuration],
    durationSeconds,
  };
}

function estimateI2VRuntimeSeconds({ durationPreset, audioMode, generationProfileId = "standard" }) {
  const normalizedPreset = String(durationPreset || "").trim().toLowerCase();
  const normalizedAudioMode = resolveI2VAudioMode(audioMode);
  const profile = resolveI2VGenerationProfile(generationProfileId, normalizedPreset);
  let estimateSeconds = 0;
  if (normalizedPreset === "xxlong") {
    estimateSeconds = 21 * 60;
  } else if (normalizedPreset === "xlong") {
    estimateSeconds = 16 * 60;
  } else if (normalizedPreset === "long") {
    estimateSeconds = 11 * 60;
  } else if (normalizedPreset === "medium") {
    estimateSeconds = 7 * 60;
  } else {
    estimateSeconds = 4 * 60;
  }
  if (normalizedAudioMode === "native_audio") {
    estimateSeconds += 45;
  }
  if (Number(profile.fps) >= 16) {
    estimateSeconds = Math.round(estimateSeconds * 1.85);
  }
  return estimateSeconds;
}

function resolveFp8FirstPassFrameCount(durationSeconds = 3, fps = 8, fullFrameCount = null) {
  const resolvedFullFrameCount = Math.max(
    9,
    Math.floor(Number(fullFrameCount) || 0) ||
      Math.floor(Number(durationSeconds || 3) * Number(fps || 8)) + 1
  );
  return Math.max(
    9,
    Math.min(Math.ceil(resolvedFullFrameCount * 0.55), resolvedFullFrameCount - 4)
  );
}

async function runEnhancedFp8I2VPipeline({
  jobId = "",
  prompt = "",
  imagePath = "",
  startImagePath = "",
  endImagePath = "",
  outputDir,
  modelProfileId = "",
  aspectRatio = "16:9",
  keepInputResolution = false,
  durationSeconds = 3,
  fps = 8,
  frameCount = null,
  audioMode = "none",
  loras = [],
  loraTrigger = "",
  labelPrefix = "i2v",
  abortSignal,
  shouldCancel,
  onProgress = null,
}) {
  const isFirstLastMode = Boolean(startImagePath && endImagePath);
  const fullFrameCount = Math.max(
    9,
    Math.floor(Number(frameCount) || 0) ||
      Math.floor(Number(durationSeconds || 3) * Number(fps || 8)) + 1
  );
  const firstPassFrameCount = resolveFp8FirstPassFrameCount(
    durationSeconds,
    fps,
    fullFrameCount
  );
  const fp8Profile = getI2VModelProfileConfig(modelProfileId);
  const fp8ModelSource = String(fp8Profile?.fp8ModelSource || "").trim();
  const fp8FirstPassSigmas = String(
    fp8Profile?.fp8FirstPassSigmas ||
      "1.0, 0.99375, 0.9875, 0.98125, 0.975, 0.909375, 0.725, 0.421875, 0.0"
  ).trim();
  const fp8FinalPassSigmas = String(
    fp8Profile?.fp8FinalPassSigmas || "0.85, 0.7250, 0.4219, 0.0"
  ).trim();
  const fp8FirstPassDistilledLora = String(
    fp8Profile?.fp8FirstPassDistilledLora || fp8Profile?.distilledLora || ""
  ).trim();
  const fp8FirstPassDistilledLoraStrength = Number.isFinite(
    Number(fp8Profile?.fp8FirstPassDistilledLoraStrength)
  )
    ? Number(fp8Profile.fp8FirstPassDistilledLoraStrength)
    : Number(fp8Profile?.distilledLoraStrength) || 1.0;
  const fp8SecondPassDistilledLora = String(
    fp8Profile?.fp8SecondPassDistilledLora || fp8Profile?.distilledLora || ""
  ).trim();
  const fp8SecondPassDistilledLoraStrength = Number.isFinite(
    Number(fp8Profile?.fp8SecondPassDistilledLoraStrength)
  )
    ? Number(fp8Profile.fp8SecondPassDistilledLoraStrength)
    : Number(fp8Profile?.distilledLoraStrength) || 0.5;
  const fp8SharedSeed = Math.floor(Math.random() * Number.MAX_SAFE_INTEGER);
  const fp8SharedDistilledLora =
    fp8FirstPassDistilledLora || fp8SecondPassDistilledLora || "";
  const fp8SharedDistilledLoraStrength = Number.isFinite(
    Number(fp8FirstPassDistilledLoraStrength)
  )
    ? Number(fp8FirstPassDistilledLoraStrength)
    : Number(fp8SecondPassDistilledLoraStrength) || 0.5;

  if (typeof onProgress === "function") {
    await onProgress("first_pass");
  }
  const firstPassResult = isFirstLastMode
    ? await createFirstLastImageToVideo({
        prompt: String(prompt || "").trim(),
        startImagePath,
        endImagePath,
        outputDir,
        modelProfileId: String(modelProfileId || "").trim(),
        aspectRatio: String(aspectRatio || "16:9").trim(),
        keepInputResolution,
        durationSeconds,
        fps,
        frameCount: firstPassFrameCount,
        loras,
        loraTrigger,
        labelPrefix: `${labelPrefix}-first-pass`,
        abortSignal,
        shouldCancel,
      })
    : await createImageToVideo({
        prompt: String(prompt || "").trim(),
        imagePath,
        outputDir,
        modelProfileId: String(modelProfileId || "").trim(),
        aspectRatio: String(aspectRatio || "16:9").trim(),
        keepInputResolution,
        durationSeconds,
        fps,
        frameCount: firstPassFrameCount,
        audioMode: String(audioMode || "none").trim(),
        generationProfileId: "standard",
        loras,
        loraTrigger,
        fp8ModelSource,
        fp8Sigmas: fp8FirstPassSigmas,
        fp8DistilledLora: fp8SharedDistilledLora,
        fp8DistilledLoraStrength: fp8SharedDistilledLoraStrength,
        seed: fp8SharedSeed,
        labelPrefix: `${labelPrefix}-first-pass`,
        abortSignal,
        shouldCancel,
      });

  if (typeof onProgress === "function") {
    await onProgress("final_pass");
  }
  const finalPassResult = isFirstLastMode
    ? await createFirstLastImageToVideo({
        prompt: String(prompt || "").trim(),
        startImagePath,
        endImagePath,
        outputDir,
        modelProfileId: String(modelProfileId || "").trim(),
        aspectRatio: String(aspectRatio || "16:9").trim(),
        keepInputResolution,
        durationSeconds,
        fps,
        frameCount: fullFrameCount,
        loras,
        loraTrigger,
        labelPrefix: `${labelPrefix}-final-pass`,
        abortSignal,
        shouldCancel,
      })
    : await createImageToVideo({
        prompt: String(prompt || "").trim(),
        imagePath,
        outputDir,
        modelProfileId: String(modelProfileId || "").trim(),
        aspectRatio: String(aspectRatio || "16:9").trim(),
        keepInputResolution,
        durationSeconds,
        fps,
        frameCount: fullFrameCount,
        audioMode: String(audioMode || "none").trim(),
        generationProfileId: "standard",
        loras,
        loraTrigger,
        fp8ModelSource,
        fp8Sigmas: fp8FinalPassSigmas,
        fp8DistilledLora: fp8SharedDistilledLora,
        fp8DistilledLoraStrength: fp8SharedDistilledLoraStrength,
        seed: fp8SharedSeed,
        labelPrefix: `${labelPrefix}-final-pass`,
        abortSignal,
        shouldCancel,
      });

  if (typeof onProgress === "function") {
    await onProgress("postprocess");
  }
  const enhancedOutputFile = path.join(outputDir, `${labelPrefix}-final.mp4`);
  const enhancementProfile = chooseFp8VideoEnhancementProfile(
    await getVideoDimensions(finalPassResult.outputFile)
  );
  let enhancementResult;
  if (!enhancementProfile.useEnhancement) {
    await fs.copyFile(finalPassResult.outputFile, enhancedOutputFile);
    enhancementResult = {
      execution: "skipped",
      targetWidth: enhancementProfile.targetWidth,
      targetHeight: enhancementProfile.targetHeight,
      quality: enhancementProfile.quality,
    };
  } else {
    try {
      enhancementResult = await enhanceI2VVideoWithComfyRemotely(
        jobId || labelPrefix,
        finalPassResult.outputFile,
        enhancedOutputFile,
        {
          fps,
          sourceWidth: enhancementProfile.sourceWidth,
          sourceHeight: enhancementProfile.sourceHeight,
          targetWidth: enhancementProfile.targetWidth,
          targetHeight: enhancementProfile.targetHeight,
          quality: enhancementProfile.quality,
        }
      );
    } catch (error) {
      await enhanceI2VVideoRemotely(
        jobId || labelPrefix,
        finalPassResult.outputFile,
        enhancedOutputFile,
        enhancementProfile.effectiveScaleMultiplier || 1.25
      );
      enhancementResult = {
        execution: "ffmpeg-fallback",
        targetWidth: enhancementProfile.targetWidth,
        targetHeight: enhancementProfile.targetHeight,
        quality: enhancementProfile.quality,
        fallbackReason: String(
          error?.message || error || "Comfy video postprocess failed."
        ).trim(),
      };
    }
  }

  return {
    ...finalPassResult,
    outputFile: enhancedOutputFile,
    outputRelativePath: path.relative(outputDir, enhancedOutputFile).split(path.sep).join("/"),
    response: {
      ...(finalPassResult.response || {}),
      workflowVariant: "ltx_fp8_enhanced_i2v_3stage",
      stageOutputs: {
        firstPass: path.relative(outputDir, firstPassResult.outputFile).split(path.sep).join("/"),
        finalPass: path.relative(outputDir, finalPassResult.outputFile).split(path.sep).join("/"),
        enhancedFinal: path.relative(outputDir, enhancedOutputFile).split(path.sep).join("/"),
      },
      enhancementProfile: {
        ...enhancementProfile,
        execution: enhancementResult.execution,
        remote: enhancementResult.remote || null,
      },
    },
  };
}

function estimateI23DRuntimeSeconds({ shapeResolution = 3072, meshDetail = 256 } = {}) {
  const resolutionFactor = resolveI23DShapeResolution(shapeResolution) / 3072;
  const meshFactor = resolveI23DMeshDetail(meshDetail) / 256;
  return Math.max(3 * 60, Math.round(6 * 60 * resolutionFactor * (0.85 + meshFactor * 0.15)));
}

function getJobRuntimeSeconds(job) {
  const startedAt = new Date(job?.startedAt || job?.createdAt || "").getTime();
  const completedAt = new Date(job?.completedAt || job?.updatedAt || "").getTime();
  if (!Number.isFinite(startedAt) || !Number.isFinite(completedAt) || completedAt <= startedAt) {
    return 0;
  }
  return Math.max(1, Math.round((completedAt - startedAt) / 1000));
}

function median(values) {
  const sorted = values
    .map((value) => Number(value) || 0)
    .filter((value) => Number.isFinite(value) && value > 0)
    .sort((left, right) => left - right);
  if (sorted.length === 0) {
    return 0;
  }
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[middle];
  }
  return Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

function clampI2VEstimateSeconds(value) {
  return Math.max(60, Math.min(60 * 60, Math.round(Number(value) || 0)));
}

function getI2VStageLabel(stageKey, audioMode = "none") {
  if (stageKey === "prepare_input") {
    return "Preparing input";
  }
  if (stageKey === "backend_generation") {
    return String(audioMode || "").trim() === "native_audio"
      ? "Running diffusion and native AV generation"
      : "Running diffusion";
  }
  if (stageKey === "download_result") {
    return "Downloading result";
  }
  if (stageKey === "finalize_output") {
    return "Finalizing output";
  }
  return "Running";
}

function buildI2VStageTimeline(totalEstimateSeconds, audioMode = "none") {
  const totalSeconds = clampI2VEstimateSeconds(totalEstimateSeconds);
  const normalizedAudioMode = resolveI2VAudioMode(audioMode);
  const prepareSeconds = Math.max(8, Math.round(totalSeconds * 0.03));
  const downloadSeconds = Math.max(12, Math.round(totalSeconds * 0.08));
  const finalizeSeconds = Math.max(
    normalizedAudioMode === "native_audio" ? 12 : 6,
    Math.round(totalSeconds * (normalizedAudioMode === "native_audio" ? 0.06 : 0.04))
  );
  const backendSeconds = Math.max(20, totalSeconds - prepareSeconds - downloadSeconds - finalizeSeconds);
  const resolvedTotalSeconds =
    prepareSeconds + backendSeconds + downloadSeconds + finalizeSeconds;

  return {
    totalSeconds: resolvedTotalSeconds,
    stages: [
      { key: "prepare_input", label: getI2VStageLabel("prepare_input", normalizedAudioMode), seconds: prepareSeconds },
      { key: "backend_generation", label: getI2VStageLabel("backend_generation", normalizedAudioMode), seconds: backendSeconds },
      { key: "download_result", label: getI2VStageLabel("download_result", normalizedAudioMode), seconds: downloadSeconds },
      { key: "finalize_output", label: getI2VStageLabel("finalize_output", normalizedAudioMode), seconds: finalizeSeconds },
    ],
  };
}

function buildI2VEtaSnapshot({
  totalEstimateSeconds,
  audioMode = "none",
  stageKey = "queued",
  stageStartedAt = null,
  basis = "heuristic",
  samples = 0,
}) {
  const timeline = buildI2VStageTimeline(totalEstimateSeconds, audioMode);
  if (stageKey === "queued") {
    return {
      totalSeconds: timeline.totalSeconds,
      remainingSeconds: timeline.totalSeconds,
      stageKey: "queued",
      stageLabel: "Queued",
      stageStartedAt: null,
      stageEstimateSeconds: null,
      basis,
      samples,
    };
  }

  const stageIndex = timeline.stages.findIndex((stage) => stage.key === stageKey);
  const safeStageIndex = stageIndex >= 0 ? stageIndex : 0;
  const stage = timeline.stages[safeStageIndex];
  const stageStartMs = new Date(stageStartedAt || "").getTime();
  const stageElapsedSeconds = Number.isFinite(stageStartMs)
    ? Math.max(0, Math.floor((Date.now() - stageStartMs) / 1000))
    : 0;
  const currentStageRemainingSeconds = Math.max(0, stage.seconds - stageElapsedSeconds);
  const futureStageRemainingSeconds = timeline.stages
    .slice(safeStageIndex + 1)
    .reduce((sum, item) => sum + item.seconds, 0);

  return {
    totalSeconds: timeline.totalSeconds,
    remainingSeconds: currentStageRemainingSeconds + futureStageRemainingSeconds,
    stageKey: stage.key,
    stageLabel: stage.label,
    stageStartedAt: stageStartedAt || null,
    stageEstimateSeconds: stage.seconds,
    basis,
    samples,
  };
}

async function estimateHistoricalI2VRuntime({
  modelProfileId = "",
  generationProfileId = "standard",
  durationPreset = "short",
  aspectRatio = "",
  audioMode = "none",
}) {
  const jobs = await listJobs();
  const completedI2VJobs = jobs.filter(
    (job) =>
      job?.type === "i2v" &&
      job?.status === "completed" &&
      getJobRuntimeSeconds(job) > 0
  );

  if (completedI2VJobs.length === 0) {
    return null;
  }

  const exact = completedI2VJobs.filter(
    (job) =>
      String(job.metadata?.modelProfileId || "").trim() === String(modelProfileId || "").trim() &&
      String(job.metadata?.generationProfileId || "standard").trim() ===
        String(generationProfileId || "standard").trim() &&
      String(job.metadata?.durationPreset || "").trim() === String(durationPreset || "").trim() &&
      String(job.metadata?.aspectRatio || "").trim() === String(aspectRatio || "").trim() &&
      resolveI2VAudioMode(job.metadata?.audioMode) === resolveI2VAudioMode(audioMode)
  );

  const near = completedI2VJobs.filter(
    (job) =>
      String(job.metadata?.modelProfileId || "").trim() === String(modelProfileId || "").trim() &&
      String(job.metadata?.generationProfileId || "standard").trim() ===
        String(generationProfileId || "standard").trim() &&
      String(job.metadata?.durationPreset || "").trim() === String(durationPreset || "").trim() &&
      resolveI2VAudioMode(job.metadata?.audioMode) === resolveI2VAudioMode(audioMode)
  );

  const broader = completedI2VJobs.filter(
    (job) =>
      String(job.metadata?.generationProfileId || "standard").trim() ===
        String(generationProfileId || "standard").trim() &&
      String(job.metadata?.durationPreset || "").trim() === String(durationPreset || "").trim() &&
      resolveI2VAudioMode(job.metadata?.audioMode) === resolveI2VAudioMode(audioMode)
  );

  const fallback = completedI2VJobs;
  const candidates =
    exact.length >= 2 ? exact :
    near.length >= 2 ? near :
    broader.length >= 2 ? broader :
    exact.length > 0 ? exact :
    near.length > 0 ? near :
    broader.length > 0 ? broader :
    fallback;

  const durations = candidates.map(getJobRuntimeSeconds).filter(Boolean);
  if (durations.length === 0) {
    return null;
  }

  const basis =
    candidates === exact
      ? "historical-exact"
      : candidates === near
        ? "historical-near"
        : candidates === broader
          ? "historical-broad"
          : "historical-fallback";

  return {
    seconds: clampI2VEstimateSeconds(median(durations)),
    basis,
    samples: durations.length,
  };
}

function buildRepeatedPromptList(prompt, count) {
  const normalizedPrompt = normalizeInlineText(prompt);
  const safeCount = Math.max(1, Math.floor(Number(count) || 1));
  if (!normalizedPrompt) {
    throw new AppError("Prompt is required.", 400);
  }
  return Array.from({ length: safeCount }, () => normalizedPrompt);
}

async function updateI2VJobStage(jobId, stageKey, options = {}) {
  const job = await getJob(jobId);
  if (job.type !== "i2v" && job.type !== "i2v-scenary") {
    return job;
  }
  const stageStartedAt = options.stageStartedAt || new Date().toISOString();
  const totalEstimateSeconds =
    Number(options.totalEstimateSeconds) ||
    Number(job.metadata?.estimatedRuntimeSeconds) ||
    0;
  const audioMode = resolveI2VAudioMode(options.audioMode || job.metadata?.audioMode);
  const basis = String(options.basis || job.metadata?.estimatedRuntimeBasis || "heuristic").trim();
  const samples = Number(options.samples ?? job.metadata?.estimatedRuntimeSamples ?? 0) || 0;
  const eta = buildI2VEtaSnapshot({
    totalEstimateSeconds,
    audioMode,
    stageKey,
    stageStartedAt,
    basis,
    samples,
  });
  const nextMessage = String(options.message || eta.stageLabel || "Running").trim();

  return updateJob(jobId, {
    eta,
    progress: {
      current: Number(options.current ?? job.progress?.current ?? 0),
      total: Number(options.total ?? job.progress?.total ?? 1),
      message: nextMessage,
    },
  });
}

function makeUniqueArchiveName(fileName, usedNames) {
  if (!usedNames.has(fileName)) {
    usedNames.add(fileName);
    return fileName;
  }

  const parsed = path.parse(fileName);
  let counter = 2;
  let candidate = `${parsed.name}_${counter}${parsed.ext}`;
  while (usedNames.has(candidate)) {
    counter += 1;
    candidate = `${parsed.name}_${counter}${parsed.ext}`;
  }
  usedNames.add(candidate);
  return candidate;
}

async function collectResultImageFiles(directoryPath, out = []) {
  let entries = [];
  try {
    entries = await fs.readdir(directoryPath, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") {
      return out;
    }
    throw error;
  }

  for (const entry of entries) {
    const entryPath = path.join(directoryPath, entry.name);
    if (entry.isDirectory()) {
      await collectResultImageFiles(entryPath, out);
      continue;
    }
    if (!entry.isFile()) {
      continue;
    }
    if (RESULT_IMAGE_FILE_REGEX.test(entry.name)) {
      out.push(entryPath);
    }
  }

  return out;
}

async function finalizeJobArchive(job, options = {}) {
  const existingArchivePath = job.result?.archivePath;
  let zipPath = existingArchivePath || archivePathForJob(job);

  if (!existingArchivePath) {
    const parsedPath = path.parse(zipPath);
    let version = 1;
    while (true) {
      try {
        await fs.access(zipPath);
        version += 1;
        const suffix = version === 2 ? " V2" : ` V${version}`;
        zipPath = path.join(parsedPath.dir, `${parsedPath.name}${suffix}${parsedPath.ext}`);
      } catch (error) {
        if (error.code === "ENOENT") {
          break;
        }
        throw error;
      }
    }
  }

  const onlyResultImagesFlat = Boolean(options.onlyResultImagesFlat);
  const items = [];
  const sourceDir = uploadDirForJob(job.id);
  const sourceCanvasSessionId = String(job?.metadata?.sourceCanvasSessionId || "").trim();
  const canvasSessionDir = sourceCanvasSessionId ? path.join(paths.canvasSessionsDir, sourceCanvasSessionId) : "";
  const manifestPath = onlyResultImagesFlat ? "" : await createArchiveManifestFile(job);

  try {
    if (onlyResultImagesFlat) {
      const imageFiles = await collectResultImageFiles(job.outputDir);
      if (imageFiles.length === 0) {
        throw new AppError("No generated result images found to archive.", 500);
      }

      imageFiles.sort((a, b) => path.basename(a).localeCompare(path.basename(b)));
      const usedNames = new Set();
      items.push(
        ...imageFiles.map((filePath) => ({
          type: "file",
          source: filePath,
          name: makeUniqueArchiveName(path.basename(filePath), usedNames),
        }))
      );
    } else {
      if (await pathExists(sourceDir)) {
        items.push({ type: "directory", source: sourceDir, name: "source" });
      }
      if (canvasSessionDir && (await pathExists(canvasSessionDir))) {
        items.push({ type: "directory", source: canvasSessionDir, name: "canvas-session" });
      }
      const rootDirName = options.rootDirName || "results";
      items.push({ type: "directory", source: job.outputDir, name: rootDirName });
      items.push({ type: "file", source: manifestPath, name: "manifest.json" });
    }

    await createZipArchive(zipPath, items);
    return zipPath;
  } finally {
    if (manifestPath) {
      await fs.rm(manifestPath, { force: true });
    }
  }
}

async function syncJobArtifactsToStorage(job, result) {
  if (!job?.id || !job?.outputDir || !result || typeof result !== "object") {
    return result;
  }

  await registerReadyJobArtifacts(job, result).catch((error) => {
    console.warn(`[job-artifacts] failed to register ready artifacts for job ${job.id}`, error);
  });

  await mirrorCompletedJobArtifactsToCase(job, result).catch((error) => {
    console.warn(`[case] failed to mirror completed artifacts for job ${job.id}`, error);
  });

  if (!result.archivePath) {
    return result;
  }

  const archiveObjectKey = await mirrorJobArchive(job.id, result.archivePath);
  if (!archiveObjectKey) {
    return result;
  }

  await fs.rm(result.archivePath, { force: true });

  return {
    ...result,
    archiveObjectKey,
  };
}

async function collectExistingSoloResult(job) {
  const prompt = String(job.metadata?.prompt || "");
  const customTag = String(job.metadata?.customTag || "");
  const loraTrigger = String(job.metadata?.loraTrigger || "");
  const aspectRatio = String(job.metadata?.aspectRatio || "auto");

  let outputFile = job.result?.outputFile || null;
  if (!outputFile) {
    const imageFiles = await collectResultImageFiles(job.outputDir);
    imageFiles.sort((a, b) => path.basename(a).localeCompare(path.basename(b)));
    outputFile = imageFiles[0] || null;
  }

  if (!outputFile) {
    return null;
  }

  const responsePath = responseFileNameFromImage(outputFile);
  const { imageUrl, responseFile } = await readImageUrlFromResponseFile(responsePath);
  return {
    prompt,
    finalPrompt: combinePrompt(String(job.metadata?.stylePrompt || ""), loraTrigger, customTag, prompt),
    aspectRatio,
    imageUrl,
    outputFile,
    responseFile,
  };
}

async function refreshJobArtifacts(job, result) {
  if (!result || typeof result !== "object") {
    return result;
  }

  if (job.type === "generate-batch") {
    const manifestPath = path.join(job.outputDir, "manifest.generate.json");
    const nextResult = {
      ...result,
      manifestPath,
    };
    await fs.writeFile(
      manifestPath,
      JSON.stringify(
        {
          aspectRatio: nextResult.aspectRatio,
          items: Array.isArray(nextResult.items) ? nextResult.items : [],
          skipped: Array.isArray(nextResult.skipped) ? nextResult.skipped : [],
        },
        null,
        2
      ),
      "utf8"
    );
    const archivePath = await finalizeJobArchive({ ...job, result: nextResult }, { onlyResultImagesFlat: true });
    return syncJobArtifactsToStorage(job, {
      ...nextResult,
      archivePath,
    });
  }

  if (job.type === "expand") {
    const manifestPath = path.join(job.outputDir, "manifest.expand.json");
    const nextResult = {
      ...result,
      manifestPath,
    };
    await fs.writeFile(
      manifestPath,
      JSON.stringify(
        {
          cleanup: nextResult.cleanup || null,
          variants: Array.isArray(nextResult.variants) ? nextResult.variants : [],
          skipped: Array.isArray(nextResult.skipped) ? nextResult.skipped : [],
        },
        null,
        2
      ),
      "utf8"
    );
    const archivePath = await finalizeJobArchive({ ...job, result: nextResult }, { onlyResultImagesFlat: true });
    return syncJobArtifactsToStorage(job, {
      ...nextResult,
      archivePath,
    });
  }

  if (job.type === "generate-solo") {
    const archivePath = await finalizeJobArchive({ ...job, result }, { onlyResultImagesFlat: true });
    return syncJobArtifactsToStorage(job, {
      ...result,
      archivePath,
    });
  }

  if (job.type === "i2v") {
    const archivePath = await finalizeJobArchive({ ...job, result });
    return syncJobArtifactsToStorage(job, {
      ...result,
      archivePath,
    });
  }

  if (job.type === "i2v-scenary") {
    const archivePath = await finalizeJobArchive({ ...job, result });
    return syncJobArtifactsToStorage(job, {
      ...result,
      archivePath,
    });
  }

  if (job.type === "i23d" || job.type === "t23d") {
    const archivePath = result.archivePath || (await finalizeJobArchive({ ...job, result }));
    return syncJobArtifactsToStorage(job, {
      ...result,
      archivePath,
    });
  }

  return result;
}

async function rebuildResultFromDisk(job) {
  if (job.type === "generate-solo") {
    return collectExistingSoloResult(job);
  }

  if (job.type === "generate-batch") {
    const promptListId = String(job.metadata?.promptListId || "").trim();
    if (!promptListId) {
      return job.result || null;
    }
    const promptList = await getPromptList(promptListId);
    const items = await collectExistingBatchItems({
      outputDir: job.outputDir,
      prompts: promptList.prompts,
      stylePrompt: String(job.metadata?.stylePrompt || ""),
      loraTrigger: String(job.metadata?.loraTrigger || ""),
      customTag: String(job.metadata?.customTag || ""),
      aspectRatio: String(job.metadata?.aspectRatio || "auto"),
    });
    return {
      aspectRatio: String(job.metadata?.aspectRatio || "auto"),
      items,
      skipped: Array.isArray(job.result?.skipped) ? job.result.skipped : [],
    };
  }

  if (job.type === "expand") {
    const promptListId = String(job.metadata?.promptListId || "").trim();
    if (!promptListId) {
      return job.result || null;
    }
    const promptList = await getPromptList(promptListId);
    const { cleanupResult, existingVariants } = await collectExistingExpandState({
      outputDir: job.outputDir,
      prompts: promptList.prompts,
      stylePrompt: String(job.metadata?.stylePrompt || ""),
      systemPrompt: String(job.metadata?.systemPrompt || "").trim(),
      loraTrigger: String(job.metadata?.loraTrigger || ""),
      customTag: String(job.metadata?.customTag || ""),
    });
    return {
      cleanup: cleanupResult,
      variants: existingVariants,
      skipped: Array.isArray(job.result?.skipped) ? job.result.skipped : [],
    };
  }

  return job.result || null;
}

async function ensureArchiveForJob(jobId) {
  let job = await getJob(jobId);
  if (job.status === "running" || job.status === "queued" || job.status === "queued_for_review") {
    throw new AppError("Archive is available only after the job stops running.", 409);
  }

  if (job.result?.archivePath) {
    const archiveObjectKey =
      String(job.result?.archiveObjectKey || "").trim() ||
      null;
    const archiveExistsInS3 = archiveObjectKey ? await objectExistsInS3(archiveObjectKey) : false;

    if (archiveExistsInS3) {
      const restored = await ensureLocalJobArchiveFile(job.id, job.result.archivePath);
      if (restored) {
        return job.result.archivePath;
      }
    } else {
      try {
        await fs.access(job.result.archivePath);
        const archiveObjectKey = await mirrorJobArchive(job.id, job.result.archivePath);
        if (archiveObjectKey) {
          await fs.rm(job.result.archivePath, { force: true });
          job = await updateJob(jobId, {
            result: {
              ...job.result,
              archiveObjectKey,
            },
          });
          const restored = await ensureLocalJobArchiveFile(job.id, job.result.archivePath);
          if (restored) {
            return job.result.archivePath;
          }
        }
      } catch (error) {
        if (error?.code !== "ENOENT") {
          throw error;
        }
      }
    }
  }

  const rebuiltResult = await rebuildResultFromDisk(job);
  if (!rebuiltResult) {
    throw new AppError("Archive is not available for this job.", 404);
  }

  const refreshedResult = await refreshJobArtifacts(job, rebuiltResult);
  await updateJob(jobId, { result: refreshedResult });
  if (refreshedResult?.archivePath) {
    const restored = await ensureLocalJobArchiveFile(job.id, refreshedResult.archivePath);
    if (restored) {
      return refreshedResult.archivePath;
    }
  }
  return refreshedResult.archivePath;
}

async function claimJobRetention(jobId, options = {}) {
  const job = await getJob(jobId);
  if (job.type !== "expand") {
    return job;
  }

  const retentionDurationMs = await getReviewRetentionDurationMs();
  if (retentionDurationMs <= 0) {
    const retainedId = await getRetainedQueueJobId();
    if (retainedId === jobId) {
      await setRetainedQueueJobId(null);
    }
    if (job.status === "retained" || job.retentionExpiresAt) {
      return updateJob(jobId, {
        status: "completed",
        retentionExpiresAt: null,
        progress: {
          current: job.progress?.current || 0,
          total: job.progress?.total || 0,
          message: options.message || job.progress?.message || "Optimization finished",
        },
      });
    }
    return job;
  }

  const expiresAt = new Date(Date.now() + retentionDurationMs).toISOString();
  await setRetainedQueueJobId(jobId);
  const updatedJob = await updateJob(jobId, {
    status: "retained",
    retentionExpiresAt: expiresAt,
    progress: {
      current: job.progress?.current || 0,
      total: job.progress?.total || 0,
      message: options.message || "Review window active",
    },
    error: null,
  });
  void refreshQueuedJobProgress();
  return updatedJob;
}

async function releaseJobRetention(jobId, options = {}) {
  const job = await getJob(jobId);
  if (job.type !== "expand") {
    throw new AppError("Review window release is supported only for expansion jobs.", 400);
  }
  if (job.status !== "retained" && !options.force) {
    throw new AppError("This job does not currently hold the review window.", 409);
  }

  const cleanupRuntime = activeCleanupReviews.get(buildCleanupReviewKey(jobId));
  if (cleanupRuntime?.status === "running" && !options.force) {
    throw new AppError("Cannot release the review window while cleanup generation is running.", 409);
  }

  const retryRuntimeEntries = [...activeRetryPreviews.entries()].filter(([key]) =>
    key.startsWith(`${jobId}:`)
  );
  const hasRunningRetry = retryRuntimeEntries.some(([, runtime]) => runtime?.status === "running");
  if (hasRunningRetry && !options.force) {
    throw new AppError("Cannot release the review window while retry generation is running.", 409);
  }

  await clearRunningRetryPreviewRuntimes(jobId, { abortRunning: Boolean(options.force) });
  clearCleanupReviewRuntime(jobId);

  let workingJob = job;
  if (Array.isArray(workingJob.result?.variants)) {
    for (const variant of workingJob.result.variants) {
      if (!variant?.outputFile) {
        continue;
      }
      workingJob = await removePendingRetryCandidates(workingJob, variant);
    }
  }

  const retainedId = await getRetainedQueueJobId();
  if (retainedId === jobId) {
    await setRetainedQueueJobId(null);
  }
  await removeRunningQueueJobId(jobId);
  const updatedJob = await updateJob(jobId, {
    status: "completed",
    retentionExpiresAt: null,
    progress: {
      current: workingJob.progress?.current || 0,
      total: workingJob.progress?.total || 0,
      message: options.message || "Review window closed",
    },
    error: null,
  });
  void refreshQueuedJobProgress();
  void requestQueueProcessing();
  return updatedJob;
}

async function expireRetainedJobs() {
  const jobs = await listJobs();
  const retainedJobs = jobs
    .filter((job) => job.type === "expand" && job.status === "retained")
    .sort((left, right) => new Date(left.createdAt) - new Date(right.createdAt));

  if (!retainedJobs.length) {
    await setRetainedQueueJobId(null);
    return;
  }

  const now = Date.now();
  const validRetainedJobs = [];

  for (const job of retainedJobs) {
    const expiresAt = new Date(job.retentionExpiresAt || 0).getTime();
    if (!Number.isFinite(expiresAt) || expiresAt <= now) {
      await releaseJobRetention(job.id, {
        force: true,
        message: "Review window expired",
      });
      continue;
    }
    validRetainedJobs.push(job);
  }

  if (!validRetainedJobs.length) {
    await setRetainedQueueJobId(null);
    return;
  }

  const [activeJob, ...staleJobs] = validRetainedJobs;
  await setRetainedQueueJobId(activeJob.id);

  for (const staleJob of staleJobs) {
    await releaseJobRetention(staleJob.id, {
      force: true,
      message: "Review window closed during worker recovery",
    });
  }
}

async function recoverInterruptedJobs() {
  const jobs = await listJobs();
  const recoveryCandidates = jobs.filter((job) =>
    (job.status === "running" || job.status === "queued")
  );

  for (const job of recoveryCandidates) {
    const progress = {
      current: job.progress?.current || 0,
      total: job.progress?.total || 0,
      message: "Interrupted by application restart",
    };
    const error = {
      message: "Job interrupted by application restart.",
      details: "The worker restarted while the job was active. Resume to continue from existing output.",
    };

    await updateJob(job.id, {
      status: "failed",
      progress,
      error,
    });
  }
}

async function interruptActiveJobs(reason = "Job interrupted by application shutdown.") {
  const runtimes = [...activeJobs.entries()];
  if (!runtimes.length) {
    return;
  }

  for (const [jobId, runtime] of runtimes) {
    runtime.stopReason = String(reason || "Job interrupted by application shutdown.");
    try {
      runtime.abortController.abort();
    } catch {
      // ignore repeated abort requests
    }

    try {
      const currentJob = await getJob(jobId);
      if (currentJob.status === "running" || currentJob.status === "queued") {
        await updateJob(jobId, {
          status: "failed",
          progress: {
            current: currentJob.progress?.current || 0,
            total: currentJob.progress?.total || 0,
            message: "Interrupted by application shutdown",
          },
          error: {
            message: "Job interrupted by application shutdown.",
            details: runtime.stopReason,
          },
        });
      }
    } catch {
      // ignore shutdown race conditions while best-effort persisting state
    }
  }

  await Promise.allSettled(
    runtimes.map(([, runtime]) => runtime.promise).filter(Boolean)
  );
}

async function refreshQueuedJobProgress() {
  const queuedIds = await getQueuedJobIds();
  const runningSlots = await getRunningQueueSlots();
  const hasRunningJob = getRunningQueueJobIdsFromSlots(runningSlots).length > 0;
  const retainedId = await getRetainedQueueJobId();
  await Promise.allSettled(
    queuedIds.map(async (jobId, index) => {
      const job = await getJob(jobId);
      if (!isQueuedLikeStatus(job.status)) {
        return;
      }
      const isReviewQueue = job.status === "queued_for_review";
      const firstWaitingForRetention = index === 0 && retainedId;
      const queueMessage = isReviewQueue
        ? firstWaitingForRetention
          ? "Queued for review session (position 1, waiting for active review window)"
          : index === 0 && !hasRunningJob
            ? "Queued for review session"
            : `Queued for review session (position ${index + 1})`
        : index === 0 && !hasRunningJob && !retainedId
          ? "Waiting to start"
          : firstWaitingForRetention
            ? "Queued (position 1, waiting for active review window)"
            : `Queued (position ${index + 1})`;
      await updateJob(jobId, {
        queuePosition: index + 1,
        progress: {
          current: job.progress?.current || 0,
          total: job.progress?.total || 0,
          message: queueMessage,
        },
      });
    })
  );
}

async function rehydrateQueuedExpandJobs() {
  await expireRetainedJobs();
  const queuedIds = await getQueuedJobIds();
  const runningIds = getRunningQueueJobIdsFromSlots(await getRunningQueueSlots());
  const jobs = await listJobs();
  const queuedJobs = jobs
    .filter(
      (job) =>
        (
          job.type === "expand" ||
          job.type === "i2v" ||
          job.type === "i2v-scenary" ||
          job.type === "i23d" ||
          job.type === "t23d" ||
          job.type === "generate-solo" ||
          job.type === "generate-batch"
        ) &&
        (job.status === "queued" || job.status === "queued_for_review")
    )
    .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));

  for (const job of queuedJobs) {
    if (activeJobs.has(job.id) || queuedIds.includes(job.id) || runningIds.includes(job.id)) {
      continue;
    }
    try {
      if (job.status === "queued_for_review") {
        await startReviewSessionRequest(job.id);
      } else if (job.type === "i2v") {
        await startI2VJobExecution(job.id);
      } else if (job.type === "i2v-scenary") {
        await startI2VScenaryJobExecution(job.id);
      } else if (job.type === "i23d") {
        await startI23DJobExecution(job.id);
      } else if (job.type === "t23d") {
        await startT23DJobExecution(job.id);
      } else if (job.type === "generate-solo") {
        await startSoloGenerateJobExecution(job.id);
      } else if (job.type === "generate-batch") {
        await startBatchGenerateJobExecution(job.id);
      } else {
        await startExpandJobExecution(job.id);
      }
    } catch (error) {
      console.error("[job-queue] rehydrate error", job.id, error);
    }
  }
}

async function findPersistedQueueBlocker(excludedJobId = "", options = {}) {
  const requestedWorkload = normalizeQueueWorkload(options.requestedWorkload);
  const policy = options.policy || { parallelImageVideoEnabled: false };
  const jobs = await listJobs();
  return (
    jobs
      .filter(
        (job) =>
          job.id !== excludedJobId &&
          isBlockingQueueStatus(job.status) &&
          (
            !policy.parallelImageVideoEnabled ||
            job.status === "retained" ||
            getQueueWorkloadForJob(job) === requestedWorkload
          )
      )
      .sort((left, right) => new Date(left.updatedAt || left.createdAt) - new Date(right.updatedAt || right.createdAt))[0] ||
    null
  );
}

async function scheduleNextQueuedJob() {
  await expireRetainedJobs();
  const runningSlots = await getRunningQueueSlots();
  const queuePolicy = await getQueueParallelPolicy();
  const retainedId = await getRetainedQueueJobId();
  if (retainedId) {
    await refreshQueuedJobProgress();
    return;
  }

  const nextJobId = await shiftNextQueuedJobId();
  await refreshQueuedJobProgress();
  if (!nextJobId) {
    return;
  }

  const runtime = activeJobs.get(nextJobId);
  if (!runtime) {
    return scheduleNextQueuedJob();
  }

  const canStart = await canStartQueueWorkload(runtime.queueWorkload, runningSlots, queuePolicy);
  if (!canStart) {
    await prependQueuedJobId(nextJobId);
    await refreshQueuedJobProgress();
    return;
  }

  const persistedBlocker = await findPersistedQueueBlocker(nextJobId, {
    requestedWorkload: runtime.queueWorkload,
    policy: queuePolicy,
  });
  if (persistedBlocker) {
    await prependQueuedJobId(nextJobId);
    await refreshQueuedJobProgress();
    return;
  }

  await setRunningQueueJobForWorkload(nextJobId, runtime.queueWorkload);

  const promise = (async () => {
    try {
      if (runtime.kind === "review-session") {
        await updateJob(nextJobId, {
          status: "queued_for_review",
          queuePosition: null,
          progress: {
            current: runtime.initialProgress?.current || 0,
            total: runtime.initialProgress?.total || 0,
            message: "Opening review session",
          },
          error: null,
        });
      } else {
        await updateJob(nextJobId, {
          status: "running",
          queuePosition: null,
          progress: {
            current: 0,
            total: 0,
            message: "Starting workflow",
          },
          error: null,
        });
      }
      await runtime.executor({
        abortSignal: runtime.abortController.signal,
        isCancellationRequested: () => runtime.cancelRequested,
      });
    } catch (error) {
      if (runtime.cancelRequested) {
        if (runtime.stopReason === CLEANUP_REGENERATION_STOP_REASON) {
          return;
        }
        const currentJob = await getJobIfExists(nextJobId);
        if (!currentJob) {
          return;
        }
        if (currentJob.status !== "completed" && currentJob.status !== "canceled") {
          await updateJobIfExists(nextJobId, {
            status: "canceled",
            error: null,
            progress: {
              current: currentJob.progress?.current || 0,
              total: currentJob.progress?.total || 0,
              message: "Canceled by user",
            },
          });
        }
        return;
      }

      if (runtime.stopReason || isAbortError(error)) {
        const currentJob = await getJobIfExists(nextJobId);
        if (!currentJob) {
          return;
        }
        if (currentJob.status !== "completed") {
          await updateJobIfExists(nextJobId, {
            status: "failed",
            progress: {
              current: currentJob.progress?.current || 0,
              total: currentJob.progress?.total || 0,
              message: runtime.stopReason
                ? "Interrupted by application shutdown"
                : "Interrupted unexpectedly",
            },
            error: {
              message: runtime.stopReason
                ? "Job interrupted by application shutdown."
                : "Job interrupted unexpectedly.",
              details:
                runtime.stopReason ||
                error?.message ||
                "The image generation request aborted before completion.",
            },
          });
        }
        return;
      }

      const updated = await updateJobIfExists(nextJobId, {
        status: "failed",
        error: {
          message: error.message,
          details: error.details || null,
        },
      });
      if (!updated && !isJobNotFoundError(error)) {
        console.warn(`[job-queue] dropped error update for missing job ${nextJobId}`);
      }
    } finally {
      activeJobs.delete(nextJobId);
      await removeRunningQueueJobId(nextJobId);
      void requestQueueProcessing();
    }
  })();

  runtime.promise = promise;
}

function requestQueueProcessing() {
  schedulerPromise = schedulerPromise
    .then(async () => {
      const isLeader = await tryAcquireQueueLeadership();
      if (!isLeader) {
        return;
      }
      await scheduleNextQueuedJob();
    })
    .catch((error) => {
      console.error("[job-queue] scheduler error", error);
    });
  return schedulerPromise;
}

async function triggerQueueRecovery() {
  const isLeader = await tryAcquireQueueLeadership();
  if (!isLeader) {
    return;
  }
  await expireRetainedJobs();
  await rehydrateQueuedExpandJobs();
  await requestQueueProcessing();
}

function startJobQueueWorker(intervalMs = 1000) {
  void tryAcquireQueueLeadership()
    .then(async (isLeader) => {
      if (!isLeader) {
        return;
      }
      await rehydrateQueuedExpandJobs();
    })
    .catch((error) => {
      console.error("[job-queue] initial rehydrate error", error);
    })
    .finally(() => {
      void requestQueueProcessing();
    });
  const timer = setInterval(() => {
    void requestQueueProcessing();
    void tryAcquireQueueLeadership()
      .then(async (isLeader) => {
        if (!isLeader) {
          return;
        }
        const [runningSlots, retainedId, queuedIds] = await Promise.all([
          getRunningQueueSlots(),
          getRetainedQueueJobId(),
          getQueuedJobIds(),
        ]);
        const runningIds = getRunningQueueJobIdsFromSlots(runningSlots);
        if (runningIds.length === 0 && !retainedId && queuedIds.length === 0) {
          void rehydrateQueuedExpandJobs().catch((error) => {
            console.error("[job-queue] worker recovery error", error);
          });
        } else {
          void expireRetainedJobs().catch((error) => {
            console.error("[job-queue] retention expiry error", error);
          });
        }
      })
      .catch((error) => {
        console.error("[job-queue] leadership check error", error);
      });
  }, intervalMs);
  timer.unref?.();
  return timer;
}

function runJob(jobId, executor, options = {}) {
  if (activeJobs.has(jobId)) {
    return;
  }

  const runtime = {
    cancelRequested: false,
    stopReason: null,
    abortController: new AbortController(),
    executor,
    promise: null,
    kind: String(options.kind || "job"),
    initialProgress: options.initialProgress || null,
    queueWorkload: normalizeQueueWorkload(options.workload || "image"),
  };

  activeJobs.set(jobId, runtime);
  void enqueueJobId(jobId).then(() => refreshQueuedJobProgress()).catch(() => null);
  void requestQueueProcessing();
}

async function startI2VJobExecution(jobId) {
  if (activeJobs.has(jobId)) {
    return getJob(jobId);
  }

  const job = await getJob(jobId);
  if (job.type !== "i2v") {
    throw new AppError("Queued execution is supported only for I2V jobs.", 400);
  }

  const sourceImageName = String(job.metadata?.sourceImageName || "").trim();
  const sourceImagePath = sourceImageName
    ? path.join(uploadDirForJob(job.id), sourceImageName)
    : null;
  if (!sourceImagePath) {
    throw new AppError("Source image reference is missing in job metadata.", 400);
  }

  runJob(job.id, async ({ abortSignal, isCancellationRequested }) => {
    const jobLoras = getNormalizedJobLoras(job);
    const loraTrigger = summarizeJobLoraTriggers(jobLoras, job);
    const startedAt = new Date().toISOString();
    const isFp8Enhanced = isFp8EnhancedI2VModelProfile(job.metadata?.modelProfileId);
    await updateJob(job.id, {
      startedAt: new Date().toISOString(),
      progress: {
        current: 0,
        total: isFp8Enhanced ? 6 : 4,
        message: getI2VStageLabel("prepare_input", job.metadata?.audioMode),
      },
      eta: buildI2VEtaSnapshot({
        totalEstimateSeconds: Number(job.metadata?.estimatedRuntimeSeconds) || 0,
        audioMode: job.metadata?.audioMode,
        stageKey: "prepare_input",
        stageStartedAt: startedAt,
        basis: String(job.metadata?.estimatedRuntimeBasis || "heuristic").trim(),
        samples: Number(job.metadata?.estimatedRuntimeSamples || 0) || 0,
      }),
      error: null,
    });

    let result;
    if (isFp8Enhanced) {
      result = await runEnhancedFp8I2VPipeline({
        jobId: job.id,
        prompt: String(job.metadata?.prompt || "").trim(),
        imagePath: sourceImagePath,
        outputDir: job.outputDir,
        modelProfileId: String(job.metadata?.modelProfileId || "").trim(),
        aspectRatio: String(job.metadata?.aspectRatio || "16:9").trim(),
        keepInputResolution: job.metadata?.keepInputResolution === true,
        durationSeconds: Number(job.metadata?.durationSeconds) || 3,
        fps: Number(job.metadata?.fps) || 8,
        frameCount: Number(job.metadata?.frameCount) || null,
        audioMode: String(job.metadata?.audioMode || "none").trim(),
        loras: jobLoras,
        loraTrigger,
        labelPrefix: "i2v",
        abortSignal,
        shouldCancel: isCancellationRequested,
        onProgress: async (phase) => {
          if (phase === "first_pass") {
            await updateI2VJobStage(job.id, "backend_generation", {
              current: 1,
              total: 6,
              message: "FP8 first pass · probing motion and composition",
            });
            return;
          }
          if (phase === "final_pass") {
            await updateI2VJobStage(job.id, "backend_generation", {
              current: 2,
              total: 6,
              message: "FP8 final pass · rendering full sequence",
            });
            return;
          }
          if (phase === "postprocess") {
            await updateI2VJobStage(job.id, "download_result", {
              current: 3,
              total: 6,
              message: "FP8 postprocess · enhancing final video on AICore GPU",
            });
          }
        },
      });
    } else {
      result = await createImageToVideo({
        prompt: String(job.metadata?.prompt || "").trim(),
        imagePath: sourceImagePath,
        outputDir: job.outputDir,
        modelProfileId: String(job.metadata?.modelProfileId || "").trim(),
        aspectRatio: String(job.metadata?.aspectRatio || "16:9").trim(),
        keepInputResolution: job.metadata?.keepInputResolution === true,
        durationSeconds: Number(job.metadata?.durationSeconds) || 3,
        fps: Number(job.metadata?.fps) || 8,
        frameCount: Number(job.metadata?.frameCount) || null,
        audioMode: String(job.metadata?.audioMode || "none").trim(),
        generationProfileId: String(job.metadata?.generationProfileId || "standard").trim(),
        loras: jobLoras,
        loraTrigger,
        labelPrefix: "i2v",
        abortSignal,
        shouldCancel: isCancellationRequested,
        onStage: async (stageKey) => {
          const currentMap = {
            prepare_input: 0,
            backend_generation: 1,
            download_result: 2,
            finalize_output: 3,
          };
          await updateI2VJobStage(job.id, stageKey, {
            current: currentMap[stageKey] ?? 0,
            total: 4,
          });
        },
      });
    }

    let thumbnailRelativePath = "";
    const thumbnailAbsolutePath = path.join(job.outputDir, "thumbnails", "poster.jpg");
    try {
      await generateVideoThumbnail(result.outputFile, thumbnailAbsolutePath, { width: 720 });
      thumbnailRelativePath = path.relative(job.outputDir, thumbnailAbsolutePath).split(path.sep).join("/");
    } catch {
      thumbnailRelativePath = "";
    }

    await mirrorJobOutputs(job.id, job.outputDir);

    const nextResult = await refreshJobArtifacts(job, {
      ...result,
      mediaType: "video",
      thumbnailRelativePath,
    });

    await updateI2VJobStage(job.id, "finalize_output", {
      current: isFp8Enhanced ? 5 : 3,
      total: isFp8Enhanced ? 6 : 4,
    });
    await updateJob(job.id, {
      status: "completed",
      completedAt: new Date().toISOString(),
      progress: {
        current: isFp8Enhanced ? 6 : 4,
        total: isFp8Enhanced ? 6 : 4,
        message: isFp8Enhanced ? "FP8 3-stage I2V finished" : "I2V generation finished",
      },
      eta: {
        totalSeconds: Number(job.metadata?.estimatedRuntimeSeconds) || 0,
        remainingSeconds: 0,
        stageKey: "completed",
        stageLabel: "Completed",
        stageStartedAt: null,
        stageEstimateSeconds: 0,
        basis: String(job.metadata?.estimatedRuntimeBasis || "heuristic").trim(),
        samples: Number(job.metadata?.estimatedRuntimeSamples || 0) || 0,
      },
      result: nextResult,
      error: null,
    });
  }, { workload: "video" });

  return getJob(job.id);
}

async function startI2VScenaryJobExecution(jobId) {
  if (activeJobs.has(jobId)) {
    return getJob(jobId);
  }

  const job = await getJob(jobId);
  if (job.type !== "i2v-scenary") {
    throw new AppError("Queued execution is supported only for I2V Scenary jobs.", 400);
  }

  const frameFileNames = Array.isArray(job.metadata?.frameFileNames)
    ? job.metadata.frameFileNames.map((value) => String(value || "").trim()).filter(Boolean)
    : [];
  const transitions = Array.isArray(job.metadata?.transitions) ? job.metadata.transitions : [];
  if (
    frameFileNames.length < I2V_SCENARY_MIN_SOURCE_IMAGES ||
    frameFileNames.length > I2V_SCENARY_MAX_SOURCE_IMAGES ||
    transitions.length !== Math.max(0, frameFileNames.length - 1)
  ) {
    throw new AppError("Scenario metadata is incomplete.", 400);
  }
  const segmentCount = transitions.length;
  const progressTotal = segmentCount + 1;
  const scenarioAudioMode = resolveI2VAudioMode(job.metadata?.audioMode);

  runJob(job.id, async ({ abortSignal, isCancellationRequested }) => {
    const jobLoras = getNormalizedJobLoras(job);
    await updateJob(job.id, {
      startedAt: new Date().toISOString(),
      progress: {
        current: 0,
        total: progressTotal,
        message: "Preparing scenario pipeline",
      },
      error: null,
      eta: null,
    });

    const outputSegments = [];
    for (let index = 0; index < transitions.length; index += 1) {
      const transition = transitions[index];
      const transitionLoras = normalizeJobLoraInput(transition?.loras, null);
      const effectiveTransitionLoras = transitionLoras.length > 0 ? transitionLoras : jobLoras;
      const transitionLoraTrigger = summarizeJobLoraTriggers(effectiveTransitionLoras, job);
      const startImagePath = path.join(uploadDirForJob(job.id), frameFileNames[index]);
      const endImagePath = path.join(uploadDirForJob(job.id), frameFileNames[index + 1]);
      const labelPrefix = `i2v-scenary-${String(index + 1).padStart(2, "0")}`;
      const segmentOutputDir = path.join(job.outputDir, `segment-${String(index + 1).padStart(2, "0")}`);
      await ensureDir(segmentOutputDir);

      await updateJob(job.id, {
        progress: {
          current: index,
          total: progressTotal,
          message: `Segment ${index + 1}/${segmentCount} · preparing ${transition.fromFrame} -> ${transition.toFrame}`,
        },
      });

      const isFp8Enhanced = isFp8EnhancedI2VModelProfile(job.metadata?.modelProfileId);
      const baseDurationSeconds = Number(transition.durationSeconds) || 3;
      const baseFps = Number(job.metadata?.fps) || 8;
      const result = isFp8Enhanced
        ? await runEnhancedFp8I2VPipeline({
            jobId: `${job.id}-segment-${index + 1}`,
            prompt: String(transition.prompt || "").trim(),
            startImagePath,
            endImagePath,
            outputDir: segmentOutputDir,
            modelProfileId: String(job.metadata?.modelProfileId || "").trim(),
            aspectRatio: String(job.metadata?.aspectRatio || "16:9").trim(),
            keepInputResolution: job.metadata?.keepInputResolution === true,
            durationSeconds: baseDurationSeconds,
            fps: baseFps,
            loras: effectiveTransitionLoras,
            loraTrigger: transitionLoraTrigger,
            labelPrefix,
            abortSignal,
            shouldCancel: isCancellationRequested,
            onProgress: async (phase) => {
              const phaseLabel =
                phase === "first_pass"
                  ? "FP8 first pass"
                  : phase === "final_pass"
                    ? "FP8 final pass"
                    : "FP8 postprocess on AICore";
              await updateJob(job.id, {
                progress: {
                  current: index,
                  total: progressTotal,
                  message: `Segment ${index + 1}/${segmentCount} · ${phaseLabel}`,
                },
              });
            },
          })
        : await createFirstLastImageToVideo({
            prompt: String(transition.prompt || "").trim(),
            startImagePath,
            endImagePath,
            outputDir: segmentOutputDir,
            modelProfileId: String(job.metadata?.modelProfileId || "").trim(),
            aspectRatio: String(job.metadata?.aspectRatio || "16:9").trim(),
            keepInputResolution: job.metadata?.keepInputResolution === true,
            durationSeconds: baseDurationSeconds,
            fps: baseFps,
            audioMode: scenarioAudioMode,
            loras: effectiveTransitionLoras,
            loraTrigger: transitionLoraTrigger,
            labelPrefix,
            abortSignal,
            shouldCancel: isCancellationRequested,
            onStage: async (stageKey) => {
              const stageLabel =
                stageKey === "prepare_input"
                  ? "preparing frames"
                  : stageKey === "backend_generation"
                    ? "running Comfy"
                    : stageKey === "download_result"
                      ? "downloading video"
                      : "finalizing";
              await updateJob(job.id, {
                progress: {
                  current: index,
                  total: progressTotal,
                  message: `Segment ${index + 1}/${segmentCount} · ${stageLabel}`,
                },
              });
            },
          });
      await updateJob(job.id, {
        progress: {
          current: index,
          total: progressTotal,
          message: `Segment ${index + 1}/${segmentCount} · normalizing duration`,
        },
      });
      const normalizedSegmentPath = path.join(
        segmentOutputDir,
        `${path.basename(result.outputFile, path.extname(result.outputFile))}-normalized.mp4`
      );
      await normalizeScenarioClipTiming({
        inputPath: result.outputFile,
        outputPath: normalizedSegmentPath,
        targetDurationSeconds: baseDurationSeconds,
        targetFps: baseFps,
        preserveAudio: scenarioAudioMode === "native_audio",
      });
      const normalizedResult = {
        ...result,
        outputFile: normalizedSegmentPath,
      };

      let thumbnailRelativePath = "";
      const thumbnailAbsolutePath = path.join(
        job.outputDir,
        "thumbnails",
        `segment-${String(index + 1).padStart(2, "0")}.jpg`
      );
      try {
        await generateVideoThumbnail(normalizedResult.outputFile, thumbnailAbsolutePath, { width: 720 });
        thumbnailRelativePath = path.relative(job.outputDir, thumbnailAbsolutePath).split(path.sep).join("/");
      } catch {
        thumbnailRelativePath = "";
      }

      outputSegments.push({
        index: index + 1,
        fromFrame: Number(transition.fromFrame) || index + 1,
        toFrame: Number(transition.toFrame) || index + 2,
        durationSeconds: Number(transition.durationSeconds) || 3,
        prompt: String(transition.prompt || "").trim(),
        loras: effectiveTransitionLoras,
        negativePrompt: String(transition.negativePrompt || "").trim(),
        outputFile: normalizedResult.outputFile,
        outputRelativePath: path.relative(job.outputDir, normalizedResult.outputFile).split(path.sep).join("/"),
        responseRelativePath: path.relative(job.outputDir, normalizedResult.responseFile).split(path.sep).join("/"),
        thumbnailRelativePath,
        promptId: String(normalizedResult.promptId || "").trim(),
      });
    }

    const finalVideoPath = path.join(job.outputDir, "i2v-scenary-final.mp4");
    const interpolationTargetFps = Number(job.metadata?.interpolationTargetFps) || 0;
    const bridgeClipMode = Boolean(job.metadata?.bridgeClipMode);
    const bridgeTrimSeconds = Math.max(0, Number(job.metadata?.bridgeTrimSeconds) || 0);
    const bridgeDurationSeconds = Math.max(1, Number(job.metadata?.bridgeDurationSeconds) || 3);
    let mergeSegments = outputSegments.map((item) => ({
      ...item,
      mergeInputFile: item.outputFile,
      mergeInputRelativePath: item.outputRelativePath,
    }));

    if (normalizeI2VScenaryInterpolationTargetFps(interpolationTargetFps) > 0) {
      mergeSegments = await interpolateScenarioSegmentsRemotely(
        job.id,
        mergeSegments,
        interpolationTargetFps,
        async ({ index, total, targetFps }) => {
          await updateJob(job.id, {
            progress: {
              current: segmentCount,
              total: progressTotal,
              message: `Interpolating segment ${index + 1}/${total} on AICore to ${targetFps} FPS`,
            },
          });
        }
      );
    }

    const assemblyClips = [];
    const bridgeClips = [];
    if (bridgeClipMode && mergeSegments.length > 1 && bridgeTrimSeconds > 0) {
      const trimmedSegments = [];
      for (let index = 0; index < mergeSegments.length; index += 1) {
        const segment = mergeSegments[index];
        const duration = await getVideoDurationSeconds(segment.mergeInputFile);
        const safeTrim = Math.min(
          bridgeTrimSeconds,
          Math.max(0.1, (duration - 0.4) / 2)
        );
        const trimStart = safeTrim;
        const trimEnd = Math.max(trimStart + 0.25, duration - safeTrim);
        const trimmedPath = path.join(
          path.dirname(segment.outputFile),
          `${path.basename(segment.outputFile, path.extname(segment.outputFile))}-trim.mp4`
        );
        await trimScenarioVideoClip(segment.mergeInputFile, trimmedPath, trimStart, trimEnd);
        trimmedSegments.push({
          ...segment,
          clipDurationSeconds: duration,
          trimStartSeconds: trimStart,
          trimEndSeconds: trimEnd,
          trimmedFile: trimmedPath,
          trimmedRelativePath: path.relative(job.outputDir, trimmedPath).split(path.sep).join("/"),
        });
      }

      for (let index = 0; index < trimmedSegments.length; index += 1) {
        const segment = trimmedSegments[index];
        assemblyClips.push(segment.trimmedFile);
        if (index >= trimmedSegments.length - 1) {
          continue;
        }

        const nextSegment = trimmedSegments[index + 1];
        const previousClipLoras = normalizeJobLoraInput(segment?.loras, null);
        const nextClipLoras = normalizeJobLoraInput(nextSegment?.loras, null);
        const bridgeLoras = buildScenarioBridgeLoras(previousClipLoras, nextClipLoras, jobLoras);
        const bridgeLoraTrigger = summarizeJobLoraTriggers(bridgeLoras, job);
        await updateJob(job.id, {
          progress: {
            current: segmentCount,
            total: progressTotal,
            message: `Generating bridge ${index + 1}/${trimmedSegments.length - 1} on AICore`,
          },
        });

        const bridgeDir = path.join(job.outputDir, `bridge-${String(index + 1).padStart(2, "0")}`);
        await ensureDir(bridgeDir);
        const bridgeStartFramePath = path.join(bridgeDir, "bridge-start.png");
        const bridgeEndFramePath = path.join(bridgeDir, "bridge-end.png");
        await extractVideoFrameAtTime(
          segment.mergeInputFile,
          bridgeStartFramePath,
          segment.trimEndSeconds
        );
        await extractVideoFrameAtTime(
          nextSegment.mergeInputFile,
          bridgeEndFramePath,
          nextSegment.trimStartSeconds
        );

        const bridgePrompt = buildI2VScenaryBridgePrompt(segment, nextSegment);
        const bridgeLabelPrefix = `i2v-scenary-bridge-${String(index + 1).padStart(2, "0")}`;
        const bridgeIsFp8Enhanced = isFp8EnhancedI2VModelProfile(job.metadata?.modelProfileId);
        const bridgeResult = bridgeIsFp8Enhanced
          ? await runEnhancedFp8I2VPipeline({
              jobId: `${job.id}-bridge-${index + 1}`,
              prompt: bridgePrompt,
              startImagePath: bridgeStartFramePath,
              endImagePath: bridgeEndFramePath,
              outputDir: bridgeDir,
              modelProfileId: String(job.metadata?.modelProfileId || "").trim(),
              aspectRatio: String(job.metadata?.aspectRatio || "16:9").trim(),
              keepInputResolution: job.metadata?.keepInputResolution === true,
              durationSeconds: bridgeDurationSeconds,
              fps: Number(job.metadata?.fps) || 8,
              audioMode: scenarioAudioMode,
              loras: bridgeLoras,
              loraTrigger: bridgeLoraTrigger,
              labelPrefix: bridgeLabelPrefix,
              abortSignal,
              shouldCancel: isCancellationRequested,
              onProgress: async (phase) => {
                const phaseLabel =
                  phase === "first_pass"
                    ? "FP8 bridge first pass"
                    : phase === "final_pass"
                      ? "FP8 bridge final pass"
                      : "FP8 bridge postprocess on AICore";
                await updateJob(job.id, {
                  progress: {
                    current: segmentCount,
                    total: progressTotal,
                    message: `Bridge ${index + 1}/${trimmedSegments.length - 1} · ${phaseLabel}`,
                  },
                });
              },
            })
          : await createFirstLastImageToVideo({
              prompt: bridgePrompt,
              startImagePath: bridgeStartFramePath,
              endImagePath: bridgeEndFramePath,
              outputDir: bridgeDir,
              modelProfileId: String(job.metadata?.modelProfileId || "").trim(),
              aspectRatio: String(job.metadata?.aspectRatio || "16:9").trim(),
              keepInputResolution: job.metadata?.keepInputResolution === true,
              durationSeconds: bridgeDurationSeconds,
              fps: Number(job.metadata?.fps) || 8,
              audioMode: scenarioAudioMode,
              loras: bridgeLoras,
              loraTrigger: bridgeLoraTrigger,
              labelPrefix: bridgeLabelPrefix,
              abortSignal,
              shouldCancel: isCancellationRequested,
              onStage: async (stageKey) => {
                const stageLabel =
                  stageKey === "prepare_input"
                    ? "preparing bridge frames"
                    : stageKey === "backend_generation"
                      ? "running bridge Comfy"
                      : stageKey === "download_result"
                        ? "downloading bridge video"
                        : "finalizing bridge";
                await updateJob(job.id, {
                  progress: {
                    current: segmentCount,
                    total: progressTotal,
                    message: `Bridge ${index + 1}/${trimmedSegments.length - 1} · ${stageLabel}`,
                  },
                });
              },
            });
        await updateJob(job.id, {
          progress: {
            current: segmentCount,
            total: progressTotal,
            message: `Bridge ${index + 1}/${trimmedSegments.length - 1} · normalizing duration`,
          },
        });
        const normalizedBridgePath = path.join(
          bridgeDir,
          `${path.basename(bridgeResult.outputFile, path.extname(bridgeResult.outputFile))}-normalized.mp4`
        );
        await normalizeScenarioClipTiming({
          inputPath: bridgeResult.outputFile,
          outputPath: normalizedBridgePath,
          targetDurationSeconds: bridgeDurationSeconds,
          targetFps: Number(job.metadata?.fps) || 8,
          preserveAudio: scenarioAudioMode === "native_audio",
        });
        const normalizedBridgeResult = {
          ...bridgeResult,
          outputFile: normalizedBridgePath,
        };

        let bridgeMergeFile = normalizedBridgeResult.outputFile;
        let bridgeMergeRelativePath = path
          .relative(job.outputDir, normalizedBridgeResult.outputFile)
          .split(path.sep)
          .join("/");
        if (normalizeI2VScenaryInterpolationTargetFps(interpolationTargetFps) > 0) {
          await updateJob(job.id, {
            progress: {
              current: segmentCount,
              total: progressTotal,
              message: `Interpolating bridge ${index + 1}/${trimmedSegments.length - 1} on AICore to ${interpolationTargetFps} FPS`,
            },
          });
          const interpolatedBridgePath = path.join(
            bridgeDir,
            `${path.basename(normalizedBridgeResult.outputFile, path.extname(normalizedBridgeResult.outputFile))}-interp.mp4`
          );
          await interpolateScenarioVideoRemotely(
            `${job.id}-bridge-${String(index + 1).padStart(2, "0")}`,
            normalizedBridgeResult.outputFile,
            interpolatedBridgePath,
            interpolationTargetFps
          );
          bridgeMergeFile = interpolatedBridgePath;
          bridgeMergeRelativePath = path
            .relative(job.outputDir, interpolatedBridgePath)
            .split(path.sep)
            .join("/");
        }

        bridgeClips.push({
          index: index + 1,
          prompt: bridgePrompt,
          durationSeconds: bridgeDurationSeconds,
          outputFile: normalizedBridgeResult.outputFile,
          outputRelativePath: path.relative(job.outputDir, normalizedBridgeResult.outputFile).split(path.sep).join("/"),
          mergeInputFile: bridgeMergeFile,
          mergeInputRelativePath: bridgeMergeRelativePath,
          fromSegmentIndex: segment.index,
          toSegmentIndex: nextSegment.index,
        });
        assemblyClips.push(bridgeMergeFile);
      }

      mergeSegments = trimmedSegments.map((segment) => ({
        ...segment,
        mergeInputFile: segment.trimmedFile,
        mergeInputRelativePath: segment.trimmedRelativePath,
      }));
    } else {
      for (const segment of mergeSegments) {
        assemblyClips.push(segment.mergeInputFile);
      }
    }

    await updateJob(job.id, {
      progress: {
        current: segmentCount,
        total: progressTotal,
        message:
          bridgeClipMode
            ? "Assembling trimmed segments and bridge clips"
            : String(job.metadata?.segmentJoinStyle || "smooth") === "smooth"
            ? "Crossfading and assembling final scenario video"
            : "Concatenating final scenario video",
      },
    });

    await concatScenarioVideos(assemblyClips, finalVideoPath, {
      joinStyle: bridgeClipMode ? "hard" : String(job.metadata?.segmentJoinStyle || "smooth"),
      crossfadeSeconds: bridgeClipMode ? 0 : Number(job.metadata?.crossfadeSeconds) || 0,
    });

    let finalThumbnailRelativePath = "";
    const finalThumbnailPath = path.join(job.outputDir, "thumbnails", "poster.jpg");
    try {
      await generateVideoThumbnail(finalVideoPath, finalThumbnailPath, { width: 720 });
      finalThumbnailRelativePath = path.relative(job.outputDir, finalThumbnailPath).split(path.sep).join("/");
    } catch {
      finalThumbnailRelativePath = "";
    }

    await mirrorJobOutputs(job.id, job.outputDir);

    const nextResult = await refreshJobArtifacts(job, {
      mediaType: "video",
      outputFile: finalVideoPath,
      outputRelativePath: path.relative(job.outputDir, finalVideoPath).split(path.sep).join("/"),
      thumbnailRelativePath: finalThumbnailRelativePath,
      postprocess: {
        joinStyle: bridgeClipMode ? "hard" : String(job.metadata?.segmentJoinStyle || "smooth"),
        crossfadeSeconds: bridgeClipMode ? 0 : Number(job.metadata?.crossfadeSeconds) || 0,
        interpolationTargetFps: Number(job.metadata?.interpolationTargetFps) || 0,
        interpolationExecution:
          Number(job.metadata?.interpolationTargetFps) > 0 ? "remote-comfy-segments" : "disabled",
        bridgeClipMode,
        bridgeTrimSeconds,
        bridgeDurationSeconds,
      },
      segments: outputSegments.map((item) => ({
        index: item.index,
        fromFrame: item.fromFrame,
        toFrame: item.toFrame,
        durationSeconds: item.durationSeconds,
        prompt: item.prompt,
        negativePrompt: item.negativePrompt,
        outputRelativePath: item.outputRelativePath,
        mergeInputRelativePath: String(
          mergeSegments.find((segment) => segment.index === item.index)?.mergeInputRelativePath || ""
        ).trim(),
        responseRelativePath: item.responseRelativePath,
        thumbnailRelativePath: item.thumbnailRelativePath,
        promptId: item.promptId,
      })),
      bridges: bridgeClips.map((item) => ({
        index: item.index,
        fromSegmentIndex: item.fromSegmentIndex,
        toSegmentIndex: item.toSegmentIndex,
        durationSeconds: item.durationSeconds,
        prompt: item.prompt,
        outputRelativePath: item.outputRelativePath,
        mergeInputRelativePath: item.mergeInputRelativePath,
      })),
    });

    await updateJob(job.id, {
      status: "completed",
      completedAt: new Date().toISOString(),
      progress: {
        current: progressTotal,
        total: progressTotal,
        message: "I2V Scenary finished",
      },
      eta: null,
      result: nextResult,
      error: null,
    });
  }, { workload: "video" });

  return getJob(job.id);
}

async function startI23DJobExecution(jobId) {
  if (activeJobs.has(jobId)) {
    return getJob(jobId);
  }

  const job = await getJob(jobId);
  if (job.type !== "i23d") {
    throw new AppError("Queued execution is supported only for I23D jobs.", 400);
  }

  const sourceImageName = String(job.metadata?.sourceImageName || "").trim();
  const sourceImagePath = sourceImageName
    ? path.join(uploadDirForJob(job.id), sourceImageName)
    : null;
  if (!sourceImagePath) {
    throw new AppError("Source image reference is missing in job metadata.", 400);
  }

  runJob(job.id, async ({ abortSignal, isCancellationRequested }) => {
    const jobLoras = getNormalizedJobLoras(job);
    await updateJob(job.id, {
      startedAt: new Date().toISOString(),
      progress: {
        current: 0,
        total: 4,
        message: "Preparing source image",
      },
      error: null,
    });

    const result = await createImageTo3D({
      imagePath: sourceImagePath,
      outputDir: job.outputDir,
      modelProfileId: String(job.metadata?.modelProfileId || "").trim(),
      shapeResolution: Number(job.metadata?.shapeResolution) || 3072,
      meshDetail: Number(job.metadata?.meshDetail) || 256,
      surfaceThreshold: Number(job.metadata?.surfaceThreshold ?? 0.6),
      labelPrefix: "i23d",
      abortSignal,
      shouldCancel: isCancellationRequested,
      onStage: async (stageKey) => {
        const stageLabels = {
          prepare_input: { current: 0, message: "Preparing source image" },
          backend_generation: { current: 1, message: "Generating voxel shape" },
          download_result: { current: 2, message: "Downloading GLB result" },
          finalize_output: { current: 3, message: "Finalizing 3D asset" },
        };
        const stage = stageLabels[stageKey] || stageLabels.backend_generation;
        await updateJob(job.id, {
          progress: {
            current: stage.current,
            total: 4,
            message: stage.message,
          },
        });
      },
    });

    let thumbnailRelativePath = "";
    const thumbnailAbsolutePath = path.join(job.outputDir, "thumbnails", "preview.jpg");
    try {
      await generateModelThumbnail(result.outputFile, thumbnailAbsolutePath, {
        width: 720,
        height: 720,
      });
      thumbnailRelativePath = path.relative(job.outputDir, thumbnailAbsolutePath).split(path.sep).join("/");
    } catch {
      try {
        await generateI23DFallbackThumbnail(sourceImagePath, thumbnailAbsolutePath, {
          width: 720,
          height: 720,
          label: "3D",
        });
        thumbnailRelativePath = path.relative(job.outputDir, thumbnailAbsolutePath).split(path.sep).join("/");
      } catch {
        thumbnailRelativePath = "";
      }
    }

    await mirrorJobOutputs(job.id, job.outputDir);

    const nextResult = await refreshJobArtifacts(job, {
      ...result,
      mediaType: "3d",
      assetType: "glb",
      assetRelativePath: path.relative(job.outputDir, result.outputFile),
      thumbnailRelativePath,
    });

    await updateJob(job.id, {
      status: "completed",
      completedAt: new Date().toISOString(),
      progress: {
        current: 4,
        total: 4,
        message: "3D generation finished",
      },
      result: nextResult,
      error: null,
    });
  });

  return getJob(job.id);
}

async function startT23DJobExecution(jobId) {
  if (activeJobs.has(jobId)) {
    return getJob(jobId);
  }

  const job = await getJob(jobId);
  if (job.type !== "t23d") {
    throw new AppError("Queued execution is supported only for T23D jobs.", 400);
  }

  const prompt = String(job.metadata?.prompt || "").trim();
  if (!prompt) {
    throw new AppError("Prompt is missing in job metadata.", 400);
  }

  runJob(job.id, async ({ abortSignal, isCancellationRequested }) => {
    await updateJob(job.id, {
      startedAt: new Date().toISOString(),
      progress: {
        current: 0,
        total: 4,
        message: "Preparing prompt",
      },
      error: null,
    });

    const result = await createTextTo3D({
      prompt,
      negativePrompt: "",
      outputDir: job.outputDir,
      modelProfileId: String(job.metadata?.modelProfileId || "").trim(),
      shapeResolution: Number(job.metadata?.shapeResolution) || 3072,
      meshDetail: Number(job.metadata?.meshDetail) || 256,
      surfaceThreshold: Number(job.metadata?.surfaceThreshold ?? 0.6),
      labelPrefix: "t23d",
      abortSignal,
      shouldCancel: isCancellationRequested,
      onStage: async (stageKey) => {
        const stageLabels = {
          prepare_input: { current: 0, message: "Preparing prompt" },
          backend_generation: { current: 1, message: "Generating voxel shape" },
          download_result: { current: 2, message: "Downloading GLB result" },
          finalize_output: { current: 3, message: "Finalizing 3D asset" },
        };
        const stage = stageLabels[stageKey] || stageLabels.backend_generation;
        await updateJob(job.id, {
          progress: {
            current: stage.current,
            total: 4,
            message: stage.message,
          },
        });
      },
    });

    let thumbnailRelativePath = "";
    const thumbnailAbsolutePath = path.join(job.outputDir, "thumbnails", "preview.jpg");
    try {
      await generateModelThumbnail(result.outputFile, thumbnailAbsolutePath, {
        width: 720,
        height: 720,
      });
      thumbnailRelativePath = path.relative(job.outputDir, thumbnailAbsolutePath).split(path.sep).join("/");
    } catch {
      thumbnailRelativePath = "";
    }

    await mirrorJobOutputs(job.id, job.outputDir);

    const nextResult = await refreshJobArtifacts(job, {
      ...result,
      mediaType: "3d",
      assetType: "glb",
      assetRelativePath: path.relative(job.outputDir, result.outputFile),
      thumbnailRelativePath,
    });

    await updateJob(job.id, {
      status: "completed",
      completedAt: new Date().toISOString(),
      progress: {
        current: 4,
        total: 4,
        message: "3D generation finished",
      },
      result: nextResult,
      error: null,
    });
  });

  return getJob(job.id);
}

async function createExpandJob({
  imageFile,
  promptListId,
  lora = null,
  stylePreset = null,
  customTag,
  model,
  ownerUserId = "",
  useNsfw = false,
  expandOnly = false,
  preserveSourceRatio = false,
  sourceWidth = 0,
  sourceHeight = 0,
  moveSourceFile = true,
  sourceCanvasSessionId = "",
  sourceUploadCenterAssetId = "",
}) {
  const promptList = await getPromptList(promptListId);
  return createExpandJobFromSource({
    promptList,
    lora,
    stylePreset,
    customTag,
    model,
    ownerUserId,
    useNsfw,
    expandOnly,
    preserveSourceRatio,
    sourceWidth,
    sourceHeight,
    sourceImagePath: imageFile.path,
    sourceImageName: imageFile.originalname,
    moveSourceFile,
    sourceCanvasSessionId,
    sourceUploadCenterAssetId,
  });
}

async function createSoloOptimizeJob({
  imageFile,
  prompt,
  lora = null,
  stylePreset = null,
  customTag,
  model,
  ownerUserId = "",
  useNsfw = false,
  expandOnly = false,
  preserveSourceRatio = false,
  sourceWidth = 0,
  sourceHeight = 0,
  moveSourceFile = true,
  sourceCanvasSessionId = "",
  sourceUploadCenterAssetId = "",
}) {
  const normalizedPrompt = normalizeInlineText(prompt);
  if (!normalizedPrompt) {
    throw new AppError("Prompt is required.", 400);
  }

  return createExpandJobFromSource({
    prompts: [normalizedPrompt],
    lora,
    stylePreset,
    customTag,
    model,
    ownerUserId,
    useNsfw,
    expandOnly,
    preserveSourceRatio,
    sourceWidth,
    sourceHeight,
    sourceImagePath: imageFile.path,
    sourceImageName: imageFile.originalname,
    moveSourceFile,
    sourceCanvasSessionId,
    sourceUploadCenterAssetId,
    title: buildSoloOptimizeJobTitle(imageFile.originalname),
  });
}

async function createManualExpandJob({
  imageFile,
  prompt,
  imageCount = 1,
  lora = null,
  stylePreset = null,
  customTag,
  model,
  ownerUserId = "",
  useNsfw = false,
  expandOnly = false,
  preserveSourceRatio = false,
  sourceWidth = 0,
  sourceHeight = 0,
  moveSourceFile = true,
  sourceCanvasSessionId = "",
  sourceUploadCenterAssetId = "",
}) {
  const prompts = buildRepeatedPromptList(prompt, imageCount);

  return createExpandJobFromSource({
    prompts,
    lora,
    stylePreset,
    customTag,
    model,
    ownerUserId,
    useNsfw,
    expandOnly,
    preserveSourceRatio,
    sourceWidth,
    sourceHeight,
    sourceImagePath: imageFile.path,
    sourceImageName: imageFile.originalname,
    moveSourceFile,
    sourceCanvasSessionId,
    sourceUploadCenterAssetId,
    title: buildSoloOptimizeJobTitle(imageFile.originalname),
  });
}

async function createExpandJobFromSource({
  promptList,
  prompts,
  lora,
  stylePreset,
  customTag,
  model,
  ownerUserId = "",
  useNsfw = false,
  expandOnly = false,
  preserveSourceRatio = false,
  sourceWidth = 0,
  sourceHeight = 0,
  sourceImagePath,
  sourceImageName,
  moveSourceFile = false,
  sourceJobId = "",
  sourceCanvasSessionId = "",
  sourceUploadCenterAssetId = "",
  title = "",
}) {
  const resolvedSettings = await getResolvedPromptSettingsForUser(ownerUserId);
  const safeSourceImageName =
    path.basename(String(sourceImageName || "").trim()) ||
    path.basename(String(sourceImagePath || "").trim()) ||
    "source.png";
  const normalizedPrompts = Array.isArray(prompts)
    ? prompts.map((item) => normalizeInlineText(item)).filter(Boolean)
    : [];

  if ((!promptList || !promptList.id) && normalizedPrompts.length === 0) {
    throw new AppError("No optimize prompts available for this job.", 400);
  }

  const normalizedCustomTag = String(customTag || "");
  const normalizedModel = String(model || "");
  const normalizedLora = lora && typeof lora === "object" ? lora : null;
  const normalizedStylePreset = stylePreset && typeof stylePreset === "object" ? stylePreset : null;

  const metadata = {
    systemPrompt: String(resolvedSettings.effective.systemPrompt || "").trim(),
    stylePresetId: String(normalizedStylePreset?.id || "").trim(),
    stylePrompt: String(normalizedStylePreset?.prompt || "").trim(),
    styleNegativePrompt: String(normalizedStylePreset?.negativePrompt || "").trim(),
    styleLabel: String(normalizedStylePreset?.label || "").trim(),
    customTag: normalizedCustomTag,
    model: normalizedModel,
    useNsfw: Boolean(useNsfw),
    sourceImageName: safeSourceImageName,
    cleanupPrompt: String(resolvedSettings.effective.cleanupPrompt || "").trim(),
    expandOnly: Boolean(expandOnly),
    preserveSourceRatio: Boolean(preserveSourceRatio),
  };
  if (normalizedLora?.id) {
    metadata.loraId = normalizedLora.id;
    metadata.loraName = normalizedLora.name;
    metadata.loraDisplayName = normalizedLora.displayName || normalizedLora.name;
    metadata.loraBackendFileName = normalizedLora.backendFileName || "";
    metadata.loraTrigger = String(normalizedLora.trigger || "").trim();
    metadata.loraVisibility = normalizedLora.isPublic ? "public" : "private";
  }
  if (Number.isFinite(Number(sourceWidth)) && Number(sourceWidth) > 0) {
    metadata.sourceWidth = Math.floor(Number(sourceWidth));
  }
  if (Number.isFinite(Number(sourceHeight)) && Number(sourceHeight) > 0) {
    metadata.sourceHeight = Math.floor(Number(sourceHeight));
  }
  if (promptList?.id) {
    metadata.promptListId = promptList.id;
  }
  if (promptList?.displayName || promptList?.name) {
    metadata.promptListName = promptList.displayName || promptList.name;
  }
  if (normalizedPrompts.length > 0) {
    metadata.prompts = normalizedPrompts;
    if (normalizedPrompts.length === 1) {
      metadata.prompt = normalizedPrompts[0];
    }
  }
  if (sourceJobId) {
    metadata.sourceJobId = sourceJobId;
  }
  if (sourceCanvasSessionId) {
    metadata.sourceCanvasSessionId = String(sourceCanvasSessionId).trim();
  }
  if (sourceUploadCenterAssetId) {
    metadata.sourceUploadCenterAssetId = String(sourceUploadCenterAssetId).trim();
  }

  const job = await createBaseJob({
    type: "expand",
    title: title || buildExpandJobTitle(safeSourceImageName),
    metadata,
    ownerUserId,
  });

  const uploadDir = path.join(paths.uploadsDir, job.id);
  await ensureDir(uploadDir);
  const jobSourceImagePath = path.join(uploadDir, safeSourceImageName);
  if (moveSourceFile) {
    await moveFileIntoPlace(sourceImagePath, jobSourceImagePath);
  } else {
    await fs.copyFile(sourceImagePath, jobSourceImagePath);
  }
  await mirrorJobSourceFile(job.id, safeSourceImageName, jobSourceImagePath);
  await ensureCaseContextForJob({
    job,
    sourceUploadCenterAssetId,
    sourceFiles: [{ path: jobSourceImagePath, name: safeSourceImageName }],
  });
  await startExpandJobExecution(job.id);

  return job;
}

async function startReviewSessionRequest(jobId) {
  if (activeJobs.has(jobId)) {
    return getJob(jobId);
  }

  const job = await getJob(jobId);
  if (job.type !== "expand") {
    throw new AppError("Review sessions are supported only for expansion jobs.", 400);
  }
  if (job.status !== "queued_for_review") {
    throw new AppError("Job is not queued for a review session.", 409);
  }

  runJob(
    job.id,
    async () => {
      await claimJobRetention(job.id, {
        message: "Review session active",
      });
    },
    {
      kind: "review-session",
      initialProgress: {
        current: job.progress?.current || 0,
        total: job.progress?.total || 0,
      },
    }
  );

  return getJob(job.id);
}

async function getExpandPromptsForJob(job) {
  const inlinePrompts = Array.isArray(job?.metadata?.prompts)
    ? job.metadata.prompts.map((item) => normalizeInlineText(item)).filter(Boolean)
    : [];
  if (inlinePrompts.length > 0) {
    return inlinePrompts;
  }

  const promptListId = String(job?.metadata?.promptListId || "").trim();
  if (!promptListId) {
    throw new AppError("Prompt list reference is missing in job metadata.", 400);
  }

  const promptList = await getPromptList(promptListId);
  return Array.isArray(promptList.prompts) ? promptList.prompts : [];
}

async function resolvePromptListForImageToExpand(sourceJob) {
  const preferredPromptListId = String(sourceJob?.metadata?.promptListId || "").trim();
  if (preferredPromptListId) {
    try {
      return await getPromptList(preferredPromptListId);
    } catch (error) {
      if (!(error instanceof AppError) || error.statusCode !== 404) {
        throw error;
      }
    }
  }

  const availablePromptLists = await listPromptLists();
  if (!availablePromptLists.length) {
    throw new AppError("No prompt list available. Create one before using quick expand.", 400);
  }

  const preferredDefault =
    availablePromptLists.find((item) => /default/i.test(String(item.name || ""))) ||
    availablePromptLists[0];
  return preferredDefault;
}

async function createExpandJobFromExistingImage(sourceJobId, sourceRelativeImagePath, options = {}) {
  const sourceJob = await getJob(sourceJobId);
  if (sourceJob.type !== "generate-solo" && sourceJob.type !== "generate-batch") {
    throw new AppError("Quick expand is supported only for Solo and Batch generated images.", 400);
  }

  const relativeImagePath = normalizeRelativeAssetPath(sourceRelativeImagePath);
  if (!relativeImagePath) {
    throw new AppError("Source image not found.", 404);
  }

  const sourceOutputDirResolved = path.resolve(sourceJob.outputDir);
  const absoluteImagePath = path.resolve(path.join(sourceOutputDirResolved, relativeImagePath));
  if (!absoluteImagePath.startsWith(`${sourceOutputDirResolved}${path.sep}`)) {
    throw new AppError("Source image not found.", 404);
  }

  try {
    await fs.access(absoluteImagePath);
  } catch {
    throw new AppError("Source image not found.", 404);
  }

  const defaultPromptList = await resolvePromptListForImageToExpand(sourceJob);
  const defaultCustomTag = String(sourceJob.metadata?.customTag || "");
  const defaultStylePreset =
    sourceJob.metadata?.stylePresetId || sourceJob.metadata?.stylePrompt || sourceJob.metadata?.styleLabel
      ? {
          id: String(sourceJob.metadata?.stylePresetId || "").trim(),
          prompt: String(sourceJob.metadata?.stylePrompt || "").trim(),
          negativePrompt: String(sourceJob.metadata?.styleNegativePrompt || "").trim(),
          label: String(sourceJob.metadata?.styleLabel || "").trim(),
        }
      : null;
  const defaultModel = String(sourceJob.metadata?.model || "");
  const defaultLora =
    sourceJob.metadata?.loraId && sourceJob.metadata?.loraBackendFileName
      ? {
          id: String(sourceJob.metadata.loraId || "").trim(),
          name: String(sourceJob.metadata.loraName || "").trim(),
          displayName:
            String(sourceJob.metadata.loraDisplayName || "").trim() ||
            String(sourceJob.metadata.loraName || "").trim(),
          backendFileName: String(sourceJob.metadata.loraBackendFileName || "").trim(),
          trigger: String(sourceJob.metadata.loraTrigger || "").trim(),
          isPublic: String(sourceJob.metadata?.loraVisibility || "").trim() === "public",
        }
      : null;
  const defaultExpandOnly = Boolean(sourceJob.metadata?.expandOnly);
  const defaultPreserveSourceRatio = Boolean(sourceJob.metadata?.preserveSourceRatio);
  const defaultSourceWidth = Number(sourceJob.metadata?.sourceWidth) || 0;
  const defaultSourceHeight = Number(sourceJob.metadata?.sourceHeight) || 0;
  const ownerUserId = String(options.ownerUserId || "").trim();

  const overridePromptList = options.promptList && typeof options.promptList === "object" ? options.promptList : null;
  const overridePrompts = Array.isArray(options.prompts) ? options.prompts : [];
  const promptList = overridePromptList || (overridePrompts.length ? null : defaultPromptList);
  const lora = options.lora && typeof options.lora === "object" ? options.lora : defaultLora;
  const stylePreset = options.stylePreset && typeof options.stylePreset === "object" ? options.stylePreset : defaultStylePreset;
  const customTag =
    Object.prototype.hasOwnProperty.call(options, "customTag")
      ? String(options.customTag || "")
      : defaultCustomTag;
  const model =
    Object.prototype.hasOwnProperty.call(options, "model")
      ? String(options.model || "")
      : defaultModel;
  const expandOnly =
    Object.prototype.hasOwnProperty.call(options, "expandOnly")
      ? Boolean(options.expandOnly)
      : defaultExpandOnly;
  const preserveSourceRatio =
    Object.prototype.hasOwnProperty.call(options, "preserveSourceRatio")
      ? Boolean(options.preserveSourceRatio)
      : defaultPreserveSourceRatio;
  const sourceWidth =
    Number.isFinite(Number(options.sourceWidth)) && Number(options.sourceWidth) > 0
      ? Number(options.sourceWidth)
      : defaultSourceWidth;
  const sourceHeight =
    Number.isFinite(Number(options.sourceHeight)) && Number(options.sourceHeight) > 0
      ? Number(options.sourceHeight)
      : defaultSourceHeight;
  const sourceUploadCenterAssetId = String(
    options.sourceUploadCenterAssetId || sourceJob.metadata?.sourceUploadCenterAssetId || ""
  ).trim();

  return createExpandJobFromSource({
    promptList,
    prompts: overridePrompts,
    lora,
    stylePreset,
    customTag,
    model,
    ownerUserId,
    expandOnly,
    preserveSourceRatio,
    sourceWidth,
    sourceHeight,
    sourceImagePath: absoluteImagePath,
    sourceImageName: path.basename(relativeImagePath),
    moveSourceFile: false,
    sourceJobId: sourceJob.id,
    sourceUploadCenterAssetId,
  });
}

async function startSoloGenerateJobExecution(jobId) {
  if (activeJobs.has(jobId)) {
    return getJob(jobId);
  }

  const job = await getJob(jobId);
  if (job.type !== "generate-solo") {
    throw new AppError("Queued execution is supported only for solo generation jobs.", 400);
  }

  const prompt = normalizeInlineText(job.metadata?.prompt || "");
  if (!prompt) {
    throw new AppError("Prompt is required.", 400);
  }

  runJob(job.id, async ({ abortSignal, isCancellationRequested }) => {
    const result = await generateTextToImage({
      prompt,
      outputDir: job.outputDir,
      aspectRatio: String(job.metadata?.aspectRatio || "").trim(),
      stylePrompt: String(job.metadata?.stylePrompt || ""),
      negativePrompt: String(job.metadata?.styleNegativePrompt || ""),
      loraTrigger: String(job.metadata?.loraTrigger || ""),
      customTag: String(job.metadata?.customTag || ""),
      model: String(job.metadata?.model || ""),
      loraName: String(job.metadata?.loraBackendFileName || ""),
      labelPrefix: "solo",
      abortSignal,
      shouldCancel: isCancellationRequested,
    });
    await updateJob(job.id, {
      status: "completed",
      progress: {
        current: 1,
        total: 1,
        message: "Generation finished",
      },
      result,
    });
  });

  return job;
}

async function resolveBatchPromptsForJob(job) {
  const inlinePrompts = Array.isArray(job.metadata?.prompts)
    ? job.metadata.prompts.map((item) => normalizeInlineText(item)).filter(Boolean)
    : [];
  if (inlinePrompts.length > 0) {
    return inlinePrompts;
  }

  const promptListId = String(job.metadata?.promptListId || "").trim();
  if (!promptListId) {
    throw new AppError("Prompt list reference is missing for batch generation job.", 400);
  }

  const promptList = await getPromptList(promptListId);
  const prompts = Array.isArray(promptList.prompts)
    ? promptList.prompts.map((item) => normalizeInlineText(item)).filter(Boolean)
    : [];
  if (prompts.length === 0) {
    throw new AppError("Prompt list is empty.", 400);
  }

  return prompts;
}

async function startBatchGenerateJobExecution(jobId) {
  if (activeJobs.has(jobId)) {
    return getJob(jobId);
  }

  const job = await getJob(jobId);
  if (job.type !== "generate-batch") {
    throw new AppError("Queued execution is supported only for batch generation jobs.", 400);
  }

  const prompts = await resolveBatchPromptsForJob(job);
  runJob(job.id, async ({ abortSignal, isCancellationRequested }) => {
    const result = await generateBatch({
      prompts,
      outputDir: job.outputDir,
      aspectRatio: String(job.metadata?.aspectRatio || "").trim(),
      stylePrompt: String(job.metadata?.stylePrompt || ""),
      negativePrompt: String(job.metadata?.styleNegativePrompt || ""),
      loraTrigger: String(job.metadata?.loraTrigger || ""),
      customTag: String(job.metadata?.customTag || ""),
      model: String(job.metadata?.model || ""),
      loraName: String(job.metadata?.loraBackendFileName || ""),
      abortSignal,
      shouldCancel: isCancellationRequested,
      onProgress: async (progress) => {
        await updateJob(job.id, { progress });
      },
    });
    const archivePath = await finalizeJobArchive(job, { onlyResultImagesFlat: true });
    await updateJob(job.id, {
      status: "completed",
      progress: {
        current: prompts.length,
        total: prompts.length,
        message: "Batch generation finished",
      },
      result: {
        ...result,
        archivePath,
      },
    });
  });

  return job;
}

async function createSoloGenerateJob({
  prompt,
  lora = null,
  stylePreset = null,
  customTag,
  aspectRatio,
  model,
  ownerUserId = "",
  useNsfw = false,
}) {
  const normalizedLora = lora && typeof lora === "object" ? lora : null;
  const normalizedStylePreset = stylePreset && typeof stylePreset === "object" ? stylePreset : null;
  const job = await createBaseJob({
    type: "generate-solo",
    title: buildSoloGenerateJobTitle(prompt),
    metadata: {
      prompt,
      stylePresetId: String(normalizedStylePreset?.id || "").trim(),
      stylePrompt: String(normalizedStylePreset?.prompt || "").trim(),
      styleNegativePrompt: String(normalizedStylePreset?.negativePrompt || "").trim(),
      styleLabel: String(normalizedStylePreset?.label || "").trim(),
      customTag: customTag || "",
      aspectRatio,
      model: model || "",
      useNsfw: Boolean(useNsfw),
      ...(normalizedLora?.id
        ? {
            loraId: normalizedLora.id,
            loraName: normalizedLora.name,
            loraDisplayName: normalizedLora.displayName || normalizedLora.name,
            loraBackendFileName: normalizedLora.backendFileName || "",
            loraTrigger: String(normalizedLora.trigger || "").trim(),
            loraVisibility: normalizedLora.isPublic ? "public" : "private",
          }
        : {}),
    },
    ownerUserId,
  });

  if (appConfig.processRole === "worker" || appConfig.processRole === "all") {
    await startSoloGenerateJobExecution(job.id);
  } else {
    await notifyWorkerQueueKick();
  }

  return job;
}

async function createBatchGenerateJob({
  promptListId,
  lora = null,
  stylePreset = null,
  customTag,
  aspectRatio,
  model,
  ownerUserId = "",
  useNsfw = false,
}) {
  const promptList = await getPromptList(promptListId);
  const normalizedLora = lora && typeof lora === "object" ? lora : null;
  const normalizedStylePreset = stylePreset && typeof stylePreset === "object" ? stylePreset : null;
  const job = await createBaseJob({
    type: "generate-batch",
    title: buildBatchGenerateJobTitle(promptList.name, promptList.prompts),
    metadata: {
      promptListId: promptList.id,
      promptListName: promptList.name,
      stylePresetId: String(normalizedStylePreset?.id || "").trim(),
      stylePrompt: String(normalizedStylePreset?.prompt || "").trim(),
      styleNegativePrompt: String(normalizedStylePreset?.negativePrompt || "").trim(),
      styleLabel: String(normalizedStylePreset?.label || "").trim(),
      customTag: customTag || "",
      aspectRatio,
      model: model || "",
      useNsfw: Boolean(useNsfw),
      ...(normalizedLora?.id
        ? {
            loraId: normalizedLora.id,
            loraName: normalizedLora.name,
            loraDisplayName: normalizedLora.displayName || normalizedLora.name,
            loraBackendFileName: normalizedLora.backendFileName || "",
            loraTrigger: String(normalizedLora.trigger || "").trim(),
            loraVisibility: normalizedLora.isPublic ? "public" : "private",
          }
        : {}),
    },
    ownerUserId,
  });

  if (appConfig.processRole === "worker" || appConfig.processRole === "all") {
    await startBatchGenerateJobExecution(job.id);
  } else {
    await notifyWorkerQueueKick();
  }

  return job;
}

async function createManualGenerateJob({
  prompt,
  imageCount = 1,
  lora = null,
  stylePreset = null,
  customTag,
  aspectRatio,
  model,
  ownerUserId = "",
  useNsfw = false,
}) {
  const prompts = buildRepeatedPromptList(prompt, imageCount);
  if (prompts.length <= 1) {
    return createSoloGenerateJob({
      prompt: prompts[0],
      lora,
      stylePreset,
      customTag,
      aspectRatio,
      model,
      ownerUserId,
      useNsfw,
    });
  }

  const normalizedLora = lora && typeof lora === "object" ? lora : null;
  const normalizedStylePreset = stylePreset && typeof stylePreset === "object" ? stylePreset : null;
  const job = await createBaseJob({
    type: "generate-batch",
    title: buildBatchGenerateJobTitle("Manual Prompt", prompts),
    metadata: {
      prompt: prompts[0],
      prompts,
      promptSource: "manual",
      stylePresetId: String(normalizedStylePreset?.id || "").trim(),
      stylePrompt: String(normalizedStylePreset?.prompt || "").trim(),
      styleNegativePrompt: String(normalizedStylePreset?.negativePrompt || "").trim(),
      styleLabel: String(normalizedStylePreset?.label || "").trim(),
      customTag: customTag || "",
      aspectRatio,
      model: model || "",
      useNsfw: Boolean(useNsfw),
      ...(normalizedLora?.id
        ? {
            loraId: normalizedLora.id,
            loraName: normalizedLora.name,
            loraDisplayName: normalizedLora.displayName || normalizedLora.name,
            loraBackendFileName: normalizedLora.backendFileName || "",
            loraTrigger: String(normalizedLora.trigger || "").trim(),
            loraVisibility: normalizedLora.isPublic ? "public" : "private",
          }
        : {}),
    },
    ownerUserId,
  });

  if (appConfig.processRole === "worker" || appConfig.processRole === "all") {
    await startBatchGenerateJobExecution(job.id);
  } else {
    await notifyWorkerQueueKick();
  }

  return job;
}

function normalizeJobLoraInput(loras, legacyLora = null) {
  if (Array.isArray(loras) && loras.length > 0) {
    return loras
      .map((item) => ({
        id: String(item?.id || "").trim(),
        name: String(item?.name || "").trim(),
        displayName: String(item?.displayName || item?.name || "").trim(),
        backendFileName: String(item?.backendFileName || "").trim(),
        trigger: String(item?.trigger || "").trim(),
        visibility: item?.isPublic ? "public" : String(item?.visibility || "private").trim() || "private",
        weight: Number.isFinite(Number(item?.weight)) ? Number(item.weight) : 1,
      }))
      .filter((item) => item.id && item.backendFileName);
  }

  const normalizedLegacyLora = legacyLora && typeof legacyLora === "object" ? legacyLora : null;
  if (!normalizedLegacyLora?.id || !normalizedLegacyLora?.backendFileName) {
    return [];
  }

  return [
    {
      id: String(normalizedLegacyLora.id || "").trim(),
      name: String(normalizedLegacyLora.name || "").trim(),
      displayName: String(
        normalizedLegacyLora.displayName || normalizedLegacyLora.name || ""
      ).trim(),
      backendFileName: String(normalizedLegacyLora.backendFileName || "").trim(),
      trigger: String(normalizedLegacyLora.trigger || "").trim(),
      visibility: normalizedLegacyLora.isPublic ? "public" : "private",
      weight: Number.isFinite(Number(normalizedLegacyLora.weight))
        ? Number(normalizedLegacyLora.weight)
        : 1,
    },
  ];
}

function buildJobLoraMetadata(loras) {
  const normalizedLoras = normalizeJobLoraInput(loras);
  if (normalizedLoras.length === 0) {
    return {};
  }

  const primaryLora = normalizedLoras[0];
  const displaySummary = normalizedLoras
    .map((item) => item.displayName || item.name)
    .filter(Boolean)
    .join(", ");
  const triggerSummary = normalizedLoras
    .map((item) => String(item.trigger || "").trim())
    .filter(Boolean)
    .join(", ");

  return {
    loraId: primaryLora.id,
    loraName: primaryLora.name,
    loraDisplayName: displaySummary || primaryLora.displayName || primaryLora.name,
    loraBackendFileName: primaryLora.backendFileName || "",
    loraTrigger: triggerSummary,
    loraVisibility: primaryLora.visibility || "private",
    loraCount: normalizedLoras.length,
    loras: normalizedLoras,
  };
}

function getNormalizedJobLoras(job) {
  return normalizeJobLoraInput(job?.metadata?.loras, {
    id: job?.metadata?.loraId,
    name: job?.metadata?.loraName,
    displayName: job?.metadata?.loraDisplayName,
    backendFileName: job?.metadata?.loraBackendFileName,
    trigger: job?.metadata?.loraTrigger,
    isPublic: String(job?.metadata?.loraVisibility || "").trim() === "public",
    weight: 1,
  });
}

function summarizeJobLoraTriggers(loras, job = null) {
  const normalizedLoras = normalizeJobLoraInput(loras);
  if (normalizedLoras.length > 0) {
    return normalizedLoras
      .map((item) => String(item.trigger || "").trim())
      .filter(Boolean)
      .join(", ");
  }
  return String(job?.metadata?.loraTrigger || "").trim();
}

function normalizeScenarioTransitionLoras(transitions = []) {
  return (Array.isArray(transitions) ? transitions : []).map((transition) => ({
    ...transition,
    loras: normalizeJobLoraInput(transition?.loras),
  }));
}

function collectScenarioJobLorasFromTransitions(transitions = []) {
  const byKey = new Map();
  for (const transition of Array.isArray(transitions) ? transitions : []) {
    for (const lora of normalizeJobLoraInput(transition?.loras)) {
      const key = String(lora.id || lora.backendFileName || "").trim();
      if (!key) {
        continue;
      }
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, { ...lora });
        continue;
      }
      existing.weight = Math.max(Number(existing.weight) || 0, Number(lora.weight) || 0);
      const triggerParts = new Set(
        [existing.trigger, lora.trigger]
          .flatMap((value) => String(value || "").split(","))
          .map((value) => String(value || "").trim())
          .filter(Boolean)
      );
      existing.trigger = Array.from(triggerParts).join(", ");
    }
  }
  return Array.from(byKey.values());
}

function buildScenarioBridgeLoras(previousLoras = [], nextLoras = [], fallbackLoras = []) {
  const candidates = [];
  for (const source of [previousLoras, nextLoras]) {
    for (const lora of normalizeJobLoraInput(source)) {
      candidates.push(lora);
    }
  }
  const merged = collectScenarioJobLorasFromTransitions([{ loras: candidates }]);
  if (merged.length > 0) {
    return merged;
  }
  return normalizeJobLoraInput(fallbackLoras);
}

async function createI2VJob({
  imageFile,
  prompt,
  modelProfileId = "",
  aspectRatio,
  keepInputResolution = false,
  durationPreset = "short",
  audioMode = "none",
  generationProfileId = "standard",
  loras = [],
  lora = null,
  ownerUserId = "",
  sourceUploadCenterAssetId = "",
}) {
  const safeSourceImageName =
    path.basename(String(imageFile?.originalname || "").trim()) || "source.png";
  const normalizedPrompt = String(prompt || "").trim();
  const motionMode = normalizedPrompt ? "directed" : "auto";
  const duration = resolveI2VDurationPreset(durationPreset);
  const normalizedAudioMode = resolveI2VAudioMode(audioMode);
  const resolvedAspectRatio = await resolveVideoAspectRatioChoice(aspectRatio, imageFile.path, "16:9");
  const normalizedKeepInputResolution = keepInputResolution === true;
  const modelProfile = getI2VModelProfileConfig(modelProfileId);
  const normalizedGenerationProfileId = normalizeI2VGenerationProfileSelection(
    modelProfileId,
    duration.preset,
    generationProfileId
  );
  const generationProfile = resolveI2VGenerationProfile(
    normalizedGenerationProfileId,
    duration.preset
  );
  const normalizedLoras = normalizeJobLoraInput(loras, lora);
  const historicalEstimate = await estimateHistoricalI2VRuntime({
    modelProfileId,
    generationProfileId: generationProfile.profileId,
    durationPreset: duration.preset,
    aspectRatio: resolvedAspectRatio,
    audioMode: normalizedAudioMode,
  });
  const estimatedRuntimeSeconds = historicalEstimate?.seconds || estimateI2VRuntimeSeconds({
    durationPreset: duration.preset,
    audioMode: normalizedAudioMode,
    generationProfileId: generationProfile.profileId,
  });
  const normalizedEstimatedRuntimeSeconds =
    historicalEstimate?.seconds ||
    (String(modelProfile?.workflowVariant || "").trim() === "ltx_fp8_enhanced_i2v"
      ? Math.round(estimatedRuntimeSeconds * 2.4)
      : estimatedRuntimeSeconds);

  const job = await createBaseJob({
    type: "i2v",
    title: buildI2VJobTitle(safeSourceImageName),
    metadata: {
      prompt: normalizedPrompt,
      motionMode,
      modelProfileId: String(modelProfileId || "").trim(),
      requestedAspectRatio: String(aspectRatio || "").trim(),
      aspectRatio: resolvedAspectRatio,
      keepInputResolution: normalizedKeepInputResolution,
      sourceImageName: safeSourceImageName,
      sourceUploadCenterAssetId: String(sourceUploadCenterAssetId || "").trim(),
      durationPreset: duration.preset,
      durationSeconds: duration.seconds,
      audioMode: normalizedAudioMode,
      generationProfileId: generationProfile.profileId,
      fps: generationProfile.fps,
      frameCount: generationProfile.frameCount,
      estimatedRuntimeSeconds: normalizedEstimatedRuntimeSeconds,
      estimatedRuntimeBasis: historicalEstimate?.basis || "heuristic",
      estimatedRuntimeSamples: historicalEstimate?.samples || 0,
      ...buildJobLoraMetadata(normalizedLoras),
    },
    ownerUserId,
  });
  job.eta = buildI2VEtaSnapshot({
    totalEstimateSeconds: normalizedEstimatedRuntimeSeconds,
    audioMode: normalizedAudioMode,
    stageKey: "queued",
    basis: historicalEstimate?.basis || "heuristic",
    samples: historicalEstimate?.samples || 0,
  });
  await saveJob(job);

  const uploadDir = path.join(paths.uploadsDir, job.id);
  await ensureDir(uploadDir);
  const jobSourceImagePath = path.join(uploadDir, safeSourceImageName);
  await moveFileIntoPlace(imageFile.path, jobSourceImagePath);
  await mirrorJobSourceFile(job.id, safeSourceImageName, jobSourceImagePath);
  await ensureCaseContextForJob({
    job,
    sourceUploadCenterAssetId,
    sourceFiles: [{ path: jobSourceImagePath, name: safeSourceImageName }],
  });
  if (appConfig.processRole === "worker" || appConfig.processRole === "all") {
    await startI2VJobExecution(job.id);
  } else {
    await notifyWorkerQueueKick();
  }

  return job;
}

async function createI2VScenaryJob({
  imageFiles,
  transitionInputs,
  modelProfileId = "",
  aspectRatio,
  keepInputResolution = false,
  fps = 8,
  interpolationTargetFps = 0,
  loras = [],
  lora = null,
  ownerUserId = "",
  sourceUploadCenterAssetId = "",
}) {
  const sourceFiles = Array.isArray(imageFiles) ? imageFiles.filter(Boolean) : [];
  if (
    sourceFiles.length < I2V_SCENARY_MIN_SOURCE_IMAGES ||
    sourceFiles.length > I2V_SCENARY_MAX_SOURCE_IMAGES
  ) {
    throw new AppError(
      `I2V Scenary requires between ${I2V_SCENARY_MIN_SOURCE_IMAGES} and ${I2V_SCENARY_MAX_SOURCE_IMAGES} source images.`,
      400
    );
  }

  const expectedTransitionCount = Math.max(0, sourceFiles.length - 1);
  const transitions = Array.isArray(transitionInputs)
    ? transitionInputs.slice(0, expectedTransitionCount)
    : [];
  if (transitions.length !== expectedTransitionCount) {
    throw new AppError(`I2V Scenary requires exactly ${expectedTransitionCount} transitions.`, 400);
  }

  const safeFrameNames = sourceFiles.map((file, index) => {
    const originalName = path.basename(String(file?.originalname || "").trim());
    const extension = path.extname(originalName) || ".png";
    const baseName = path.basename(originalName || `frame-${index + 1}${extension}`, extension) || `frame-${index + 1}`;
    const normalizedBaseName = slugify(baseName, 40) || `frame-${String(index + 1).padStart(2, "0")}`;
    return `${String(index + 1).padStart(2, "0")}-${normalizedBaseName}${extension.toLowerCase()}`;
  });

  const resolvedAspectRatio = await resolveVideoAspectRatioChoice(
    aspectRatio,
    sourceFiles[0].path,
    "16:9"
  );
  const normalizedKeepInputResolution = keepInputResolution === true;
  const normalizedTransitions = normalizeScenarioTransitionLoras(
    transitions.map((transition, index) => ({
      index: index + 1,
      fromFrame: index + 1,
      toFrame: index + 2,
      durationSeconds: normalizeI2VScenaryDurationSeconds(transition?.durationSeconds),
      prompt: normalizeInlineText(transition?.prompt || ""),
      loras: transition?.loras,
    }))
  );
  const estimatedRuntimeSeconds = normalizedTransitions.reduce(
    (total, transition) => total + Math.max(45, transition.durationSeconds * 20),
    0
  );
  const normalizedLoras = normalizeJobLoraInput(loras, lora);
  const transitionSummaryLoras = collectScenarioJobLorasFromTransitions(normalizedTransitions);
  const scenarioSummaryLoras = transitionSummaryLoras.length > 0 ? transitionSummaryLoras : normalizedLoras;
  const normalizedFps = Math.max(8, Math.min(16, Math.floor(Number(fps) || 8)));
  const normalizedInterpolationTargetFps = normalizeI2VScenaryInterpolationTargetFps(interpolationTargetFps);
  const metadata = {
    modelProfileId: String(modelProfileId || "").trim(),
    requestedAspectRatio: String(aspectRatio || "").trim(),
    aspectRatio: resolvedAspectRatio,
    keepInputResolution: normalizedKeepInputResolution,
    sourceImageName: safeFrameNames[0],
    sourceUploadCenterAssetId: String(sourceUploadCenterAssetId || "").trim(),
    frameFileNames: safeFrameNames,
    frameCount: safeFrameNames.length,
    fps: normalizedFps,
    segmentJoinStyle: "smooth",
    crossfadeSeconds: 0.6,
    interpolationTargetFps: normalizedInterpolationTargetFps,
    bridgeClipMode: false,
    bridgeTrimSeconds: 1,
    bridgeDurationSeconds: 3,
    transitions: normalizedTransitions,
    estimatedRuntimeSeconds,
    estimatedRuntimeBasis: "heuristic",
    estimatedRuntimeSamples: 0,
  };
  Object.assign(metadata, buildJobLoraMetadata(scenarioSummaryLoras));

  const job = await createBaseJob({
    type: "i2v-scenary",
    title: buildI2VScenaryJobTitle(safeFrameNames[0]),
    metadata,
    ownerUserId,
  });
  await saveJob(job);

  const uploadDir = path.join(paths.uploadsDir, job.id);
  await ensureDir(uploadDir);
  const stagedFilePaths = [];
  for (let index = 0; index < sourceFiles.length; index += 1) {
    const file = sourceFiles[index];
    const safeFrameName = safeFrameNames[index];
    const destinationPath = path.join(uploadDir, safeFrameName);
    await moveFileIntoPlace(file.path, destinationPath);
    await mirrorJobSourceFile(job.id, safeFrameName, destinationPath);
    stagedFilePaths.push(destinationPath);
  }
  await ensureCaseContextForJob({
    job,
    sourceUploadCenterAssetId,
    sourceFiles: stagedFilePaths.map((filePath, index) => ({
      path: filePath,
      name: safeFrameNames[index] || path.basename(filePath),
    })),
  });

  if (appConfig.processRole === "worker") {
    await startI2VScenaryJobExecution(job.id);
  } else {
    await notifyWorkerQueueKick();
  }

  return job;
}

async function createI23DJob({
  imageFile,
  modelProfileId = "",
  shapeResolution = 3072,
  meshDetail = 256,
  surfaceThreshold = 0.6,
  ownerUserId = "",
  sourceUploadCenterAssetId = "",
}) {
  const safeSourceImageName =
    path.basename(String(imageFile?.originalname || "").trim()) || "source.png";
  const normalizedShapeResolution = resolveI23DShapeResolution(shapeResolution);
  const normalizedMeshDetail = resolveI23DMeshDetail(meshDetail);
  const normalizedSurfaceThreshold = resolveI23DSurfaceThreshold(surfaceThreshold);
  const estimatedRuntimeSeconds = estimateI23DRuntimeSeconds({
    shapeResolution: normalizedShapeResolution,
    meshDetail: normalizedMeshDetail,
  });

  const job = await createBaseJob({
    type: "i23d",
    title: buildI23DJobTitle(safeSourceImageName),
    metadata: {
      modelProfileId: String(modelProfileId || "").trim(),
      sourceImageName: safeSourceImageName,
      sourceUploadCenterAssetId: String(sourceUploadCenterAssetId || "").trim(),
      shapeResolution: normalizedShapeResolution,
      meshDetail: normalizedMeshDetail,
      surfaceThreshold: normalizedSurfaceThreshold,
      estimatedRuntimeSeconds,
    },
    ownerUserId,
  });
  await saveJob(job);

  const uploadDir = path.join(paths.uploadsDir, job.id);
  await ensureDir(uploadDir);
  const jobSourceImagePath = path.join(uploadDir, safeSourceImageName);
  await moveFileIntoPlace(imageFile.path, jobSourceImagePath);
  await mirrorJobSourceFile(job.id, safeSourceImageName, jobSourceImagePath);
  await ensureCaseContextForJob({
    job,
    sourceUploadCenterAssetId,
    sourceFiles: [{ path: jobSourceImagePath, name: safeSourceImageName }],
  });
  if (appConfig.processRole === "worker" || appConfig.processRole === "all") {
    await startI23DJobExecution(job.id);
  } else {
    await notifyWorkerQueueKick();
  }

  return job;
}

async function createT23DJob({
  prompt,
  modelProfileId = "",
  shapeResolution = 3072,
  meshDetail = 256,
  surfaceThreshold = 0.6,
  ownerUserId = "",
}) {
  const normalizedPrompt = normalizeInlineText(prompt);
  if (!normalizedPrompt) {
    throw new AppError("Prompt is required.", 400);
  }
  const normalizedShapeResolution = resolveI23DShapeResolution(shapeResolution);
  const normalizedMeshDetail = resolveI23DMeshDetail(meshDetail);
  const normalizedSurfaceThreshold = resolveI23DSurfaceThreshold(surfaceThreshold);
  const estimatedRuntimeSeconds =
    estimateI23DRuntimeSeconds({
      shapeResolution: normalizedShapeResolution,
      meshDetail: normalizedMeshDetail,
    });

  const job = await createBaseJob({
    type: "t23d",
    title: buildT23DJobTitle(normalizedPrompt),
    metadata: {
      prompt: normalizedPrompt,
      modelProfileId: String(modelProfileId || "").trim(),
      shapeResolution: normalizedShapeResolution,
      meshDetail: normalizedMeshDetail,
      surfaceThreshold: normalizedSurfaceThreshold,
      estimatedRuntimeSeconds,
    },
    ownerUserId,
  });
  await saveJob(job);

  if (appConfig.processRole === "worker" || appConfig.processRole === "all") {
    await startT23DJobExecution(job.id);
  } else {
    await notifyWorkerQueueKick();
  }

  return job;
}

function responseFileNameFromImage(fileName) {
  return String(fileName).replace(
    /_result\.(png|jpg|jpeg|webp|bmp)$/i,
    "_response.json"
  );
}

function thumbnailFileNameFromImage(fileName) {
  return String(fileName).replace(
    /_result\.(png|jpg|jpeg|webp|bmp)$/i,
    "_thumb.jpg"
  );
}

function buildCleanupCandidateLabelPrefix(commandId = "") {
  const commandSlug = slugify(commandId || randomUUID(), 24) || randomUUID().slice(0, 8);
  return `cleanup_candidate_${Date.now()}_${commandSlug}`;
}

function buildExpandVariantLabelPrefix(index, prompt, suffix = "") {
  const base = `${String(index).padStart(3, "0")}_${classifyExpandPrompt(prompt)}_${slugify(prompt, 50)}`;
  return suffix ? `${base}_${suffix}` : base;
}

async function pathExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

async function moveVariantFiles(candidateVariant, destinationDir, labelPrefix) {
  await ensureDir(destinationDir);
  const destinationOutputFile = path.join(destinationDir, `${labelPrefix}_result.png`);
  const destinationResponseFile = path.join(destinationDir, `${labelPrefix}_response.json`);
  await fs.rename(candidateVariant.outputFile, destinationOutputFile);
  if (candidateVariant.responseFile) {
    await fs.rename(candidateVariant.responseFile, destinationResponseFile);
  }
  return {
    ...candidateVariant,
    outputFile: destinationOutputFile,
    responseFile: candidateVariant.responseFile ? destinationResponseFile : null,
  };
}

async function replaceVariantFiles(candidateVariant, targetVariant) {
  const destinationOutputFile = String(targetVariant?.outputFile || "").trim();
  if (!destinationOutputFile) {
    throw new AppError("Target variant is missing an output path.", 500);
  }

  const destinationResponseFile = String(
    targetVariant?.responseFile || responseFileNameFromImage(destinationOutputFile)
  ).trim();

  await ensureDir(path.dirname(destinationOutputFile));
  await fs.rename(candidateVariant.outputFile, destinationOutputFile);
  if (candidateVariant.responseFile) {
    await fs.rename(candidateVariant.responseFile, destinationResponseFile);
  }

  return {
    ...candidateVariant,
    index: Number.isInteger(targetVariant?.index)
      ? targetVariant.index
      : candidateVariant.index,
    outputFile: destinationOutputFile,
    responseFile: candidateVariant.responseFile ? destinationResponseFile : null,
  };
}

async function buildUniqueVariantLabelPrefix(outputDir, index, prompt, preferredSuffix = "") {
  const basePrefix = buildExpandVariantLabelPrefix(index, prompt, preferredSuffix);
  let candidatePrefix = basePrefix;
  let counter = 2;

  while (
    await pathExists(path.join(outputDir, `${candidatePrefix}_result.png`)) ||
    await pathExists(path.join(outputDir, `${candidatePrefix}_response.json`))
  ) {
    candidatePrefix = `${basePrefix}_alt${counter}`;
    counter += 1;
  }

  return candidatePrefix;
}

async function removeVariantFiles(variant) {
  await Promise.all([
    variant?.outputFile ? fs.rm(variant.outputFile, { force: true }) : Promise.resolve(),
    variant?.thumbnailOutputFile ? fs.rm(variant.thumbnailOutputFile, { force: true }) : Promise.resolve(),
    variant?.responseFile ? fs.rm(variant.responseFile, { force: true }) : Promise.resolve(),
  ]);
}

function formatRetryError(error) {
  if (!error) {
    return {
      message: "Retry failed.",
      details: null,
    };
  }

  const details =
    typeof error.details === "string"
      ? error.details
      : error.details
        ? JSON.stringify(error.details, null, 2)
        : null;

  return {
    message: error.message || "Retry failed.",
    details,
  };
}

function buildRetryPreviewKey(jobId, originalImagePath) {
  return `${jobId}:${path.resolve(originalImagePath)}`;
}

function buildJobErrorDetails(code, extra = null) {
  const details = { code: String(code || "UNKNOWN_ERROR").trim() || "UNKNOWN_ERROR" };
  if (extra && typeof extra === "object") {
    for (const [key, value] of Object.entries(extra)) {
      details[key] = value;
    }
  }
  return details;
}

function ensureCleanupReviewMeta(job) {
  const current = job?.result?.cleanupReview;
  if (!current || typeof current !== "object") {
    return {
      prompt: "",
      candidates: [],
      state: "idle",
      approved: false,
      acceptedAt: "",
      acceptedOutputFile: "",
      activeCommandId: "",
      acceptedCommandIds: [],
      lastAcceptedCandidateId: "",
      lastAcceptCommandId: "",
      error: "",
      details: null,
    };
  }

  const normalizedState = String(current.state || "idle").trim() || "idle";
  const normalizedApproved =
    Boolean(current.approved) || normalizedState.toLowerCase() === "accepted";
  return {
    prompt: String(current.prompt || "").trim(),
    candidates: Array.isArray(current.candidates) ? current.candidates : [],
    state: normalizedState,
    approved: normalizedApproved,
    acceptedAt: String(current.acceptedAt || "").trim(),
    acceptedOutputFile: String(current.acceptedOutputFile || "").trim(),
    activeCommandId: String(current.activeCommandId || "").trim(),
    acceptedCommandIds: Array.isArray(current.acceptedCommandIds) ? current.acceptedCommandIds : [],
    lastAcceptedCandidateId: String(current.lastAcceptedCandidateId || "").trim(),
    lastAcceptCommandId: String(current.lastAcceptCommandId || "").trim(),
    error: String(current.error || "").trim(),
    details: current.details || null,
  };
}

function isCleanupReviewApproved(reviewMeta) {
  if (!reviewMeta || typeof reviewMeta !== "object") {
    return false;
  }
  if (reviewMeta.approved === true) {
    return true;
  }
  return String(reviewMeta.state || "").trim().toLowerCase() === "accepted";
}

async function withCleanupReviewLock(jobId, callback) {
  const normalizedJobId = String(jobId || "").trim();
  if (!normalizedJobId) {
    return callback();
  }

  const redis = getRedis();
  let acquired = false;
  const key = `${CLEANUP_REVIEW_LOCK_PREFIX}${normalizedJobId}`;
  const ownerToken = randomUUID();
  try {
    if (!redis.isOpen) {
      await redis.connect();
    }
    const lockResult = await redis.set(key, ownerToken, {
      NX: true,
      PX: CLEANUP_REVIEW_LOCK_TTL_MS,
    });
    acquired = lockResult === "OK";
  } catch (error) {
    console.warn("[cleanup-review] redis lock unavailable, continuing without distributed lock.");
    console.warn(error?.message || error);
  }

  if (!acquired) {
    throw new AppError(
      "Cleanup review is currently busy. Retry in a moment.",
      409,
      buildJobErrorDetails("CLEANUP_REVIEW_LOCKED")
    );
  }

  try {
    return await callback();
  } finally {
    try {
      const currentOwner = await redis.get(key);
      if (currentOwner === ownerToken) {
        await redis.del(key);
      }
    } catch {
      // best effort
    }
  }
}

function normalizePendingRetryEntry(entry) {
  if (!entry || typeof entry !== "object") {
    return null;
  }
  const originalOutputFile = String(entry.originalOutputFile || "").trim();
  const candidateOutputFile = String(entry.candidateOutputFile || "").trim();
  const prompt = String(entry.prompt || "").trim();
  if (!originalOutputFile || !candidateOutputFile || !prompt) {
    return null;
  }
  return {
    originalOutputFile,
    candidateOutputFile,
    prompt,
    createdAt: String(entry.createdAt || "").trim() || new Date().toISOString(),
  };
}

function buildDeterministicCleanupCandidateId(candidateOutputFile, prompt, commandId = "") {
  const seed = [
    String(candidateOutputFile || "").trim(),
    String(prompt || "").trim(),
    String(commandId || "").trim(),
  ].join("|");
  const digest = createHash("sha1").update(seed).digest("hex");
  return `legacy-${digest.slice(0, 24)}`;
}

function normalizeCleanupCandidateEntry(entry, fallbackPrompt) {
  if (!entry || typeof entry !== "object") {
    return null;
  }
  const candidateOutputFile = String(entry.candidateOutputFile || "").trim();
  const commandId = String(entry.commandId || "").trim();
  const prompt = String(entry.prompt || fallbackPrompt || "").trim();
  if (!candidateOutputFile || !prompt) {
    return null;
  }
  const candidateId =
    String(entry.id || entry.candidateId || "").trim() ||
    buildDeterministicCleanupCandidateId(candidateOutputFile, prompt, commandId);
  const createdAt =
    String(entry.createdAt || entry.updatedAt || "").trim() ||
    "1970-01-01T00:00:00.000Z";
  return {
    id: candidateId,
    candidateOutputFile,
    prompt,
    createdAt,
    commandId,
  };
}

function getCleanupCandidateEntries(cleanupReview, fallbackPrompt) {
  if (!cleanupReview || typeof cleanupReview !== "object") {
    return [];
  }

  if (Object.prototype.hasOwnProperty.call(cleanupReview, "candidates") && Array.isArray(cleanupReview.candidates) && cleanupReview.candidates.length === 0) {
    return [];
  }

  const normalizedCandidates = Array.isArray(cleanupReview.candidates)
    ? cleanupReview.candidates
        .map((candidate) => normalizeCleanupCandidateEntry(candidate, fallbackPrompt))
        .filter(Boolean)
    : [];
  if (normalizedCandidates.length) {
    return normalizedCandidates;
  }

  const legacyCandidate = normalizeCleanupCandidateEntry(cleanupReview, fallbackPrompt);
  return legacyCandidate ? [legacyCandidate] : [];
}

async function buildCandidateVariantFromPath(job, targetVariant, candidatePath, prompt) {
  const candidateResponsePath = responseFileNameFromImage(candidatePath);
  const { imageUrl, responseFile } = await readImageUrlFromResponseFile(candidateResponsePath);
  return {
    index: targetVariant.index,
    prompt,
    finalPrompt: combineExpandPrompt(
      String(job.metadata?.stylePrompt || "").trim(),
      String(job.metadata?.systemPrompt || "").trim(),
      String(job.metadata?.loraTrigger || "").trim(),
      String(job.metadata?.customTag || ""),
      prompt
    ),
    category: classifyExpandPrompt(prompt),
    imageUrl,
    outputFile: candidatePath,
    responseFile,
  };
}

async function listPendingRetryEntries(job, targetVariant) {
  const inlineEntries = getPendingRetries(job.result)
    .filter((entry) => isSameResolvedPath(entry?.originalOutputFile, targetVariant.outputFile))
    .map(normalizePendingRetryEntry)
    .filter(Boolean);

  const existingInlineEntries = [];
  for (const entry of inlineEntries) {
    if (await pathExists(entry.candidateOutputFile)) {
      existingInlineEntries.push(entry);
    }
  }

  if (existingInlineEntries.length) {
    existingInlineEntries.sort((left, right) => new Date(right.createdAt) - new Date(left.createdAt));
    return existingInlineEntries.slice(0, 5);
  }

  const retryDir = retryCandidatesDirForJob(job.id);
  const prefix = `${String(targetVariant.index).padStart(3, "0")}_`;
  let entries = [];
  try {
    entries = await fs.readdir(retryDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") {
      return [];
    }
    throw error;
  }

  const candidates = entries
    .filter((entry) => entry.isFile() && entry.name.startsWith(prefix) && entry.name.endsWith("_result.png"))
    .map((entry) => path.join(retryDir, entry.name));
  if (!candidates.length) {
    return [];
  }

  const stats = await Promise.all(
    candidates.map(async (candidatePath) => ({
      candidatePath,
      stat: await fs.stat(candidatePath),
    }))
  );
  stats.sort((left, right) => right.stat.mtimeMs - left.stat.mtimeMs);
  return stats.slice(0, 5).map(({ candidatePath, stat }) => ({
    originalOutputFile: targetVariant.outputFile,
    candidateOutputFile: candidatePath,
    prompt: targetVariant.prompt,
    createdAt: new Date(stat.mtimeMs || Date.now()).toISOString(),
  }));
}

async function buildRetryPreviewState(job, targetVariant) {
  const pendingEntries = await listPendingRetryEntries(job, targetVariant);
  if (!pendingEntries.length) {
    return null;
  }

  const candidateVariants = [];
  for (const entry of pendingEntries) {
    candidateVariants.push(
      await buildCandidateVariantFromPath(
        job,
        targetVariant,
        entry.candidateOutputFile,
        entry.prompt || targetVariant.prompt
      )
    );
  }
  return {
    status: "ready",
    originalVariant: targetVariant,
    candidateVariant: candidateVariants[0] || null,
    candidateVariants,
  };
}

async function removePendingRetryCandidates(job, targetVariant, options = {}) {
  const onlyPaths = Array.isArray(options.onlyCandidateOutputFiles)
    ? options.onlyCandidateOutputFiles.map((item) => path.resolve(String(item || "")))
    : null;
  const pendingEntries = await listPendingRetryEntries(job, targetVariant);
  if (!pendingEntries.length) {
    return job;
  }

  const entriesToRemove = onlyPaths
    ? pendingEntries.filter((entry) => onlyPaths.includes(path.resolve(entry.candidateOutputFile)))
    : pendingEntries;

  for (const pendingEntry of entriesToRemove) {
    const candidateVariant = await buildCandidateVariantFromPath(
      job,
      targetVariant,
      pendingEntry.candidateOutputFile,
      pendingEntry.prompt || targetVariant.prompt
    );
    await removeVariantFiles(candidateVariant);
  }

  return clearJobPendingRetry(
    job,
    targetVariant.outputFile,
    onlyPaths ? entriesToRemove.map((entry) => entry.candidateOutputFile) : null
  );
}

async function updateJobPendingRetry(job, pendingEntry) {
  const normalizedEntry = normalizePendingRetryEntry(pendingEntry);
  if (!normalizedEntry) {
    throw new AppError("Retry candidate metadata is invalid.", 500);
  }
  const allEntries = getPendingRetries(job.result)
    .map(normalizePendingRetryEntry)
    .filter(Boolean);
  const pendingRetries = allEntries.filter(
    (entry) => !isSameResolvedPath(entry.originalOutputFile, normalizedEntry.originalOutputFile)
  );

  const sortedTargetEntries = [
    ...allEntries.filter((entry) => isSameResolvedPath(entry.originalOutputFile, normalizedEntry.originalOutputFile)),
    normalizedEntry,
  ]
    .sort((left, right) => new Date(right.createdAt) - new Date(left.createdAt))
  const targetEntries = sortedTargetEntries.slice(0, 5);
  const droppedEntries = sortedTargetEntries.slice(5);

  for (const droppedEntry of droppedEntries) {
    await removeCandidateFilesByPath(droppedEntry.candidateOutputFile);
  }

  pendingRetries.push(...targetEntries);
  const nextResult = {
    ...job.result,
    pendingRetries,
  };
  const updatedJob = await updateJob(job.id, {
    result: nextResult,
    error: null,
  });
  return updatedJob;
}

async function clearJobPendingRetry(job, originalOutputFile, onlyCandidateOutputFiles = null) {
  const onlyPaths = Array.isArray(onlyCandidateOutputFiles)
    ? onlyCandidateOutputFiles.map((item) => path.resolve(String(item || "")))
    : null;
  const pendingRetries = getPendingRetries(job.result)
    .map(normalizePendingRetryEntry)
    .filter(Boolean)
    .filter((entry) => {
      if (!isSameResolvedPath(entry.originalOutputFile, originalOutputFile)) {
        return true;
      }
      if (!onlyPaths) {
        return false;
      }
      return !onlyPaths.includes(path.resolve(entry.candidateOutputFile));
    });
  return updateJob(job.id, {
    result: {
      ...job.result,
      pendingRetries,
    },
  });
}

function normalizeRelativeAssetPath(assetPath) {
  if (typeof assetPath !== "string") {
    return null;
  }
  const normalized = path.posix.normalize(String(assetPath).trim().replace(/\\/g, "/"));
  if (!normalized || normalized === "." || normalized.startsWith("/") || normalized.startsWith("../")) {
    return null;
  }
  if (normalized.split("/").some((segment) => segment === "..")) {
    return null;
  }
  return normalized;
}

function isSameResolvedPath(leftPath, rightPath) {
  if (!leftPath || !rightPath) {
    return false;
  }
  return path.resolve(leftPath) === path.resolve(rightPath);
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
  return [stylePrompt, trigger, tag, prompt].filter(Boolean).join(", ");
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

function inferOriginalOutputFileFromPendingRetries(job, candidatePaths = []) {
  const normalizedCandidatePaths = candidatePaths
    .map((item) => String(item || "").trim())
    .filter(Boolean)
    .map((item) => path.resolve(item));

  if (!normalizedCandidatePaths.length) {
    return "";
  }

  const pendingRetries = getPendingRetries(job?.result)
    .map(normalizePendingRetryEntry)
    .filter(Boolean);

  const match = pendingRetries.find((entry) =>
    normalizedCandidatePaths.some((candidatePath) =>
      isSameResolvedPath(entry?.candidateOutputFile, candidatePath)
    )
  );

  return String(match?.originalOutputFile || "").trim();
}

function classifyExpandPrompt(prompt) {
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

function extractImageUrlFromResponsePayload(responseJson) {
  if (Array.isArray(responseJson?.data)) {
    for (const item of responseJson.data) {
      if (item && typeof item.url === "string" && item.url) {
        return item.url;
      }
    }
  }
  if (typeof responseJson?.url === "string" && responseJson.url) {
    return responseJson.url;
  }
  return null;
}

async function readImageUrlFromResponseFile(responsePath) {
  try {
    const responseRaw = await fs.readFile(responsePath, "utf8");
    const responseJson = JSON.parse(responseRaw);
    return {
      imageUrl: extractImageUrlFromResponsePayload(responseJson),
      responseFile: responsePath,
    };
  } catch {
    return {
      imageUrl: null,
      responseFile: null,
    };
  }
}

function buildCleanupReviewKey(jobId) {
  return String(jobId || "");
}

async function buildCleanupResultFromPath(candidatePath, prompt, metadata = {}) {
  const candidateResponsePath = responseFileNameFromImage(candidatePath);
  const candidateThumbnailPath = thumbnailFileNameFromImage(candidatePath);
  const { imageUrl, responseFile } = await readImageUrlFromResponseFile(candidateResponsePath);
  return {
    id: String(metadata.id || "").trim() || randomUUID(),
    prompt: String(prompt || "").trim() || "cleanup",
    imageUrl,
    outputFile: candidatePath,
    thumbnailOutputFile: (await pathExists(candidateThumbnailPath)) ? candidateThumbnailPath : null,
    responseFile,
    commandId: String(metadata.commandId || "").trim(),
    createdAt: String(metadata.createdAt || "").trim() || new Date().toISOString(),
  };
}

async function getCleanupReviewSourceImagePath(job) {
  const sourceImageName = String(job?.metadata?.sourceImageName || "").trim();
  if (!sourceImageName) {
    return null;
  }

  const sourceImagePath = path.join(uploadDirForJob(job.id), sourceImageName);
  if (await pathExists(sourceImagePath)) {
    return sourceImagePath;
  }
  return null;
}

async function buildCleanupReviewState(job) {
  const rawEntry = job?.result?.cleanupReview;
  const entry = ensureCleanupReviewMeta(job);
  if (isCleanupReviewApproved(entry)) {
    return null;
  }
  const promptFallback = job?.metadata?.cleanupPrompt || "cleanup";
  const inlineEntries = getCleanupCandidateEntries(rawEntry, promptFallback);

  if (!inlineEntries.length) {
    return null;
  }

  const existingEntries = [];
  for (const cleanupEntry of inlineEntries) {
    if (await pathExists(cleanupEntry.candidateOutputFile)) {
      existingEntries.push(cleanupEntry);
    }
  }
  if (!existingEntries.length) {
    return null;
  }

  const sourceImagePath = await getCleanupReviewSourceImagePath(job);
  const candidates = [];
  for (const cleanupEntry of existingEntries.sort((left, right) => new Date(right.createdAt) - new Date(left.createdAt)).slice(0, 5)) {
    candidates.push(
      await buildCleanupResultFromPath(
        cleanupEntry.candidateOutputFile,
        cleanupEntry.prompt || promptFallback,
        {
          id: cleanupEntry.id,
          commandId: cleanupEntry.commandId,
          createdAt: cleanupEntry.createdAt,
        }
      )
    );
  }

  return {
    status: "ready",
    prompt: existingEntries[0]?.prompt || "",
    sourceImagePath,
    candidate: candidates[0] || null,
    candidates,
    activeCommandId: entry.activeCommandId || "",
    acceptedCommandIds: Array.isArray(entry.acceptedCommandIds) ? entry.acceptedCommandIds : [],
    state: entry.state || "ready",
  };
}

async function removeCleanupReviewCandidate(job, options = {}) {
  const cleanupReview = job?.result?.cleanupReview;
  const reviewMeta = ensureCleanupReviewMeta(job);
  const onlyPaths = Array.isArray(options.onlyCandidateOutputFiles)
    ? options.onlyCandidateOutputFiles.map((item) => path.resolve(String(item || "")))
    : null;
  const promptFallback = job?.metadata?.cleanupPrompt || "cleanup";
  const inlineEntries = getCleanupCandidateEntries(cleanupReview, promptFallback);
  if (!inlineEntries.length) {
    return job;
  }

  const entriesToRemove = onlyPaths
    ? inlineEntries.filter((entry) => onlyPaths.includes(path.resolve(entry.candidateOutputFile)))
    : inlineEntries;
  for (const cleanupEntry of entriesToRemove) {
    const candidate = await buildCleanupResultFromPath(
      cleanupEntry.candidateOutputFile,
      cleanupEntry.prompt || promptFallback
    );
    await removeVariantFiles(candidate);
  }

  const remainingEntries = inlineEntries.filter((entry) => {
    if (!onlyPaths) {
      return false;
    }
    return !onlyPaths.includes(path.resolve(entry.candidateOutputFile));
  });

  return updateJob(job.id, {
    result: {
      ...(job.result || {}),
      cleanupReview: remainingEntries.length
        ? {
            prompt: remainingEntries[0].prompt,
            candidates: remainingEntries,
            state: reviewMeta.state || "ready",
            approved: false,
            acceptedAt: "",
            acceptedOutputFile: "",
            activeCommandId: reviewMeta.activeCommandId || "",
            acceptedCommandIds: Array.isArray(reviewMeta.acceptedCommandIds)
              ? reviewMeta.acceptedCommandIds
              : [],
            lastAcceptedCandidateId: reviewMeta.lastAcceptedCandidateId || "",
            lastAcceptCommandId: reviewMeta.lastAcceptCommandId || "",
          }
        : null,
    },
  });
}

async function collectExistingBatchItems({ outputDir, prompts, stylePrompt, loraTrigger, customTag, aspectRatio }) {
  const itemsByIndex = new Map();

  let entries = [];
  try {
    entries = await fs.readdir(outputDir, { withFileTypes: true });
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
  }

  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }

    const match = BATCH_RESULT_FILE_REGEX.exec(entry.name);
    if (!match) {
      continue;
    }

    const index = Number(match[1]);
    if (!Number.isInteger(index) || index < 1 || index > prompts.length) {
      continue;
    }
    if (itemsByIndex.has(index)) {
      continue;
    }

    const prompt = prompts[index - 1];
    const outputFile = path.join(outputDir, entry.name);
    const responsePath = path.join(outputDir, responseFileNameFromImage(entry.name));
    const { imageUrl, responseFile } = await readImageUrlFromResponseFile(responsePath);

    itemsByIndex.set(index, {
      index,
      prompt,
      finalPrompt: combinePrompt(stylePrompt, loraTrigger, customTag, prompt),
      aspectRatio,
      imageUrl,
      outputFile,
      responseFile,
    });
  }

  return [...itemsByIndex.values()].sort((a, b) => a.index - b.index);
}

async function collectExistingExpandState({ outputDir, prompts, stylePrompt, systemPrompt, loraTrigger, customTag }) {
  const cleanupDir = path.join(outputDir, "cleanup");
  const variantsDir = path.join(outputDir, "variants");

  let cleanupResult = null;
  const cleanupOutputFile = path.join(cleanupDir, "cleanup_result.png");
  const cleanupThumbnailFile = path.join(cleanupDir, "cleanup_thumb.jpg");
  const cleanupResponsePath = path.join(cleanupDir, "cleanup_response.json");
  try {
    await fs.access(cleanupOutputFile);
    const { imageUrl, responseFile } = await readImageUrlFromResponseFile(cleanupResponsePath);
    cleanupResult = {
      prompt: "cleanup",
      imageUrl,
      outputFile: cleanupOutputFile,
      thumbnailOutputFile: (await pathExists(cleanupThumbnailFile)) ? cleanupThumbnailFile : null,
      responseFile,
    };
  } catch {
    cleanupResult = null;
  }

  const variantsByIndex = new Map();

  let entries = [];
  try {
    entries = await fs.readdir(variantsDir, { withFileTypes: true });
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
  }

  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }

    const match = EXPAND_VARIANT_RESULT_FILE_REGEX.exec(entry.name);
    if (!match) {
      continue;
    }

    const index = Number(match[1]);
    if (!Number.isInteger(index) || index < 1 || index > prompts.length) {
      continue;
    }
    if (variantsByIndex.has(index)) {
      continue;
    }

    const prompt = prompts[index - 1];
    const outputFile = path.join(variantsDir, entry.name);
    const responsePath = path.join(variantsDir, responseFileNameFromImage(entry.name));
    const { imageUrl, responseFile } = await readImageUrlFromResponseFile(responsePath);

    variantsByIndex.set(index, {
      index,
      prompt,
      finalPrompt: combineExpandPrompt(stylePrompt, systemPrompt, loraTrigger, customTag, prompt),
      category: classifyExpandPrompt(prompt),
      imageUrl,
      outputFile,
      responseFile,
    });
  }

  return {
    cleanupResult,
    existingVariants: [...variantsByIndex.values()].sort((a, b) => a.index - b.index),
  };
}

async function deleteJobImage(jobId, imageFileName) {
  if (activeJobs.has(jobId)) {
    throw new AppError("Cannot delete images from a running job.", 409);
  }

  const job = await getJob(jobId);
  const relativeImagePath = normalizeRelativeAssetPath(imageFileName);
  if (!relativeImagePath) {
    throw new AppError("Asset not found.", 404);
  }

  const outputDirResolved = path.resolve(job.outputDir);
  const imagePath = path.resolve(path.join(outputDirResolved, relativeImagePath));
  if (!imagePath.startsWith(`${outputDirResolved}${path.sep}`)) {
    throw new AppError("Asset not found.", 404);
  }

  const relativeResponsePath = responseFileNameFromImage(relativeImagePath);
  const responsePath = path.resolve(path.join(outputDirResolved, relativeResponsePath));
  const canDeleteResponsePath =
    relativeResponsePath !== relativeImagePath &&
    responsePath.startsWith(`${outputDirResolved}${path.sep}`);

  await Promise.all([
    fs.rm(imagePath, { force: true }),
    canDeleteResponsePath ? fs.rm(responsePath, { force: true }) : Promise.resolve(),
    markJobArtifactDeleted(jobId, relativeImagePath).catch(() => 0),
  ]);

  if (!job.result || typeof job.result !== "object") {
    return;
  }

  if (job.type === "generate-solo") {
    if (!isSameResolvedPath(job.result.outputFile, imagePath)) {
      return;
    }
    const nextResult = { ...job.result };
    delete nextResult.outputFile;
    delete nextResult.imageUrl;
    delete nextResult.responseFile;
    await updateJob(jobId, { result: nextResult });
    return;
  }

  if (job.type === "generate-batch" && Array.isArray(job.result.items)) {
    const remainingItems = job.result.items.filter(
      (item) => !isSameResolvedPath(item?.outputFile, imagePath)
    );
    const nextResult = await refreshJobArtifacts(job, {
      ...job.result,
      items: remainingItems,
    });
    await updateJob(jobId, {
      result: nextResult,
    });
    return;
  }

  if (job.type === "expand") {
    const nextResult = { ...job.result };
    let changed = false;

    if (nextResult.cleanup && isSameResolvedPath(nextResult.cleanup.outputFile, imagePath)) {
      nextResult.cleanup = null;
      changed = true;
    }

    if (Array.isArray(nextResult.variants)) {
      const nextVariants = nextResult.variants.filter(
        (item) => !isSameResolvedPath(item?.outputFile, imagePath)
      );
      if (nextVariants.length !== nextResult.variants.length) {
        nextResult.variants = nextVariants;
        changed = true;
      }
    }

    if (changed) {
      const refreshedResult = await refreshJobArtifacts(job, nextResult);
      await updateJob(jobId, { result: refreshedResult });
    }
  }
}

async function replaceJobImageFromCanvas(jobId, imageFileName, replacementFilePath, options = {}) {
  if (activeJobs.has(jobId)) {
    throw new AppError("Cannot replace images in a running job.", 409);
  }

  const job = await getJob(jobId);
  if (
    job.status === "queued" ||
    job.status === "queued_for_review" ||
    job.status === "running" ||
    job.status === "retained" ||
    job.status === "awaiting_cleanup_review"
  ) {
    throw new AppError("This job cannot be edited in its current state.", 409);
  }

  const relativeImagePath = normalizeRelativeAssetPath(imageFileName);
  if (!relativeImagePath) {
    throw new AppError("Asset not found.", 404);
  }

  const outputDirResolved = path.resolve(job.outputDir);
  const imagePath = path.resolve(path.join(outputDirResolved, relativeImagePath));
  if (!imagePath.startsWith(`${outputDirResolved}${path.sep}`)) {
    throw new AppError("Asset not found.", 404);
  }

  const relativeResponsePath = responseFileNameFromImage(relativeImagePath);
  const responsePath = path.resolve(path.join(outputDirResolved, relativeResponsePath));
  const canDeleteResponsePath =
    relativeResponsePath !== relativeImagePath &&
    responsePath.startsWith(`${outputDirResolved}${path.sep}`);

  await ensureDir(path.dirname(imagePath));
  await fs.copyFile(replacementFilePath, imagePath);
  if (canDeleteResponsePath) {
    await fs.rm(responsePath, { force: true }).catch(() => null);
  }

  if (!job.result || typeof job.result !== "object") {
    return job;
  }

  const editedBy = String(options.username || "").trim();
  const editedAt = new Date().toISOString();

  if (job.type === "generate-solo") {
    if (!isSameResolvedPath(job.result.outputFile, imagePath)) {
      throw new AppError("Asset not found.", 404);
    }
    const nextResult = await refreshJobArtifacts(job, {
      ...job.result,
      outputFile: imagePath,
      imageUrl: null,
      responseFile: null,
      editedInCanvasAt: editedAt,
      editedInCanvasBy: editedBy || null,
    });
    const updatedJob = await updateJob(jobId, { result: nextResult });
    await recordCanvasCaseArtifact(updatedJob, {
      localPath: imagePath,
      outputRelativePath: relativeImagePath,
      editedAt,
      editedBy,
    }).catch((error) => {
      console.warn(`[case] failed to record canvas artifact for job ${jobId}`, error);
    });
    return updatedJob;
  }

  if (job.type === "generate-batch" && Array.isArray(job.result.items)) {
    let found = false;
    const nextItems = job.result.items.map((item) => {
      if (!isSameResolvedPath(item?.outputFile, imagePath)) {
        return item;
      }
      found = true;
      return {
        ...item,
        outputFile: imagePath,
        imageUrl: null,
        responseFile: null,
        editedInCanvasAt: editedAt,
        editedInCanvasBy: editedBy || null,
      };
    });
    if (!found) {
      throw new AppError("Asset not found.", 404);
    }
    const nextResult = await refreshJobArtifacts(job, {
      ...job.result,
      items: nextItems,
    });
    const updatedJob = await updateJob(jobId, { result: nextResult });
    await recordCanvasCaseArtifact(updatedJob, {
      localPath: imagePath,
      outputRelativePath: relativeImagePath,
      editedAt,
      editedBy,
    }).catch((error) => {
      console.warn(`[case] failed to record canvas artifact for job ${jobId}`, error);
    });
    return updatedJob;
  }

  if (job.type === "expand") {
    let found = false;
    const nextResult = { ...job.result };

    if (nextResult.cleanup && isSameResolvedPath(nextResult.cleanup.outputFile, imagePath)) {
      nextResult.cleanup = {
        ...nextResult.cleanup,
        outputFile: imagePath,
        imageUrl: null,
        responseFile: null,
        editedInCanvasAt: editedAt,
        editedInCanvasBy: editedBy || null,
      };
      found = true;
    }

    if (Array.isArray(nextResult.variants)) {
      nextResult.variants = nextResult.variants.map((item) => {
        if (!isSameResolvedPath(item?.outputFile, imagePath)) {
          return item;
        }
        found = true;
        return {
          ...item,
          outputFile: imagePath,
          imageUrl: null,
          responseFile: null,
          editedInCanvasAt: editedAt,
          editedInCanvasBy: editedBy || null,
        };
      });
    }

    if (!found) {
      throw new AppError("Asset not found.", 404);
    }

    const refreshedResult = await refreshJobArtifacts(job, nextResult);
    const updatedJob = await updateJob(jobId, { result: refreshedResult });
    await recordCanvasCaseArtifact(updatedJob, {
      localPath: imagePath,
      outputRelativePath: relativeImagePath,
      editedAt,
      editedBy,
    }).catch((error) => {
      console.warn(`[case] failed to record canvas artifact for job ${jobId}`, error);
    });
    return updatedJob;
  }

  throw new AppError("This job type does not support canvas save-back.", 400);
}

async function retryJobImage(jobId, imageFileName, options = {}) {
  await expireRetainedJobs();
  if (activeJobs.has(jobId)) {
    throw new AppError("Cannot retry images while a job is running.", 409);
  }
  const retainedId = await getRetainedQueueJobId();
  if (retainedId && retainedId !== jobId) {
    throw new AppError("Another user's review window is active. Wait until it is released or expires.", 409);
  }

  const job = await getJob(jobId);
  if (job.type !== "expand") {
    throw new AppError("Retry is supported only for expansion jobs.", 400);
  }
  if (job.status !== "retained" || !isRetentionActive(job)) {
    throw new AppError("Retry is available only during the active review window.", 409);
  }
  if (!job.result || !Array.isArray(job.result.variants)) {
    throw new AppError("No expandable variants available for this job.", 404);
  }

  const relativeImagePath = normalizeRelativeAssetPath(imageFileName);
  if (!relativeImagePath) {
    throw new AppError("Asset not found.", 404);
  }

  const outputDirResolved = path.resolve(job.outputDir);
  const imagePath = path.resolve(path.join(outputDirResolved, relativeImagePath));
  if (!imagePath.startsWith(`${outputDirResolved}${path.sep}`)) {
    throw new AppError("Asset not found.", 404);
  }

  const targetVariant = job.result.variants.find((item) =>
    isSameResolvedPath(item?.outputFile, imagePath)
  );
  if (!targetVariant || !Number.isInteger(targetVariant.index) || !targetVariant.prompt) {
    throw new AppError("Retry is available only for generated expand variants.", 404);
  }

  const promptOverride =
    typeof options.prompt === "string" ? options.prompt.trim() : "";
  const retryPrompt = promptOverride || targetVariant.prompt;
  if (!retryPrompt) {
    throw new AppError("Retry prompt is empty.", 400);
  }

  const retryKey = buildRetryPreviewKey(job.id, targetVariant.outputFile);
  const existingPreview = activeRetryPreviews.get(retryKey);
  if (existingPreview) {
    if (existingPreview.status === "running") {
      return {
        status: "running",
        error: null,
      };
    }

    // Terminal preview states must not block a fresh retry attempt.
    // "ready" previews are recoverable from disk via buildRetryPreviewState().
    activeRetryPreviews.delete(retryKey);
  }

  const cleanupImagePath = job.result.cleanup?.outputFile;
  const sourceImageName = String(job.metadata?.sourceImageName || "").trim();
  const sourceImagePath = sourceImageName
    ? path.join(uploadDirForJob(job.id), sourceImageName)
    : null;
  const baseImagePath = cleanupImagePath || sourceImagePath;

  if (!baseImagePath) {
    throw new AppError("Source image for retry is missing.", 400);
  }
  try {
    await fs.access(baseImagePath);
  } catch {
    throw new AppError("Source image for retry is missing.", 400);
  }

  const runtime = {
    status: "running",
    error: null,
    errorDetails: null,
    abortController: new AbortController(),
    promise: null,
    originalOutputFile: targetVariant.outputFile,
    candidateVariant: null,
    prompt: retryPrompt,
  };
  activeRetryPreviews.set(retryKey, runtime);
  await claimJobRetention(job.id, {
    message: "Review window active",
  });

  runtime.promise = (async () => {
    try {
      const retriedVariant = await retryExpandVariant({
        prompt: retryPrompt,
        imagePath: baseImagePath,
        outputDir: retryCandidatesDirForJob(job.id),
        index: targetVariant.index,
        stylePrompt: String(job.metadata?.stylePrompt || ""),
        negativePrompt: String(job.metadata?.styleNegativePrompt || ""),
        systemPrompt: String(job.metadata?.systemPrompt || "").trim(),
        loraTrigger: String(job.metadata?.loraTrigger || ""),
        customTag: String(job.metadata?.customTag || ""),
        model: String(job.metadata?.model || ""),
        loraName: String(job.metadata?.loraBackendFileName || ""),
        stylePresetId: String(job.metadata?.stylePresetId || "").trim(),
        labelSuffix: `candidate_${Date.now()}`,
        abortSignal: runtime.abortController.signal,
      });

      runtime.status = "ready";
      runtime.candidateVariant = retriedVariant;
      await updateJobPendingRetry(job, {
        originalOutputFile: targetVariant.outputFile,
        candidateOutputFile: retriedVariant.outputFile,
        prompt: retryPrompt,
      });
    } catch (error) {
      if (isAbortError(error)) {
        runtime.status = "canceled";
        runtime.error = "Retry canceled.";
        runtime.errorDetails = null;
        return;
      }
      const formattedError = formatRetryError(error);
      runtime.status = "failed";
      runtime.error = formattedError.message;
      runtime.errorDetails = formattedError.details;
    }
  })();

  return {
    status: "running",
  };
}

async function getRetryJobImageStatus(jobId, imageFileName) {
  await expireRetainedJobs();
  const job = await getJob(jobId);
  if (job.type !== "expand" || !Array.isArray(job.result?.variants)) {
    throw new AppError("Retry status is supported only for expansion jobs.", 400);
  }

  const relativeImagePath = normalizeRelativeAssetPath(imageFileName);
  if (!relativeImagePath) {
    throw new AppError("Asset not found.", 404);
  }
  const outputDirResolved = path.resolve(job.outputDir);
  const imagePath = path.resolve(path.join(outputDirResolved, relativeImagePath));
  if (!imagePath.startsWith(`${outputDirResolved}${path.sep}`)) {
    throw new AppError("Asset not found.", 404);
  }

  const targetVariant = job.result.variants.find((item) =>
    isSameResolvedPath(item?.outputFile, imagePath)
  );
  if (!targetVariant) {
    throw new AppError("Retry target not found.", 404);
  }

  const retryKey = buildRetryPreviewKey(job.id, targetVariant.outputFile);
  const previewState = await buildRetryPreviewState(job, targetVariant);
  const runtime = activeRetryPreviews.get(retryKey);
  if (runtime) {
    if (runtime.status === "running" && previewState) {
      activeRetryPreviews.delete(retryKey);
      return previewState;
    }
    if (runtime.status === "running") {
      return { status: "running" };
    }
    if (runtime.status === "failed") {
      activeRetryPreviews.delete(retryKey);
      return {
        status: "failed",
        error: runtime.error || "Retry failed.",
        details: runtime.errorDetails || null,
      };
    }
    if (runtime.status === "canceled") {
      activeRetryPreviews.delete(retryKey);
      return {
        status: "canceled",
        error: runtime.error || "Retry canceled.",
        details: runtime.errorDetails || null,
      };
    }
    if (runtime.status === "ready" && runtime.candidateVariant) {
      activeRetryPreviews.delete(retryKey);
    }
  }

  if (previewState) {
    return previewState;
  }

  return { status: "idle" };
}

async function startCleanupReviewGeneration(jobId, options = {}) {
  let job = await getJob(jobId);
  if (job.type !== "expand") {
    throw new AppError(
      "Cleanup review is supported only for expansion jobs.",
      400,
      buildJobErrorDetails("CLEANUP_REVIEW_UNSUPPORTED_JOB_TYPE")
    );
  }
  if (Boolean(job.metadata?.expandOnly)) {
    throw new AppError(
      "Cleanup review is disabled for optimize-only jobs.",
      400,
      buildJobErrorDetails("CLEANUP_REVIEW_DISABLED_FOR_EXPAND_ONLY")
    );
  }

  if (activeJobs.has(jobId)) {
    const hasCleanupResult = Boolean(String(job.result?.cleanup?.outputFile || "").trim());
    const progressMessage = String(job.progress?.message || "").toLowerCase();
    const inCleanupStage = !hasCleanupResult || progressMessage.includes("cleanup");
    if (!inCleanupStage) {
      throw new AppError(
        "Cannot regenerate cleanup while the job is running.",
        409,
        buildJobErrorDetails("JOB_RUNNING")
      );
    }

    const activeRuntime = activeJobs.get(jobId);
    if (activeRuntime) {
      activeRuntime.cancelRequested = true;
      activeRuntime.stopReason = CLEANUP_REGENERATION_STOP_REASON;
      try {
        activeRuntime.abortController.abort();
      } catch {
        // ignore duplicate abort requests
      }
      if (activeRuntime.promise) {
        await Promise.race([
          activeRuntime.promise.catch(() => null),
          new Promise((resolve) => setTimeout(resolve, 1500)),
        ]);
      }
    }
    job = (await getJobIfExists(jobId)) || job;
  }

  const sourceImagePath = await getCleanupReviewSourceImagePath(job);
  if (!sourceImagePath) {
    throw new AppError(
      "Source image for cleanup review is missing.",
      400,
      buildJobErrorDetails("CLEANUP_SOURCE_MISSING")
    );
  }

  const prompts = await getExpandPromptsForJob(job);
  const commandId = String(options.commandId || "").trim() || randomUUID();

  const reviewKey = buildCleanupReviewKey(job.id);
  const existingRuntime = activeCleanupReviews.get(reviewKey);
  if (existingRuntime?.status === "running") {
    if (String(existingRuntime.commandId || "").trim() === commandId) {
      return { status: "running", commandId };
    }
    return { status: "running" };
  }
  if (existingRuntime) {
    activeCleanupReviews.delete(reviewKey);
  }

  const promptOverride = typeof options.prompt === "string" ? options.prompt.trim() : "";
  const reviewMeta = ensureCleanupReviewMeta(job);
  if (reviewMeta.state === "running") {
    if (reviewMeta.activeCommandId && reviewMeta.activeCommandId === commandId) {
      return { status: "running", commandId };
    }
    return { status: "running" };
  }
  if (
    reviewMeta.state === "ready" &&
    reviewMeta.activeCommandId &&
    reviewMeta.activeCommandId === commandId &&
    Array.isArray(reviewMeta.candidates) &&
    reviewMeta.candidates.length > 0
  ) {
    return { status: "ready", commandId };
  }

  const reviewPrompt =
    promptOverride ||
    String(job.result?.cleanupReview?.prompt || "").trim() ||
    String(job.metadata?.cleanupPrompt || "").trim();
  const preserveSourceRatio = Boolean(job.metadata?.preserveSourceRatio);
  const sourceWidth = Number(job.metadata?.sourceWidth) || 0;
  const sourceHeight = Number(job.metadata?.sourceHeight) || 0;

  const runtime = {
    status: "running",
    error: null,
    errorDetails: null,
    prompt: reviewPrompt,
    commandId,
    abortController: new AbortController(),
    candidate: null,
    promise: null,
  };
  activeCleanupReviews.set(reviewKey, runtime);

  await updateJob(job.id, {
    status: "awaiting_cleanup_review",
    progress: {
      current: 0,
      total: prompts.length,
      message: "Generating cleanup preview",
    },
    result: {
      ...(job.result || {}),
      cleanup: null,
      cleanupReview: {
        prompt: reviewPrompt,
        candidates: reviewMeta.candidates,
        state: "running",
        approved: false,
        acceptedAt: "",
        acceptedOutputFile: "",
        activeCommandId: commandId,
        acceptedCommandIds: reviewMeta.acceptedCommandIds,
        lastAcceptedCandidateId: reviewMeta.lastAcceptedCandidateId,
        lastAcceptCommandId: reviewMeta.lastAcceptCommandId,
      },
      cleanupReviewDone: false,
    },
    error: null,
  });

  runtime.promise = (async () => {
    try {
      const jobLoras = getNormalizedJobLoras(job);
      const candidateId = randomUUID();
      const candidate = await cleanupImage({
        imagePath: sourceImagePath,
        outputDir: cleanupReviewDirForJob(job.id),
        model: String(job.metadata?.model || ""),
        loras: jobLoras,
        loraName: String(job.metadata?.loraBackendFileName || ""),
        stylePrompt: String(job.metadata?.stylePrompt || ""),
        negativePrompt: String(job.metadata?.styleNegativePrompt || ""),
        loraTrigger: String(job.metadata?.loraTrigger || ""),
        cleanupPrompt: reviewPrompt,
        stylePresetId: String(job.metadata?.stylePresetId || "").trim(),
        preserveSourceRatio,
        sourceWidth,
        sourceHeight,
        labelPrefix: buildCleanupCandidateLabelPrefix(commandId || candidateId),
        abortSignal: runtime.abortController.signal,
      });

      runtime.status = "ready";
      runtime.candidate = candidate;
      const latestJob = (await getJobIfExists(job.id)) || job;
      const latestReviewMeta = ensureCleanupReviewMeta(latestJob);
      const existingCandidates = getCleanupCandidateEntries(latestJob.result?.cleanupReview, reviewPrompt);
      const nextCandidates = [
        {
          id: candidateId,
          candidateOutputFile: candidate.outputFile,
          prompt: reviewPrompt,
          createdAt: new Date().toISOString(),
          commandId,
        },
        ...existingCandidates,
      ];
      const keptCandidates = nextCandidates.slice(0, 5);
      const droppedCandidates = nextCandidates.slice(5);
      for (const droppedCandidate of droppedCandidates) {
        await removeCandidateFilesByPath(droppedCandidate.candidateOutputFile);
      }
      await updateJob(job.id, {
        status: "awaiting_cleanup_review",
        progress: {
          current: 0,
          total: prompts.length,
          message: "Review cleanup result before continuing",
        },
        result: {
          ...(latestJob.result || {}),
          cleanup: null,
          cleanupReview: {
            prompt: reviewPrompt,
            candidates: keptCandidates,
            state: "ready",
            approved: false,
            acceptedAt: "",
            acceptedOutputFile: "",
            activeCommandId: commandId,
            acceptedCommandIds: latestReviewMeta.acceptedCommandIds,
            lastAcceptedCandidateId: latestReviewMeta.lastAcceptedCandidateId,
            lastAcceptCommandId: latestReviewMeta.lastAcceptCommandId,
          },
          cleanupReviewDone: false,
        },
        error: null,
      });
    } catch (error) {
      if (isAbortError(error)) {
        runtime.status = "canceled";
        runtime.error = "Cleanup generation canceled.";
        runtime.errorDetails = null;
        const latestJob = (await getJobIfExists(job.id)) || job;
        await updateJob(job.id, {
          result: {
            ...(latestJob.result || {}),
            cleanupReview: {
              ...ensureCleanupReviewMeta(latestJob),
              state: "canceled",
              activeCommandId: "",
            },
          },
        }).catch(() => null);
        return;
      }
      const formattedError = formatRetryError(error);
      runtime.status = "failed";
      runtime.error = formattedError.message;
      runtime.errorDetails = formattedError.details;
      const latestJob = (await getJobIfExists(job.id)) || job;
      await updateJob(job.id, {
        result: {
          ...(latestJob.result || {}),
          cleanupReview: {
            ...ensureCleanupReviewMeta(latestJob),
            state: "failed",
            activeCommandId: "",
            error: formattedError.message,
            details: formattedError.details,
          },
        },
        error: {
          message: formattedError.message,
          details: formattedError.details,
        },
      }).catch(() => null);
    }
  })();

  return { status: "running" };
}

async function retryCleanupReview(jobId, options = {}) {
  return withCleanupReviewLock(jobId, () => startCleanupReviewGeneration(jobId, options));
}

async function getCleanupReviewStatus(jobId) {
  const job = await getJob(jobId);
  if (job.type !== "expand") {
    throw new AppError("Cleanup review is supported only for expansion jobs.", 400);
  }

  const reviewKey = buildCleanupReviewKey(job.id);
  const runtime = activeCleanupReviews.get(reviewKey);
  if (runtime?.status === "running") {
    return {
      status: "running",
      prompt: runtime.prompt || "",
      sourceImagePath: await getCleanupReviewSourceImagePath(job),
      error: null,
      details: null,
      commandId: String(runtime.commandId || "").trim() || "",
    };
  }
  if (runtime?.status === "failed" || runtime?.status === "canceled") {
    activeCleanupReviews.delete(reviewKey);
    return {
      status: runtime.status,
      prompt: runtime.prompt || "",
      sourceImagePath: await getCleanupReviewSourceImagePath(job),
      error: runtime.error,
      details: runtime.errorDetails,
    };
  }

  const reviewMeta = ensureCleanupReviewMeta(job);
  if (reviewMeta.state === "running") {
    return {
      status: "running",
      prompt: reviewMeta.prompt || String(job.metadata?.cleanupPrompt || "").trim(),
      sourceImagePath: await getCleanupReviewSourceImagePath(job),
      error: null,
      details: null,
      commandId: reviewMeta.activeCommandId || "",
    };
  }
  const state = await buildCleanupReviewState(job);
  if (state) {
    return state;
  }

  if (reviewMeta.state === "failed" || reviewMeta.state === "canceled") {
    return {
      status: reviewMeta.state,
      prompt: reviewMeta.prompt || String(job.metadata?.cleanupPrompt || "").trim(),
      sourceImagePath: await getCleanupReviewSourceImagePath(job),
      error: reviewMeta.error || (reviewMeta.state === "canceled" ? "Cleanup generation canceled." : "Cleanup generation failed."),
      details: reviewMeta.details || null,
    };
  }

  return {
    status: "idle",
    prompt: String(job.result?.cleanupReview?.prompt || job.metadata?.cleanupPrompt || "").trim(),
    sourceImagePath: await getCleanupReviewSourceImagePath(job),
    error: null,
    details: null,
  };
}

async function acceptCleanupReview(jobId, options = {}) {
  return withCleanupReviewLock(jobId, async () => {
    if (activeJobs.has(jobId)) {
      throw new AppError("Job is already running.", 409, buildJobErrorDetails("JOB_RUNNING"));
    }

    let job = await getJob(jobId);
    if (job.type !== "expand") {
      throw new AppError(
        "Cleanup review is supported only for expansion jobs.",
        400,
        buildJobErrorDetails("CLEANUP_REVIEW_UNSUPPORTED_JOB_TYPE")
      );
    }

    const reviewMeta = ensureCleanupReviewMeta(job);
    const commandId = String(options.commandId || "").trim();
    if (
      commandId &&
      reviewMeta.lastAcceptCommandId &&
      reviewMeta.lastAcceptCommandId === commandId &&
      job.result?.cleanup?.outputFile
    ) {
      return startExpandJobExecution(job.id);
    }

    const prompts = await getExpandPromptsForJob(job);

    const reviewKey = buildCleanupReviewKey(job.id);
    const runtime = activeCleanupReviews.get(reviewKey);
    if (runtime?.status === "running") {
      throw new AppError(
        "Cleanup candidate is still generating.",
        409,
        buildJobErrorDetails("CLEANUP_CANDIDATE_STILL_GENERATING")
      );
    }

    const reviewState = await buildCleanupReviewState(job);
    if (!reviewState?.candidate?.outputFile) {
      throw new AppError(
        "No cleanup candidate available.",
        404,
        buildJobErrorDetails("CLEANUP_CANDIDATE_NOT_FOUND")
      );
    }

    const selectedCandidatePath = String(options.candidatePath || "").trim();
    const selectedCandidateId = String(options.candidateId || "").trim();
    const resolvedSelectedCandidatePath = selectedCandidatePath
      ? path.resolve(path.join(path.resolve(job.outputDir), selectedCandidatePath))
      : "";

    let selectedCandidate = null;
    if (selectedCandidateId) {
      selectedCandidate =
        (reviewState.candidates || []).find(
          (item) => String(item?.id || "").trim() === selectedCandidateId
        ) || null;
    }
    if (!selectedCandidate && resolvedSelectedCandidatePath) {
      selectedCandidate =
        (reviewState.candidates || []).find((item) =>
          isSameResolvedPath(item?.outputFile, resolvedSelectedCandidatePath)
        ) || null;
    }
    if (!selectedCandidate) {
      selectedCandidate = reviewState.candidate;
    }
    if (!selectedCandidate?.outputFile) {
      throw new AppError(
        "Selected cleanup candidate not found.",
        404,
        buildJobErrorDetails("CLEANUP_CANDIDATE_NOT_FOUND")
      );
    }

    const cleanupDir = path.join(job.outputDir, "cleanup");
    await ensureDir(cleanupDir);
    const destinationOutputFile = path.join(cleanupDir, "cleanup_result.png");
    const destinationThumbnailFile = path.join(cleanupDir, "cleanup_thumb.jpg");
    const destinationResponseFile = path.join(cleanupDir, "cleanup_response.json");

    const sourceOutputPath = path.resolve(selectedCandidate.outputFile);
    const sourceThumbnailPath = selectedCandidate.thumbnailOutputFile
      ? path.resolve(selectedCandidate.thumbnailOutputFile)
      : path.resolve(thumbnailFileNameFromImage(selectedCandidate.outputFile));
    const sourceResponsePath = selectedCandidate.responseFile
      ? path.resolve(selectedCandidate.responseFile)
      : "";
    const destinationOutputPath = path.resolve(destinationOutputFile);
    const destinationThumbnailPath = path.resolve(destinationThumbnailFile);
    const destinationResponsePath = path.resolve(destinationResponseFile);

    if (!isSameResolvedPath(sourceOutputPath, destinationOutputPath)) {
      await fs.rm(destinationOutputFile, { force: true });
      await fs.rename(sourceOutputPath, destinationOutputPath);
    }
    if (sourceResponsePath) {
      if (!isSameResolvedPath(sourceResponsePath, destinationResponsePath)) {
        await fs.rm(destinationResponseFile, { force: true });
        await fs.rename(sourceResponsePath, destinationResponsePath);
      }
    } else {
      await fs.rm(destinationResponseFile, { force: true });
    }
    if (await pathExists(sourceThumbnailPath)) {
      if (!isSameResolvedPath(sourceThumbnailPath, destinationThumbnailPath)) {
        await fs.rm(destinationThumbnailFile, { force: true });
        await fs.rename(sourceThumbnailPath, destinationThumbnailPath);
      }
    } else {
      await fs.rm(destinationThumbnailFile, { force: true });
    }

    const normalizedSelectedId = String(selectedCandidate.id || "").trim();
    const acceptedCommandIds = new Set(
      (Array.isArray(reviewMeta.acceptedCommandIds) ? reviewMeta.acceptedCommandIds : [])
        .map((value) => String(value || "").trim())
        .filter(Boolean)
    );
    if (commandId) {
      acceptedCommandIds.add(commandId);
    }

    const candidateOutputFilesToRemove = (reviewState.candidates || [])
      .map((item) => item.outputFile)
      .filter(Boolean)
      .filter((candidateOutputFile) => !isSameResolvedPath(candidateOutputFile, selectedCandidate.outputFile));

    job = await removeCleanupReviewCandidate(job, {
      onlyCandidateOutputFiles: candidateOutputFilesToRemove,
    });

    await updateJob(job.id, {
      status: "queued",
      progress: {
        current: 0,
        total: prompts.length,
        message: "Cleanup approved. Continuing optimization",
      },
      result: {
        ...(job.result || {}),
        cleanup: {
          ...selectedCandidate,
          outputFile: destinationOutputFile,
          thumbnailOutputFile: (await pathExists(destinationThumbnailFile)) ? destinationThumbnailFile : null,
          responseFile: sourceResponsePath ? destinationResponseFile : null,
        },
        cleanupReviewDone: true,
        cleanupReview: {
          ...ensureCleanupReviewMeta(job),
          state: "accepted",
          approved: true,
          acceptedAt: new Date().toISOString(),
          acceptedOutputFile: destinationOutputFile,
          activeCommandId: "",
          candidates: [],
          acceptedCommandIds: [...acceptedCommandIds].slice(-20),
          lastAcceptedCandidateId: normalizedSelectedId,
          lastAcceptCommandId: commandId,
        },
      },
      error: null,
    });

    activeCleanupReviews.delete(reviewKey);
    return startExpandJobExecution(job.id);
  });
}

async function requestJobReviewSession(jobId) {
  await expireRetainedJobs();
  const job = await getJob(jobId);

  if (job.type !== "expand") {
    throw new AppError("Review sessions are supported only for expansion jobs.", 400);
  }
  if (job.isArchived) {
    throw new AppError("Archived jobs cannot request a review session.", 409);
  }
  if (job.status === "awaiting_cleanup_review") {
    throw new AppError("Finish cleanup review before requesting a retry session.", 409);
  }
  if (job.status === "running" || job.status === "queued") {
    throw new AppError("Wait until the main job finishes before requesting a review session.", 409);
  }

  const retentionDurationMs = await getReviewRetentionDurationMs();
  if (retentionDurationMs <= 0) {
    throw new AppError("Review session retention is disabled in admin config.", 409);
  }

  if (job.status === "retained" && isRetentionActive(job)) {
    return claimJobRetention(job.id, {
      message: "Review session active",
    });
  }

  if (job.status === "queued_for_review" && activeJobs.has(job.id)) {
    return getJob(job.id);
  }

  if (job.status !== "completed" && job.status !== "queued_for_review") {
    throw new AppError("Review sessions can be requested only for completed expansion jobs.", 409);
  }

  await updateJob(job.id, {
    status: "queued_for_review",
    queuePosition: null,
    retentionExpiresAt: null,
    error: null,
    progress: {
      current: job.progress?.current || 0,
      total: job.progress?.total || 0,
      message: "Queued for review session",
    },
  });

  return startReviewSessionRequest(job.id);
}

async function cancelRetryJobImage(jobId, imageFileName) {
  await expireRetainedJobs();
  const job = await getJob(jobId);
  if (job.type !== "expand" || !Array.isArray(job.result?.variants)) {
    throw new AppError("Retry cancel is supported only for expansion jobs.", 400);
  }
  if (job.status !== "retained" || !isRetentionActive(job)) {
    return { status: "idle" };
  }

  const relativeImagePath = normalizeRelativeAssetPath(imageFileName);
  if (!relativeImagePath) {
    throw new AppError("Asset not found.", 404);
  }
  const outputDirResolved = path.resolve(job.outputDir);
  const imagePath = path.resolve(path.join(outputDirResolved, relativeImagePath));
  if (!imagePath.startsWith(`${outputDirResolved}${path.sep}`)) {
    throw new AppError("Asset not found.", 404);
  }

  const targetVariant = job.result.variants.find((item) =>
    isSameResolvedPath(item?.outputFile, imagePath)
  );
  if (!targetVariant) {
    throw new AppError("Retry target not found.", 404);
  }

  const retryKey = buildRetryPreviewKey(job.id, targetVariant.outputFile);
  const runtime = activeRetryPreviews.get(retryKey);
  if (!runtime || runtime.status !== "running") {
    return { status: "idle" };
  }

  runtime.abortController.abort();
  await claimJobRetention(job.id, {
    message: "Review window active",
  });
  return { status: "canceling" };
}

async function resolveRetryJobImage(jobId, options = {}) {
  await expireRetainedJobs();
  if (activeJobs.has(jobId)) {
    throw new AppError("Cannot resolve image retry while a job is running.", 409);
  }

  const decision = String(options.decision || "").trim();
  if (!["keep-old", "use-new", "keep-both", "use-selected"].includes(decision)) {
    throw new AppError("Invalid retry decision.", 400);
  }

  let job = await getJob(jobId);
  if (job.type !== "expand" || !Array.isArray(job.result?.variants)) {
    throw new AppError("Retry resolution is supported only for expansion jobs.", 400);
  }

  const candidateRelativePath = normalizeRelativeAssetPath(options.candidatePath);
  const selectedCandidatePaths = Array.isArray(options.candidatePaths)
    ? options.candidatePaths.map(normalizeRelativeAssetPath).filter(Boolean)
    : [];
  const fallbackCandidateRelativePath =
    candidateRelativePath || (selectedCandidatePaths.length === 1 ? selectedCandidatePaths[0] : "");

  const outputDirResolved = path.resolve(job.outputDir);
  const candidatePath = fallbackCandidateRelativePath
    ? path.resolve(path.join(outputDirResolved, fallbackCandidateRelativePath))
    : "";
  const resolvedSelectedCandidatePaths = selectedCandidatePaths.map((candidatePathItem) =>
    path.resolve(path.join(outputDirResolved, candidatePathItem))
  );

  const originalRelativePath = normalizeRelativeAssetPath(options.originalPath);
  const inferredOriginalOutputFile =
    originalRelativePath
      ? ""
      : inferOriginalOutputFileFromPendingRetries(job, [
          candidatePath,
          ...resolvedSelectedCandidatePaths,
        ]);
  const originalPath = originalRelativePath
    ? path.resolve(path.join(outputDirResolved, originalRelativePath))
    : inferredOriginalOutputFile
      ? path.resolve(inferredOriginalOutputFile)
      : "";
  if (!originalPath) {
    throw new AppError("Retry resolution is missing required data.", 400);
  }
  if (!originalPath.startsWith(`${outputDirResolved}${path.sep}`)) {
    throw new AppError("Original asset not found.", 404);
  }

  const targetVariant = job.result.variants.find((item) =>
    isSameResolvedPath(item?.outputFile, originalPath)
  );
  if (!targetVariant) {
    throw new AppError("Original variant not found.", 404);
  }

  const previewState = await buildRetryPreviewState(job, targetVariant);
  const hasRetryPreview = Boolean(
    previewState?.candidateVariant ||
    (Array.isArray(previewState?.candidateVariants) && previewState.candidateVariants.length > 0)
  );
  if (job.status !== "retained" || !isRetentionActive(job)) {
    if (!hasRetryPreview) {
      throw new AppError("Retry resolution is available only during the active review window.", 409);
    }
    const retainedId = await getRetainedQueueJobId();
    if (retainedId && retainedId !== jobId) {
      throw new AppError("Another user's review window is active. Wait until it is released or expires.", 409);
    }
    await claimJobRetention(job.id, {
      message: "Review window active",
    });
    job = await getJob(jobId);
  }

  const availableCandidates = Array.isArray(previewState?.candidateVariants)
    ? previewState.candidateVariants
    : previewState?.candidateVariant
      ? [previewState.candidateVariant]
      : [];
  const selectedCandidateVariants = decision === "use-selected"
    ? availableCandidates.filter((item) =>
        selectedCandidatePaths.some((candidatePath) => isSameResolvedPath(item?.outputFile, path.resolve(path.join(outputDirResolved, candidatePath))))
      )
    : [];

  let candidateVariant =
    decision === "use-selected"
      ? null
      : availableCandidates.find((item) => isSameResolvedPath(item?.outputFile, candidatePath)) || null;

  const fallbackPrompt = String(options.prompt || "").trim() || targetVariant.prompt;

  if (
    decision !== "use-selected" &&
    !candidateVariant &&
    candidatePath &&
    (await pathExists(candidatePath))
  ) {
    candidateVariant = await buildCandidateVariantFromPath(
      job,
      targetVariant,
      candidatePath,
      fallbackPrompt
    );
  }

  let resolvedSelectedCandidateVariants = selectedCandidateVariants;
  if (decision === "use-selected" && !resolvedSelectedCandidateVariants.length && selectedCandidatePaths.length) {
    const rebuiltSelected = [];
    for (const selectedPath of resolvedSelectedCandidatePaths) {
      if (!(await pathExists(selectedPath))) {
        continue;
      }
      rebuiltSelected.push(
        await buildCandidateVariantFromPath(job, targetVariant, selectedPath, fallbackPrompt)
      );
    }
    resolvedSelectedCandidateVariants = rebuiltSelected;
  }

  if (decision !== "use-selected" && !candidateVariant?.outputFile) {
    throw new AppError("Retry candidate not found.", 404);
  }
  if (decision === "use-selected" && !resolvedSelectedCandidateVariants.length) {
    throw new AppError("No retry candidates selected.", 400);
  }

  if (decision === "keep-old") {
    await removePendingRetryCandidates(job, targetVariant);
    const updatedJob = await clearJobPendingRetry(job, targetVariant.outputFile);
    return claimJobRetention(updatedJob.id, {
      message: "Review window active",
    });
  }

  let nextVariants = [...job.result.variants];
  const variantsDir = path.join(job.outputDir, "variants");

  if (decision === "use-new") {
    const promotedVariant = await replaceVariantFiles(candidateVariant, targetVariant);
    nextVariants = nextVariants.map((item) =>
      isSameResolvedPath(item?.outputFile, targetVariant.outputFile) ? promotedVariant : item
    );
  }

  if (decision === "keep-both") {
    const finalLabelPrefix = await buildUniqueVariantLabelPrefix(
      variantsDir,
      targetVariant.index,
      candidateVariant.prompt || targetVariant.prompt,
      "alt"
    );
    const promotedVariant = await moveVariantFiles(candidateVariant, variantsDir, finalLabelPrefix);
    nextVariants.push(promotedVariant);
    nextVariants.sort((left, right) => {
      const leftIndex = Number.isInteger(left?.index) ? left.index : Number.MAX_SAFE_INTEGER;
      const rightIndex = Number.isInteger(right?.index) ? right.index : Number.MAX_SAFE_INTEGER;
      if (leftIndex !== rightIndex) {
        return leftIndex - rightIndex;
      }
      return String(left?.outputFile || "").localeCompare(String(right?.outputFile || ""));
    });
  }

  if (decision === "use-selected") {
    await removeVariantFiles(targetVariant);
    nextVariants = nextVariants.filter(
      (item) => !isSameResolvedPath(item?.outputFile, targetVariant.outputFile)
    );
    for (const selectedVariant of resolvedSelectedCandidateVariants) {
      const finalLabelPrefix = await buildUniqueVariantLabelPrefix(
        variantsDir,
        targetVariant.index,
        selectedVariant.prompt || targetVariant.prompt,
        "alt"
      );
      const promotedVariant = await moveVariantFiles(selectedVariant, variantsDir, finalLabelPrefix);
      nextVariants.push(promotedVariant);
    }
    nextVariants.sort((left, right) => {
      const leftIndex = Number.isInteger(left?.index) ? left.index : Number.MAX_SAFE_INTEGER;
      const rightIndex = Number.isInteger(right?.index) ? right.index : Number.MAX_SAFE_INTEGER;
      if (leftIndex !== rightIndex) {
        return leftIndex - rightIndex;
      }
      return String(left?.outputFile || "").localeCompare(String(right?.outputFile || ""));
    });
  }

  if (decision === "use-new" || decision === "keep-both" || decision === "use-selected") {
    await Promise.all(
      availableCandidates.map((item) => removeVariantFiles(item))
    );
  }

  const nextResult = await refreshJobArtifacts(job, {
    ...job.result,
    variants: nextVariants,
    pendingRetries: getPendingRetries(job.result).filter(
      (entry) => !isSameResolvedPath(entry?.originalOutputFile, targetVariant.outputFile)
    ),
  });

  await updateJob(jobId, {
    result: nextResult,
    error: null,
  });

  return claimJobRetention(jobId, {
    message: "Review window active",
  });
}

async function archiveJob(jobId, archiveNameInput = "") {
  const job = await getJob(jobId);
  if (
    job.status === "running" ||
    job.status === "queued" ||
    job.status === "queued_for_review" ||
    job.status === "retained" ||
    job.status === "awaiting_cleanup_review"
  ) {
    throw new AppError("Only finished jobs can be moved to the archive.", 409);
  }
  if (job.isArchived) {
    return job;
  }

  const archiveName = String(archiveNameInput || "")
    .replace(/\s+/g, " ")
    .trim();
  if (!archiveName) {
    throw new AppError("Archive name is required.", 400);
  }

  const archivePath = await ensureArchiveForJob(jobId);
  const refreshedJob = await getJob(jobId);
  if (!archivePath || !String(refreshedJob.result?.archiveObjectKey || "").trim()) {
    throw new AppError("Failed to store the archive in object storage.", 500);
  }

  const archivedAt = new Date().toISOString();
  const nextJob = await updateJob(jobId, {
    isArchived: true,
    archivedAt,
    archiveName,
  });
  await saveArchiveEntry({
    ...((await upsertArchiveEntryForJob(nextJob, {
      archiveName,
      archivedAt,
      expiresAt: addMonthsIso(archivedAt, 3),
      deletedJob: false,
    })) || {}),
  });
  return nextJob;
}

async function unarchiveJob(jobId) {
  const job = await getJob(jobId);
  if (!job.isArchived) {
    return job;
  }
  const nextJob = await updateJob(jobId, {
    isArchived: false,
    archivedAt: null,
    archiveName: "",
  });
  await removeArchiveEntry(jobId);
  return nextJob;
}

async function deleteJob(jobId) {
  const job = await getJob(jobId);
  const runtime = activeJobs.get(jobId);
  const isJobStatusActive =
    job.status === "running" ||
    job.status === "queued" ||
    job.status === "queued_for_review" ||
    job.status === "retained" ||
    job.status === "awaiting_cleanup_review";
  const isRetainedReviewSlot = job.status === "retained";
  if (runtime && isJobStatusActive && !isRetainedReviewSlot) {
    throw new AppError("Cannot delete an active job while it holds a queue slot.", 409);
  }
  if (runtime && (!isJobStatusActive || isRetainedReviewSlot)) {
    // stale slot or retained review slot; clear it so delete can proceed
    activeJobs.delete(jobId);
    await dequeueJobId(jobId);
  }
  // Always clear stale queue pointers for this job, even when no runtime object exists.
  await removeRunningQueueJobId(jobId);
  if (activeCleanupReviews.get(buildCleanupReviewKey(jobId))?.status === "running") {
    throw new AppError("Cannot delete a job while cleanup review is running.", 409);
  }
  if (
    [...activeRetryPreviews.entries()].some(
      ([key, runtime]) => key.startsWith(`${jobId}:`) && runtime?.status === "running"
    )
  ) {
    throw new AppError("Cannot delete a job while retry generation is running.", 409);
  }

  const archiveEntry = (await getArchiveEntry(jobId)) || (job.isArchived ? buildArchiveEntryFromJob(job) : null);
  const archivePathCandidates = new Set(
    [archivePathForJob(jobId), archivePathForJob(job), job.result?.archivePath].filter(Boolean)
  );
  const archiveObjectKeys = archiveEntry
    ? []
    : [job.result?.archiveObjectKey].filter(Boolean);
  const retainedId = await getRetainedQueueJobId();
  if (retainedId === jobId) {
    await setRetainedQueueJobId(null);
  }
  await clearRunningRetryPreviewRuntimes(jobId, { abortRunning: false });
  clearCleanupReviewRuntime(jobId);

  await Promise.all([
    fs.rm(jobFilePath(jobId), { force: true }),
    fs.rm(outputDirForJob(jobId), { recursive: true, force: true }),
    fs.rm(uploadDirForJob(jobId), { recursive: true, force: true }),
    ...[...archivePathCandidates].map((archivePath) => fs.rm(archivePath, { force: true })),
    deleteJobArtifactsFromS3(jobId, [...archivePathCandidates], archiveObjectKeys),
  ]);

  if (archiveEntry) {
    await saveArchiveEntry({
      ...archiveEntry,
      deletedJob: true,
      deletedAt: new Date().toISOString(),
    });
  }
}

async function nukeJobRuntimeState(jobId, options = {}) {
  const normalizedJobId = String(jobId || "").trim();
  if (!normalizedJobId) {
    return;
  }

  const abortRunning = options.abortRunning !== false;
  const runtime = activeJobs.get(normalizedJobId);
  if (runtime) {
    runtime.stopReason = "Job force-terminated by nuke action.";
    runtime.cancelRequested = true;
    if (abortRunning) {
      try {
        runtime.abortController?.abort();
      } catch {
        // ignore repeated abort requests
      }
    }
  }

  activeJobs.delete(normalizedJobId);
  await dequeueJobId(normalizedJobId);
  await removeRunningQueueJobId(normalizedJobId);
  const retainedId = await getRetainedQueueJobId();
  if (retainedId === normalizedJobId) {
    await setRetainedQueueJobId(null);
  }

  const cleanupRuntime = activeCleanupReviews.get(buildCleanupReviewKey(normalizedJobId));
  if (cleanupRuntime) {
    cleanupRuntime.status = "canceled";
    cleanupRuntime.error = "Cleanup generation canceled by nuke action.";
    cleanupRuntime.errorDetails = null;
    if (abortRunning) {
      try {
        cleanupRuntime.abortController?.abort();
      } catch {
        // ignore repeated abort requests
      }
    }
  }
  clearCleanupReviewRuntime(normalizedJobId);
  await clearRunningRetryPreviewRuntimes(normalizedJobId, { abortRunning });
  await refreshQueuedJobProgress();
  void requestQueueProcessing();
}

async function cancelJob(jobId) {
  const job = await getJob(jobId);
  if (job.type !== "generate-batch" && job.type !== "expand") {
    throw new AppError("Cancel is supported only for batch generation and expansion jobs.", 400);
  }

  const runtime = activeJobs.get(jobId);
  if (!runtime || (job.status !== "running" && job.status !== "queued" && job.status !== "queued_for_review")) {
    throw new AppError("Job is not active.", 409);
  }

  if (job.status === "queued" || job.status === "queued_for_review") {
    await dequeueJobId(jobId);
    activeJobs.delete(jobId);
    if (job.status === "queued_for_review") {
      await updateJob(jobId, {
        status: "completed",
        queuePosition: null,
        retentionExpiresAt: null,
        error: null,
        progress: {
          current: job.progress?.current || 0,
          total: job.progress?.total || 0,
          message: "Review session request canceled",
        },
      });
    } else {
      await updateJob(jobId, {
        status: "canceled",
        queuePosition: null,
        error: null,
        progress: {
          current: job.progress?.current || 0,
          total: job.progress?.total || 0,
          message: "Canceled while queued",
        },
      });
    }
    await refreshQueuedJobProgress();
    return getJob(jobId);
  }

  if (runtime.cancelRequested) {
    return getJob(jobId);
  }

  runtime.cancelRequested = true;
  runtime.abortController.abort();

  await updateJob(jobId, {
    error: null,
    progress: {
      current: job.progress?.current || 0,
      total: job.progress?.total || 0,
      message: "Cancel requested...",
    },
  });

  return getJob(jobId);
}

async function resumeBatchJob(jobId) {
  if (activeJobs.has(jobId)) {
    throw new AppError("Job is already running.", 409);
  }

  const job = await getJob(jobId);
  if (job.type !== "generate-batch") {
    throw new AppError("Resume is supported only for batch generation jobs.", 400);
  }
  if (job.status === "running" || job.status === "queued") {
    throw new AppError("Job is already running.", 409);
  }

  const promptListId = String(job.metadata?.promptListId || "").trim();
  if (!promptListId) {
    throw new AppError("Prompt list reference is missing in job metadata.", 400);
  }

  const promptList = await getPromptList(promptListId);
  const prompts = promptList.prompts;
  const customTag = String(job.metadata?.customTag || "");
  const aspectRatio = String(job.metadata?.aspectRatio || "auto");
  const model = String(job.metadata?.model || "");
  const loraTrigger = String(job.metadata?.loraTrigger || "");
  const loraName = String(job.metadata?.loraBackendFileName || "");

  const existingItems = await collectExistingBatchItems({
    outputDir: job.outputDir,
    prompts,
    loraTrigger,
    customTag,
    aspectRatio,
  });
  const highestGeneratedIndex = existingItems.reduce(
    (max, item) => (item.index > max ? item.index : max),
    0
  );

  const resumeFromZeroBased = Math.min(highestGeneratedIndex, prompts.length);

  if (resumeFromZeroBased >= prompts.length) {
    const manifestPath = path.join(job.outputDir, "manifest.generate.json");
    await fs.writeFile(
      manifestPath,
      JSON.stringify({ aspectRatio, items: existingItems }, null, 2),
      "utf8"
    );
    const archivePath = await finalizeJobArchive(job, { onlyResultImagesFlat: true });
    await updateJob(job.id, {
      status: "completed",
      error: null,
      progress: {
        current: prompts.length,
        total: prompts.length,
        message: "Batch generation finished",
      },
      result: {
        aspectRatio,
        items: existingItems,
        manifestPath,
        archivePath,
      },
    });
    return getJob(job.id);
  }

  runJob(job.id, async ({ abortSignal, isCancellationRequested }) => {
    const jobLoras = getNormalizedJobLoras(job);
    await updateJob(job.id, {
      progress: {
        current: resumeFromZeroBased,
        total: prompts.length,
        message:
          resumeFromZeroBased > 0
            ? `Resuming at prompt ${resumeFromZeroBased + 1}/${prompts.length}`
            : "Starting workflow",
      },
      error: null,
    });

    const result = await generateBatch({
      prompts,
      outputDir: job.outputDir,
      aspectRatio,
      loraTrigger,
      customTag,
      model,
      loraName,
      startIndex: resumeFromZeroBased,
      initialItems: existingItems,
      abortSignal,
      shouldCancel: isCancellationRequested,
      onProgress: async (progress) => {
        await updateJob(job.id, { progress });
      },
    });
    const archivePath = await finalizeJobArchive(job, { onlyResultImagesFlat: true });

    await updateJob(job.id, {
      status: "completed",
      progress: {
        current: prompts.length,
        total: prompts.length,
        message: "Batch generation finished",
      },
      result: {
        ...result,
        archivePath,
      },
      error: null,
    });
  });

  return getJob(job.id);
}

async function startExpandJobExecution(jobId) {
  if (appConfig.processRole === "web") {
    await notifyWorkerQueueKick();
    return getJob(jobId);
  }

  if (activeJobs.has(jobId)) {
    return getJob(jobId);
  }

  let job = await getJob(jobId);
  if (job.type !== "expand") {
    throw new AppError("Queued execution is supported only for expansion jobs.", 400);
  }

  const prompts = await getExpandPromptsForJob(job);
  const systemPrompt = String(job.metadata?.systemPrompt || "").trim();
  const customTag = String(job.metadata?.customTag || "");
  const model = String(job.metadata?.model || "");
  const cleanupPrompt = String(job.metadata?.cleanupPrompt || "").trim();
  const expandOnly = Boolean(job.metadata?.expandOnly);
  const preserveSourceRatio = Boolean(job.metadata?.preserveSourceRatio);
  const sourceWidth = Number(job.metadata?.sourceWidth) || 0;
  const sourceHeight = Number(job.metadata?.sourceHeight) || 0;
  const cleanupReviewMeta = ensureCleanupReviewMeta(job);
  const cleanupReviewIsAccepted = isCleanupReviewApproved(cleanupReviewMeta);
  const cleanupReviewState = await buildCleanupReviewState(job);

  const { cleanupResult, existingVariants } = await collectExistingExpandState({
    outputDir: job.outputDir,
    prompts,
    systemPrompt,
    customTag,
  });

  if (
    cleanupResult &&
    (
      job.status === "awaiting_cleanup_review" ||
      !job.result?.cleanup ||
      job.result?.cleanupReview
    )
  ) {
    job = await updateJob(job.id, {
      status: "queued",
      result: {
        ...(job.result || {}),
        cleanup: cleanupResult,
        cleanupReview: null,
        cleanupReviewDone:
          cleanupReviewIsAccepted || Boolean(job.result?.cleanupReviewDone),
        variants: existingVariants,
      },
      progress: {
        current: existingVariants.length,
        total: prompts.length,
        message: existingVariants.length > 0 ? "Resuming optimization" : "Waiting to start",
      },
      error: null,
    });
  }

  const highestGeneratedIndex = existingVariants.reduce(
    (max, item) => (item.index > max ? item.index : max),
    0
  );
  const resumeFromZeroBased = Math.min(highestGeneratedIndex, prompts.length);

  if (resumeFromZeroBased >= prompts.length) {
    const manifestPath = path.join(job.outputDir, "manifest.expand.json");
    await fs.writeFile(
      manifestPath,
      JSON.stringify({ cleanup: cleanupResult, variants: existingVariants }, null, 2),
      "utf8"
    );
    await mirrorJobOutputs(job.id, job.outputDir);
    const nextResult = await refreshJobArtifacts(job, {
      cleanup: cleanupResult,
      variants: existingVariants,
      manifestPath,
    });
    await updateJob(job.id, {
      status: "completed",
      retentionExpiresAt: null,
      error: null,
      progress: {
        current: prompts.length,
        total: prompts.length,
        message: "Optimization finished",
      },
      result: {
        ...nextResult,
      },
    });
    return claimJobRetention(job.id, {
      message: "Review window active",
    });
  }

  if (!expandOnly && !cleanupResult && !cleanupReviewIsAccepted && cleanupReviewState?.candidate?.outputFile) {
    const resumeReviewPrompt =
      String(cleanupReviewState.prompt || "").trim() || cleanupPrompt || "cleanup";
    const resumeCommandId = String(
      cleanupReviewState.candidate?.commandId || cleanupReviewState.activeCommandId || ""
    ).trim();
    const resumeCandidateId =
      String(cleanupReviewState.candidate?.id || cleanupReviewState.candidate?.candidateId || "").trim() ||
      buildDeterministicCleanupCandidateId(
        cleanupReviewState.candidate.outputFile,
        resumeReviewPrompt,
        resumeCommandId
      );
    const resumeReviewMeta = ensureCleanupReviewMeta(job);
    const resumeCandidates = (Array.isArray(cleanupReviewState.candidates) && cleanupReviewState.candidates.length
      ? cleanupReviewState.candidates
      : [cleanupReviewState.candidate]
    )
      .filter((candidate) => candidate?.outputFile)
      .map((candidate) => {
        const candidateCommandId = String(candidate?.commandId || resumeCommandId || "").trim();
        const candidatePrompt = String(candidate?.prompt || resumeReviewPrompt || "").trim();
        return {
          id:
            String(candidate?.id || candidate?.candidateId || "").trim() ||
            buildDeterministicCleanupCandidateId(candidate.outputFile, candidatePrompt, candidateCommandId),
          candidateOutputFile: candidate.outputFile,
          prompt: candidatePrompt,
          createdAt: String(candidate?.createdAt || "").trim() || new Date().toISOString(),
          commandId: candidateCommandId,
        };
      })
      .slice(0, 5);
    await updateJob(job.id, {
      status: "awaiting_cleanup_review",
      progress: {
        current: 0,
        total: prompts.length,
        message: "Review cleanup result before continuing",
      },
      result: {
        ...(job.result || {}),
        cleanup: null,
        cleanupReview: {
          prompt: resumeReviewPrompt,
          candidates: resumeCandidates.length
            ? resumeCandidates
            : [
                {
                  id: resumeCandidateId,
                  candidateOutputFile: cleanupReviewState.candidate.outputFile,
                  prompt: resumeReviewPrompt,
                  createdAt:
                    String(cleanupReviewState.candidate?.createdAt || "").trim() || new Date().toISOString(),
                  commandId: resumeCommandId,
                },
              ],
          state: "ready",
          approved: false,
          acceptedAt: "",
          acceptedOutputFile: "",
          activeCommandId: resumeCommandId || resumeReviewMeta.activeCommandId || "",
          acceptedCommandIds: Array.isArray(resumeReviewMeta.acceptedCommandIds)
            ? resumeReviewMeta.acceptedCommandIds
            : [],
          lastAcceptedCandidateId: resumeReviewMeta.lastAcceptedCandidateId || "",
          lastAcceptCommandId: resumeReviewMeta.lastAcceptCommandId || "",
        },
        cleanupReviewDone: false,
        variants: existingVariants,
      },
      error: null,
    });
    return getJob(job.id);
  }

  const sourceImageName = String(job.metadata?.sourceImageName || "").trim();
  const sourceImagePath = sourceImageName
    ? path.join(uploadDirForJob(job.id), sourceImageName)
    : null;

  if (!cleanupResult) {
    if (!sourceImagePath) {
      throw new AppError("Source image reference is missing in job metadata.", 400);
    }
    try {
      await fs.access(sourceImagePath);
    } catch {
      throw new AppError(
        "Source image is missing. Resume needs the original upload or existing cleanup image.",
        400
      );
    }
  }

  if (!expandOnly && !cleanupResult && !cleanupReviewIsAccepted) {
    const initialReviewMeta = ensureCleanupReviewMeta(job);
    runJob(job.id, async ({ abortSignal, isCancellationRequested }) => {
      await updateJob(job.id, {
        progress: {
          current: 0,
          total: prompts.length,
          message: "Generating cleanup preview",
        },
        error: null,
      });

      const reviewPrompt = cleanupPrompt || String(job.metadata?.cleanupPrompt || "").trim();
      const candidateId = randomUUID();
      const candidate = await cleanupImage({
        imagePath: sourceImagePath,
        outputDir: cleanupReviewDirForJob(job.id),
        model,
        loraName: String(job.metadata?.loraBackendFileName || ""),
        stylePrompt: String(job.metadata?.stylePrompt || ""),
        negativePrompt: String(job.metadata?.styleNegativePrompt || ""),
        loraTrigger: String(job.metadata?.loraTrigger || ""),
        cleanupPrompt: reviewPrompt,
        stylePresetId: String(job.metadata?.stylePresetId || "").trim(),
        preserveSourceRatio,
        sourceWidth,
        sourceHeight,
        labelPrefix: buildCleanupCandidateLabelPrefix(candidateId),
        abortSignal,
        shouldCancel: isCancellationRequested,
      });

      await updateJob(job.id, {
        status: "awaiting_cleanup_review",
        progress: {
          current: 0,
          total: prompts.length,
          message: "Review cleanup result before continuing",
        },
        result: {
          ...(job.result || {}),
          cleanup: null,
          cleanupReviewDone: false,
          cleanupReview: {
            prompt: reviewPrompt,
            candidates: [
              {
                id: candidateId,
                candidateOutputFile: candidate.outputFile,
                prompt: reviewPrompt,
                createdAt: new Date().toISOString(),
                commandId: "",
              },
            ],
            state: "ready",
            approved: false,
            acceptedAt: "",
            acceptedOutputFile: "",
            activeCommandId: "",
            acceptedCommandIds: Array.isArray(initialReviewMeta.acceptedCommandIds)
              ? initialReviewMeta.acceptedCommandIds
              : [],
            lastAcceptedCandidateId: initialReviewMeta.lastAcceptedCandidateId || "",
            lastAcceptCommandId: initialReviewMeta.lastAcceptCommandId || "",
          },
          variants: existingVariants,
        },
        error: null,
      });
    });

    return getJob(job.id);
  }

  runJob(job.id, async ({ abortSignal, isCancellationRequested }) => {
    const jobLoras = getNormalizedJobLoras(job);
    await updateJob(job.id, {
      progress: {
        current: resumeFromZeroBased,
        total: prompts.length,
        message:
          resumeFromZeroBased > 0
            ? `Resuming at prompt ${resumeFromZeroBased + 1}/${prompts.length}`
            : "Starting workflow",
      },
      error: null,
    });

    const result = await expandDataset({
      imagePath: cleanupResult?.outputFile || sourceImagePath,
      prompts,
      outputDir: job.outputDir,
      stylePrompt: String(job.metadata?.stylePrompt || ""),
      negativePrompt: String(job.metadata?.styleNegativePrompt || ""),
      systemPrompt,
      loraTrigger: String(job.metadata?.loraTrigger || ""),
      customTag,
      model,
      loras: jobLoras,
      loraName: String(job.metadata?.loraBackendFileName || ""),
      stylePresetId: String(job.metadata?.stylePresetId || "").trim(),
      cleanupPrompt,
      expandOnly,
      preserveSourceRatio,
      sourceWidth,
      sourceHeight,
      startIndex: resumeFromZeroBased,
      initialVariants: existingVariants,
      cleanupResult,
      abortSignal,
      shouldCancel: isCancellationRequested,
      onProgress: async (progress) => {
        await updateJob(job.id, { progress });
      },
    });
    await mirrorJobOutputs(job.id, job.outputDir);
    const nextResult = await refreshJobArtifacts(job, result);
    await updateJob(job.id, {
      status: "completed",
      retentionExpiresAt: null,
      progress: {
        current: prompts.length,
        total: prompts.length,
        message: "Optimization finished",
      },
      result: {
        ...nextResult,
      },
      error: null,
    });
    await claimJobRetention(job.id, {
      message: "Review window active",
    });
  });

  return getJob(job.id);
}

async function resumeExpandJob(jobId) {
  const job = await getJob(jobId);
  if (job.type !== "expand") {
    throw new AppError("Resume is supported only for expansion jobs.", 400);
  }
  if (job.status === "running") {
    throw new AppError("Job is already running.", 409);
  }
  await updateJob(jobId, {
    status: "queued",
    queuePosition: null,
    error: null,
    progress: {
      current: job.progress?.current || 0,
      total: job.progress?.total || 0,
      message: "Waiting to start",
    },
  });
  return startExpandJobExecution(jobId);
}

async function resetJobArtifactsForResume(job) {
  const archivePathCandidates = new Set(
    [archivePathForJob(job.id), archivePathForJob(job), job.result?.archivePath].filter(Boolean)
  );
  const archiveObjectKeys = [job.result?.archiveObjectKey].filter(Boolean);

  await Promise.all([
    fs.rm(outputDirForJob(job.id), { recursive: true, force: true }),
    ...[...archivePathCandidates].map((archivePath) => fs.rm(archivePath, { force: true })),
    deleteJobArtifactsFromS3(job.id, [...archivePathCandidates], archiveObjectKeys),
  ]);

  await ensureDir(outputDirForJob(job.id));
}

async function resumeQueuedVideoLikeJob(jobId, expectedType, starter) {
  if (activeJobs.has(jobId)) {
    throw new AppError("Job is already running.", 409);
  }

  const job = await getJob(jobId);
  if (job.type !== expectedType) {
    throw new AppError(`Resume is supported only for ${expectedType} jobs.`, 400);
  }
  if (job.status === "running" || job.status === "queued" || job.status === "queued_for_review") {
    throw new AppError("Job is already running.", 409);
  }

  await resetJobArtifactsForResume(job);
  await updateJob(jobId, {
    status: "queued",
    queuePosition: null,
    startedAt: null,
    completedAt: null,
    result: null,
    error: null,
    progress: {
      current: 0,
      total: job.progress?.total || 0,
      message: "Waiting to start",
    },
  });

  if (appConfig.processRole === "worker" || appConfig.processRole === "all") {
    return starter(jobId);
  }

  await notifyWorkerQueueKick();
  return getJob(jobId);
}

async function resumeI2VJob(jobId) {
  return resumeQueuedVideoLikeJob(jobId, "i2v", startI2VJobExecution);
}

async function resumeI2VScenaryJob(jobId) {
  return resumeQueuedVideoLikeJob(jobId, "i2v-scenary", startI2VScenaryJobExecution);
}

async function resumeI23DJob(jobId) {
  return resumeQueuedVideoLikeJob(jobId, "i23d", startI23DJobExecution);
}

async function resumeT23DJob(jobId) {
  return resumeQueuedVideoLikeJob(jobId, "t23d", startT23DJobExecution);
}

async function resumeFailedJob(jobId) {
  const job = await getJob(jobId);
  if (job.type === "generate-batch") {
    return resumeBatchJob(jobId);
  }
  if (job.type === "expand") {
    return resumeExpandJob(jobId);
  }
  if (job.type === "i2v") {
    return resumeI2VJob(jobId);
  }
  if (job.type === "i2v-scenary") {
    return resumeI2VScenaryJob(jobId);
  }
  if (job.type === "i23d") {
    return resumeI23DJob(jobId);
  }
  if (job.type === "t23d") {
    return resumeT23DJob(jobId);
  }
  throw new AppError(
    "Resume is supported only for batch generation, expansion, I2V, I2V Scenary, I23D and T23D jobs.",
    400
  );
}

async function cleanupOrphanedArchives() {
  await ensureDir(paths.outputsDir);
  const jobs = await listJobs();
  const referencedArchivePaths = new Set();

  for (const job of jobs) {
    for (const archivePath of [
      archivePathForJob(job.id),
      archivePathForJob(job),
      job.result?.archivePath,
    ]) {
      if (!archivePath) {
        continue;
      }
      referencedArchivePaths.add(path.resolve(archivePath));
    }
  }

  const entries = await fs.readdir(paths.outputsDir, { withFileTypes: true });
  const deleted = [];

  for (const entry of entries) {
    if (!entry.isFile() || !/\.zip$/i.test(entry.name)) {
      continue;
    }

    const archivePath = path.join(paths.outputsDir, entry.name);
    if (referencedArchivePaths.has(path.resolve(archivePath))) {
      continue;
    }

    await fs.rm(archivePath, { force: true });
    deleted.push(archivePath);
  }

  return {
    scanned: entries.filter((entry) => entry.isFile() && /\.zip$/i.test(entry.name)).length,
    deleted,
    kept: referencedArchivePaths.size,
  };
}

async function getQueueManagerState() {
  const [jobs, queuedIds, runningSlots, retainedId] = await Promise.all([
    listJobs(),
    getQueuedJobIds(),
    getRunningQueueSlots(),
    getRetainedQueueJobId(),
  ]);

  const jobsById = new Map(jobs.map((job) => [String(job.id || "").trim(), job]));
  const queued = queuedIds.map((jobId, index) => {
    const job = jobsById.get(jobId) || null;
    return {
      jobId,
      position: index + 1,
      status: String(job?.status || "unknown").trim() || "unknown",
      title: String(job?.title || "Unknown job").trim(),
      type: String(job?.type || "unknown").trim(),
      ownerUserId: String(job?.ownerUserId || "").trim(),
      ownerUsername: String(job?.ownerUsername || "").trim(),
      exists: Boolean(job),
      createdAt: String(job?.createdAt || "").trim(),
      updatedAt: String(job?.updatedAt || "").trim(),
    };
  });

  const runningIds = getRunningQueueJobIdsFromSlots(runningSlots);
  const runningEntries = runningIds.map((runningId) => {
    const runningJob = runningId ? jobsById.get(runningId) || null : null;
    const workload =
      runningSlots.image === runningId
        ? "image"
        : runningSlots.video === runningId
          ? "video"
          : "image";
    return {
      jobId: runningId,
      workload,
      status: String(runningJob?.status || "unknown").trim() || "unknown",
      title: String(runningJob?.title || "Unknown job").trim(),
      type: String(runningJob?.type || "unknown").trim(),
      ownerUserId: String(runningJob?.ownerUserId || "").trim(),
      ownerUsername: String(runningJob?.ownerUsername || "").trim(),
      exists: Boolean(runningJob),
      createdAt: String(runningJob?.createdAt || "").trim(),
      updatedAt: String(runningJob?.updatedAt || "").trim(),
    };
  });
  const runningPrimary = runningEntries[0] || null;
  const retainedJob = retainedId ? jobsById.get(retainedId) || null : null;

  return {
    queue: queued,
    running: runningPrimary,
    runningSlots: {
      image: runningSlots.image
        ? runningEntries.find((entry) => entry.jobId === runningSlots.image) || null
        : null,
      video: runningSlots.video
        ? runningEntries.find((entry) => entry.jobId === runningSlots.video) || null
        : null,
    },
    retained: retainedId
      ? {
          jobId: retainedId,
          status: String(retainedJob?.status || "unknown").trim() || "unknown",
          title: String(retainedJob?.title || "Unknown job").trim(),
          type: String(retainedJob?.type || "unknown").trim(),
          ownerUserId: String(retainedJob?.ownerUserId || "").trim(),
          ownerUsername: String(retainedJob?.ownerUsername || "").trim(),
          exists: Boolean(retainedJob),
          createdAt: String(retainedJob?.createdAt || "").trim(),
          updatedAt: String(retainedJob?.updatedAt || "").trim(),
        }
      : null,
    counts: {
      queued: queued.length,
      activeRuntime: activeJobs.size,
      running: runningEntries.length,
      retained: retainedId ? 1 : 0,
    },
    generatedAt: new Date().toISOString(),
  };
}

async function hardRemoveQueueJob(jobId) {
  const normalizedJobId = String(jobId || "").trim();
  if (!normalizedJobId) {
    throw new AppError("Job id is required.", 400);
  }

  await nukeJobRuntimeState(normalizedJobId, { abortRunning: true });
  await dequeueJobId(normalizedJobId);
  await withQueueRedis((redis) => redis.lRem(QUEUE_LIST_KEY, 0, normalizedJobId), null);

  await removeRunningQueueJobId(normalizedJobId);
  const retainedId = await getRetainedQueueJobId();
  if (retainedId === normalizedJobId) {
    await setRetainedQueueJobId(null);
  }
  await refreshQueuedJobProgress();
  void requestQueueProcessing();
}

async function resetQueueManagerState() {
  const [queuedIds, runningSlots, retainedId] = await Promise.all([
    getQueuedJobIds(),
    getRunningQueueSlots(),
    getRetainedQueueJobId(),
  ]);
  const runningIds = getRunningQueueJobIdsFromSlots(runningSlots);

  const allRuntimeIds = new Set([
    ...Array.from(activeJobs.keys()),
    ...queuedIds,
    ...runningIds,
    retainedId,
  ].filter(Boolean));

  for (const jobId of allRuntimeIds) {
    await nukeJobRuntimeState(jobId, { abortRunning: true });
  }

  syncQueuedMirror([]);
  await setRunningQueueSlots({ image: null, video: null });
  await setRetainedQueueJobId(null);
  await withQueueRedis(
    (redis) => redis.del(QUEUE_LIST_KEY, QUEUE_RUNNING_KEY, QUEUE_RUNNING_SLOTS_KEY, QUEUE_RETAINED_KEY),
    null
  );
  await refreshQueuedJobProgress();
  void requestQueueProcessing();
}

module.exports = {
  listJobs,
  listArchiveEntries,
  getArchiveEntry,
  getJob,
  createExpandJob,
  createSoloOptimizeJob,
  createManualExpandJob,
  createExpandJobFromExistingImage,
  createSoloGenerateJob,
  createBatchGenerateJob,
  createManualGenerateJob,
  createI2VJob,
  createI2VScenaryJob,
  createI23DJob,
  createT23DJob,
  I23D_SHAPE_RESOLUTION_OPTIONS,
  I23D_MESH_DETAIL_OPTIONS,
  archivePathForJob,
  deleteJob,
  nukeJobRuntimeState,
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
  archiveJob,
  unarchiveJob,
  releaseJobRetention,
  ensureArchiveForJob,
  recoverInterruptedJobs,
  cleanupOrphanedArchives,
  getQueueManagerState,
  hardRemoveQueueJob,
  resetQueueManagerState,
  startJobQueueWorker,
  triggerQueueRecovery,
  interruptActiveJobs,
  resumeBatchJob,
  resumeExpandJob,
  resumeFailedJob,
  getAllowedI2VGenerationProfiles,
  normalizeI2VGenerationProfileSelection,
};

const fs = require("fs/promises");
const path = require("path");
const { randomUUID } = require("crypto");
const paths = require("../config/paths");
const { AppError } = require("../lib/errors");
const { ensureDir, readJson, writeJson, slugify } = require("../lib/fs-utils");
const {
  uploadLoraToWorker,
  deleteLoraFromWorker,
  resolveLoraSyncTargets,
} = require("./worker-lora-service");

const ALLOWED_LORA_EXTENSIONS = new Set([".safetensors"]);
const activeSyncs = new Map();

function parseTriggerList(value) {
  if (Array.isArray(value)) {
    return value
      .map((item) => String(item || "").trim())
      .filter(Boolean);
  }

  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizeCategory(value) {
  return String(value || "").trim().toLowerCase();
}

function loraMetaPath(id) {
  return path.join(paths.loraMetaDir, `${id}.json`);
}

function normalizeLoraExtension(fileName) {
  return path.extname(String(fileName || "").trim()).toLowerCase();
}

function assertSupportedLoraFileName(fileName) {
  const extension = normalizeLoraExtension(fileName);
  if (!ALLOWED_LORA_EXTENSIONS.has(extension)) {
    throw new AppError("Only .safetensors LoRA files are supported.", 400);
  }
  return extension;
}

function sanitizeOriginalFileName(fileName) {
  const baseName = path.basename(String(fileName || "").trim());
  return baseName.replace(/[<>:"/\\|?*\u0000-\u001F]/g, "_").trim();
}

function buildBackendFileName(name, originalFileName, id) {
  const extension = assertSupportedLoraFileName(originalFileName);
  const baseName = slugify(name || path.basename(originalFileName, extension), 48) || "lora";
  return `${baseName}-${id.slice(0, 8)}${extension}`;
}

function normalizeSyncTargets(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }

  const normalized = {};
  for (const [targetId, rawTarget] of Object.entries(value)) {
    const id = String(targetId || "").trim();
    if (!id || !rawTarget || typeof rawTarget !== "object") {
      continue;
    }
    normalized[id] = {
      id,
      name: String(rawTarget.name || "").trim() || id,
      host: String(rawTarget.host || "").trim(),
      status: String(rawTarget.status || "").trim() || "unknown",
      error: String(rawTarget.error || "").trim(),
      updatedAt: String(rawTarget.updatedAt || "").trim(),
    };
  }

  return normalized;
}

function buildSyncTargetsSnapshot(targets, status, errorsByTargetId = {}) {
  const timestamp = new Date().toISOString();
  const snapshot = {};

  for (const target of Array.isArray(targets) ? targets : []) {
    const id = String(target?.id || "").trim();
    if (!id) {
      continue;
    }
    const error = String(errorsByTargetId[id] || "").trim();
    snapshot[id] = {
      id,
      name: String(target?.name || "").trim() || id,
      host: String(target?.host || "").trim(),
      status: error ? "failed" : status,
      error,
      updatedAt: timestamp,
    };
  }

  return snapshot;
}

function buildSyncErrorMessage(failures) {
  const list = Array.isArray(failures) ? failures : [];
  if (list.length === 0) {
    return "Worker transfer failed.";
  }

  const rendered = list
    .slice(0, 3)
    .map((failure) => {
      const name = String(failure?.targetName || failure?.targetId || failure?.host || "target");
      const detail = String(failure?.error || "").trim();
      return detail ? `${name}: ${detail}` : name;
    })
    .join(" | ");

  if (list.length > 3) {
    return `${rendered} | +${list.length - 3} more target(s)`;
  }
  return rendered;
}

function normalizeStoredLora(item) {
  if (!item || !item.id) {
    return null;
  }

  const normalized = {
    ...item,
    name: String(item.name || "").trim(),
    description: String(item.description || "").trim(),
    triggers: parseTriggerList(item.triggers?.length ? item.triggers : item.trigger),
    originalFileName: String(item.originalFileName || "").trim(),
    storedFileName: String(item.storedFileName || "").trim(),
    backendFileName:
      String(item.backendFileName || "").trim() || `mdso/${String(item.storedFileName || "").trim()}`,
    ownerUserId: String(item.ownerUserId || "").trim(),
    ownerUsername: String(item.ownerUsername || "").trim(),
    isPublic: item.isPublic === true,
    sizeBytes: Number(item.sizeBytes) || 0,
    syncStatus: String(item.syncStatus || "").trim() || "ready",
    syncError: String(item.syncError || "").trim(),
    syncTargets: normalizeSyncTargets(item.syncTargets),
    uploadTempPath: String(item.uploadTempPath || "").trim(),
    category: normalizeCategory(item.category),
  };

  if (!normalized.name || !normalized.originalFileName || !normalized.storedFileName) {
    return null;
  }

  normalized.trigger = normalized.triggers.length === 1 ? normalized.triggers[0] : "";
  normalized.categoryLabel = normalized.category || "";

  normalized.fileExtension = normalizeLoraExtension(normalized.originalFileName);
  normalized.displayName =
    !normalized.isPublic && normalized.ownerUsername
      ? `${normalized.ownerUsername} / ${normalized.name}`
      : normalized.name;

  return normalized;
}

function canAccessLora(user, lora) {
  if (!lora) {
    return false;
  }
  if (user?.role === "admin") {
    return true;
  }
  if (lora.isPublic) {
    return true;
  }
  return Boolean(user?.id) && String(lora.ownerUserId || "") === String(user.id);
}

function canModifyLora(user, lora) {
  if (!lora || !user?.id) {
    return false;
  }
  if (user.role === "admin") {
    return true;
  }
  return String(lora.ownerUserId || "") === String(user.id);
}

function isLoraReady(lora) {
  return String(lora?.syncStatus || "").trim() === "ready";
}

async function ensureLoraStorage() {
  await Promise.all([ensureDir(paths.lorasDir), ensureDir(paths.loraMetaDir)]);
}

async function listLoras() {
  await ensureLoraStorage();
  const entries = await fs.readdir(paths.loraMetaDir, { withFileTypes: true });
  const loras = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) {
      continue;
    }
    const item = await readJson(path.join(paths.loraMetaDir, entry.name));
    const normalized = normalizeStoredLora(item);
    if (normalized) {
      loras.push(normalized);
    }
  }
  return loras.sort((a, b) => {
    if (a.isPublic !== b.isPublic) {
      return a.isPublic ? -1 : 1;
    }
    return a.displayName.localeCompare(b.displayName);
  });
}

async function listSelectableLorasForUser(user, options = {}) {
  const items = await listLorasForUser(user);
  const requestedCategory = normalizeCategory(options.modelCategory || options.category);
  return items.filter((item) => {
    if (!isLoraReady(item)) {
      return false;
    }
    if (!requestedCategory) {
      return true;
    }
    return normalizeCategory(item.category) === requestedCategory;
  });
}

async function getLora(id) {
  const item = normalizeStoredLora(await readJson(loraMetaPath(id)));
  if (!item) {
    throw new AppError("LoRA not found.", 404);
  }
  return item;
}

async function getReadyLoraForUser(user, id) {
  const item = await getLoraForUser(user, id);
  if (!isLoraReady(item)) {
    throw new AppError("Selected LoRA is still processing on the server.", 409);
  }
  return item;
}

async function resolveSelectedLoraForUser(user, id, selectedTrigger = "") {
  const item = await getReadyLoraForUser(user, id);
  const triggers = Array.isArray(item.triggers) ? item.triggers : [];
  const requestedTriggers = Array.isArray(selectedTrigger)
    ? selectedTrigger.map((value) => String(value || "").trim()).filter(Boolean)
    : String(selectedTrigger || "")
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean);

  if (triggers.length === 0) {
    return {
      ...item,
      trigger: "",
    };
  }

  if (triggers.length === 1) {
    return {
      ...item,
      trigger: triggers[0],
    };
  }

  if (requestedTriggers.length === 0) {
    return {
      ...item,
      trigger: "",
    };
  }

  const invalidTrigger = requestedTriggers.find((value) => !triggers.includes(value));
  if (invalidTrigger) {
    throw new AppError("Selected LoRA trigger is invalid.", 400);
  }

  const orderedSelectedTriggers = triggers.filter((value) => requestedTriggers.includes(value));

  return {
    ...item,
    trigger: orderedSelectedTriggers.join(", "),
  };
}

function normalizeLoraWeight(
  value,
  {
    min = 0,
    max = 2,
    defaultValue = 1,
  } = {}
) {
  const parsedMin = Number(min);
  const parsedMax = Number(max);
  const safeMin = Number.isFinite(parsedMin) ? parsedMin : 0;
  const safeMax = Number.isFinite(parsedMax) ? parsedMax : 2;
  const lower = Math.min(safeMin, safeMax);
  const upper = Math.max(safeMin, safeMax);
  const fallback = Number.isFinite(Number(defaultValue)) ? Number(defaultValue) : 1;
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return Math.max(lower, Math.min(upper, Math.round(fallback * 100) / 100));
  }
  return Math.max(lower, Math.min(upper, Math.round(numeric * 100) / 100));
}

async function resolveSelectedLorasForUser(user, selections, options = {}) {
  const {
    minWeight = 0,
    maxWeight = 2,
    defaultWeight = 1,
  } = options || {};
  const requestedSelections = Array.isArray(selections) ? selections : [];
  const normalizedSelections = requestedSelections
    .map((item) => ({
      id: String(item?.id || "").trim(),
      selectedTrigger: item?.selectedTrigger,
      weight: normalizeLoraWeight(item?.weight, {
        min: minWeight,
        max: maxWeight,
        defaultValue: defaultWeight,
      }),
    }))
    .filter((item) => item.id);

  if (normalizedSelections.length === 0) {
    return [];
  }

  if (normalizedSelections.length > 5) {
    throw new AppError("A maximum of 5 LoRAs can be attached to one run.", 400);
  }

  const duplicateId = normalizedSelections.find(
    (item, index) => normalizedSelections.findIndex((other) => other.id === item.id) !== index
  );
  if (duplicateId) {
    throw new AppError("Each selected LoRA can be added only once per run.", 400);
  }

  const resolved = [];
  for (const selection of normalizedSelections) {
    const item = await resolveSelectedLoraForUser(user, selection.id, selection.selectedTrigger);
    resolved.push({
      ...item,
      weight: selection.weight,
      modelStrength: selection.weight,
      clipStrength: 0,
    });
  }

  return resolved;
}

async function listLorasForUser(user) {
  const items = await listLoras();
  return items.filter((item) => canAccessLora(user, item));
}

async function getLoraForUser(user, id) {
  const item = await getLora(id);
  if (!canAccessLora(user, item)) {
    throw new AppError("LoRA not found.", 404);
  }
  return item;
}

async function updateLoraRecord(id, updater) {
  const current = await getLora(id);
  const next = typeof updater === "function" ? await updater(current) : { ...current, ...updater };
  await writeJson(loraMetaPath(id), next);
  return getLora(id);
}

async function processLoraUpload(id) {
  if (activeSyncs.has(id)) {
    return activeSyncs.get(id);
  }

  const promise = (async () => {
    const current = await getLora(id);
    if (!current.uploadTempPath) {
      await updateLoraRecord(id, {
        syncStatus: "failed",
        syncError: "Temporary upload file is missing.",
        updatedAt: new Date().toISOString(),
      });
      return;
    }

    const plannedTargets = await resolveLoraSyncTargets().catch(() => []);
    if (plannedTargets.length > 0) {
      await updateLoraRecord(id, {
        syncStatus: "processing",
        syncError: "",
        syncTargets: buildSyncTargetsSnapshot(plannedTargets, "processing"),
        updatedAt: new Date().toISOString(),
      });
    }

    try {
      const syncResult = await uploadLoraToWorker(current.uploadTempPath, current.storedFileName);
      await updateLoraRecord(id, {
        syncStatus: "ready",
        syncError: "",
        syncTargets: buildSyncTargetsSnapshot(syncResult.targets, "ready"),
        uploadTempPath: "",
        updatedAt: new Date().toISOString(),
      });
    } catch (error) {
      const syncResult = error?.syncResult || null;
      const failures = Array.isArray(syncResult?.failures) ? syncResult.failures : [];
      const failureMap = Object.fromEntries(
        failures
          .map((failure) => [
            String(failure?.targetId || "").trim(),
            String(failure?.error || "").trim(),
          ])
          .filter(([targetId]) => targetId)
      );
      const fallbackTargets = Array.isArray(syncResult?.targets) ? syncResult.targets : plannedTargets;
      await updateLoraRecord(id, {
        syncStatus: "failed",
        syncError:
          failures.length > 0
            ? buildSyncErrorMessage(failures)
            : String(error?.message || "Worker transfer failed.").trim(),
        syncTargets: buildSyncTargetsSnapshot(fallbackTargets, "ready", failureMap),
        uploadTempPath: "",
        updatedAt: new Date().toISOString(),
      });
    } finally {
      await fs.rm(current.uploadTempPath, { force: true }).catch(() => null);
    }
  })().finally(() => {
    activeSyncs.delete(id);
  });

  activeSyncs.set(id, promise);
  return promise;
}

function queueLoraUpload(id) {
  void processLoraUpload(id);
}

async function resumePendingLoraUploads() {
  const items = await listLoras();
  for (const item of items) {
    if (item.syncStatus === "processing") {
      if (!item.uploadTempPath) {
        await updateLoraRecord(item.id, {
          syncStatus: "failed",
          syncError: "Temporary upload file is missing.",
          updatedAt: new Date().toISOString(),
        });
        continue;
      }

      try {
        await fs.access(item.uploadTempPath);
      } catch {
        await updateLoraRecord(item.id, {
          syncStatus: "failed",
          syncError: "Temporary upload file no longer exists.",
          uploadTempPath: "",
          updatedAt: new Date().toISOString(),
        });
        continue;
      }

      queueLoraUpload(item.id);
    }
  }
}

async function createLora(input, options = {}) {
  await ensureLoraStorage();
  const uploadedFile = input?.file;
  if (!uploadedFile?.path || !uploadedFile?.originalname) {
    throw new AppError("A LoRA file upload is required.", 400);
  }

  const name = String(input.name || "").trim();
  if (!name) {
    throw new AppError("LoRA name is required.", 400);
  }

  const ownerUserId = String(options.ownerUserId || "").trim();
  const ownerUsername = String(options.ownerUsername || "").trim();
  if (!ownerUserId) {
    throw new AppError("LoRA owner is required.", 400);
  }

  const originalFileName = sanitizeOriginalFileName(uploadedFile.originalname);
  assertSupportedLoraFileName(originalFileName);

  const id = `${slugify(name, 40)}-${randomUUID().slice(0, 8)}`;
  const storedFileName = buildBackendFileName(name, originalFileName, id);
  const backendFileName = `mdso/${storedFileName}`;

  const syncTargets = await resolveLoraSyncTargets().catch(() => []);
  const item = {
    id,
    name,
    description: String(input.description || "").trim(),
    triggers: parseTriggerList(input.trigger),
    category: normalizeCategory(input.category),
    originalFileName,
    storedFileName,
    backendFileName,
    ownerUserId,
    ownerUsername,
    isPublic: options.isPublic === true,
    sizeBytes: Number(uploadedFile.size) || 0,
    syncStatus: "processing",
    syncError: "",
    syncTargets: buildSyncTargetsSnapshot(syncTargets, "processing"),
    uploadTempPath: uploadedFile.path,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  await writeJson(loraMetaPath(id), item);
  queueLoraUpload(id);
  return getLora(id);
}

async function updateLora(id, input, user) {
  const existing = await getLoraForUser(user, id);
  if (!canModifyLora(user, existing)) {
    throw new AppError("LoRA not found.", 404);
  }

  const name = String(input.name || "").trim();
  if (!name) {
    throw new AppError("LoRA name is required.", 400);
  }

  const next = {
    ...existing,
    name,
    description: String(input.description || "").trim(),
    triggers: parseTriggerList(input.trigger),
    category: normalizeCategory(input.category),
    isPublic: input.isPublic === true,
    updatedAt: new Date().toISOString(),
  };
  await writeJson(loraMetaPath(id), next);
  return getLora(id);
}

async function deleteLoraForUser(user, id) {
  const existing = await getLoraForUser(user, id);
  if (!canModifyLora(user, existing)) {
    throw new AppError("LoRA not found.", 404);
  }

  if (existing.storedFileName) {
    await deleteLoraFromWorker(existing.storedFileName).catch(() => null);
  }
  if (existing.uploadTempPath) {
    await fs.rm(existing.uploadTempPath, { force: true }).catch(() => null);
  }
  await fs.rm(loraMetaPath(id), { force: true });
}

module.exports = {
  ALLOWED_LORA_EXTENSIONS,
  ensureLoraStorage,
  resumePendingLoraUploads,
  listLoras,
  listLorasForUser,
  listSelectableLorasForUser,
  getLora,
  getLoraForUser,
  getReadyLoraForUser,
  resolveSelectedLoraForUser,
  resolveSelectedLorasForUser,
  createLora,
  updateLora,
  deleteLoraForUser,
};

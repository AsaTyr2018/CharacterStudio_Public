const fs = require("fs/promises");
const path = require("path");
const { randomUUID } = require("crypto");
const sharp = require("sharp");
const paths = require("../config/paths");
const { AppError } = require("../lib/errors");
const { ensureDir, readJson, writeJson } = require("../lib/fs-utils");

function draftFilePath(draftId) {
  return path.join(paths.i2vScenaryDraftsDir, `${draftId}.json`);
}

function draftUploadsDir(draftId) {
  return path.join(paths.i2vScenaryDraftsDir, draftId);
}

function normalizeTargetDimension(value) {
  const numeric = Number(value) || 0;
  const snapped = Math.round(numeric / 32) * 32;
  return Math.max(256, Math.min(1280, snapped || 768));
}

async function detectFrameDimensions(filePath) {
  const metadata = await sharp(filePath).rotate().metadata();
  const width = Number(metadata.width) || 1024;
  const height = Number(metadata.height) || 576;
  const maxSide = Math.max(width, height);
  const scale = maxSide > 1024 ? 1024 / maxSide : 1;
  return {
    sourceWidth: width,
    sourceHeight: height,
    targetWidth: normalizeTargetDimension(width * scale),
    targetHeight: normalizeTargetDimension(height * scale),
  };
}

function buildDefaultPrompt(startIndex, endIndex) {
  return `Create a smooth, temporally stable transition from frame ${startIndex} to frame ${endIndex}. Preserve identity, composition, lighting, and scene continuity while making the visual change clearly progress toward the end frame.`;
}

function buildDraftTransition(index) {
  return {
    index,
    fromFrame: index + 1,
    toFrame: index + 2,
    durationSeconds: 6,
    prompt: buildDefaultPrompt(index + 1, index + 2),
    loras: [],
  };
}

function normalizeDraftDurationSeconds(value) {
  const parsed = Math.floor(Number(value) || 0);
  if (parsed === 6 || parsed === 12 || parsed === 15) {
    return parsed;
  }
  return 6;
}

function readTransitionPayloadField(payload, baseKey, transitionIndex) {
  const source = payload && typeof payload === "object" ? payload : {};
  const modernKey = `${baseKey}_${transitionIndex + 1}`;
  if (Object.prototype.hasOwnProperty.call(source, modernKey)) {
    return source[modernKey];
  }
  return source[`${baseKey}_${transitionIndex}`];
}

async function createI2VScenaryDraft({ imageFiles, ownerUserId }) {
  const sourceFiles = Array.isArray(imageFiles) ? imageFiles.filter(Boolean) : [];
  if (sourceFiles.length !== 6) {
    throw new AppError("Exactly 6 source images are required.", 400);
  }

  await ensureDir(paths.i2vScenaryDraftsDir);
  const draftId = randomUUID();
  const uploadDir = draftUploadsDir(draftId);
  await ensureDir(uploadDir);

  const frames = [];
  let targetWidth = 1024;
  let targetHeight = 576;

  for (let index = 0; index < sourceFiles.length; index += 1) {
    const file = sourceFiles[index];
    const extension = path.extname(String(file.originalname || "")).toLowerCase() || ".png";
    const fileName = `frame-${String(index + 1).padStart(2, "0")}${extension}`;
    const destination = path.join(uploadDir, fileName);
    await fs.rename(file.path, destination);
    const dimensions = await detectFrameDimensions(destination);
    if (index === 0) {
      targetWidth = dimensions.targetWidth;
      targetHeight = dimensions.targetHeight;
    }
    frames.push({
      index: index + 1,
      fileName,
      originalName: String(file.originalname || "").trim() || fileName,
      mimeType: String(file.mimetype || "").trim(),
      sourceWidth: dimensions.sourceWidth,
      sourceHeight: dimensions.sourceHeight,
    });
  }

  const draft = {
    id: draftId,
    ownerUserId: String(ownerUserId || "").trim(),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    targetWidth,
    targetHeight,
    modelProfileId: "",
    targetAspectRatio: "auto",
    keepInputResolution: false,
    frames,
    transitions: Array.from({ length: 5 }, (_, index) => buildDraftTransition(index)),
  };

  await writeJson(draftFilePath(draftId), draft);
  return draft;
}

async function getI2VScenaryDraft(draftId) {
  return readJson(draftFilePath(String(draftId || "").trim()), null);
}

function getI2VScenaryDraftFramePath(draft, frameIndex) {
  const frame = Array.isArray(draft?.frames)
    ? draft.frames.find((entry) => entry.index === Number(frameIndex))
    : null;
  if (!frame) {
    return "";
  }
  return path.join(draftUploadsDir(draft.id), frame.fileName);
}

async function updateI2VScenaryDraft(draftId, payload) {
  const draft = await getI2VScenaryDraft(draftId);
  if (!draft) {
    return null;
  }

  draft.modelProfileId = String(payload.modelProfileId || "").trim();
  draft.targetAspectRatio = String(payload.targetAspectRatio || "auto").trim() || "auto";
  draft.keepInputResolution = payload.keepInputResolution === true;
  draft.transitions = draft.transitions.map((transition, index) => ({
    ...transition,
    durationSeconds: normalizeDraftDurationSeconds(
      readTransitionPayloadField(payload, "duration", index)
    ),
    prompt:
      String(readTransitionPayloadField(payload, "prompt", index) || "").trim() ||
      buildDefaultPrompt(index + 1, index + 2),
    loras: Array.isArray(readTransitionPayloadField(payload, "loras", index))
      ? readTransitionPayloadField(payload, "loras", index)
      : [],
  }));
  draft.updatedAt = new Date().toISOString();
  await writeJson(draftFilePath(draft.id), draft);
  return draft;
}

async function deleteI2VScenaryDraft(draftId) {
  const normalizedId = String(draftId || "").trim();
  if (!normalizedId) {
    return;
  }
  await fs.rm(draftFilePath(normalizedId), { force: true });
  await fs.rm(draftUploadsDir(normalizedId), { recursive: true, force: true });
}

module.exports = {
  createI2VScenaryDraft,
  getI2VScenaryDraft,
  getI2VScenaryDraftFramePath,
  updateI2VScenaryDraft,
  deleteI2VScenaryDraft,
};

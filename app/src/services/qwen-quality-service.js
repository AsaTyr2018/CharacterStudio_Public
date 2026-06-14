const fs = require("fs/promises");
const path = require("path");
const { randomUUID } = require("crypto");
const sharp = require("sharp");
const paths = require("../config/paths");
const { AppError } = require("../lib/errors");
const { ensureDir, readJson, writeJson } = require("../lib/fs-utils");
const { createImageEdit } = require("./comfy-service");

const ALLOWED_QWEN_QUALITY_FILES = new Set([
  "source.png",
  "prepared.png",
  "result.png",
  "metadata.json",
]);

const TOOL_PRESETS = new Set(["upscale", "denoise", "repair", "full"]);
const FIDELITY_PRESETS = new Set(["strict", "balanced", "aggressive"]);
const ARTIFACT_PRESETS = new Set(["light", "medium", "heavy"]);
const SHARPNESS_PRESETS = new Set(["soft", "standard", "crisp"]);

function getQwenQualitySessionDir(sessionId) {
  return path.join(paths.qwenQualitySessionsDir, String(sessionId || "").trim());
}

function getQwenQualityAssetPath(sessionId, fileName) {
  if (!ALLOWED_QWEN_QUALITY_FILES.has(fileName)) {
    throw new AppError("Qwen Quality asset not found.", 404);
  }
  return path.join(getQwenQualitySessionDir(sessionId), fileName);
}

function buildQwenQualityAssetUrl(sessionId, fileName, version = "") {
  const basePath = `/qwen-quality/assets/${encodeURIComponent(sessionId)}/${encodeURIComponent(fileName)}`;
  const normalizedVersion = String(version || "").trim();
  return normalizedVersion ? `${basePath}?v=${encodeURIComponent(normalizedVersion)}` : basePath;
}

async function ensureQwenQualityStorage() {
  await ensureDir(paths.qwenQualitySessionsDir);
}

async function readQwenQualitySession(sessionId) {
  const metadataPath = getQwenQualityAssetPath(sessionId, "metadata.json");
  const item = await readJson(metadataPath, null);
  if (!item) {
    throw new AppError("Qwen Quality session not found.", 404);
  }
  return item;
}

async function getImageMetadata(filePath) {
  const metadata = await sharp(filePath).metadata();
  const width = Number(metadata.width) || 0;
  const height = Number(metadata.height) || 0;
  if (!width || !height) {
    throw new AppError("Failed to read image dimensions.", 400);
  }
  return {
    width,
    height,
    hasAlpha: Boolean(metadata.hasAlpha || Number(metadata.channels) === 4),
  };
}

function sanitizeToolPreset(value) {
  const normalized = String(value || "").trim().toLowerCase();
  return TOOL_PRESETS.has(normalized) ? normalized : "full";
}

function sanitizeFidelityPreset(value) {
  const normalized = String(value || "").trim().toLowerCase();
  return FIDELITY_PRESETS.has(normalized) ? normalized : "strict";
}

function sanitizeArtifactPreset(value) {
  const normalized = String(value || "").trim().toLowerCase();
  return ARTIFACT_PRESETS.has(normalized) ? normalized : "medium";
}

function sanitizeSharpnessPreset(value) {
  const normalized = String(value || "").trim().toLowerCase();
  return SHARPNESS_PRESETS.has(normalized) ? normalized : "standard";
}

function clampDimension(value) {
  const parsed = Math.floor(Number(value) || 0);
  if (!Number.isFinite(parsed)) {
    return 0;
  }
  return Math.max(0, Math.min(8192, parsed));
}

function resolveTargetSize({
  sourceWidth,
  sourceHeight,
  targetWidth,
  targetHeight,
  preserveAspectRatio = true,
}) {
  const safeSourceWidth = Math.max(1, clampDimension(sourceWidth));
  const safeSourceHeight = Math.max(1, clampDimension(sourceHeight));
  const safeTargetWidth = clampDimension(targetWidth) || safeSourceWidth;
  const safeTargetHeight = clampDimension(targetHeight) || safeSourceHeight;

  if (!preserveAspectRatio) {
    return {
      width: safeTargetWidth,
      height: safeTargetHeight,
    };
  }

  const sourceRatio = safeSourceWidth / safeSourceHeight;
  const targetRatio = safeTargetWidth / safeTargetHeight;

  if (Math.abs(sourceRatio - targetRatio) < 0.0001) {
    return {
      width: safeTargetWidth,
      height: safeTargetHeight,
    };
  }

  if (sourceRatio > targetRatio) {
    return {
      width: safeTargetWidth,
      height: Math.max(1, Math.round(safeTargetWidth / sourceRatio)),
    };
  }

  return {
    width: Math.max(1, Math.round(safeTargetHeight * sourceRatio)),
    height: safeTargetHeight,
  };
}

function buildQualityPrompt({
  toolPreset,
  fidelityPreset,
  artifactPreset,
  sharpnessPreset,
}) {
  const toolLines = {
    upscale: "Prioritize high-resolution reconstruction, edge stability, and texture recovery.",
    denoise: "Prioritize denoising and compression cleanup while preserving natural detail.",
    repair: "Prioritize repairing artifacts, defects, and damaged regions while preserving structure.",
    full: "Apply a full production quality pass: denoise, artifact repair, and high-detail enhancement.",
  };

  const fidelityLines = {
    strict: "Use strict content fidelity: do not alter composition, identity, geometry, or style.",
    balanced: "Use balanced fidelity: preserve identity/composition, allow minimal reconstruction for quality recovery.",
    aggressive: "Use aggressive enhancement while still preserving identity, pose, framing, and scene layout.",
  };

  const artifactLines = {
    light: "Treat artifacts as light: remove minor noise and micro compression.",
    medium: "Treat artifacts as medium: remove visible noise, blocking, ringing, and blur.",
    heavy: "Treat artifacts as heavy: aggressively remove severe noise, blocking, banding, and damage.",
  };

  const sharpnessLines = {
    soft: "Keep sharpening conservative. Avoid halos and over-processed edges.",
    standard: "Use neutral sharpening. Preserve crisp detail with natural micro-contrast.",
    crisp: "Use high micro-detail sharpening while preventing edge halos and fake textures.",
  };

  return [
    "Production image quality enhancement only.",
    "No stylization, no repainting, no artistic reinterpretation, no new objects, no text overlays.",
    "Preserve original color intent and white balance unless correction is required for quality restoration.",
    toolLines[toolPreset],
    fidelityLines[fidelityPreset],
    artifactLines[artifactPreset],
    sharpnessLines[sharpnessPreset],
    "Output one clean, stable, high-fidelity image.",
  ]
    .filter(Boolean)
    .join(" ");
}

async function buildInlineQwenQualityResultPayload(sessionId) {
  const resultPath = getQwenQualityAssetPath(sessionId, "result.png");
  const buffer = await fs.readFile(resultPath);
  return {
    mimeType: "image/png",
    base64: buffer.toString("base64"),
  };
}

async function createQwenQualitySession({
  user,
  sourceImagePath,
  sourceImageName,
  model,
  toolPreset,
  fidelityPreset,
  artifactPreset,
  sharpnessPreset,
  targetWidth,
  targetHeight,
  preserveAspectRatio = true,
}) {
  await ensureQwenQualityStorage();

  const sessionId = randomUUID();
  const sessionDir = getQwenQualitySessionDir(sessionId);
  await ensureDir(sessionDir);

  const sourcePath = path.join(sessionDir, "source.png");
  const preparedPath = path.join(sessionDir, "prepared.png");
  const resultPath = path.join(sessionDir, "result.png");
  const metadataPath = path.join(sessionDir, "metadata.json");

  await sharp(sourceImagePath).png().toFile(sourcePath);

  const sourceMeta = await getImageMetadata(sourcePath);
  const resolvedTargetSize = resolveTargetSize({
    sourceWidth: sourceMeta.width,
    sourceHeight: sourceMeta.height,
    targetWidth,
    targetHeight,
    preserveAspectRatio,
  });

  const safeToolPreset = sanitizeToolPreset(toolPreset);
  const safeFidelityPreset = sanitizeFidelityPreset(fidelityPreset);
  const safeArtifactPreset = sanitizeArtifactPreset(artifactPreset);
  const safeSharpnessPreset = sanitizeSharpnessPreset(sharpnessPreset);

  await sharp(sourcePath)
    .resize({
      width: resolvedTargetSize.width,
      height: resolvedTargetSize.height,
      fit: "fill",
      kernel: "lanczos3",
    })
    .png()
    .toFile(preparedPath);

  const qualityPrompt = buildQualityPrompt({
    toolPreset: safeToolPreset,
    fidelityPreset: safeFidelityPreset,
    artifactPreset: safeArtifactPreset,
    sharpnessPreset: safeSharpnessPreset,
  });

  const phase = safeToolPreset === "denoise" ? "cleanup" : "variant";
  const result = await createImageEdit({
    prompt: qualityPrompt,
    imagePath: preparedPath,
    outputDir: sessionDir,
    labelPrefix: "qwen-quality",
    model,
    phase,
    preserveNativeResolution: true,
    sourceWidth: resolvedTargetSize.width,
    sourceHeight: resolvedTargetSize.height,
  });

  await fs.copyFile(result.outputFile, resultPath);
  const resultMeta = await getImageMetadata(resultPath);

  const createdAt = new Date().toISOString();
  const metadata = {
    id: sessionId,
    ownerUserId: String(user?.id || "").trim(),
    ownerUsername: String(user?.username || "").trim(),
    sourceImageName: String(sourceImageName || "quality-source.png").trim() || "quality-source.png",
    model: String(model || "").trim(),
    toolPreset: safeToolPreset,
    fidelityPreset: safeFidelityPreset,
    artifactPreset: safeArtifactPreset,
    sharpnessPreset: safeSharpnessPreset,
    preserveAspectRatio: Boolean(preserveAspectRatio),
    sourceWidth: sourceMeta.width,
    sourceHeight: sourceMeta.height,
    targetWidth: resolvedTargetSize.width,
    targetHeight: resolvedTargetSize.height,
    resultWidth: resultMeta.width,
    resultHeight: resultMeta.height,
    qualityPrompt,
    createdAt,
    updatedAt: createdAt,
  };

  await writeJson(metadataPath, metadata);

  return {
    ...metadata,
    sourceUrl: buildQwenQualityAssetUrl(sessionId, "source.png", createdAt),
    preparedUrl: buildQwenQualityAssetUrl(sessionId, "prepared.png", createdAt),
    resultUrl: buildQwenQualityAssetUrl(sessionId, "result.png", createdAt),
  };
}

module.exports = {
  ensureQwenQualityStorage,
  readQwenQualitySession,
  getQwenQualityAssetPath,
  buildQwenQualityAssetUrl,
  buildInlineQwenQualityResultPayload,
  createQwenQualitySession,
};

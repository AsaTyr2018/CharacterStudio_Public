const fs = require("fs/promises");
const path = require("path");
const { randomUUID } = require("crypto");
const sharp = require("sharp");
const paths = require("../config/paths");
const { AppError } = require("../lib/errors");
const { ensureDir, readJson, writeJson } = require("../lib/fs-utils");
const {
  createImageToVideo,
  ASPECT_RATIO_CHOICES,
  resolveVideoAspectRatioChoice,
} = require("./comfy-service");

const ALLOWED_I2V_FILES = new Set([
  "source.png",
  "result.mp4",
  "metadata.json",
]);

const I2V_ASPECT_RATIO_CHOICES = [...ASPECT_RATIO_CHOICES];

function getI2VSessionDir(sessionId) {
  return path.join(paths.i2vSessionsDir, String(sessionId || "").trim());
}

function getI2VAssetPath(sessionId, fileName) {
  if (!ALLOWED_I2V_FILES.has(fileName)) {
    throw new AppError("I2V asset not found.", 404);
  }
  return path.join(getI2VSessionDir(sessionId), fileName);
}

function buildI2VAssetUrl(sessionId, fileName, version = "") {
  const basePath = `/i2v/assets/${encodeURIComponent(sessionId)}/${encodeURIComponent(fileName)}`;
  const normalizedVersion = String(version || "").trim();
  return normalizedVersion ? `${basePath}?v=${encodeURIComponent(normalizedVersion)}` : basePath;
}

async function ensureI2VStorage() {
  await ensureDir(paths.i2vSessionsDir);
}

async function readI2VSession(sessionId) {
  const item = await readJson(getI2VAssetPath(sessionId, "metadata.json"), null);
  if (!item) {
    throw new AppError("I2V session not found.", 404);
  }
  return item;
}

async function createImageToVideoSession({
  user,
  sourceImagePath,
  sourceImageName,
  prompt,
  targetAspectRatio,
  durationSeconds = 3,
  audioMode = "none",
  lora = null,
}) {
  const ownerUserId = String(user?.id || "").trim();
  if (!ownerUserId) {
    throw new AppError("I2V user context is required.", 400);
  }
  const normalizedPrompt = String(prompt || "").trim();
  const motionMode = normalizedPrompt ? "directed" : "auto";
  const normalizedAspectRatio = await resolveVideoAspectRatioChoice(
    targetAspectRatio,
    sourceImagePath,
    "16:9"
  );
  const normalizedLora = lora && typeof lora === "object" ? lora : null;

  await ensureI2VStorage();

  const sessionId = randomUUID();
  const sessionDir = getI2VSessionDir(sessionId);
  await ensureDir(sessionDir);

  const sourcePath = getI2VAssetPath(sessionId, "source.png");
  const resultPath = getI2VAssetPath(sessionId, "result.mp4");

  await sharp(sourceImagePath).rotate().png().toFile(sourcePath);

  const result = await createImageToVideo({
    prompt: normalizedPrompt,
    imagePath: sourcePath,
    outputDir: sessionDir,
    aspectRatio: normalizedAspectRatio,
    labelPrefix: "i2v",
    durationSeconds: Number(durationSeconds) || 3,
    audioMode: String(audioMode || "none").trim(),
    loraName: String(normalizedLora?.backendFileName || "").trim(),
    loraTrigger: String(normalizedLora?.trigger || "").trim(),
  });

  await fs.copyFile(result.outputFile, resultPath);

  const createdAt = new Date().toISOString();
  const item = {
    id: sessionId,
    ownerUserId,
    ownerUsername: String(user?.username || "").trim(),
    prompt: normalizedPrompt,
    motionMode,
    targetAspectRatio: normalizedAspectRatio,
    durationSeconds: Number(durationSeconds) || 3,
    audioMode: String(audioMode || "none").trim() === "native_audio" ? "native_audio" : "none",
    loraId: normalizedLora?.id || "",
    loraDisplayName: normalizedLora?.displayName || normalizedLora?.name || "",
    loraBackendFileName: normalizedLora?.backendFileName || "",
    loraTrigger: String(normalizedLora?.trigger || "").trim(),
    sourceImageName: String(sourceImageName || "source-image").trim() || "source-image",
    sourceUrl: buildI2VAssetUrl(sessionId, "source.png", createdAt),
    resultUrl: buildI2VAssetUrl(sessionId, "result.mp4", createdAt),
    createdAt,
    updatedAt: createdAt,
  };

  await writeJson(getI2VAssetPath(sessionId, "metadata.json"), item);
  return item;
}

module.exports = {
  I2V_ASPECT_RATIO_CHOICES,
  ensureI2VStorage,
  readI2VSession,
  createImageToVideoSession,
  getI2VAssetPath,
  buildI2VAssetUrl,
};

const fs = require("fs/promises");
const path = require("path");
const { randomUUID } = require("crypto");
const paths = require("../config/paths");
const { AppError } = require("../lib/errors");
const { ensureDir, readJson, writeJson } = require("../lib/fs-utils");
const { createAceStepAudio } = require("./comfy-service");

const ALLOWED_AUDIO_FILES = new Set([
  "result.mp3",
  "metadata.json",
]);

function getAudioSessionDir(sessionId) {
  return path.join(paths.audioSessionsDir, String(sessionId || "").trim());
}

function getAudioAssetPath(sessionId, fileName) {
  if (!ALLOWED_AUDIO_FILES.has(fileName)) {
    throw new AppError("Audio asset not found.", 404);
  }
  return path.join(getAudioSessionDir(sessionId), fileName);
}

function buildAudioAssetUrl(sessionId, fileName, version = "") {
  const basePath = `/audio/assets/${encodeURIComponent(sessionId)}/${encodeURIComponent(fileName)}`;
  const normalizedVersion = String(version || "").trim();
  return normalizedVersion ? `${basePath}?v=${encodeURIComponent(normalizedVersion)}` : basePath;
}

async function ensureAudioStorage() {
  await ensureDir(paths.audioSessionsDir);
}

async function readAudioSession(sessionId) {
  const item = await readJson(getAudioAssetPath(sessionId, "metadata.json"), null);
  if (!item) {
    throw new AppError("Audio session not found.", 404);
  }
  return item;
}

async function createAudioSession({
  user,
  tags,
  lyrics,
  durationSeconds,
  speed,
  bpm,
  language,
  seed,
}) {
  const ownerUserId = String(user?.id || "").trim();
  if (!ownerUserId) {
    throw new AppError("Audio user context is required.", 400);
  }

  await ensureAudioStorage();
  const sessionId = randomUUID();
  const sessionDir = getAudioSessionDir(sessionId);
  await ensureDir(sessionDir);

  const resultPath = getAudioAssetPath(sessionId, "result.mp3");
  const metadataPath = getAudioAssetPath(sessionId, "metadata.json");

  const result = await createAceStepAudio({
    tags,
    lyrics,
    outputDir: sessionDir,
    labelPrefix: "ace-step-audio",
    durationSeconds,
    speed,
    bpm,
    language,
    seed,
  });

  await fs.copyFile(result.outputFile, resultPath);

  const createdAt = new Date().toISOString();
  const item = {
    id: sessionId,
    ownerUserId,
    ownerUsername: String(user?.username || "").trim(),
    tags: String(tags || "").trim(),
    lyrics: String(lyrics || "").trim(),
    durationSeconds: Number(result.durationSeconds) || Number(durationSeconds) || 120,
    speed: String(result.speed || speed || "normal").trim(),
    bpm: Number(result.bpm) || Number(bpm) || 120,
    language: String(result.language || language || "en").trim(),
    usedSeed: Number(result.seed),
    checkpoint: String(result.checkpoint || "").trim(),
    resultUrl: buildAudioAssetUrl(sessionId, "result.mp3", createdAt),
    createdAt,
    updatedAt: createdAt,
  };

  await writeJson(metadataPath, item);
  return item;
}

module.exports = {
  ensureAudioStorage,
  createAudioSession,
  readAudioSession,
  getAudioAssetPath,
  buildAudioAssetUrl,
};

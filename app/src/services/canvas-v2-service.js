const fs = require("fs/promises");
const path = require("path");
const { randomUUID } = require("crypto");
const sharp = require("sharp");
const paths = require("../config/paths");
const { AppError } = require("../lib/errors");
const { ensureDir, readJson, writeJson } = require("../lib/fs-utils");
const {
  createCanvasEditSession,
  createCanvasAspectChangeSession,
  extendCanvasImage,
  getCanvasAssetPath,
} = require("./canvas-service");

const ALLOWED_CANVAS_V2_FILES = new Set([
  "source.png",
  "original.png",
  "mask.png",
  "metadata.json",
]);

const MAX_CANVAS_V2_HISTORY = 20;
const MASK_THRESHOLD = 16;

function getCanvasV2SessionDir(sessionId) {
  return path.join(paths.canvasV2SessionsDir, String(sessionId || "").trim());
}

function getCanvasV2AssetPath(sessionId, fileName) {
  if (!ALLOWED_CANVAS_V2_FILES.has(fileName)) {
    throw new AppError("Canvas v2 asset not found.", 404);
  }
  return path.join(getCanvasV2SessionDir(sessionId), fileName);
}

function getCanvasV2HistoryDir(sessionId) {
  return path.join(getCanvasV2SessionDir(sessionId), "history");
}

function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, value));
}

function normalizeBrushState(input = {}, fallback = {}) {
  const fallbackSize = Number.isFinite(Number(fallback.size)) ? Number(fallback.size) : 28;
  const fallbackHardness = Number.isFinite(Number(fallback.hardness)) ? Number(fallback.hardness) : 0.9;
  const fallbackFlow = Number.isFinite(Number(fallback.flow)) ? Number(fallback.flow) : 0.9;
  const fallbackSpacing = Number.isFinite(Number(fallback.spacing)) ? Number(fallback.spacing) : 0.2;
  const fallbackSmoothing = Number.isFinite(Number(fallback.smoothing)) ? Number(fallback.smoothing) : 0.65;
  const inputSize = Number(input.size);
  const inputHardness = Number(input.hardness);
  const inputFlow = Number(input.flow);
  const inputSpacing = Number(input.spacing);
  const inputSmoothing = Number(input.smoothing);
  return {
    size: clamp(Number.isFinite(inputSize) ? inputSize : fallbackSize, 1, 256),
    hardness: clamp(Number.isFinite(inputHardness) ? inputHardness : fallbackHardness, 0.01, 1),
    flow: clamp(Number.isFinite(inputFlow) ? inputFlow : fallbackFlow, 0.01, 1),
    spacing: clamp(Number.isFinite(inputSpacing) ? inputSpacing : fallbackSpacing, 0.01, 2),
    smoothing: clamp(Number.isFinite(inputSmoothing) ? inputSmoothing : fallbackSmoothing, 0, 0.95),
  };
}

function buildCanvasV2AssetUrl(sessionId, fileName, version = "") {
  const basePath = `/canvas-v2/assets/${encodeURIComponent(sessionId)}/${encodeURIComponent(fileName)}`;
  const normalizedVersion = String(version || "").trim();
  if (!normalizedVersion) {
    return basePath;
  }
  return `${basePath}?v=${encodeURIComponent(normalizedVersion)}`;
}

async function ensureCanvasV2Storage() {
  await ensureDir(paths.canvasV2SessionsDir);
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

async function writeTransparentMask(maskPath, width, height) {
  await sharp({
    create: {
      width: Math.max(1, Math.round(Number(width) || 0)),
      height: Math.max(1, Math.round(Number(height) || 0)),
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .png()
    .toFile(maskPath);
}

async function readCanvasV2Workspace(sessionId) {
  const metadataPath = getCanvasV2AssetPath(sessionId, "metadata.json");
  const item = await readJson(metadataPath, null);
  if (!item) {
    throw new AppError("Canvas v2 workspace not found.", 404);
  }
  return item;
}

async function writeCanvasV2WorkspaceMetadata(sessionId, metadata) {
  const metadataPath = getCanvasV2AssetPath(sessionId, "metadata.json");
  const updatedAt = new Date().toISOString();
  await writeJson(metadataPath, {
    ...metadata,
    sourceUrl: buildCanvasV2AssetUrl(sessionId, "source.png", updatedAt),
    maskUrl: buildCanvasV2AssetUrl(sessionId, "mask.png", updatedAt),
    originalUrl: buildCanvasV2AssetUrl(sessionId, "original.png", updatedAt),
    brush: normalizeBrushState(metadata.brush || {}),
    historyPast: Array.isArray(metadata.historyPast) ? metadata.historyPast : [],
    historyFuture: Array.isArray(metadata.historyFuture) ? metadata.historyFuture : [],
    updatedAt,
  });
}

async function buildInlineCanvasV2SourcePayload(sessionId) {
  const sourcePath = getCanvasV2AssetPath(sessionId, "source.png");
  const buffer = await fs.readFile(sourcePath);
  return {
    mimeType: "image/png",
    base64: buffer.toString("base64"),
  };
}

async function buildInlineCanvasV2MaskPayload(sessionId) {
  const maskPath = getCanvasV2AssetPath(sessionId, "mask.png");
  const buffer = await fs.readFile(maskPath);
  return {
    mimeType: "image/png",
    base64: buffer.toString("base64"),
  };
}

async function createCanvasV2Workspace({
  user,
  sourceImagePath,
  sourceImageName,
  sourceJobId = "",
  sourceJobPath = "",
  sourceUploadCenterAssetId = "",
  sourceCaseId = "",
}) {
  await ensureCanvasV2Storage();
  const sessionId = randomUUID();
  const sessionDir = getCanvasV2SessionDir(sessionId);
  await ensureDir(sessionDir);

  const sourcePath = getCanvasV2AssetPath(sessionId, "source.png");
  const originalPath = getCanvasV2AssetPath(sessionId, "original.png");
  const maskPath = getCanvasV2AssetPath(sessionId, "mask.png");
  const metadataPath = getCanvasV2AssetPath(sessionId, "metadata.json");

  await sharp(sourceImagePath).png().toFile(sourcePath);
  await fs.copyFile(sourcePath, originalPath);
  const imageMeta = await getImageMetadata(sourcePath);
  await writeTransparentMask(maskPath, imageMeta.width, imageMeta.height);

  const createdAt = new Date().toISOString();
  const metadata = {
    id: sessionId,
    ownerUserId: String(user?.id || "").trim(),
    ownerUsername: String(user?.username || "").trim(),
    sourceImageName: String(sourceImageName || "canvas-source.png").trim() || "canvas-source.png",
    sourceJobId: String(sourceJobId || "").trim(),
    sourceJobPath: String(sourceJobPath || "").trim(),
    sourceUploadCenterAssetId: String(sourceUploadCenterAssetId || "").trim(),
    sourceCaseId: String(sourceCaseId || "").trim(),
    sourceWidth: imageMeta.width,
    sourceHeight: imageMeta.height,
    sourceHasAlpha: imageMeta.hasAlpha,
    brush: normalizeBrushState(),
    historyPast: [],
    historyFuture: [],
    createdAt,
    updatedAt: createdAt,
  };

  await writeJson(metadataPath, {
    ...metadata,
    sourceUrl: buildCanvasV2AssetUrl(sessionId, "source.png", createdAt),
    maskUrl: buildCanvasV2AssetUrl(sessionId, "mask.png", createdAt),
    originalUrl: buildCanvasV2AssetUrl(sessionId, "original.png", createdAt),
  });

  return readCanvasV2Workspace(sessionId);
}

async function createHistoryRevisionFromCurrent(sessionId, action = "update") {
  const historyDir = getCanvasV2HistoryDir(sessionId);
  await ensureDir(historyDir);
  const revisionId = randomUUID();
  const sourceFile = `${revisionId}-source.png`;
  const maskFile = `${revisionId}-mask.png`;
  await fs.copyFile(getCanvasV2AssetPath(sessionId, "source.png"), path.join(historyDir, sourceFile));
  await fs.copyFile(getCanvasV2AssetPath(sessionId, "mask.png"), path.join(historyDir, maskFile));
  return {
    id: revisionId,
    sourceFile,
    maskFile,
    action: String(action || "update").trim() || "update",
    createdAt: new Date().toISOString(),
  };
}

async function deleteHistoryRevisionFiles(sessionId, revision) {
  const historyDir = getCanvasV2HistoryDir(sessionId);
  if (!revision || !historyDir) {
    return;
  }
  const sourceFile = String(revision.sourceFile || "").trim();
  const maskFile = String(revision.maskFile || "").trim();
  if (sourceFile) {
    await fs.rm(path.join(historyDir, sourceFile), { force: true }).catch(() => null);
  }
  if (maskFile) {
    await fs.rm(path.join(historyDir, maskFile), { force: true }).catch(() => null);
  }
}

async function clearHistoryStack(sessionId, revisions) {
  const list = Array.isArray(revisions) ? revisions : [];
  for (const revision of list) {
    await deleteHistoryRevisionFiles(sessionId, revision);
  }
}

async function pushCanvasV2HistorySnapshot(sessionId, metadata, action = "update") {
  const nextMetadata = {
    ...metadata,
    historyPast: Array.isArray(metadata.historyPast) ? [...metadata.historyPast] : [],
    historyFuture: Array.isArray(metadata.historyFuture) ? [...metadata.historyFuture] : [],
  };

  const revision = await createHistoryRevisionFromCurrent(sessionId, action);
  nextMetadata.historyPast.push(revision);

  await clearHistoryStack(sessionId, nextMetadata.historyFuture);
  nextMetadata.historyFuture = [];

  while (nextMetadata.historyPast.length > MAX_CANVAS_V2_HISTORY) {
    const oldest = nextMetadata.historyPast.shift();
    await deleteHistoryRevisionFiles(sessionId, oldest);
  }

  return nextMetadata;
}

async function replaceImageAtomically(sourcePath, targetPath) {
  const tempPath = `${targetPath}.swap-${Date.now()}-${randomUUID()}.png`;
  await sharp(sourcePath).png().toFile(tempPath);
  await fs.rename(tempPath, targetPath);
}

async function resolveCanvasEditResultPath(editSessionId, expectedPrefix = "") {
  const sessionDir = path.dirname(getCanvasAssetPath(editSessionId, "metadata.json"));
  const preferredPath = path.join(sessionDir, "result.png");
  try {
    await fs.access(preferredPath);
    return preferredPath;
  } catch (_error) {
    // fall through to alternate search
  }

  const normalizedPrefix = String(expectedPrefix || "").trim();
  const entries = await fs.readdir(sessionDir, { withFileTypes: true }).catch(() => []);
  const candidates = entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((name) => name.endsWith("_result.png"));

  const withPreferredPrefix = normalizedPrefix
    ? candidates.find((name) => name.startsWith(`${normalizedPrefix}_`))
    : "";
  if (withPreferredPrefix) {
    return path.join(sessionDir, withPreferredPrefix);
  }
  if (candidates[0]) {
    return path.join(sessionDir, candidates[0]);
  }
  throw new AppError(`Input file is missing: ${preferredPath}`, 500);
}

async function maskHasContent(maskPath) {
  const { data } = await sharp(maskPath)
    .ensureAlpha()
    .extractChannel("alpha")
    .raw()
    .toBuffer({ resolveWithObject: true });

  for (let index = 0; index < data.length; index += 1) {
    if (data[index] > MASK_THRESHOLD) {
      return true;
    }
  }
  return false;
}

async function resizeMaskToSourceDimensions(sessionId) {
  const sourcePath = getCanvasV2AssetPath(sessionId, "source.png");
  const maskPath = getCanvasV2AssetPath(sessionId, "mask.png");
  const sourceMeta = await getImageMetadata(sourcePath);
  const tempMaskPath = `${maskPath}.resize-${Date.now()}-${randomUUID()}.png`;

  await sharp(maskPath)
    .ensureAlpha()
    .resize(sourceMeta.width, sourceMeta.height, {
      fit: "fill",
      kernel: sharp.kernel.nearest,
    })
    .png()
    .toFile(tempMaskPath);

  await fs.rename(tempMaskPath, maskPath);
}

async function updateCanvasV2WorkspaceImage(
  sessionId,
  nextSourceImagePath,
  { pushHistory = true, resetHistory = false, historyAction = "update" } = {}
) {
  let metadata = await readCanvasV2Workspace(sessionId);

  if (resetHistory) {
    await clearHistoryStack(sessionId, metadata.historyPast || []);
    await clearHistoryStack(sessionId, metadata.historyFuture || []);
    metadata.historyPast = [];
    metadata.historyFuture = [];
  } else if (pushHistory) {
    metadata = await pushCanvasV2HistorySnapshot(sessionId, metadata, historyAction);
  }

  await replaceImageAtomically(nextSourceImagePath, getCanvasV2AssetPath(sessionId, "source.png"));
  await resizeMaskToSourceDimensions(sessionId);

  const sourceMeta = await getImageMetadata(getCanvasV2AssetPath(sessionId, "source.png"));
  metadata.sourceWidth = sourceMeta.width;
  metadata.sourceHeight = sourceMeta.height;
  metadata.sourceHasAlpha = sourceMeta.hasAlpha;
  await writeCanvasV2WorkspaceMetadata(sessionId, metadata);
  return readCanvasV2Workspace(sessionId);
}

async function updateCanvasV2Mask(sessionId, maskImagePath, brushPatch = {}) {
  const metadata = await readCanvasV2Workspace(sessionId);
  const sourceMeta = await getImageMetadata(getCanvasV2AssetPath(sessionId, "source.png"));

  if (String(maskImagePath || "").trim()) {
    const maskPath = getCanvasV2AssetPath(sessionId, "mask.png");
    const tempMaskPath = `${maskPath}.upload-${Date.now()}-${randomUUID()}.png`;
    await sharp(maskImagePath)
      .ensureAlpha()
      .resize(sourceMeta.width, sourceMeta.height, {
        fit: "fill",
        kernel: sharp.kernel.nearest,
      })
      .png()
      .toFile(tempMaskPath);
    await fs.rename(tempMaskPath, maskPath);
  }

  metadata.brush = normalizeBrushState(brushPatch, metadata.brush || {});
  await writeCanvasV2WorkspaceMetadata(sessionId, metadata);
  return readCanvasV2Workspace(sessionId);
}

async function clearCanvasV2Mask(sessionId, { pushHistory = true } = {}) {
  let metadata = await readCanvasV2Workspace(sessionId);
  const maskPath = getCanvasV2AssetPath(sessionId, "mask.png");
  const sourceMeta = await getImageMetadata(getCanvasV2AssetPath(sessionId, "source.png"));

  if (pushHistory && (await maskHasContent(maskPath))) {
    metadata = await pushCanvasV2HistorySnapshot(sessionId, metadata, "clear-mask");
  }

  await writeTransparentMask(maskPath, sourceMeta.width, sourceMeta.height);
  await writeCanvasV2WorkspaceMetadata(sessionId, metadata);
  return readCanvasV2Workspace(sessionId);
}

async function restoreCanvasV2Revision(sessionId, revision) {
  if (!revision) {
    throw new AppError("Canvas v2 history entry not found.", 404);
  }
  const historyDir = getCanvasV2HistoryDir(sessionId);
  const sourceFile = String(revision.sourceFile || "").trim();
  const maskFile = String(revision.maskFile || "").trim();
  if (!sourceFile || !maskFile) {
    throw new AppError("Canvas v2 history entry is invalid.", 400);
  }

  await fs.copyFile(path.join(historyDir, sourceFile), getCanvasV2AssetPath(sessionId, "source.png"));
  await fs.copyFile(path.join(historyDir, maskFile), getCanvasV2AssetPath(sessionId, "mask.png"));
}

async function undoCanvasV2Workspace(sessionId) {
  const metadata = await readCanvasV2Workspace(sessionId);
  const historyPast = Array.isArray(metadata.historyPast) ? [...metadata.historyPast] : [];
  const historyFuture = Array.isArray(metadata.historyFuture) ? [...metadata.historyFuture] : [];

  if (!historyPast.length) {
    throw new AppError("No previous canvas version available.", 400);
  }

  const previousRevision = historyPast.pop();
  const currentRevision = await createHistoryRevisionFromCurrent(sessionId, "undo-snapshot");
  historyFuture.push(currentRevision);
  await restoreCanvasV2Revision(sessionId, previousRevision);

  const sourceMeta = await getImageMetadata(getCanvasV2AssetPath(sessionId, "source.png"));
  await writeCanvasV2WorkspaceMetadata(sessionId, {
    ...metadata,
    historyPast,
    historyFuture,
    sourceWidth: sourceMeta.width,
    sourceHeight: sourceMeta.height,
    sourceHasAlpha: sourceMeta.hasAlpha,
  });

  await deleteHistoryRevisionFiles(sessionId, previousRevision);
  return readCanvasV2Workspace(sessionId);
}

async function redoCanvasV2Workspace(sessionId) {
  const metadata = await readCanvasV2Workspace(sessionId);
  const historyPast = Array.isArray(metadata.historyPast) ? [...metadata.historyPast] : [];
  const historyFuture = Array.isArray(metadata.historyFuture) ? [...metadata.historyFuture] : [];

  if (!historyFuture.length) {
    throw new AppError("No redo canvas version available.", 400);
  }

  const nextRevision = historyFuture.pop();
  const currentRevision = await createHistoryRevisionFromCurrent(sessionId, "redo-snapshot");
  historyPast.push(currentRevision);

  while (historyPast.length > MAX_CANVAS_V2_HISTORY) {
    const oldest = historyPast.shift();
    await deleteHistoryRevisionFiles(sessionId, oldest);
  }

  await restoreCanvasV2Revision(sessionId, nextRevision);

  const sourceMeta = await getImageMetadata(getCanvasV2AssetPath(sessionId, "source.png"));
  await writeCanvasV2WorkspaceMetadata(sessionId, {
    ...metadata,
    historyPast,
    historyFuture,
    sourceWidth: sourceMeta.width,
    sourceHeight: sourceMeta.height,
    sourceHasAlpha: sourceMeta.hasAlpha,
  });

  await deleteHistoryRevisionFiles(sessionId, nextRevision);
  return readCanvasV2Workspace(sessionId);
}

async function revertCanvasV2WorkspaceToOriginal(sessionId, { pushHistory = true } = {}) {
  let metadata = await readCanvasV2Workspace(sessionId);
  if (pushHistory) {
    metadata = await pushCanvasV2HistorySnapshot(sessionId, metadata, "restore-original");
  }
  await fs.copyFile(getCanvasV2AssetPath(sessionId, "original.png"), getCanvasV2AssetPath(sessionId, "source.png"));
  const sourceMeta = await getImageMetadata(getCanvasV2AssetPath(sessionId, "source.png"));
  await writeTransparentMask(getCanvasV2AssetPath(sessionId, "mask.png"), sourceMeta.width, sourceMeta.height);
  await writeCanvasV2WorkspaceMetadata(sessionId, {
    ...metadata,
    sourceWidth: sourceMeta.width,
    sourceHeight: sourceMeta.height,
    sourceHasAlpha: sourceMeta.hasAlpha,
  });
  return readCanvasV2Workspace(sessionId);
}

async function extendCanvasV2Workspace(
  sessionId,
  {
    extendTop = 0,
    extendRight = 0,
    extendBottom = 0,
    extendLeft = 0,
  } = {}
) {
  const sourcePath = getCanvasV2AssetPath(sessionId, "source.png");
  const tempOutputPath = path.join(
    getCanvasV2SessionDir(sessionId),
    `extended-${Date.now()}-${Math.random().toString(36).slice(2, 10)}.png`
  );

  try {
    await extendCanvasImage({
      sourcePath,
      outputPath: tempOutputPath,
      extendTop,
      extendRight,
      extendBottom,
      extendLeft,
    });
    return updateCanvasV2WorkspaceImage(sessionId, tempOutputPath, {
      pushHistory: true,
      historyAction: "extend",
    });
  } finally {
    await fs.rm(tempOutputPath, { force: true }).catch(() => null);
  }
}

async function applyCanvasV2Edit({
  user,
  sessionId,
  prompt,
  systemPrompt,
  stylePrompt,
  stylePresetId = "",
  negativePrompt,
  customTag,
  model,
  loras = [],
  lora = null,
}) {
  const workspace = await readCanvasV2Workspace(sessionId);
  const sourcePath = getCanvasV2AssetPath(sessionId, "source.png");
  const maskPath = getCanvasV2AssetPath(sessionId, "mask.png");
  const useMask = await maskHasContent(maskPath);

  let editSessionId = "";
  try {
    const editSession = await createCanvasEditSession({
      user,
      sourceImagePath: sourcePath,
      sourceImageName: workspace.sourceImageName || "canvas-source.png",
      maskImagePath: useMask ? maskPath : "",
      prompt,
      systemPrompt,
      stylePrompt,
      stylePresetId,
      negativePrompt,
      customTag,
      model,
      loras,
      lora,
    });
    editSessionId = editSession.id;
    const resultPath = await resolveCanvasEditResultPath(editSession.id, "canvas-edit");

    const updatedWorkspace = await updateCanvasV2WorkspaceImage(sessionId, resultPath, {
      pushHistory: true,
      historyAction: "apply",
    });
    return updatedWorkspace;
  } finally {
    if (editSessionId) {
      await fs.rm(path.join(paths.canvasSessionsDir, editSessionId), { recursive: true, force: true }).catch(() => null);
    }
  }
}

async function changeCanvasV2Aspect({
  user,
  sessionId,
  targetAspectRatio,
  systemPrompt,
  stylePrompt,
  stylePresetId = "",
  negativePrompt,
  model,
  loras = [],
  lora = null,
}) {
  const workspace = await readCanvasV2Workspace(sessionId);

  let editSessionId = "";
  try {
    const editSession = await createCanvasAspectChangeSession({
      user,
      sourceImagePath: getCanvasV2AssetPath(sessionId, "source.png"),
      sourceImageName: workspace.sourceImageName || "canvas-source.png",
      targetAspectRatio,
      systemPrompt,
      stylePrompt,
      stylePresetId,
      negativePrompt,
      model,
      loras,
      lora,
    });
    editSessionId = editSession.id;
    const resultPath = await resolveCanvasEditResultPath(editSession.id, "canvas-aspect-change");

    const updatedWorkspace = await updateCanvasV2WorkspaceImage(sessionId, resultPath, {
      pushHistory: true,
      historyAction: "change-aspect",
    });
    return updatedWorkspace;
  } finally {
    if (editSessionId) {
      await fs.rm(path.join(paths.canvasSessionsDir, editSessionId), { recursive: true, force: true }).catch(() => null);
    }
  }
}

module.exports = {
  ensureCanvasV2Storage,
  createCanvasV2Workspace,
  readCanvasV2Workspace,
  getCanvasV2AssetPath,
  buildCanvasV2AssetUrl,
  buildInlineCanvasV2SourcePayload,
  buildInlineCanvasV2MaskPayload,
  updateCanvasV2Mask,
  clearCanvasV2Mask,
  updateCanvasV2WorkspaceImage,
  undoCanvasV2Workspace,
  redoCanvasV2Workspace,
  revertCanvasV2WorkspaceToOriginal,
  extendCanvasV2Workspace,
  applyCanvasV2Edit,
  changeCanvasV2Aspect,
};

const fs = require("fs/promises");
const path = require("path");
const { randomUUID } = require("crypto");
const sharp = require("sharp");
const paths = require("../config/paths");
const { AppError } = require("../lib/errors");
const { ensureDir, readJson, writeJson } = require("../lib/fs-utils");
const {
  createImageEdit,
  isQwenRapidAioCheckpoint,
  resolveNativeEditSize,
} = require("./comfy-service");

const MASK_THRESHOLD = 16;
const MASK_PADDING = 96;
const ALLOWED_CANVAS_FILES = new Set([
  "source.png",
  "original.png",
  "mask.png",
  "crop-source.png",
  "crop-mask.png",
  "workspace-source.png",
  "workspace-mask.png",
  "result.png",
  "metadata.json",
  "history-1.png",
  "history-2.png",
  "history-3.png",
  "history-4.png",
  "history-5.png",
]);
const MAX_CANVAS_HISTORY = 5;
const ASPECT_CHANGE_BLUR_SIGMA = 20;
const MASK_FEATHER_BLUR_SIGMA = 8;

function combineCanvasPrompt(stylePrompt, systemPrompt, loraTrigger, customTag, prompt) {
  return [
    String(stylePrompt || "").trim(),
    String(systemPrompt || "").trim(),
    String(loraTrigger || "").trim(),
    String(customTag || "").trim(),
    String(prompt || "").trim(),
  ]
    .filter(Boolean)
    .join(", ");
}

function getCanvasSessionDir(sessionId) {
  return path.join(paths.canvasSessionsDir, String(sessionId || "").trim());
}

function getCanvasAssetPath(sessionId, fileName) {
  if (!ALLOWED_CANVAS_FILES.has(fileName)) {
    throw new AppError("Canvas asset not found.", 404);
  }
  return path.join(getCanvasSessionDir(sessionId), fileName);
}

async function assertReadableCanvasImage(filePath) {
  try {
    await sharp(filePath).png().toBuffer();
  } catch (error) {
    throw new AppError(`Canvas image validation failed: ${error.message}`, 500);
  }
}

async function readCanvasSession(sessionId) {
  const metadataPath = getCanvasAssetPath(sessionId, "metadata.json");
  const item = await readJson(metadataPath, null);
  if (!item) {
    throw new AppError("Canvas session not found.", 404);
  }
  return item;
}

async function buildInlineCanvasSourcePayload(sessionId) {
  const sourcePath = getCanvasAssetPath(sessionId, "source.png");
  const buffer = await fs.readFile(sourcePath);
  return {
    mimeType: "image/png",
    base64: buffer.toString("base64"),
  };
}

function buildCanvasAssetUrl(sessionId, fileName, version = "") {
  const basePath = `/canvas/assets/${encodeURIComponent(sessionId)}/${encodeURIComponent(fileName)}`;
  const normalizedVersion = String(version || "").trim();
  if (!normalizedVersion) {
    return basePath;
  }
  return `${basePath}?v=${encodeURIComponent(normalizedVersion)}`;
}

async function ensureCanvasStorage() {
  await ensureDir(paths.canvasSessionsDir);
}

async function createCanvasSourceSession({
  user,
  sourceImagePath,
  sourceImageName,
  sourceJobId = "",
  sourceJobPath = "",
  sourceUploadCenterAssetId = "",
  sourceCaseId = "",
}) {
  await ensureCanvasStorage();
  const sessionId = randomUUID();
  const sessionDir = getCanvasSessionDir(sessionId);
  await ensureDir(sessionDir);

  const sourcePath = path.join(sessionDir, "source.png");
  const originalPath = path.join(sessionDir, "original.png");
  const metadataPath = path.join(sessionDir, "metadata.json");

  await sharp(sourceImagePath).png().toFile(sourcePath);
  await assertReadableCanvasImage(sourcePath);
  await fs.copyFile(sourcePath, originalPath);
  await assertReadableCanvasImage(originalPath);
  const { width, height, hasAlpha } = await getImageMetadata(sourcePath);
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
    sourceWidth: width,
    sourceHeight: height,
    sourceHasAlpha: hasAlpha,
    sourceUrl: buildCanvasAssetUrl(sessionId, "source.png", createdAt),
    originalUrl: buildCanvasAssetUrl(sessionId, "original.png", createdAt),
    historyDepth: 0,
    createdAt,
    updatedAt: createdAt,
  };

  await writeJson(metadataPath, metadata);
  return metadata;
}

function getCanvasHistoryPath(sessionId, index) {
  const safeIndex = Math.max(1, Math.min(MAX_CANVAS_HISTORY, Number(index) || 1));
  return getCanvasAssetPath(sessionId, `history-${safeIndex}.png`);
}

async function writeCanvasSessionMetadata(sessionId, metadata) {
  const metadataPath = getCanvasAssetPath(sessionId, "metadata.json");
  const updatedAt = new Date().toISOString();
  await writeJson(metadataPath, {
    ...metadata,
    sourceUrl: buildCanvasAssetUrl(sessionId, "source.png", updatedAt),
    originalUrl: buildCanvasAssetUrl(sessionId, "original.png", updatedAt),
    historyDepth: Math.max(0, Math.min(MAX_CANVAS_HISTORY, Number(metadata.historyDepth) || 0)),
    updatedAt,
  });
}

async function replaceCanvasAssetAtomically(sourcePath, targetPath) {
  if (path.resolve(sourcePath) === path.resolve(targetPath)) {
    await assertReadableCanvasImage(targetPath);
    return;
  }

  const targetDir = path.dirname(targetPath);
  const tempTargetPath = path.join(
    targetDir,
    `.canvas-swap-${Date.now()}-${randomUUID()}.png`
  );

  try {
    await fs.copyFile(sourcePath, tempTargetPath);
    await assertReadableCanvasImage(tempTargetPath);
    await fs.rename(tempTargetPath, targetPath);
    await assertReadableCanvasImage(targetPath);
  } finally {
    await fs.rm(tempTargetPath, { force: true }).catch(() => null);
  }
}

async function shiftCanvasHistoryUp(sessionId) {
  for (let index = MAX_CANVAS_HISTORY; index >= 2; index -= 1) {
    const previousPath = getCanvasHistoryPath(sessionId, index - 1);
    const nextPath = getCanvasHistoryPath(sessionId, index);
    try {
      await fs.copyFile(previousPath, nextPath);
    } catch (_error) {
      await fs.rm(nextPath, { force: true }).catch(() => null);
    }
  }
}

async function clearCanvasHistory(sessionId) {
  for (let index = 1; index <= MAX_CANVAS_HISTORY; index += 1) {
    await fs.rm(getCanvasHistoryPath(sessionId, index), { force: true }).catch(() => null);
  }
}

async function updateCanvasWorkspaceSource({
  sessionId,
  nextSourceImagePath,
  pushCurrentToHistory = true,
  resetHistory = false,
}) {
  const metadata = await readCanvasSession(sessionId);
  const sourcePath = getCanvasAssetPath(sessionId, "source.png");

  if (resetHistory) {
    await clearCanvasHistory(sessionId);
    metadata.historyDepth = 0;
  } else if (pushCurrentToHistory) {
    await shiftCanvasHistoryUp(sessionId);
    await fs.copyFile(sourcePath, getCanvasHistoryPath(sessionId, 1));
    await assertReadableCanvasImage(getCanvasHistoryPath(sessionId, 1));
    metadata.historyDepth = Math.min(MAX_CANVAS_HISTORY, (Number(metadata.historyDepth) || 0) + 1);
  }

  await replaceCanvasAssetAtomically(nextSourceImagePath, sourcePath);
  const imageMeta = await getImageMetadata(sourcePath);
  metadata.sourceWidth = imageMeta.width;
  metadata.sourceHeight = imageMeta.height;
  metadata.sourceHasAlpha = imageMeta.hasAlpha;
  await writeCanvasSessionMetadata(sessionId, metadata);
  return readCanvasSession(sessionId);
}

async function revertCanvasWorkspaceToPreviousVersion(sessionId) {
  const metadata = await readCanvasSession(sessionId);
  const historyDepth = Number(metadata.historyDepth) || 0;
  if (historyDepth <= 0) {
    throw new AppError("No previous canvas version available.", 400);
  }

  const sourcePath = getCanvasAssetPath(sessionId, "source.png");
  const previousPath = getCanvasHistoryPath(sessionId, 1);
  await replaceCanvasAssetAtomically(previousPath, sourcePath);

  for (let index = 1; index < MAX_CANVAS_HISTORY; index += 1) {
    const nextPath = getCanvasHistoryPath(sessionId, index + 1);
    const currentPath = getCanvasHistoryPath(sessionId, index);
    try {
      await fs.copyFile(nextPath, currentPath);
    } catch (_error) {
      await fs.rm(currentPath, { force: true }).catch(() => null);
    }
  }
  await fs.rm(getCanvasHistoryPath(sessionId, MAX_CANVAS_HISTORY), { force: true }).catch(() => null);

  const imageMeta = await getImageMetadata(sourcePath);
  metadata.historyDepth = Math.max(0, historyDepth - 1);
  metadata.sourceWidth = imageMeta.width;
  metadata.sourceHeight = imageMeta.height;
  metadata.sourceHasAlpha = imageMeta.hasAlpha;
  await writeCanvasSessionMetadata(sessionId, metadata);
  return readCanvasSession(sessionId);
}

async function revertCanvasWorkspaceToOriginal(sessionId) {
  const metadata = await readCanvasSession(sessionId);
  const sourcePath = getCanvasAssetPath(sessionId, "source.png");
  const originalPath = getCanvasAssetPath(sessionId, "original.png");
  await replaceCanvasAssetAtomically(originalPath, sourcePath);
  await clearCanvasHistory(sessionId);
  const imageMeta = await getImageMetadata(sourcePath);
  metadata.historyDepth = 0;
  metadata.sourceWidth = imageMeta.width;
  metadata.sourceHeight = imageMeta.height;
  metadata.sourceHasAlpha = imageMeta.hasAlpha;
  await writeCanvasSessionMetadata(sessionId, metadata);
  return readCanvasSession(sessionId);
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

async function normalizeCanvasMask(maskPath, targetWidth, targetHeight, outputPath) {
  await sharp(maskPath)
    .resize(targetWidth, targetHeight, {
      fit: "fill",
      kernel: sharp.kernel.nearest,
    })
    .png()
    .toFile(outputPath);
}

async function computeMaskBoundingBox(maskPath) {
  const { data, info } = await sharp(maskPath)
    .ensureAlpha()
    .extractChannel("alpha")
    .raw()
    .toBuffer({ resolveWithObject: true });

  let minX = info.width;
  let minY = info.height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < info.height; y += 1) {
    for (let x = 0; x < info.width; x += 1) {
      const value = data[(y * info.width) + x];
      if (value > MASK_THRESHOLD) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (maxX < 0 || maxY < 0) {
    throw new AppError("Paint a mask before applying the canvas edit.", 400);
  }

  const left = Math.max(0, minX - MASK_PADDING);
  const top = Math.max(0, minY - MASK_PADDING);
  const width = Math.min(info.width - left, (maxX - minX + 1) + MASK_PADDING * 2);
  const height = Math.min(info.height - top, (maxY - minY + 1) + MASK_PADDING * 2);

  return { left, top, width, height };
}

async function cropImage(inputPath, bbox, outputPath) {
  await sharp(inputPath)
    .extract({
      left: bbox.left,
      top: bbox.top,
      width: bbox.width,
      height: bbox.height,
    })
    .png()
    .toFile(outputPath);
}

function resolveCanvasWorkspaceSize(model, cropWidth, cropHeight) {
  const checkpoint = String(model || "").trim();
  if (isQwenRapidAioCheckpoint(checkpoint)) {
    return resolveNativeEditSize({
      sourceWidth: cropWidth,
      sourceHeight: cropHeight,
    });
  }

  return {
    width: Math.max(64, Math.round(Number(cropWidth) || 0)),
    height: Math.max(64, Math.round(Number(cropHeight) || 0)),
  };
}

function ensureCompositeSurfaceDimensions({
  requestedWidth,
  requestedHeight,
  minimumWidth,
  minimumHeight,
}) {
  return {
    width: Math.max(
      1,
      Math.round(Number(requestedWidth) || 0),
      Math.round(Number(minimumWidth) || 0)
    ),
    height: Math.max(
      1,
      Math.round(Number(requestedHeight) || 0),
      Math.round(Number(minimumHeight) || 0)
    ),
  };
}

async function buildEditWorkspace({
  cropSourcePath,
  cropMaskPath,
  workspaceSourcePath,
  workspaceMaskPath,
  workspaceWidth,
  workspaceHeight,
}) {
  const cropMeta = await getImageMetadata(cropSourcePath);
  const safeWorkspace = ensureCompositeSurfaceDimensions({
    requestedWidth: workspaceWidth,
    requestedHeight: workspaceHeight,
    minimumWidth: cropMeta.width,
    minimumHeight: cropMeta.height,
  });
  const offsetX = Math.max(0, Math.floor((safeWorkspace.width - cropMeta.width) / 2));
  const offsetY = Math.max(0, Math.floor((safeWorkspace.height - cropMeta.height) / 2));
  const cropSourceBuffer = await sharp(cropSourcePath).png().toBuffer();
  const cropMaskBuffer = await sharp(cropMaskPath).png().toBuffer();

  await sharp({
    create: {
      width: safeWorkspace.width,
      height: safeWorkspace.height,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite([{ input: cropSourceBuffer, left: offsetX, top: offsetY }])
    .png()
    .toFile(workspaceSourcePath);

  await sharp({
    create: {
      width: safeWorkspace.width,
      height: safeWorkspace.height,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite([{ input: cropMaskBuffer, left: offsetX, top: offsetY }])
    .png()
    .toFile(workspaceMaskPath);

  return {
    offsetX,
    offsetY,
    width: cropMeta.width,
    height: cropMeta.height,
  };
}

async function cropWorkspaceResult(inputPath, placement, outputPath) {
  await sharp(inputPath)
    .extract({
      left: placement.offsetX,
      top: placement.offsetY,
      width: placement.width,
      height: placement.height,
    })
    .png()
    .toFile(outputPath);
}

async function buildMaskedEditedCrop(editedCropPath, maskCropPath, outputPath) {
  const [editedMeta, maskMeta] = await Promise.all([
    getImageMetadata(editedCropPath),
    getImageMetadata(maskCropPath),
  ]);
  const editedInput =
    editedMeta.width === maskMeta.width && editedMeta.height === maskMeta.height
      ? editedCropPath
      : await sharp(editedCropPath)
          .resize(maskMeta.width, maskMeta.height, { fit: "fill" })
          .png()
          .toBuffer();

  const maskInput = await sharp(maskCropPath)
    .blur(MASK_FEATHER_BLUR_SIGMA)
    .png()
    .toBuffer();

  await sharp(editedInput)
    .composite([{ input: maskInput, blend: "dest-in" }])
    .png()
    .toFile(outputPath);
}

async function compositeEditedCrop(sourcePath, maskedCropPath, bbox, outputPath) {
  const maskedCropMeta = await getImageMetadata(maskedCropPath);
  const compositeInput =
    maskedCropMeta.width === bbox.width && maskedCropMeta.height === bbox.height
      ? maskedCropPath
      : await sharp(maskedCropPath)
          .resize(bbox.width, bbox.height, { fit: "fill" })
          .png()
          .toBuffer();

  await sharp(sourcePath)
    .composite([{ input: compositeInput, left: bbox.left, top: bbox.top }])
    .png()
    .toFile(outputPath);
}

async function extendCanvasImage({
  sourcePath,
  outputPath,
  extendTop = 0,
  extendRight = 0,
  extendBottom = 0,
  extendLeft = 0,
}) {
  const sourceMeta = await getImageMetadata(sourcePath);
  const top = Math.max(0, Math.floor(Number(extendTop) || 0));
  const right = Math.max(0, Math.floor(Number(extendRight) || 0));
  const bottom = Math.max(0, Math.floor(Number(extendBottom) || 0));
  const left = Math.max(0, Math.floor(Number(extendLeft) || 0));

  if (!top && !right && !bottom && !left) {
    throw new AppError("Provide at least one canvas extension value.", 400);
  }

  const sourceBuffer = await sharp(sourcePath).png().toBuffer();
  await sharp({
    create: {
      width: sourceMeta.width + left + right,
      height: sourceMeta.height + top + bottom,
      channels: 4,
      background: { r: 255, g: 255, b: 255, alpha: 1 },
    },
  })
    .composite([{ input: sourceBuffer, left, top }])
    .png()
    .toFile(outputPath);

  return {
    width: sourceMeta.width + left + right,
    height: sourceMeta.height + top + bottom,
    left,
    top,
    right,
    bottom,
  };
}

function parseAspectRatioValue(value) {
  const normalized = String(value || "").trim();
  if (!normalized || !normalized.includes(":")) {
    throw new AppError("Invalid aspect ratio.", 400);
  }
  const [widthPart, heightPart] = normalized.split(":", 2);
  const width = Number(widthPart);
  const height = Number(heightPart);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new AppError("Invalid aspect ratio.", 400);
  }
  return width / height;
}

function resolveExpandedCanvasSize(width, height, targetAspectRatio) {
  const sourceWidth = Math.max(1, Math.round(Number(width) || 0));
  const sourceHeight = Math.max(1, Math.round(Number(height) || 0));
  const currentAspectRatio = sourceWidth / sourceHeight;
  const targetAspect = parseAspectRatioValue(targetAspectRatio);

  let nextWidth = sourceWidth;
  let nextHeight = sourceHeight;

  if (Math.abs(currentAspectRatio - targetAspect) < 0.0001) {
    return { width: sourceWidth, height: sourceHeight, unchanged: true };
  }

  if (targetAspect > currentAspectRatio) {
    nextWidth = Math.max(sourceWidth, Math.ceil(sourceHeight * targetAspect));
  } else {
    nextHeight = Math.max(sourceHeight, Math.ceil(sourceWidth / targetAspect));
  }

  return {
    width: nextWidth,
    height: nextHeight,
    unchanged: false,
  };
}

function buildAspectChangePrompt(targetAspectRatio) {
  return [
    `change the canvas to ${targetAspectRatio}`,
    "preserve the main character exactly",
    "keep character identity, face, hair, body, pose, outfit, proportions, and scale unchanged",
    "do not crop, duplicate, replace, or redesign the character",
    "expand the composition naturally to fit the new aspect ratio",
    "fill the newly added space with coherent background and scene detail that matches the existing image",
    "keep the original style, lighting, colors, and perspective consistent",
  ].join(", ");
}

async function buildAspectChangeWorkspace({
  sourcePath,
  workspaceSourcePath,
  targetAspectRatio,
}) {
  const sourceMeta = await getImageMetadata(sourcePath);
  const dimensions = resolveExpandedCanvasSize(
    sourceMeta.width,
    sourceMeta.height,
    targetAspectRatio
  );

  if (dimensions.unchanged) {
    await fs.copyFile(sourcePath, workspaceSourcePath);
    return {
      width: sourceMeta.width,
      height: sourceMeta.height,
      offsetX: 0,
      offsetY: 0,
      unchanged: true,
    };
  }

  const offsetX = Math.max(0, Math.floor((dimensions.width - sourceMeta.width) / 2));
  const offsetY = Math.max(0, Math.floor((dimensions.height - sourceMeta.height) / 2));
  const sourceBuffer = await sharp(sourcePath).png().toBuffer();
  const blurredBackdrop = await sharp(sourcePath)
    .resize(dimensions.width, dimensions.height, {
      fit: "cover",
      position: "centre",
    })
    .blur(ASPECT_CHANGE_BLUR_SIGMA)
    .png()
    .toBuffer();

  await sharp(blurredBackdrop)
    .composite([{ input: sourceBuffer, left: offsetX, top: offsetY }])
    .png()
    .toFile(workspaceSourcePath);

  return {
    width: dimensions.width,
    height: dimensions.height,
    offsetX,
    offsetY,
    unchanged: false,
  };
}

async function createCanvasEditSession({
  user,
  sourceImagePath,
  sourceImageName,
  maskImagePath = "",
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
  await ensureCanvasStorage();
  const sessionId = randomUUID();
  const sessionDir = getCanvasSessionDir(sessionId);
  await ensureDir(sessionDir);

  const sourcePath = path.join(sessionDir, "source.png");
  const maskPath = path.join(sessionDir, "mask.png");
  const cropSourcePath = path.join(sessionDir, "crop-source.png");
  const cropMaskPath = path.join(sessionDir, "crop-mask.png");
  const workspaceSourcePath = path.join(sessionDir, "workspace-source.png");
  const workspaceMaskPath = path.join(sessionDir, "workspace-mask.png");
  const resultPath = path.join(sessionDir, "result.png");
  const metadataPath = path.join(sessionDir, "metadata.json");

  const resolvedLoras = Array.isArray(loras) && loras.length > 0 ? loras : lora ? [lora] : [];
  const loraConfigs = resolvedLoras
    .map((item) => ({
      displayName: String(item?.displayName || "").trim(),
      backendFileName: String(item?.backendFileName || item?.name || "").trim(),
      trigger: String(item?.trigger || "").trim(),
      weight: Number.isFinite(Number(item?.weight)) ? Number(item.weight) : 1,
      modelStrength: Number.isFinite(Number(item?.modelStrength))
        ? Number(item.modelStrength)
        : Number.isFinite(Number(item?.weight))
          ? Number(item.weight)
          : 1,
      clipStrength: Number.isFinite(Number(item?.clipStrength)) ? Number(item.clipStrength) : 0,
    }))
    .filter((item) => item.backendFileName);
  const loraTrigger = loraConfigs
    .map((item) => item.trigger)
    .filter(Boolean)
    .join(", ");
  const finalPrompt = combineCanvasPrompt(
    stylePrompt,
    systemPrompt,
    loraTrigger,
    customTag,
    prompt
  );

  await sharp(sourceImagePath).png().toFile(sourcePath);
  const { width, height, hasAlpha } = await getImageMetadata(sourcePath);
  let bbox = null;
  let maskUsed = false;

  if (String(maskImagePath || "").trim()) {
    await normalizeCanvasMask(maskImagePath, width, height, maskPath);
    bbox = await computeMaskBoundingBox(maskPath);
    await cropImage(sourcePath, bbox, cropSourcePath);
    await cropImage(maskPath, bbox, cropMaskPath);
    const workspaceSize = resolveCanvasWorkspaceSize(model, bbox.width, bbox.height);
    const placement = await buildEditWorkspace({
      cropSourcePath,
      cropMaskPath,
      workspaceSourcePath,
      workspaceMaskPath,
      workspaceWidth: workspaceSize.width,
      workspaceHeight: workspaceSize.height,
    });

    const workspaceResult = await createImageEdit({
      prompt: finalPrompt,
      imagePath: workspaceSourcePath,
      outputDir: sessionDir,
      labelPrefix: "canvas-edit",
      model,
      negativePrompt,
      preserveSourceRatio: false,
      preserveNativeResolution: true,
      sourceWidth: workspaceSize.width,
      sourceHeight: workspaceSize.height,
      loras: loraConfigs,
      stylePresetId,
    });

    const editedCropPath = path.join(sessionDir, "edited-crop.png");
    await cropWorkspaceResult(workspaceResult.outputFile, placement, editedCropPath);
    const maskedCropPath = path.join(sessionDir, "masked-crop.png");
    await buildMaskedEditedCrop(
      editedCropPath,
      cropMaskPath,
      maskedCropPath
    );
    await compositeEditedCrop(sourcePath, maskedCropPath, bbox, resultPath);
    await fs.rm(maskedCropPath, { force: true }).catch(() => null);
    await fs.rm(editedCropPath, { force: true }).catch(() => null);
    maskUsed = true;
  } else {
    const fullResult = await createImageEdit({
      prompt: finalPrompt,
      imagePath: sourcePath,
      outputDir: sessionDir,
      labelPrefix: "canvas-edit",
      model,
      negativePrompt,
      preserveSourceRatio: true,
      preserveNativeResolution: true,
      sourceWidth: width,
      sourceHeight: height,
      loras: loraConfigs,
      stylePresetId,
    });
    await fs.copyFile(fullResult.outputFile, resultPath);
  }

  const metadata = {
    id: sessionId,
    ownerUserId: String(user?.id || "").trim(),
    ownerUsername: String(user?.username || "").trim(),
    sourceImageName: String(sourceImageName || "canvas-source").trim(),
    prompt: String(prompt || "").trim(),
    finalPrompt,
    systemPrompt: String(systemPrompt || "").trim(),
    stylePrompt: String(stylePrompt || "").trim(),
    stylePresetId: String(stylePresetId || "").trim(),
    negativePrompt: String(negativePrompt || "").trim(),
    customTag: String(customTag || "").trim(),
    model: String(model || "").trim(),
    loraDisplayName: String(loraConfigs[0]?.displayName || "").trim(),
    loraBackendFileName: String(loraConfigs[0]?.backendFileName || "").trim(),
    loras: loraConfigs,
    sourceHasAlpha: hasAlpha,
    bbox,
    maskUsed,
    width,
    height,
    createdAt: new Date().toISOString(),
  };
  await writeJson(metadataPath, metadata);

  return {
    ...metadata,
    sourceUrl: buildCanvasAssetUrl(sessionId, "source.png"),
    maskUrl: maskUsed ? buildCanvasAssetUrl(sessionId, "mask.png") : "",
    resultUrl: buildCanvasAssetUrl(sessionId, "result.png"),
  };
}

async function createCanvasAspectChangeSession({
  user,
  sourceImagePath,
  sourceImageName,
  targetAspectRatio,
  systemPrompt,
  stylePrompt,
  stylePresetId = "",
  negativePrompt,
  model,
  loras = [],
  lora = null,
}) {
  await ensureCanvasStorage();
  const sessionId = randomUUID();
  const sessionDir = getCanvasSessionDir(sessionId);
  await ensureDir(sessionDir);

  const sourcePath = path.join(sessionDir, "source.png");
  const workspaceSourcePath = path.join(sessionDir, "workspace-source.png");
  const resultPath = path.join(sessionDir, "result.png");
  const metadataPath = path.join(sessionDir, "metadata.json");

  await sharp(sourceImagePath).png().toFile(sourcePath);
  const sourceMeta = await getImageMetadata(sourcePath);
  const workspace = await buildAspectChangeWorkspace({
    sourcePath,
    workspaceSourcePath,
    targetAspectRatio,
  });

  const resolvedLoras = Array.isArray(loras) && loras.length > 0 ? loras : lora ? [lora] : [];
  const loraConfigs = resolvedLoras
    .map((item) => ({
      displayName: String(item?.displayName || "").trim(),
      backendFileName: String(item?.backendFileName || item?.name || "").trim(),
      trigger: String(item?.trigger || "").trim(),
      weight: Number.isFinite(Number(item?.weight)) ? Number(item.weight) : 1,
      modelStrength: Number.isFinite(Number(item?.modelStrength))
        ? Number(item.modelStrength)
        : Number.isFinite(Number(item?.weight))
          ? Number(item.weight)
          : 1,
      clipStrength: Number.isFinite(Number(item?.clipStrength)) ? Number(item.clipStrength) : 0,
    }))
    .filter((item) => item.backendFileName);
  const loraTrigger = loraConfigs
    .map((item) => item.trigger)
    .filter(Boolean)
    .join(", ");
  const prompt = buildAspectChangePrompt(targetAspectRatio);
  const finalPrompt = combineCanvasPrompt(
    stylePrompt,
    systemPrompt,
    loraTrigger,
    "",
    prompt
  );

  const result = await createImageEdit({
    prompt: finalPrompt,
    imagePath: workspaceSourcePath,
    outputDir: sessionDir,
    labelPrefix: "canvas-aspect-change",
    model,
    negativePrompt,
    preserveSourceRatio: true,
    preserveNativeResolution: true,
    sourceWidth: workspace.width,
    sourceHeight: workspace.height,
    loras: loraConfigs,
    stylePresetId,
  });

  await fs.copyFile(result.outputFile, resultPath);

  const metadata = {
    id: sessionId,
    ownerUserId: String(user?.id || "").trim(),
    ownerUsername: String(user?.username || "").trim(),
    sourceImageName: String(sourceImageName || "canvas-source").trim(),
    prompt,
    finalPrompt,
    systemPrompt: String(systemPrompt || "").trim(),
    stylePrompt: String(stylePrompt || "").trim(),
    stylePresetId: String(stylePresetId || "").trim(),
    negativePrompt: String(negativePrompt || "").trim(),
    customTag: "",
    model: String(model || "").trim(),
    loraDisplayName: String(loraConfigs[0]?.displayName || "").trim(),
    loraBackendFileName: String(loraConfigs[0]?.backendFileName || "").trim(),
    loras: loraConfigs,
    sourceHasAlpha: sourceMeta.hasAlpha,
    sourceWidth: sourceMeta.width,
    sourceHeight: sourceMeta.height,
    targetAspectRatio: String(targetAspectRatio || "").trim(),
    workspaceWidth: workspace.width,
    workspaceHeight: workspace.height,
    createdAt: new Date().toISOString(),
  };
  await writeJson(metadataPath, metadata);

  return {
    ...metadata,
    sourceUrl: buildCanvasAssetUrl(sessionId, "source.png"),
    resultUrl: buildCanvasAssetUrl(sessionId, "result.png"),
  };
}

module.exports = {
  ensureCanvasStorage,
  createCanvasSourceSession,
  createCanvasEditSession,
  createCanvasAspectChangeSession,
  extendCanvasImage,
  readCanvasSession,
  buildInlineCanvasSourcePayload,
  getCanvasAssetPath,
  buildCanvasAssetUrl,
  updateCanvasWorkspaceSource,
  revertCanvasWorkspaceToPreviousVersion,
  revertCanvasWorkspaceToOriginal,
};

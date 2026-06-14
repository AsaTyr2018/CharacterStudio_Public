const fs = require("fs/promises");
const path = require("path");
const { randomUUID } = require("crypto");
const sharp = require("sharp");
const paths = require("../config/paths");
const { AppError } = require("../lib/errors");
const { ensureDir, readJson, writeJson } = require("../lib/fs-utils");
const { createImageEdit } = require("./comfy-service");
const { ASPECT_RATIO_CHOICES } = require("./comfy-service");

const ALLOWED_FUSION_FILES = new Set([
  "base.png",
  "reference.png",
  "composite.png",
  "result.png",
  "metadata.json",
]);

function getFusionSessionDir(sessionId) {
  return path.join(paths.fusionSessionsDir, String(sessionId || "").trim());
}

function getFusionAssetPath(sessionId, fileName) {
  if (!ALLOWED_FUSION_FILES.has(fileName)) {
    throw new AppError("Fusion asset not found.", 404);
  }
  return path.join(getFusionSessionDir(sessionId), fileName);
}

function buildFusionAssetUrl(sessionId, fileName, version = "") {
  const basePath = `/fusion/assets/${encodeURIComponent(sessionId)}/${encodeURIComponent(fileName)}`;
  const normalizedVersion = String(version || "").trim();
  return normalizedVersion ? `${basePath}?v=${encodeURIComponent(normalizedVersion)}` : basePath;
}

async function ensureFusionStorage() {
  await ensureDir(paths.fusionSessionsDir);
}

async function readFusionSession(sessionId) {
  const metadataPath = getFusionAssetPath(sessionId, "metadata.json");
  const item = await readJson(metadataPath, null);
  if (!item) {
    throw new AppError("Fusion session not found.", 404);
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

async function buildInlineFusionResultPayload(sessionId) {
  const resultPath = getFusionAssetPath(sessionId, "result.png");
  const buffer = await fs.readFile(resultPath);
  return {
    mimeType: "image/png",
    base64: buffer.toString("base64"),
  };
}

function buildFusionPrompt({ prompt, systemPrompt, stylePrompt, customTag, loraTrigger }) {
  return [
    String(stylePrompt || "").trim(),
    String(systemPrompt || "").trim(),
    String(loraTrigger || "").trim(),
    String(customTag || "").trim(),
    "The large full-frame image is the base image.",
    "The smaller inset card is the reference image.",
    "Produce one coherent final image, not a collage or split screen.",
    "The final image must follow the requested target aspect ratio.",
    "Preserve the main composition, character identity, proportions, pose, and framing of the base image unless the prompt explicitly requests a change.",
    "Use the reference image only as the semantic source for objects, clothing, accessories, styling, or secondary details requested in the prompt.",
    "Do not keep the reference inset card in the final result.",
    String(prompt || "").trim(),
  ]
    .filter(Boolean)
    .join(", ");
}

function parseAspectRatioValue(value) {
  const normalized = String(value || "").trim();
  if (!normalized || !normalized.includes(":")) {
    throw new AppError("Invalid target aspect ratio.", 400);
  }
  const [widthPart, heightPart] = normalized.split(":", 2);
  const width = Number(widthPart);
  const height = Number(heightPart);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new AppError("Invalid target aspect ratio.", 400);
  }
  return width / height;
}

function resolveTargetCanvasSize(width, height, targetAspectRatio) {
  const sourceWidth = Math.max(1, Math.round(Number(width) || 0));
  const sourceHeight = Math.max(1, Math.round(Number(height) || 0));
  const currentAspectRatio = sourceWidth / sourceHeight;
  const targetAspect = parseAspectRatioValue(targetAspectRatio);

  let nextWidth = sourceWidth;
  let nextHeight = sourceHeight;

  if (Math.abs(currentAspectRatio - targetAspect) < 0.0001) {
    return { width: sourceWidth, height: sourceHeight };
  }

  if (targetAspect > currentAspectRatio) {
    nextWidth = Math.max(sourceWidth, Math.ceil(sourceHeight * targetAspect));
  } else {
    nextHeight = Math.max(sourceHeight, Math.ceil(sourceWidth / targetAspect));
  }

  return { width: nextWidth, height: nextHeight };
}

async function buildFusionComposite({
  basePath,
  referencePath,
  outputPath,
  targetAspectRatio,
}) {
  const baseMeta = await getImageMetadata(basePath);
  const baseBuffer = await sharp(basePath).png().toBuffer();
  const canvasSize = resolveTargetCanvasSize(
    baseMeta.width,
    baseMeta.height,
    targetAspectRatio
  );
  const canvasWidth = canvasSize.width;
  const canvasHeight = canvasSize.height;
  const baseOffsetX = Math.max(0, Math.floor((canvasWidth - baseMeta.width) / 2));
  const baseOffsetY = Math.max(0, Math.floor((canvasHeight - baseMeta.height) / 2));

  const outerPadding = Math.max(8, Math.round(Math.min(canvasWidth, canvasHeight) * 0.03));
  const maxInsetOuterWidth = Math.max(24, canvasWidth - outerPadding * 2);
  const maxInsetOuterHeight = Math.max(24, canvasHeight - outerPadding * 2);
  const desiredFramePadding = Math.max(8, Math.round(outerPadding * 0.75));
  const framePadding = Math.max(
    2,
    Math.min(
      desiredFramePadding,
      Math.floor((maxInsetOuterWidth - 2) / 2),
      Math.floor((maxInsetOuterHeight - 2) / 2)
    )
  );
  const insetMaxWidth = Math.max(
    1,
    Math.min(Math.round(canvasWidth * 0.28), maxInsetOuterWidth - framePadding * 2)
  );
  const insetMaxHeight = Math.max(
    1,
    Math.min(Math.round(canvasHeight * 0.28), maxInsetOuterHeight - framePadding * 2)
  );

  const resizedReferenceResult = await sharp(referencePath)
    .resize({
      width: insetMaxWidth,
      height: insetMaxHeight,
      fit: "inside",
      withoutEnlargement: true,
    })
    .png()
    .toBuffer({ resolveWithObject: true });
  const referenceInfo = resizedReferenceResult.info || {};
  const referenceBuffer = resizedReferenceResult.data;
  const insetWidth = Math.min(
    maxInsetOuterWidth,
    Math.max(1, (Number(referenceInfo.width) || insetMaxWidth) + framePadding * 2)
  );
  const insetHeight = Math.min(
    maxInsetOuterHeight,
    Math.max(1, (Number(referenceInfo.height) || insetMaxHeight) + framePadding * 2)
  );
  const insetX = Math.max(0, canvasWidth - outerPadding - insetWidth);
  const insetY = Math.max(0, Math.min(outerPadding, canvasHeight - insetHeight));

  const cardInputLeft = Math.max(0, Math.min(framePadding, insetWidth - (Number(referenceInfo.width) || 1)));
  const cardInputTop = Math.max(0, Math.min(framePadding, insetHeight - (Number(referenceInfo.height) || 1)));

  const cardBuffer = await sharp({
    create: {
      width: insetWidth,
      height: insetHeight,
      channels: 4,
      background: { r: 255, g: 255, b: 255, alpha: 0.96 },
    },
  })
    .composite([
      {
        input: referenceBuffer,
        left: cardInputLeft,
        top: cardInputTop,
      },
    ])
    .png()
    .toBuffer();

  const shadowInset = Math.max(2, Math.min(8, Math.floor(Math.min(insetWidth, insetHeight) / 6)));
  const shadowWidth = Math.max(1, Math.min(canvasWidth, insetWidth + shadowInset * 2));
  const shadowHeight = Math.max(1, Math.min(canvasHeight, insetHeight + shadowInset * 2));
  const shadowBuffer = await sharp({
    create: {
      width: shadowWidth,
      height: shadowHeight,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0.18 },
    },
  })
    .blur(Math.max(2, Math.min(12, shadowInset * 2)))
    .png()
    .toBuffer();

  const backdropBuffer = await sharp(basePath)
    .resize(canvasWidth, canvasHeight, {
      fit: "cover",
      position: "centre",
    })
    .blur(18)
    .png()
    .toBuffer();

  await sharp(backdropBuffer)
    .composite([
      {
        input: baseBuffer,
        left: baseOffsetX,
        top: baseOffsetY,
      },
      {
        input: shadowBuffer,
        left: Math.max(0, Math.min(canvasWidth - shadowWidth, insetX - shadowInset)),
        top: Math.max(0, Math.min(canvasHeight - shadowHeight, insetY - Math.floor(shadowInset / 2))),
      },
      {
        input: cardBuffer,
        left: insetX,
        top: insetY,
      },
    ])
    .png()
    .toFile(outputPath);

  return {
    width: canvasWidth,
    height: canvasHeight,
    inset: {
      left: insetX,
      top: insetY,
      width: insetWidth,
      height: insetHeight,
    },
  };
}

async function createImageFusionSession({
  user,
  baseImagePath,
  baseImageName,
  referenceImagePath,
  referenceImageName,
  prompt,
  systemPrompt,
  stylePrompt = "",
  negativePrompt = "",
  customTag = "",
  model,
  targetAspectRatio,
  lora = null,
}) {
  await ensureFusionStorage();
  const sessionId = randomUUID();
  const sessionDir = getFusionSessionDir(sessionId);
  await ensureDir(sessionDir);

  const basePath = path.join(sessionDir, "base.png");
  const referencePath = path.join(sessionDir, "reference.png");
  const compositePath = path.join(sessionDir, "composite.png");
  const resultPath = path.join(sessionDir, "result.png");
  const metadataPath = path.join(sessionDir, "metadata.json");

  await sharp(baseImagePath).png().toFile(basePath);
  await sharp(referenceImagePath).png().toFile(referencePath);

  const baseMeta = await getImageMetadata(basePath);
  const referenceMeta = await getImageMetadata(referencePath);
  const compositeMeta = await buildFusionComposite({
    basePath,
    referencePath,
    outputPath: compositePath,
    targetAspectRatio,
  });

  const finalPrompt = buildFusionPrompt({
    prompt,
    systemPrompt,
    stylePrompt,
    customTag,
    loraTrigger: String(lora?.trigger || "").trim(),
  });

  const result = await createImageEdit({
    prompt: finalPrompt,
    imagePath: compositePath,
    outputDir: sessionDir,
    labelPrefix: "image-fusion",
    model,
    negativePrompt,
    preserveSourceRatio: true,
    sourceWidth: compositeMeta.width,
    sourceHeight: compositeMeta.height,
    loraName: lora?.backendFileName || "",
  });

  await fs.copyFile(result.outputFile, resultPath);
  const createdAt = new Date().toISOString();
  const metadata = {
    id: sessionId,
    ownerUserId: String(user?.id || "").trim(),
    ownerUsername: String(user?.username || "").trim(),
    prompt: String(prompt || "").trim(),
    finalPrompt,
    systemPrompt: String(systemPrompt || "").trim(),
    stylePrompt: String(stylePrompt || "").trim(),
    negativePrompt: String(negativePrompt || "").trim(),
    customTag: String(customTag || "").trim(),
    model: String(model || "").trim(),
    targetAspectRatio: String(targetAspectRatio || "").trim(),
    loraDisplayName: String(lora?.displayName || "").trim(),
    loraBackendFileName: String(lora?.backendFileName || "").trim(),
    baseImageName: String(baseImageName || "base-image").trim() || "base-image",
    referenceImageName: String(referenceImageName || "reference-image").trim() || "reference-image",
    baseWidth: baseMeta.width,
    baseHeight: baseMeta.height,
    referenceWidth: referenceMeta.width,
    referenceHeight: referenceMeta.height,
    compositeWidth: compositeMeta.width,
    compositeHeight: compositeMeta.height,
    createdAt,
    updatedAt: createdAt,
  };
  await writeJson(metadataPath, metadata);

  return {
    ...metadata,
    baseUrl: buildFusionAssetUrl(sessionId, "base.png", createdAt),
    referenceUrl: buildFusionAssetUrl(sessionId, "reference.png", createdAt),
    resultUrl: buildFusionAssetUrl(sessionId, "result.png", createdAt),
  };
}

module.exports = {
  ensureFusionStorage,
  readFusionSession,
  getFusionAssetPath,
  buildFusionAssetUrl,
  buildInlineFusionResultPayload,
  createImageFusionSession,
  FUSION_ASPECT_RATIO_CHOICES: ASPECT_RATIO_CHOICES.filter((item) => item !== "auto"),
};

const fs = require("fs/promises");
const path = require("path");
const sharp = require("sharp");
const { randomUUID } = require("crypto");
const paths = require("../config/paths");
const { AppError } = require("../lib/errors");
const { ensureDir, readJson, writeJson, slugify } = require("../lib/fs-utils");
const { generateImageThumbnail } = require("./asset-preview-service");
const {
  ensureCaseForSource,
  getCaseForUser,
  hashFileSha256,
  recordCaseArtifacts,
} = require("./case-service");
const {
  mirrorCaseSourceFile,
  getMimeType,
} = require("./s3-artifact-service");

const ASSETS_DIR = path.join(paths.uploadCenterDir, "assets");
const FOLDERS_DIR = path.join(paths.uploadCenterDir, "folders");
const ALLOWED_IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".bmp", ".heic", ".heif"]);

function getUploadCenterAssetDir(assetId) {
  return path.join(ASSETS_DIR, String(assetId || "").trim());
}

function getUploadCenterAssetMetaPath(assetId) {
  return path.join(getUploadCenterAssetDir(assetId), "meta.json");
}

function getUploadCenterAssetThumbPath(assetId) {
  return path.join(getUploadCenterAssetDir(assetId), "thumb.jpg");
}

function getUploadCenterAssetOriginalPath(asset) {
  if (!asset || !asset.id || !asset.storedFileName) {
    return "";
  }
  return path.join(getUploadCenterAssetDir(asset.id), asset.storedFileName);
}

function getUploadCenterFolderDir(folderId) {
  return path.join(FOLDERS_DIR, String(folderId || "").trim());
}

function getUploadCenterFolderMetaPath(folderId) {
  return path.join(getUploadCenterFolderDir(folderId), "meta.json");
}

async function ensureUploadCenterStorage() {
  await ensureDir(ASSETS_DIR);
  await ensureDir(FOLDERS_DIR);
}

async function readUploadCenterAsset(assetId) {
  const normalizedAssetId = String(assetId || "").trim();
  if (!normalizedAssetId) {
    throw new AppError("Upload Center asset not found.", 404);
  }
  const asset = await readJson(getUploadCenterAssetMetaPath(normalizedAssetId), null);
  if (!asset) {
    throw new AppError("Upload Center asset not found.", 404);
  }
  return asset;
}

async function listUploadCenterAssetsForUser(ownerUserId) {
  const normalizedOwnerUserId = String(ownerUserId || "").trim();
  if (!normalizedOwnerUserId) {
    return [];
  }
  await ensureUploadCenterStorage();
  const entries = await fs.readdir(ASSETS_DIR, { withFileTypes: true }).catch(() => []);
  const assets = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const asset = await readJson(getUploadCenterAssetMetaPath(entry.name), null).catch(() => null);
    if (!asset) {
      continue;
    }
    if (String(asset.ownerUserId || "").trim() !== normalizedOwnerUserId) {
      continue;
    }

    let assetTouched = false;
    const normalizedCaseId = String(asset.caseId || "").trim();
    const normalizedFingerprint = String(asset.sourceFingerprint || "").trim();
    const normalizedSourceCaseArtifactId = String(asset?.lineage?.sourceCaseArtifactId || "").trim();
    const originalPath = getUploadCenterAssetOriginalPath(asset);

    let sourceFingerprint = normalizedFingerprint;
    if (!sourceFingerprint && originalPath) {
      sourceFingerprint = await hashFileSha256(originalPath).catch(() => "");
      if (sourceFingerprint) {
        asset.sourceFingerprint = sourceFingerprint;
        assetTouched = true;
      }
    }

    if (!normalizedCaseId) {
      const caseRecord = await ensureCaseForSource({
        ownerUserId: normalizedOwnerUserId,
        sourceUploadCenterAssetId: asset.id,
        sourceFingerprint,
        sourceOriginalName: asset.originalName,
      }).catch(() => null);

      if (caseRecord?.id) {
        asset.caseId = caseRecord.id;
        assetTouched = true;

        if (originalPath) {
          const caseSourceKey = await mirrorCaseSourceFile(caseRecord.id, asset.originalName, originalPath).catch(
            () => ""
          );
          if (caseSourceKey) {
            await recordCaseArtifacts({
              caseId: caseRecord.id,
              jobId: "",
              artifacts: [
                {
                  kind: "source_upload",
                  s3Key: caseSourceKey,
                  fileName: asset.originalName,
                  mimeType: asset.mimeType || getMimeType(originalPath),
                  sizeBytes: Number(asset.fileSize) || 0,
                  metadata: {
                    uploadCenterAssetId: asset.id,
                  },
                },
              ],
            }).catch(() => null);
          }
        }
      }
    }

    // Guardrail: never hide the canonical case source asset by lineage flags.
    if (normalizedCaseId && normalizedSourceCaseArtifactId) {
      const caseRecord = await getCaseForUser(normalizedCaseId, normalizedOwnerUserId).catch(() => null);
      const caseSourceAssetId = String(caseRecord?.source_upload_center_asset_id || "").trim();
      if (caseSourceAssetId && caseSourceAssetId === String(asset.id || "").trim()) {
        delete asset.lineage;
        assetTouched = true;
      }
    }

    if (assetTouched) {
      asset.updatedAt = new Date().toISOString();
      await writeJson(getUploadCenterAssetMetaPath(entry.name), asset).catch(() => null);
    }

    assets.push(asset);
  }
  return assets.sort((left, right) => {
    const leftTime = new Date(left.createdAt || 0).getTime();
    const rightTime = new Date(right.createdAt || 0).getTime();
    return rightTime - leftTime;
  });
}

async function readUploadCenterFolder(folderId) {
  const normalizedFolderId = String(folderId || "").trim();
  if (!normalizedFolderId) {
    throw new AppError("Upload Center folder not found.", 404);
  }
  const folder = await readJson(getUploadCenterFolderMetaPath(normalizedFolderId), null);
  if (!folder) {
    throw new AppError("Upload Center folder not found.", 404);
  }
  return folder;
}

function normalizeFolderName(name) {
  const base = String(name || "")
    .replace(/[\\/:*?"<>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 72);
  return base;
}

async function listUploadCenterFoldersForUser(ownerUserId) {
  const normalizedOwnerUserId = String(ownerUserId || "").trim();
  if (!normalizedOwnerUserId) {
    return [];
  }
  await ensureUploadCenterStorage();
  const entries = await fs.readdir(FOLDERS_DIR, { withFileTypes: true }).catch(() => []);
  const folders = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const folder = await readJson(getUploadCenterFolderMetaPath(entry.name), null).catch(() => null);
    if (!folder) {
      continue;
    }
    if (String(folder.ownerUserId || "").trim() !== normalizedOwnerUserId) {
      continue;
    }
    folders.push(folder);
  }
  return folders.sort((left, right) => String(left.name || "").localeCompare(String(right.name || ""), "en"));
}

async function createUploadCenterFolder({ ownerUserId, name }) {
  const normalizedOwnerUserId = String(ownerUserId || "").trim();
  if (!normalizedOwnerUserId) {
    throw new AppError("Owner is required.", 400);
  }
  const normalizedName = normalizeFolderName(name);
  if (!normalizedName) {
    throw new AppError("Folder name is required.", 400);
  }

  const existingFolders = await listUploadCenterFoldersForUser(normalizedOwnerUserId);
  if (existingFolders.some((folder) => String(folder.name || "").toLowerCase() === normalizedName.toLowerCase())) {
    throw new AppError("Folder name already exists.", 400);
  }

  const folderId = randomUUID();
  const folderDir = getUploadCenterFolderDir(folderId);
  await ensureDir(folderDir);
  const now = new Date().toISOString();
  const folder = {
    id: folderId,
    ownerUserId: normalizedOwnerUserId,
    name: normalizedName,
    createdAt: now,
    updatedAt: now,
  };
  await writeJson(getUploadCenterFolderMetaPath(folderId), folder);
  return folder;
}

async function copyUploadCenterAssetToTemp(asset, preferredName = "") {
  if (!asset) {
    throw new AppError("Upload Center asset not found.", 404);
  }
  await ensureDir(paths.tempDir);
  const extension =
    path.extname(String(asset.storedFileName || "").trim()).toLowerCase() ||
    path.extname(String(asset.originalName || "").trim()).toLowerCase() ||
    ".png";
  const baseName = slugify(preferredName || asset.originalName || asset.id, 48) || "upload-center-source";
  const tempPath = path.join(paths.tempDir, `${baseName}-${Date.now()}-${randomUUID()}${extension}`);
  await fs.copyFile(getUploadCenterAssetOriginalPath(asset), tempPath);
  return {
    path: tempPath,
    originalname: preferredName || asset.originalName || `upload-center${extension}`,
    mimetype: asset.mimeType || "application/octet-stream",
    size: Number(asset.fileSize) || 0,
  };
}

async function createUploadCenterAssets({
  ownerUserId,
  imageFiles,
  folderId = "",
  caseId = "",
  lineage = null,
}) {
  const normalizedOwnerUserId = String(ownerUserId || "").trim();
  if (!normalizedOwnerUserId) {
    throw new AppError("Owner is required.", 400);
  }
  const normalizedCaseId = String(caseId || "").trim();
  const normalizedLineage =
    lineage && typeof lineage === "object" && !Array.isArray(lineage) ? lineage : null;
  const files = Array.isArray(imageFiles) ? imageFiles.filter(Boolean) : [];
  if (!files.length) {
    return [];
  }
  await ensureUploadCenterStorage();
  const normalizedFolderId = String(folderId || "").trim();
  if (normalizedFolderId) {
    const folder = await readUploadCenterFolder(normalizedFolderId);
    if (String(folder.ownerUserId || "").trim() !== normalizedOwnerUserId) {
      throw new AppError("Upload Center folder not found.", 404);
    }
  }
  let preferredCase = null;
  if (normalizedCaseId) {
    preferredCase = await getCaseForUser(normalizedCaseId, normalizedOwnerUserId);
    if (!preferredCase) {
      throw new AppError("Case not found.", 404);
    }
  }
  const existingAssets = await listUploadCenterAssetsForUser(normalizedOwnerUserId);
  const existingByFingerprintAndName = new Map();
  for (const existingAsset of existingAssets) {
    const fingerprint = String(existingAsset?.sourceFingerprint || "").trim();
    const name = String(existingAsset?.originalName || "").trim().toLowerCase();
    if (!fingerprint || !name) {
      continue;
    }
    const key = `${fingerprint}::${name}`;
    if (!existingByFingerprintAndName.has(key)) {
      existingByFingerprintAndName.set(key, existingAsset);
      continue;
    }
    const current = existingByFingerprintAndName.get(key);
    const currentTs = new Date(current?.createdAt || 0).getTime();
    const candidateTs = new Date(existingAsset?.createdAt || 0).getTime();
    if (candidateTs > currentTs) {
      existingByFingerprintAndName.set(key, existingAsset);
    }
  }
  const createdAssets = [];

  for (const file of files) {
    const originalName = path.basename(String(file.originalname || "").trim()) || "image.png";
    const extension = path.extname(originalName).toLowerCase();
    if (!ALLOWED_IMAGE_EXTENSIONS.has(extension)) {
      throw new AppError(`Unsupported image type for Upload Center: ${originalName}`, 400);
    }
    const sourceFingerprint = await hashFileSha256(file.path).catch(() => "");
    const dedupeKey = sourceFingerprint
      ? `${sourceFingerprint}::${String(originalName).toLowerCase()}`
      : "";
    if (dedupeKey) {
      const existingAsset = existingByFingerprintAndName.get(dedupeKey) || null;
      if (existingAsset?.id) {
        const existingCaseId = String(existingAsset.caseId || "").trim();
        const caseMismatch = normalizedCaseId && existingCaseId && existingCaseId !== normalizedCaseId;
        if (caseMismatch) {
          // Keep case boundaries stable: same binary/name in a different case gets its own asset record.
        } else {
          let assetTouched = false;
          let resolvedAsset = existingAsset;
          if (normalizedFolderId && String(existingAsset.folderId || "").trim() !== normalizedFolderId) {
            resolvedAsset = await moveUploadCenterAssetToFolder(existingAsset.id, normalizedFolderId).catch(
              () => existingAsset
            );
          }
          if (normalizedCaseId && !String(resolvedAsset.caseId || "").trim()) {
            resolvedAsset.caseId = normalizedCaseId;
            assetTouched = true;
          }
          const existingSourceCaseArtifactId = String(existingAsset?.lineage?.sourceCaseArtifactId || "").trim();
          if (
            normalizedLineage &&
            Object.keys(normalizedLineage).length > 0 &&
            existingSourceCaseArtifactId
          ) {
            resolvedAsset.lineage = {
              ...(resolvedAsset.lineage && typeof resolvedAsset.lineage === "object" ? resolvedAsset.lineage : {}),
              ...normalizedLineage,
            };
            assetTouched = true;
          }
          if (assetTouched) {
            resolvedAsset.updatedAt = new Date().toISOString();
            await writeJson(getUploadCenterAssetMetaPath(resolvedAsset.id), resolvedAsset).catch(() => null);
          }
          await fs.rm(file.path, { force: true }).catch(() => null);
          createdAssets.push(resolvedAsset);
          continue;
        }
      }
    }

    const assetId = randomUUID();
    const assetDir = getUploadCenterAssetDir(assetId);
    const storedFileName = `original${extension}`;
    const originalPath = path.join(assetDir, storedFileName);
    const thumbPath = getUploadCenterAssetThumbPath(assetId);
    await ensureDir(assetDir);

    try {
      const metadata = await sharp(file.path).metadata().catch(() => null);
      await fs.rename(file.path, originalPath);
      await generateImageThumbnail(originalPath, thumbPath, { width: 480, height: 480 }).catch(() => null);

      const asset = {
        id: assetId,
        ownerUserId: normalizedOwnerUserId,
        folderId: normalizedFolderId,
        originalName,
        storedFileName,
        mimeType: String(file.mimetype || "").trim() || "application/octet-stream",
        fileSize: Number(file.size) || 0,
        width: Number(metadata?.width) || 0,
        height: Number(metadata?.height) || 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      const caseRecord =
        preferredCase ||
        (await ensureCaseForSource({
          ownerUserId: normalizedOwnerUserId,
          sourceUploadCenterAssetId: assetId,
          sourceFingerprint,
          sourceOriginalName: originalName,
        }));
      if (caseRecord?.id) {
        const caseSourceKey = await mirrorCaseSourceFile(caseRecord.id, originalName, originalPath);
        asset.caseId = caseRecord.id;
        if (caseSourceKey) {
          const artifactMetadata = {
            uploadCenterAssetId: assetId,
          };
          if (normalizedLineage && Object.keys(normalizedLineage).length > 0) {
            artifactMetadata.lineage = normalizedLineage;
          }
          await recordCaseArtifacts({
            caseId: caseRecord.id,
            jobId: "",
            artifacts: [
              {
                kind: "source_upload",
                s3Key: caseSourceKey,
                fileName: originalName,
                mimeType: getMimeType(originalPath),
                sizeBytes: Number(asset.fileSize) || 0,
                metadata: artifactMetadata,
              },
            ],
          });
        }
      }
      if (sourceFingerprint) {
        asset.sourceFingerprint = sourceFingerprint;
      }
      if (normalizedLineage && Object.keys(normalizedLineage).length > 0) {
        asset.lineage = normalizedLineage;
      }
      await writeJson(getUploadCenterAssetMetaPath(assetId), asset);
      createdAssets.push(asset);
    } catch (error) {
      await fs.rm(assetDir, { recursive: true, force: true }).catch(() => null);
      throw error;
    }
  }

  return createdAssets;
}

async function moveUploadCenterAssetToFolder(assetId, folderId) {
  const asset = await readUploadCenterAsset(assetId);
  const normalizedFolderId = String(folderId || "").trim();
  if (!normalizedFolderId) {
    asset.folderId = "";
    asset.updatedAt = new Date().toISOString();
    await writeJson(getUploadCenterAssetMetaPath(asset.id), asset);
    return asset;
  }
  const folder = await readUploadCenterFolder(normalizedFolderId);
  if (String(folder.ownerUserId || "").trim() !== String(asset.ownerUserId || "").trim()) {
    throw new AppError("Upload Center folder not found.", 404);
  }
  asset.folderId = normalizedFolderId;
  asset.updatedAt = new Date().toISOString();
  await writeJson(getUploadCenterAssetMetaPath(asset.id), asset);
  return asset;
}

async function deleteUploadCenterAsset(assetId) {
  const normalizedAssetId = String(assetId || "").trim();
  if (!normalizedAssetId) {
    return;
  }
  await fs.rm(getUploadCenterAssetDir(normalizedAssetId), { recursive: true, force: true }).catch(() => null);
}

async function renameUploadCenterAsset(assetId, requestedName) {
  const asset = await readUploadCenterAsset(assetId);
  const normalizedRequestedName = String(requestedName || "").trim();
  if (!normalizedRequestedName) {
    throw new AppError("Image name is required.", 400);
  }

  const currentExtension =
    path.extname(String(asset.originalName || "").trim()) ||
    path.extname(String(asset.storedFileName || "").trim()) ||
    "";
  const requestedExtension = path.extname(normalizedRequestedName);
  const baseName = path.basename(normalizedRequestedName, requestedExtension).trim();
  if (!baseName) {
    throw new AppError("Image name is required.", 400);
  }

  const safeBaseName = baseName.replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
  if (!safeBaseName) {
    throw new AppError("Image name is invalid.", 400);
  }

  const finalExtension = requestedExtension || currentExtension;
  asset.originalName = `${safeBaseName}${finalExtension}`;
  asset.updatedAt = new Date().toISOString();
  await writeJson(getUploadCenterAssetMetaPath(asset.id), asset);
  return asset;
}

async function deleteUploadCenterAssets(assetIds) {
  const ids = Array.isArray(assetIds)
    ? assetIds.map((id) => String(id || "").trim()).filter(Boolean)
    : [];
  if (!ids.length) {
    return 0;
  }
  let deleted = 0;
  for (const assetId of ids) {
    await deleteUploadCenterAsset(assetId);
    deleted += 1;
  }
  return deleted;
}

module.exports = {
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
};

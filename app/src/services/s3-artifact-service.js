const fs = require("fs");
const fsPromises = require("fs/promises");
const path = require("path");
const { pipeline } = require("stream/promises");
const { randomUUID } = require("crypto");
const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  ListObjectsV2Command,
} = require("@aws-sdk/client-s3");
const appConfig = require("../config/app");
const { ensureDir } = require("../lib/fs-utils");

let cachedClient = null;
const CASE_OUTPUT_ALLOWED_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".bmp",
  ".gif",
  ".tif",
  ".tiff",
  ".mp4",
  ".webm",
  ".mov",
  ".mkv",
  ".avi",
  ".m4v",
  ".ts",
  ".m2ts",
  ".mpeg",
  ".mpg",
  ".m3u8",
  ".glb",
  ".gltf",
  ".obj",
  ".fbx",
  ".stl",
  ".ply",
  ".wav",
  ".mp3",
  ".m4a",
  ".flac",
  ".ogg",
]);

function isS3ArtifactsEnabled() {
  return Boolean(
    appConfig.s3ArtifactsEnabled &&
      appConfig.s3Endpoint &&
      appConfig.s3Bucket &&
      appConfig.s3AccessKeyId &&
      appConfig.s3SecretAccessKey
  );
}

function getS3Client() {
  if (!isS3ArtifactsEnabled()) {
    return null;
  }
  if (!cachedClient) {
    cachedClient = new S3Client({
      endpoint: appConfig.s3Endpoint,
      region: appConfig.s3Region || "us-east-1",
      credentials: {
        accessKeyId: appConfig.s3AccessKeyId,
        secretAccessKey: appConfig.s3SecretAccessKey,
      },
      forcePathStyle: Boolean(appConfig.s3ForcePathStyle),
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
    });
  }
  return cachedClient;
}

function normalizeS3KeyPart(value) {
  return String(value || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+/g, "/")
    .replace(/\/+$/, "");
}

function buildStorageKey(...parts) {
  const prefix = normalizeS3KeyPart(appConfig.s3KeyPrefix || "");
  const key = [...parts]
    .map((part) => normalizeS3KeyPart(part))
    .filter(Boolean)
    .join("/");
  return prefix ? `${prefix}/${key}` : key;
}

function getJobSourceObjectKey(jobId, fileName) {
  return buildStorageKey("uploads", jobId, fileName);
}

function getJobOutputObjectKey(jobId, relativePath) {
  return buildStorageKey("outputs", jobId, relativePath);
}

function getJobArchiveObjectKey(jobId, archivePath) {
  return buildStorageKey("archives", jobId, path.basename(String(archivePath || "").trim()));
}

function getArchivePreviewObjectKey(jobId, fileName) {
  return buildStorageKey("archives", jobId, "preview", path.basename(String(fileName || "").trim()));
}

function getCaseSourceObjectKey(caseId, fileName) {
  return buildStorageKey("cases", caseId, "source", normalizeS3KeyPart(fileName));
}

function getCaseJobOutputObjectKey(caseId, jobId, relativePath) {
  return buildStorageKey("cases", caseId, "jobs", jobId, "outputs", relativePath);
}

function getCaseJobArchiveObjectKey(caseId, jobId, archivePath) {
  return buildStorageKey(
    "cases",
    caseId,
    "jobs",
    jobId,
    "archives",
    path.basename(String(archivePath || "").trim())
  );
}

function getCaseArtifactObjectKey(caseId, { jobId = "", kind = "artifact", fileName = "", versionId = "" } = {}) {
  const normalizedJobId = normalizeS3KeyPart(jobId);
  const normalizedKind = normalizeS3KeyPart(kind || "artifact");
  const safeFileName = normalizeS3KeyPart(path.basename(String(fileName || "").trim() || "artifact.bin"));
  const uniqueId = normalizeS3KeyPart(versionId) || `${Date.now()}-${randomUUID()}`;
  if (normalizedJobId) {
    return buildStorageKey("cases", caseId, "jobs", normalizedJobId, "timeline", normalizedKind, uniqueId, safeFileName);
  }
  return buildStorageKey("cases", caseId, "timeline", normalizedKind, uniqueId, safeFileName);
}

function getMimeType(filePath) {
  const extension = path.extname(String(filePath || "").trim()).toLowerCase();
  switch (extension) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".bmp":
      return "image/bmp";
    case ".json":
      return "application/json";
    case ".zip":
      return "application/zip";
    case ".mp4":
      return "video/mp4";
    case ".glb":
      return "model/gltf-binary";
    case ".txt":
      return "text/plain; charset=utf-8";
    default:
      return "application/octet-stream";
  }
}

async function uploadFileToS3(localPath, objectKey) {
  const client = getS3Client();
  if (!client) {
    return null;
  }
  await client.send(
    new PutObjectCommand({
      Bucket: appConfig.s3Bucket,
      Key: objectKey,
      Body: fs.createReadStream(localPath),
      ContentType: getMimeType(localPath),
    })
  );
  return objectKey;
}

function isCaseOutputArtifactPath(filePath) {
  const extension = path.extname(String(filePath || "").trim()).toLowerCase();
  return CASE_OUTPUT_ALLOWED_EXTENSIONS.has(extension);
}

async function mirrorDirectoryToS3(localRoot, keyPrefix, options = {}) {
  const client = getS3Client();
  if (!client) {
    return [];
  }

  const includeFile =
    typeof options.includeFile === "function" ? options.includeFile : null;
  const uploadedKeys = [];
  const uploadedKeySet = new Set();
  async function walk(directoryPath) {
    let entries = [];
    try {
      entries = await fsPromises.readdir(directoryPath, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") {
        return;
      }
      throw error;
    }

    for (const entry of entries) {
      const absolutePath = path.join(directoryPath, entry.name);
      if (entry.isDirectory()) {
        await walk(absolutePath);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      if (includeFile && !includeFile(absolutePath)) {
        continue;
      }
      const relativePath = path.relative(localRoot, absolutePath).split(path.sep).join("/");
      const objectKey = buildStorageKey(keyPrefix, relativePath);
      await client.send(
        new PutObjectCommand({
          Bucket: appConfig.s3Bucket,
          Key: objectKey,
          Body: fs.createReadStream(absolutePath),
          ContentType: getMimeType(absolutePath),
        })
      );
      uploadedKeys.push(objectKey);
      uploadedKeySet.add(objectKey);
    }
  }

  await walk(localRoot);

  let continuationToken = undefined;
  while (true) {
    const response = await client.send(
      new ListObjectsV2Command({
        Bucket: appConfig.s3Bucket,
        Prefix: normalizeS3KeyPart(keyPrefix),
        ContinuationToken: continuationToken,
      })
    );

    const staleKeys = Array.isArray(response.Contents)
      ? response.Contents
          .map((item) => item?.Key)
          .filter((key) => key && !uploadedKeySet.has(key))
      : [];

    if (staleKeys.length > 0) {
      await client.send(
        new DeleteObjectsCommand({
          Bucket: appConfig.s3Bucket,
          Delete: {
            Objects: staleKeys.map((Key) => ({ Key })),
            Quiet: true,
          },
        })
      );
    }

    if (!response.IsTruncated || !response.NextContinuationToken) {
      break;
    }
    continuationToken = response.NextContinuationToken;
  }

  return uploadedKeys;
}

async function ensureLocalFileFromS3(objectKey, localPath) {
  const client = getS3Client();
  if (!client) {
    return false;
  }

  try {
    await fsPromises.access(localPath);
    return true;
  } catch {
    // fetch from S3
  }

  const response = await client.send(
    new GetObjectCommand({
      Bucket: appConfig.s3Bucket,
      Key: objectKey,
    })
  );
  if (!response?.Body) {
    return false;
  }

  await ensureDir(path.dirname(localPath));
  await pipeline(response.Body, fs.createWriteStream(localPath));
  return true;
}

async function objectExistsInS3(objectKey) {
  const client = getS3Client();
  if (!client || !objectKey) {
    return false;
  }

  try {
    await client.send(
      new HeadObjectCommand({
        Bucket: appConfig.s3Bucket,
        Key: objectKey,
      })
    );
    return true;
  } catch (error) {
    const statusCode = Number(error?.$metadata?.httpStatusCode || 0);
    const errorName = String(error?.name || "");
    const errorCode = String(error?.Code || error?.code || "");
    if (
      statusCode === 404 ||
      errorName === "NotFound" ||
      errorCode === "NotFound" ||
      errorCode === "NoSuchKey"
    ) {
      return false;
    }
    throw error;
  }
}

async function deleteObjectFromS3(objectKey) {
  const client = getS3Client();
  if (!client || !objectKey) {
    return;
  }
  await client.send(
    new DeleteObjectCommand({
      Bucket: appConfig.s3Bucket,
      Key: objectKey,
    })
  );
}

async function deleteObjectKeyFromS3(objectKey) {
  return deleteObjectFromS3(objectKey);
}

async function deletePrefixFromS3(prefix) {
  const client = getS3Client();
  if (!client || !prefix) {
    return 0;
  }

  let deleted = 0;
  let continuationToken = undefined;

  while (true) {
    const response = await client.send(
      new ListObjectsV2Command({
        Bucket: appConfig.s3Bucket,
        Prefix: prefix,
        ContinuationToken: continuationToken,
      })
    );

    const objects = Array.isArray(response.Contents)
      ? response.Contents.map((item) => item?.Key).filter(Boolean)
      : [];

    if (objects.length > 0) {
      await client.send(
        new DeleteObjectsCommand({
          Bucket: appConfig.s3Bucket,
          Delete: {
            Objects: objects.map((Key) => ({ Key })),
            Quiet: true,
          },
        })
      );
      deleted += objects.length;
    }

    if (!response.IsTruncated || !response.NextContinuationToken) {
      break;
    }
    continuationToken = response.NextContinuationToken;
  }

  return deleted;
}

async function mirrorJobSourceFile(jobId, fileName, localPath) {
  if (!isS3ArtifactsEnabled()) {
    return null;
  }
  const objectKey = getJobSourceObjectKey(jobId, fileName);
  await uploadFileToS3(localPath, objectKey);
  return objectKey;
}

async function mirrorJobOutputs(jobId, outputDir) {
  if (!isS3ArtifactsEnabled()) {
    return [];
  }
  return mirrorDirectoryToS3(outputDir, buildStorageKey("outputs", jobId));
}

async function mirrorJobArchive(jobId, archivePath) {
  if (!isS3ArtifactsEnabled()) {
    return null;
  }
  const objectKey = getJobArchiveObjectKey(jobId, archivePath);
  await uploadFileToS3(archivePath, objectKey);
  return objectKey;
}

async function mirrorArchivePreviewFile(jobId, fileName, localPath) {
  if (!isS3ArtifactsEnabled()) {
    return null;
  }
  const objectKey = getArchivePreviewObjectKey(jobId, fileName);
  await uploadFileToS3(localPath, objectKey);
  return objectKey;
}

async function ensureLocalJobSourceFile(jobId, fileName, localPath) {
  if (!isS3ArtifactsEnabled()) {
    return false;
  }
  return ensureLocalFileFromS3(getJobSourceObjectKey(jobId, fileName), localPath);
}

async function ensureLocalJobAssetFile(jobId, relativePath, localPath) {
  if (!isS3ArtifactsEnabled()) {
    return false;
  }
  return ensureLocalFileFromS3(getJobOutputObjectKey(jobId, relativePath), localPath);
}

async function streamJobAssetFromS3(jobId, relativePath, req, res) {
  const client = getS3Client();
  if (!client) {
    return false;
  }

  const objectKey = getJobOutputObjectKey(jobId, relativePath);
  try {
    const head = await client.send(
      new HeadObjectCommand({
        Bucket: appConfig.s3Bucket,
        Key: objectKey,
      })
    );

    const requestedRange = String(req.headers.range || "").trim();
    const contentType = String(head.ContentType || getMimeType(relativePath));
    const totalLength = Number(head.ContentLength || 0);
    const getInput = {
      Bucket: appConfig.s3Bucket,
      Key: objectKey,
    };

    if (requestedRange) {
      getInput.Range = requestedRange;
    }

    const response = await client.send(new GetObjectCommand(getInput));
    if (!response?.Body) {
      return false;
    }

    res.type(contentType);
    res.set("Cache-Control", "no-store");
    res.set("Accept-Ranges", "bytes");

    if (requestedRange && response.ContentRange) {
      res.status(206);
      res.set("Content-Range", response.ContentRange);
      if (Number.isFinite(Number(response.ContentLength))) {
        res.set("Content-Length", String(Number(response.ContentLength)));
      }
    } else if (totalLength > 0) {
      res.set("Content-Length", String(totalLength));
    }

    await pipeline(response.Body, res);
    return true;
  } catch (error) {
    const statusCode = Number(error?.$metadata?.httpStatusCode || 0);
    const errorName = String(error?.name || "");
    const errorCode = String(error?.Code || error?.code || "");
    if (
      statusCode === 404 ||
      errorName === "NotFound" ||
      errorCode === "NotFound" ||
      errorCode === "NoSuchKey"
    ) {
      return false;
    }
    throw error;
  }
}

async function streamObjectKeyFromS3(objectKey, req, res, options = {}) {
  const client = getS3Client();
  if (!client || !objectKey) {
    return false;
  }

  try {
    const head = await client.send(
      new HeadObjectCommand({
        Bucket: appConfig.s3Bucket,
        Key: objectKey,
      })
    );

    const requestedRange = String(req?.headers?.range || "").trim();
    const contentType = String(head.ContentType || getMimeType(objectKey));
    const totalLength = Number(head.ContentLength || 0);
    const getInput = {
      Bucket: appConfig.s3Bucket,
      Key: objectKey,
    };

    if (requestedRange) {
      getInput.Range = requestedRange;
    }

    const response = await client.send(new GetObjectCommand(getInput));
    if (!response?.Body) {
      return false;
    }

    res.type(contentType);
    res.set("Cache-Control", "no-store");
    res.set("Accept-Ranges", "bytes");

    const downloadName = String(options?.downloadName || "").trim();
    const forceDownload = options?.forceDownload === true;
    if (downloadName) {
      const mode = forceDownload ? "attachment" : "inline";
      res.set("Content-Disposition", `${mode}; filename=\"${downloadName.replace(/\"/g, "")}\"`);
    }

    if (requestedRange && response.ContentRange) {
      res.status(206);
      res.set("Content-Range", response.ContentRange);
      if (Number.isFinite(Number(response.ContentLength))) {
        res.set("Content-Length", String(Number(response.ContentLength)));
      }
    } else if (totalLength > 0) {
      res.set("Content-Length", String(totalLength));
    }

    await pipeline(response.Body, res);
    return true;
  } catch (error) {
    const statusCode = Number(error?.$metadata?.httpStatusCode || 0);
    const errorName = String(error?.name || "");
    const errorCode = String(error?.Code || error?.code || "");
    if (
      statusCode === 404 ||
      errorName === "NotFound" ||
      errorCode === "NotFound" ||
      errorCode === "NoSuchKey"
    ) {
      return false;
    }
    throw error;
  }
}

async function ensureLocalJobArchiveFile(jobId, archivePath) {
  if (!isS3ArtifactsEnabled()) {
    return false;
  }
  return ensureLocalFileFromS3(getJobArchiveObjectKey(jobId, archivePath), archivePath);
}

async function ensureLocalArchivePreviewFile(jobId, fileName, localPath) {
  if (!isS3ArtifactsEnabled()) {
    return false;
  }
  return ensureLocalFileFromS3(getArchivePreviewObjectKey(jobId, fileName), localPath);
}

async function mirrorCaseSourceFile(caseId, fileName, localPath) {
  if (!isS3ArtifactsEnabled()) {
    return null;
  }
  const objectKey = getCaseSourceObjectKey(caseId, fileName);
  await uploadFileToS3(localPath, objectKey);
  return objectKey;
}

async function mirrorJobOutputsToCase(caseId, jobId, outputDir) {
  if (!isS3ArtifactsEnabled()) {
    return [];
  }
  return mirrorDirectoryToS3(
    outputDir,
    buildStorageKey("cases", caseId, "jobs", jobId, "outputs"),
    { includeFile: isCaseOutputArtifactPath }
  );
}

async function mirrorJobArchiveToCase(caseId, jobId, archivePath) {
  if (!isS3ArtifactsEnabled()) {
    return null;
  }
  const objectKey = getCaseJobArchiveObjectKey(caseId, jobId, archivePath);
  await uploadFileToS3(archivePath, objectKey);
  return objectKey;
}

async function mirrorCaseArtifactFile(caseId, localPath, options = {}) {
  if (!isS3ArtifactsEnabled()) {
    return null;
  }
  const objectKey = getCaseArtifactObjectKey(caseId, {
    jobId: options.jobId || "",
    kind: options.kind || "artifact",
    fileName: options.fileName || path.basename(String(localPath || "").trim()),
    versionId: options.versionId || "",
  });
  await uploadFileToS3(localPath, objectKey);
  return objectKey;
}

async function deleteJobArtifactsFromS3(jobId, archivePaths = [], archiveObjectKeys = []) {
  if (!isS3ArtifactsEnabled()) {
    return;
  }
  const normalizedArchiveObjectKeys = Array.isArray(archiveObjectKeys)
    ? archiveObjectKeys.map((item) => String(item || "").trim()).filter(Boolean)
    : [];
  if (normalizedArchiveObjectKeys.length > 0) {
    await Promise.all(
      normalizedArchiveObjectKeys.map((objectKey) => deleteObjectFromS3(objectKey))
    );
  }
  void archivePaths;
  await deletePrefixFromS3(buildStorageKey("outputs", jobId));
}

async function cleanupS3PlaceholderObjects() {
  const client = getS3Client();
  if (!client) {
    return { scanned: 0, deleted: 0 };
  }

  let scanned = 0;
  let deleted = 0;
  let continuationToken = undefined;

  while (true) {
    const response = await client.send(
      new ListObjectsV2Command({
        Bucket: appConfig.s3Bucket,
        ContinuationToken: continuationToken,
      })
    );

    const staleKeys = Array.isArray(response.Contents)
      ? response.Contents
          .filter((item) => {
            const key = String(item?.Key || "");
            return Boolean(key) && Number(item?.Size || 0) === 0 && key.endsWith("/");
          })
          .map((item) => item.Key)
      : [];

    scanned += Array.isArray(response.Contents) ? response.Contents.length : 0;

    if (staleKeys.length > 0) {
      await client.send(
        new DeleteObjectsCommand({
          Bucket: appConfig.s3Bucket,
          Delete: {
            Objects: staleKeys.map((Key) => ({ Key })),
            Quiet: true,
          },
        })
      );
      deleted += staleKeys.length;
    }

    if (!response.IsTruncated || !response.NextContinuationToken) {
      break;
    }
    continuationToken = response.NextContinuationToken;
  }

  return { scanned, deleted };
}

module.exports = {
  isS3ArtifactsEnabled,
  getJobSourceObjectKey,
  getJobOutputObjectKey,
  getJobArchiveObjectKey,
  getArchivePreviewObjectKey,
  getCaseSourceObjectKey,
  getCaseJobOutputObjectKey,
  getCaseJobArchiveObjectKey,
  getCaseArtifactObjectKey,
  mirrorJobSourceFile,
  mirrorJobOutputs,
  mirrorJobArchive,
  mirrorArchivePreviewFile,
  mirrorCaseSourceFile,
  mirrorJobOutputsToCase,
  mirrorJobArchiveToCase,
  mirrorCaseArtifactFile,
  ensureLocalJobSourceFile,
  ensureLocalJobAssetFile,
  ensureLocalJobArchiveFile,
  ensureLocalArchivePreviewFile,
  streamJobAssetFromS3,
  streamObjectKeyFromS3,
  deleteJobArtifactsFromS3,
  deleteObjectKeyFromS3,
  cleanupS3PlaceholderObjects,
  objectExistsInS3,
  getMimeType,
};

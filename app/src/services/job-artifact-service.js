const fs = require("fs/promises");
const path = require("path");
const { createHash, randomUUID } = require("crypto");
const sharp = require("sharp");
const { query } = require("./db");
const {
  getMimeType,
  getJobOutputObjectKey,
  ensureLocalJobAssetFile,
  streamJobAssetFromS3,
} = require("./s3-artifact-service");

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".bmp"]);
const VIDEO_EXTENSIONS = new Set([".mp4", ".webm", ".mov"]);
const MODEL_EXTENSIONS = new Set([".glb"]);

function normalizeRelativeAssetPath(value) {
  const normalized = path.posix.normalize(String(value || "").trim().replace(/\\/g, "/"));
  if (!normalized || normalized === "." || normalized.startsWith("/") || normalized.startsWith("../")) {
    return "";
  }
  if (normalized.split("/").some((segment) => segment === "..")) {
    return "";
  }
  return normalized;
}

function toRelativePath(outputDir, filePath) {
  const raw = String(filePath || "").trim();
  if (!raw) {
    return "";
  }
  if (!path.isAbsolute(raw)) {
    return normalizeRelativeAssetPath(raw);
  }
  return normalizeRelativeAssetPath(path.relative(outputDir, raw).split(path.sep).join("/"));
}

function resolveLocalPath(outputDir, relativePath) {
  const normalized = normalizeRelativeAssetPath(relativePath);
  if (!normalized) {
    return null;
  }
  const outputRoot = path.resolve(outputDir);
  const absolutePath = path.resolve(path.join(outputRoot, normalized));
  if (!absolutePath.startsWith(`${outputRoot}${path.sep}`)) {
    return null;
  }
  return absolutePath;
}

function inferMediaType(filePath) {
  const extension = path.extname(String(filePath || "").trim()).toLowerCase();
  if (IMAGE_EXTENSIONS.has(extension)) {
    return "image";
  }
  if (VIDEO_EXTENSIONS.has(extension)) {
    return "video";
  }
  if (MODEL_EXTENSIONS.has(extension)) {
    return "3d";
  }
  if (extension === ".zip") {
    return "zip";
  }
  return "asset";
}

async function wait(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function readStableFileBuffer(filePath, { attempts = 8, delayMs = 160, readBuffer = true } = {}) {
  let lastError = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const initial = await fs.stat(filePath);
      if (!Number.isFinite(Number(initial.size)) || Number(initial.size) <= 0) {
        throw new Error("Artifact file is empty.");
      }
      await wait(Math.min(delayMs, 120));
      const confirmed = await fs.stat(filePath);
      if (Number(initial.size) !== Number(confirmed.size)) {
        throw new Error("Artifact file is still growing.");
      }
      const buffer = readBuffer ? await fs.readFile(filePath) : null;
      if (IMAGE_EXTENSIONS.has(path.extname(filePath).toLowerCase())) {
        await sharp(buffer).metadata();
      }
      return { buffer, stats: confirmed };
    } catch (error) {
      lastError = error;
      if (attempt < attempts - 1) {
        await wait(delayMs);
      }
    }
  }
  throw lastError || new Error("Artifact file is not stable.");
}

async function inspectArtifactFile(filePath) {
  const isImage = IMAGE_EXTENSIONS.has(path.extname(filePath).toLowerCase());
  const { buffer, stats } = await readStableFileBuffer(filePath, { readBuffer: isImage });
  let width = null;
  let height = null;
  let checksum = "";
  if (isImage) {
    const metadata = await sharp(buffer).metadata();
    width = Number.isInteger(metadata.width) ? metadata.width : null;
    height = Number.isInteger(metadata.height) ? metadata.height : null;
    checksum = createHash("sha256").update(buffer).digest("hex");
  } else {
    checksum = `${Number(stats.size) || 0}:${Math.floor(Number(stats.mtimeMs) || 0)}`;
  }
  return {
    sizeBytes: Number(stats.size) || 0,
    checksum,
    width,
    height,
  };
}

function normalizeArtifactCandidate(job, candidate) {
  const outputDir = String(job?.outputDir || "").trim();
  const relativePath = toRelativePath(outputDir, candidate?.filePath || candidate?.relativePath);
  if (!relativePath) {
    return null;
  }
  const localPath = resolveLocalPath(outputDir, relativePath);
  if (!localPath) {
    return null;
  }
  const thumbnailRelativePath = toRelativePath(
    outputDir,
    candidate?.thumbnailPath || candidate?.thumbnailRelativePath
  );
  return {
    relativePath,
    localPath,
    thumbnailRelativePath,
    fileName: path.posix.basename(relativePath),
    kind: String(candidate?.kind || "artifact").trim() || "artifact",
    role: String(candidate?.role || "result").trim() || "result",
    mediaType: String(candidate?.mediaType || inferMediaType(relativePath)).trim() || "asset",
    sortIndex: Number.isInteger(candidate?.sortIndex) ? candidate.sortIndex : null,
    prompt: String(candidate?.prompt || "").trim(),
    finalPrompt: String(candidate?.finalPrompt || "").trim(),
    metadata: candidate?.metadata && typeof candidate.metadata === "object" ? candidate.metadata : {},
  };
}

function collectResultArtifactCandidates(job, result = job?.result || {}) {
  const items = [];
  const type = String(job?.type || "").trim();

  const add = (candidate) => {
    const normalized = normalizeArtifactCandidate(job, candidate);
    if (normalized) {
      items.push(normalized);
    }
  };

  if (type === "generate-solo" && result?.outputFile) {
    add({
      filePath: result.outputFile,
      thumbnailPath: result.thumbnailOutputFile,
      kind: "image",
      role: "result",
      sortIndex: 1,
      prompt: result.prompt,
      finalPrompt: result.finalPrompt,
    });
  }

  if (type === "generate-batch" && Array.isArray(result?.items)) {
    result.items.forEach((item, index) => {
      add({
        filePath: item?.outputFile,
        thumbnailPath: item?.thumbnailOutputFile,
        kind: "image",
        role: "result",
        sortIndex: Number.isInteger(item?.index) ? item.index : index + 1,
        prompt: item?.prompt,
        finalPrompt: item?.finalPrompt,
        metadata: { itemIndex: item?.index || index + 1 },
      });
    });
  }

  if (type === "expand") {
    if (result?.cleanup?.outputFile) {
      add({
        filePath: result.cleanup.outputFile,
        thumbnailPath: result.cleanup.thumbnailOutputFile,
        kind: "image",
        role: "cleanup",
        sortIndex: 0,
        prompt: result.cleanup.prompt || "cleanup",
        finalPrompt: result.cleanup.finalPrompt,
      });
    }
    if (Array.isArray(result?.variants)) {
      result.variants.forEach((item, index) => {
        add({
          filePath: item?.outputFile,
          thumbnailPath: item?.thumbnailOutputFile,
          kind: "image",
          role: "result",
          sortIndex: Number.isInteger(item?.index) ? item.index : index + 1,
          prompt: item?.prompt,
          finalPrompt: item?.finalPrompt,
          metadata: { variantIndex: item?.index || index + 1 },
        });
      });
    }
  }

  if (type === "i2v" && result?.outputFile) {
    add({
      filePath: result.outputFile,
      thumbnailRelativePath: result.thumbnailRelativePath,
      kind: "video",
      role: "result",
      mediaType: "video",
      sortIndex: 1,
      prompt: result.finalPrompt || result.prompt || job?.metadata?.prompt,
      finalPrompt: result.finalPrompt,
    });
  }

  if (type === "i2v-scenary") {
    if (result?.outputRelativePath) {
      add({
        relativePath: result.outputRelativePath,
        thumbnailRelativePath: result.thumbnailRelativePath,
        kind: "video",
        role: "result",
        mediaType: "video",
        sortIndex: 1,
        prompt: "Final scenary output",
      });
    }
    if (Array.isArray(result?.segments)) {
      result.segments.forEach((segment, index) => {
        add({
          relativePath: segment?.outputRelativePath,
          thumbnailRelativePath: segment?.thumbnailRelativePath,
          kind: "video",
          role: "segment",
          mediaType: "video",
          sortIndex: index + 2,
          prompt: segment?.prompt || `Segment ${index + 1}`,
        });
      });
    }
  }

  if ((type === "i23d" || type === "t23d") && result?.assetRelativePath) {
    add({
      relativePath: result.assetRelativePath,
      thumbnailRelativePath: result.thumbnailRelativePath,
      kind: "model",
      role: "result",
      mediaType: "3d",
      sortIndex: 1,
      prompt: type === "t23d" ? job?.metadata?.prompt || "3D asset" : job?.metadata?.sourceImageName || "3D asset",
    });
  }

  const seen = new Set();
  return items.filter((item) => {
    if (seen.has(item.relativePath)) {
      return false;
    }
    seen.add(item.relativePath);
    return true;
  });
}

async function upsertReadyJobArtifact(job, candidate) {
  const inspected = await inspectArtifactFile(candidate.localPath);
  let thumbnailS3Key = "";
  if (candidate.thumbnailRelativePath) {
    thumbnailS3Key = getJobOutputObjectKey(job.id, candidate.thumbnailRelativePath);
  }
  const s3Key = getJobOutputObjectKey(job.id, candidate.relativePath);
  const result = await query(
    `INSERT INTO job_artifacts (
      id, job_id, case_id, kind, role, status, file_name, local_relative_path,
      s3_key, thumbnail_relative_path, thumbnail_s3_key, mime_type, size_bytes,
      width, height, checksum, version, sort_index, prompt, final_prompt, media_type,
      metadata, ready_at
    ) VALUES (
      $1, $2, $3, $4, $5, 'ready', $6, $7,
      $8, $9, $10, $11, $12,
      $13, $14, $15, 1, $16, $17, $18, $19,
      $20::jsonb, NOW()
    )
    ON CONFLICT (job_id, local_relative_path)
    DO UPDATE SET
      case_id = EXCLUDED.case_id,
      kind = EXCLUDED.kind,
      role = EXCLUDED.role,
      status = 'ready',
      file_name = EXCLUDED.file_name,
      s3_key = EXCLUDED.s3_key,
      thumbnail_relative_path = EXCLUDED.thumbnail_relative_path,
      thumbnail_s3_key = EXCLUDED.thumbnail_s3_key,
      mime_type = EXCLUDED.mime_type,
      size_bytes = EXCLUDED.size_bytes,
      width = EXCLUDED.width,
      height = EXCLUDED.height,
      checksum = EXCLUDED.checksum,
      version = CASE
        WHEN job_artifacts.checksum IS DISTINCT FROM EXCLUDED.checksum THEN job_artifacts.version + 1
        ELSE job_artifacts.version
      END,
      sort_index = EXCLUDED.sort_index,
      prompt = EXCLUDED.prompt,
      final_prompt = EXCLUDED.final_prompt,
      media_type = EXCLUDED.media_type,
      metadata = EXCLUDED.metadata,
      ready_at = COALESCE(job_artifacts.ready_at, NOW()),
      updated_at = NOW()
    RETURNING *`,
    [
      randomUUID(),
      job.id,
      String(job?.metadata?.caseId || "").trim() || null,
      candidate.kind,
      candidate.role,
      candidate.fileName,
      candidate.relativePath,
      s3Key,
      candidate.thumbnailRelativePath || null,
      thumbnailS3Key || null,
      getMimeType(candidate.relativePath),
      inspected.sizeBytes,
      inspected.width,
      inspected.height,
      inspected.checksum,
      candidate.sortIndex,
      candidate.prompt || null,
      candidate.finalPrompt || null,
      candidate.mediaType,
      JSON.stringify(candidate.metadata || {}),
    ]
  );
  return result.rows[0] || null;
}

async function registerReadyJobArtifacts(job, result = job?.result || {}) {
  if (!job?.id || !job?.outputDir) {
    return [];
  }
  const candidates = collectResultArtifactCandidates(job, result);
  const registered = [];
  for (const candidate of candidates) {
    try {
      registered.push(await upsertReadyJobArtifact(job, candidate));
    } catch (error) {
      await query(
        `INSERT INTO job_artifacts (
          id, job_id, case_id, kind, role, status, file_name, local_relative_path,
          sort_index, prompt, final_prompt, media_type, metadata
        ) VALUES ($1, $2, $3, $4, $5, 'failed', $6, $7, $8, $9, $10, $11, $12::jsonb)
        ON CONFLICT (job_id, local_relative_path)
        DO UPDATE SET
          status = 'failed',
          metadata = EXCLUDED.metadata,
          updated_at = NOW()`,
        [
          randomUUID(),
          job.id,
          String(job?.metadata?.caseId || "").trim() || null,
          candidate.kind,
          candidate.role,
          candidate.fileName,
          candidate.relativePath,
          candidate.sortIndex,
          candidate.prompt || null,
          candidate.finalPrompt || null,
          candidate.mediaType,
          JSON.stringify({ ...(candidate.metadata || {}), error: String(error?.message || error) }),
        ]
      );
    }
  }
  return registered.filter(Boolean);
}

async function listReadyJobArtifacts(jobId) {
  const result = await query(
    `SELECT *
     FROM job_artifacts
     WHERE job_id = $1 AND status = 'ready'
     ORDER BY COALESCE(sort_index, 2147483647), created_at, file_name`,
    [String(jobId || "").trim()]
  );
  return result.rows || [];
}

async function getReadyJobArtifact(jobId, artifactId) {
  const result = await query(
    `SELECT *
     FROM job_artifacts
     WHERE job_id = $1 AND id = $2 AND status = 'ready'
     LIMIT 1`,
    [String(jobId || "").trim(), String(artifactId || "").trim()]
  );
  return result.rows[0] || null;
}

async function countJobArtifacts(jobId) {
  const result = await query(`SELECT COUNT(*)::int AS count FROM job_artifacts WHERE job_id = $1`, [
    String(jobId || "").trim(),
  ]);
  return Number(result.rows[0]?.count || 0);
}

async function markJobArtifactDeleted(jobId, relativePath) {
  const normalizedPath = normalizeRelativeAssetPath(relativePath);
  if (!jobId || !normalizedPath) {
    return 0;
  }
  const result = await query(
    `UPDATE job_artifacts
     SET status = 'deleted', updated_at = NOW()
     WHERE job_id = $1 AND local_relative_path = $2`,
    [String(jobId || "").trim(), normalizedPath]
  );
  return Number(result.rowCount || 0);
}

async function ensureLocalArtifactFile(job, artifact, { thumbnail = false } = {}) {
  const relativePath = thumbnail
    ? normalizeRelativeAssetPath(artifact.thumbnail_relative_path)
    : normalizeRelativeAssetPath(artifact.local_relative_path);
  if (!relativePath) {
    return null;
  }
  const absolutePath = resolveLocalPath(job.outputDir, relativePath);
  if (!absolutePath) {
    return null;
  }
  try {
    await fs.access(absolutePath);
  } catch {
    await ensureLocalJobAssetFile(job.id, relativePath, absolutePath).catch(() => null);
  }
  return absolutePath;
}

module.exports = {
  collectResultArtifactCandidates,
  countJobArtifacts,
  ensureLocalArtifactFile,
  getReadyJobArtifact,
  listReadyJobArtifacts,
  markJobArtifactDeleted,
  registerReadyJobArtifacts,
  streamJobAssetFromS3,
};

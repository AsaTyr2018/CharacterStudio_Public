const fs = require("fs");
const path = require("path");
const { randomUUID, createHash } = require("crypto");
const { query } = require("./db");

function normalizeText(value) {
  return String(value || "").trim();
}

function buildCaseTitle(sourceOriginalName = "") {
  const fileName = path.basename(normalizeText(sourceOriginalName)) || "Untitled";
  const maxLength = 120;
  const trimmed = fileName.length > maxLength ? fileName.slice(0, maxLength) : fileName;
  return trimmed || "Untitled";
}

function normalizeArtifact(input = {}) {
  const s3Key = normalizeText(input.s3Key || input.key);
  if (!s3Key) {
    return null;
  }

  return {
    kind: normalizeText(input.kind || "artifact") || "artifact",
    s3Key,
    fileName: normalizeText(input.fileName || path.basename(s3Key)) || path.basename(s3Key),
    mimeType: normalizeText(input.mimeType || ""),
    sizeBytes: Number.isFinite(Number(input.sizeBytes)) ? Number(input.sizeBytes) : null,
    metadata: input.metadata && typeof input.metadata === "object" ? input.metadata : {},
  };
}

async function hashFileSha256(filePath) {
  const normalizedPath = normalizeText(filePath);
  if (!normalizedPath) {
    return "";
  }

  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = fs.createReadStream(normalizedPath);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

async function ensureCaseForSource({
  ownerUserId,
  sourceUploadCenterAssetId = "",
  sourceFingerprint = "",
  sourceOriginalName = "",
  title = "",
}) {
  const normalizedOwnerUserId = normalizeText(ownerUserId);
  if (!normalizedOwnerUserId) {
    return null;
  }

  const normalizedSourceUploadCenterAssetId = normalizeText(sourceUploadCenterAssetId);
  const normalizedSourceFingerprint = normalizeText(sourceFingerprint);
  const normalizedSourceOriginalName = normalizeText(sourceOriginalName);
  const normalizedTitle = normalizeText(title) || buildCaseTitle(normalizedSourceOriginalName);

  let existing = null;
  if (normalizedSourceUploadCenterAssetId) {
    existing = await query(
      `SELECT * FROM cases WHERE owner_user_id = $1 AND source_upload_center_asset_id = $2 LIMIT 1`,
      [normalizedOwnerUserId, normalizedSourceUploadCenterAssetId]
    );
  }

  if (!existing?.rows?.[0] && normalizedSourceFingerprint) {
    existing = await query(
      `SELECT * FROM cases WHERE owner_user_id = $1 AND source_fingerprint = $2 LIMIT 1`,
      [normalizedOwnerUserId, normalizedSourceFingerprint]
    );
  }

  if (existing?.rows?.[0]) {
    const row = existing.rows[0];
    const nextTitle = normalizeText(row.title) || normalizedTitle;
    const nextSourceOriginalName = normalizeText(row.source_original_name) || normalizedSourceOriginalName;
    const nextSourceUploadCenterAssetId =
      normalizeText(row.source_upload_center_asset_id) || normalizedSourceUploadCenterAssetId || null;
    const nextSourceFingerprint =
      normalizeText(row.source_fingerprint) || normalizedSourceFingerprint || null;

    const updated = await query(
      `UPDATE cases
       SET title = $2,
           source_original_name = $3,
           source_upload_center_asset_id = $4,
           source_fingerprint = $5,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [row.id, nextTitle, nextSourceOriginalName || null, nextSourceUploadCenterAssetId, nextSourceFingerprint]
    );
    return updated.rows[0] || row;
  }

  const id = randomUUID();
  const inserted = await query(
    `INSERT INTO cases (
      id,
      owner_user_id,
      title,
      source_upload_center_asset_id,
      source_fingerprint,
      source_original_name
    ) VALUES ($1, $2, $3, $4, $5, $6)
    RETURNING *`,
    [
      id,
      normalizedOwnerUserId,
      normalizedTitle,
      normalizedSourceUploadCenterAssetId || null,
      normalizedSourceFingerprint || null,
      normalizedSourceOriginalName || null,
    ]
  );

  return inserted.rows[0] || null;
}

async function recordCaseArtifacts({ caseId, jobId = "", artifacts = [] }) {
  const normalizedCaseId = normalizeText(caseId);
  if (!normalizedCaseId) {
    return 0;
  }

  const normalizedArtifacts = (Array.isArray(artifacts) ? artifacts : [])
    .map(normalizeArtifact)
    .filter(Boolean);
  if (!normalizedArtifacts.length) {
    return 0;
  }

  const normalizedJobId = normalizeText(jobId) || null;

  for (const artifact of normalizedArtifacts) {
    await query(
      `INSERT INTO case_artifacts (
        id,
        case_id,
        job_id,
        kind,
        file_name,
        s3_key,
        mime_type,
        size_bytes,
        metadata
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
      ON CONFLICT (case_id, s3_key)
      DO UPDATE SET
        job_id = COALESCE(EXCLUDED.job_id, case_artifacts.job_id),
        kind = EXCLUDED.kind,
        file_name = EXCLUDED.file_name,
        mime_type = EXCLUDED.mime_type,
        size_bytes = EXCLUDED.size_bytes,
        metadata = EXCLUDED.metadata,
        updated_at = NOW()`,
      [
        randomUUID(),
        normalizedCaseId,
        normalizedJobId,
        artifact.kind,
        artifact.fileName,
        artifact.s3Key,
        artifact.mimeType || null,
        Number.isFinite(artifact.sizeBytes) ? Math.floor(artifact.sizeBytes) : null,
        JSON.stringify(artifact.metadata || {}),
      ]
    );
  }

  await query(`UPDATE cases SET updated_at = NOW() WHERE id = $1`, [normalizedCaseId]);

  return normalizedArtifacts.length;
}

async function listCasesForUser(ownerUserId) {
  const normalizedOwnerUserId = normalizeText(ownerUserId);
  if (!normalizedOwnerUserId) {
    return [];
  }

  const result = await query(
    `SELECT
       c.*,
       COUNT(a.id)::int AS artifact_count
     FROM cases c
     LEFT JOIN case_artifacts a ON a.case_id = c.id
     WHERE c.owner_user_id = $1
     GROUP BY c.id
     ORDER BY c.updated_at DESC, c.created_at DESC`,
    [normalizedOwnerUserId]
  );

  return result.rows || [];
}

async function getCaseById(caseId) {
  const normalizedCaseId = normalizeText(caseId);
  if (!normalizedCaseId) {
    return null;
  }
  const result = await query(`SELECT * FROM cases WHERE id = $1 LIMIT 1`, [normalizedCaseId]);
  return result.rows[0] || null;
}

async function getCaseForUser(caseId, ownerUserId) {
  const normalizedCaseId = normalizeText(caseId);
  const normalizedOwnerUserId = normalizeText(ownerUserId);
  if (!normalizedCaseId || !normalizedOwnerUserId) {
    return null;
  }

  const result = await query(
    `SELECT * FROM cases WHERE id = $1 AND owner_user_id = $2 LIMIT 1`,
    [normalizedCaseId, normalizedOwnerUserId]
  );
  return result.rows[0] || null;
}

async function listCaseArtifacts(caseId) {
  const normalizedCaseId = normalizeText(caseId);
  if (!normalizedCaseId) {
    return [];
  }

  const result = await query(
    `SELECT *
     FROM case_artifacts
     WHERE case_id = $1
     ORDER BY created_at DESC, file_name ASC`,
    [normalizedCaseId]
  );
  return result.rows || [];
}

async function getCaseArtifact(caseId, artifactId) {
  const normalizedCaseId = normalizeText(caseId);
  const normalizedArtifactId = normalizeText(artifactId);
  if (!normalizedCaseId || !normalizedArtifactId) {
    return null;
  }
  const result = await query(
    `SELECT *
     FROM case_artifacts
     WHERE case_id = $1 AND id = $2
     LIMIT 1`,
    [normalizedCaseId, normalizedArtifactId]
  );
  return result.rows[0] || null;
}

async function deleteCaseArtifact(caseId, artifactId) {
  const normalizedCaseId = normalizeText(caseId);
  const normalizedArtifactId = normalizeText(artifactId);
  if (!normalizedCaseId || !normalizedArtifactId) {
    return null;
  }

  const deleted = await query(
    `DELETE FROM case_artifacts
     WHERE case_id = $1 AND id = $2
     RETURNING *`,
    [normalizedCaseId, normalizedArtifactId]
  );
  const row = deleted.rows[0] || null;
  if (row) {
    await query(`UPDATE cases SET updated_at = NOW() WHERE id = $1`, [normalizedCaseId]);
  }
  return row;
}

module.exports = {
  buildCaseTitle,
  hashFileSha256,
  ensureCaseForSource,
  recordCaseArtifacts,
  listCasesForUser,
  getCaseById,
  getCaseForUser,
  listCaseArtifacts,
  getCaseArtifact,
  deleteCaseArtifact,
};

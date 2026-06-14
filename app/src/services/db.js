const { Pool } = require("pg");
const { randomUUID, scryptSync, timingSafeEqual } = require("crypto");
const appConfig = require("../config/app");

let pool = null;

function getPool() {
  if (!pool) {
    pool = new Pool({
      connectionString: appConfig.databaseUrl,
      max: 10,
    });
  }
  return pool;
}

async function query(text, params = []) {
  return getPool().query(text, params);
}

function hashPassword(password) {
  const salt = randomUUID();
  const hash = scryptSync(String(password), salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

function verifyPassword(password, storedHash) {
  const [salt, hash] = String(storedHash || "").split(":");
  if (!salt || !hash) {
    return false;
  }
  const candidate = scryptSync(String(password), salt, 64);
  const target = Buffer.from(hash, "hex");
  if (candidate.length !== target.length) {
    return false;
  }
  return timingSafeEqual(candidate, target);
}

async function initDatabase() {
  await query(`
    CREATE TABLE IF NOT EXISTS users (
      id UUID PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
      can_use_canvas_editor BOOLEAN NOT NULL DEFAULT FALSE,
      can_use_image_fusion BOOLEAN NOT NULL DEFAULT FALSE,
      can_use_i2v BOOLEAN NOT NULL DEFAULT FALSE,
      can_use_i23d BOOLEAN NOT NULL DEFAULT FALSE,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await query(`
    ALTER TABLE users
    ADD COLUMN IF NOT EXISTS can_use_canvas_editor BOOLEAN NOT NULL DEFAULT FALSE
  `);

  await query(`
    ALTER TABLE users
    ADD COLUMN IF NOT EXISTS can_use_image_fusion BOOLEAN NOT NULL DEFAULT FALSE
  `);

  await query(`
    ALTER TABLE users
    ADD COLUMN IF NOT EXISTS can_use_i2v BOOLEAN NOT NULL DEFAULT FALSE
  `);

  await query(`
    ALTER TABLE users
    ADD COLUMN IF NOT EXISTS can_use_i23d BOOLEAN NOT NULL DEFAULT FALSE
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS sessions (
      id UUID PRIMARY KEY,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS job_owners (
      job_id TEXT PRIMARY KEY,
      owner_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS user_settings (
      user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      cleanup_prompt TEXT,
      system_prompt TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await query(`
    CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id)
  `);
  await query(`
    CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at)
  `);
  await query(`
    CREATE INDEX IF NOT EXISTS idx_job_owners_owner_user_id ON job_owners(owner_user_id)
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS checkpoint_registry (
      id UUID PRIMARY KEY,
      checkpoint_name TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT '',
      model_profile_id TEXT,
      supports_t2i BOOLEAN NOT NULL DEFAULT FALSE,
      supports_i2i BOOLEAN NOT NULL DEFAULT FALSE,
      supports_t23d BOOLEAN NOT NULL DEFAULT FALSE,
      supports_i23d BOOLEAN NOT NULL DEFAULT FALSE,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      is_available BOOLEAN NOT NULL DEFAULT FALSE,
      priority INTEGER NOT NULL DEFAULT 100,
      metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await query(`
    ALTER TABLE checkpoint_registry
    ADD COLUMN IF NOT EXISTS category TEXT NOT NULL DEFAULT ''
  `);
  await query(`
    ALTER TABLE checkpoint_registry
    ADD COLUMN IF NOT EXISTS model_profile_id TEXT
  `);
  await query(`
    ALTER TABLE checkpoint_registry
    ADD COLUMN IF NOT EXISTS supports_t2i BOOLEAN NOT NULL DEFAULT FALSE
  `);
  await query(`
    ALTER TABLE checkpoint_registry
    ADD COLUMN IF NOT EXISTS supports_i2i BOOLEAN NOT NULL DEFAULT FALSE
  `);
  await query(`
    ALTER TABLE checkpoint_registry
    ADD COLUMN IF NOT EXISTS supports_t23d BOOLEAN NOT NULL DEFAULT FALSE
  `);
  await query(`
    ALTER TABLE checkpoint_registry
    ADD COLUMN IF NOT EXISTS supports_i23d BOOLEAN NOT NULL DEFAULT FALSE
  `);
  await query(`
    ALTER TABLE checkpoint_registry
    ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE
  `);
  await query(`
    ALTER TABLE checkpoint_registry
    ADD COLUMN IF NOT EXISTS is_available BOOLEAN NOT NULL DEFAULT FALSE
  `);
  await query(`
    ALTER TABLE checkpoint_registry
    ADD COLUMN IF NOT EXISTS priority INTEGER NOT NULL DEFAULT 100
  `);
  await query(`
    ALTER TABLE checkpoint_registry
    ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS checkpoint_defaults (
      pipeline TEXT PRIMARY KEY CHECK (pipeline IN ('t2i', 'i2i', 't23d', 'i23d')),
      checkpoint_name TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS cases (
      id UUID PRIMARY KEY,
      owner_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      source_upload_center_asset_id TEXT,
      source_fingerprint TEXT,
      source_original_name TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await query(`
    ALTER TABLE cases
    ADD COLUMN IF NOT EXISTS source_upload_center_asset_id TEXT
  `);
  await query(`
    ALTER TABLE cases
    ADD COLUMN IF NOT EXISTS source_fingerprint TEXT
  `);
  await query(`
    ALTER TABLE cases
    ADD COLUMN IF NOT EXISTS source_original_name TEXT
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS case_artifacts (
      id UUID PRIMARY KEY,
      case_id UUID NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
      job_id TEXT,
      kind TEXT NOT NULL,
      file_name TEXT NOT NULL,
      s3_key TEXT NOT NULL,
      mime_type TEXT,
      size_bytes BIGINT,
      metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS job_artifacts (
      id UUID PRIMARY KEY,
      job_id TEXT NOT NULL,
      case_id UUID,
      kind TEXT NOT NULL DEFAULT 'artifact',
      role TEXT NOT NULL DEFAULT 'result',
      status TEXT NOT NULL DEFAULT 'pending',
      file_name TEXT NOT NULL,
      local_relative_path TEXT NOT NULL,
      s3_key TEXT,
      thumbnail_relative_path TEXT,
      thumbnail_s3_key TEXT,
      mime_type TEXT,
      size_bytes BIGINT,
      width INTEGER,
      height INTEGER,
      checksum TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      sort_index INTEGER,
      prompt TEXT,
      final_prompt TEXT,
      media_type TEXT NOT NULL DEFAULT 'asset',
      metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      ready_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await query(`
    CREATE INDEX IF NOT EXISTS idx_checkpoint_registry_active_priority
    ON checkpoint_registry (is_active, priority, checkpoint_name)
  `);
  await query(`
    CREATE INDEX IF NOT EXISTS idx_checkpoint_registry_available
    ON checkpoint_registry (is_available)
  `);
  await query(`
    CREATE INDEX IF NOT EXISTS idx_cases_owner_user_id
    ON cases (owner_user_id, created_at DESC)
  `);
  await query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_cases_owner_upload_asset
    ON cases (owner_user_id, source_upload_center_asset_id)
    WHERE source_upload_center_asset_id IS NOT NULL
  `);
  await query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_cases_owner_fingerprint
    ON cases (owner_user_id, source_fingerprint)
    WHERE source_fingerprint IS NOT NULL
  `);
  await query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_case_artifacts_case_s3_key
    ON case_artifacts (case_id, s3_key)
  `);
  await query(`
    CREATE INDEX IF NOT EXISTS idx_case_artifacts_job_id
    ON case_artifacts (job_id)
  `);
  await query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_job_artifacts_job_relative_path
    ON job_artifacts (job_id, local_relative_path)
  `);
  await query(`
    CREATE INDEX IF NOT EXISTS idx_job_artifacts_job_status_sort
    ON job_artifacts (job_id, status, sort_index, created_at)
  `);
  await query(`
    CREATE INDEX IF NOT EXISTS idx_job_artifacts_case_id
    ON job_artifacts (case_id)
  `);
}

async function ensureBootstrapAdmin() {
  const username = String(appConfig.bootstrapAdminUsername || "").trim();
  const email = String(appConfig.bootstrapAdminEmail || "").trim().toLowerCase();
  const password = String(appConfig.bootstrapAdminPassword || "");
  if (!username || !email || !password) {
    return null;
  }

  const existing = await query(
    `SELECT id FROM users WHERE username = $1 OR email = $2 LIMIT 1`,
    [username, email]
  );

  if (existing.rows[0]) {
    return existing.rows[0].id;
  }

  const id = randomUUID();
  await query(
    `INSERT INTO users (id, username, email, password_hash, role, can_use_canvas_editor, can_use_image_fusion, can_use_i2v, can_use_i23d, is_active)
     VALUES ($1, $2, $3, $4, 'admin', TRUE, TRUE, TRUE, TRUE, TRUE)`,
    [id, username, email, hashPassword(password)]
  );
  return id;
}

module.exports = {
  getPool,
  query,
  initDatabase,
  ensureBootstrapAdmin,
  hashPassword,
  verifyPassword,
};

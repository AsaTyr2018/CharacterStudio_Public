const { randomUUID } = require("crypto");
const appConfig = require("../config/app");
const { query } = require("./db");
const { getAvailableCheckpoints } = require("./comfy-model-service");

const SUPPORTED_PIPELINES = new Set(["t2i", "i2i", "t23d", "i23d"]);

const snapshot = {
  loadedAt: "",
  defaults: {
    t2i: "",
    i2i: "",
    t23d: "",
    i23d: "",
  },
  entries: [],
  pipelines: {
    t2i: [],
    i2i: [],
    t23d: [],
    i23d: [],
  },
};

function nowIso() {
  return new Date().toISOString();
}

function normalizeCheckpointName(value) {
  return String(value || "").trim();
}

function normalizePipeline(value) {
  const pipeline = String(value || "").trim().toLowerCase();
  if (!SUPPORTED_PIPELINES.has(pipeline)) {
    throw new Error(`Unsupported checkpoint pipeline: ${value}`);
  }
  return pipeline;
}

function inferCategoryFromCheckpoint(checkpointName = "") {
  const value = String(checkpointName || "").trim().toLowerCase();
  if (!value) {
    return "";
  }
  if (value.includes("qwen-rapid-aio")) {
    return "qwen";
  }
  if (value.includes("pony") || value.includes("blendermix")) {
    return "ponyxl";
  }
  if (value.includes("hunyuan3d")) {
    return "hunyuan3d";
  }
  if (value.includes("ltx")) {
    return "ltx";
  }
  return "other";
}

function buildEntryMapFromConfig() {
  const entryMap = new Map();

  const upsert = (checkpointName, input = {}) => {
    const name = normalizeCheckpointName(checkpointName);
    if (!name) {
      return;
    }

    const existing = entryMap.get(name) || {
      checkpointName: name,
      displayName: name,
      category: inferCategoryFromCheckpoint(name),
      modelProfileId: "",
      supportsT2I: false,
      supportsI2I: false,
      supportsT23D: false,
      supportsI23D: false,
      isActive: true,
      priority: 100,
      metadata: {},
    };

    const next = {
      ...existing,
      ...input,
      checkpointName: name,
      displayName: String(input.displayName || existing.displayName || name).trim() || name,
      category: String(input.category || existing.category || inferCategoryFromCheckpoint(name))
        .trim()
        .toLowerCase(),
      modelProfileId: String(input.modelProfileId || existing.modelProfileId || "").trim(),
      supportsT2I: Boolean(input.supportsT2I ?? existing.supportsT2I),
      supportsI2I: Boolean(input.supportsI2I ?? existing.supportsI2I),
      supportsT23D: Boolean(input.supportsT23D ?? existing.supportsT23D),
      supportsI23D: Boolean(input.supportsI23D ?? existing.supportsI23D),
      isActive: Boolean(input.isActive ?? existing.isActive),
      priority: Number.isFinite(Number(input.priority))
        ? Math.floor(Number(input.priority))
        : Number.isFinite(Number(existing.priority))
          ? Math.floor(Number(existing.priority))
          : 100,
      metadata:
        input.metadata && typeof input.metadata === "object"
          ? input.metadata
          : existing.metadata && typeof existing.metadata === "object"
            ? existing.metadata
            : {},
    };

    entryMap.set(name, next);
  };

  const generatorProfiles = Array.isArray(appConfig.generatorModelProfiles)
    ? appConfig.generatorModelProfiles
    : [];
  generatorProfiles.forEach((profile, index) => {
    const checkpoint = String(profile?.checkpoint || "").trim();
    if (!checkpoint) {
      return;
    }
    upsert(checkpoint, {
      displayName: String(profile?.label || checkpoint).trim() || checkpoint,
      category: String(profile?.category || inferCategoryFromCheckpoint(checkpoint)).trim().toLowerCase(),
      modelProfileId: String(profile?.id || "").trim(),
      supportsT2I: true,
      supportsI2I: true,
      supportsT23D: true,
      isActive: true,
      priority: 10 + index,
    });
  });

  const qwenProfiles = Array.isArray(appConfig.qwenRapidAioProfiles)
    ? appConfig.qwenRapidAioProfiles
    : [];
  qwenProfiles.forEach((profile, index) => {
    const label = String(profile?.label || "").trim();
    const basePriority = 30 + index;
    const sfw = String(profile?.checkpoint || "").trim();
    const nsfw = String(profile?.nsfwCheckpoint || "").trim();

    if (sfw) {
      upsert(sfw, {
        displayName: label ? `${label} (SFW)` : sfw,
        category: "qwen",
        supportsT2I: true,
        supportsI2I: true,
        supportsT23D: true,
        isActive: true,
        priority: basePriority,
      });
    }

    if (nsfw) {
      upsert(nsfw, {
        displayName: label ? `${label} (NSFW)` : nsfw,
        category: "qwen",
        supportsT2I: true,
        supportsI2I: true,
        supportsT23D: true,
        isActive: true,
        priority: basePriority + 1,
      });
    }
  });

  const i23dProfiles = Array.isArray(appConfig.i23dModelProfiles)
    ? appConfig.i23dModelProfiles
    : [];
  i23dProfiles.forEach((profile, index) => {
    const checkpoint = String(profile?.checkpoint || "").trim();
    if (!checkpoint) {
      return;
    }
    upsert(checkpoint, {
      displayName: String(profile?.label || checkpoint).trim() || checkpoint,
      category: String(profile?.category || inferCategoryFromCheckpoint(checkpoint)).trim().toLowerCase(),
      modelProfileId: String(profile?.id || "").trim(),
      supportsI23D: true,
      isActive: true,
      priority: 60 + index,
    });
  });

  const fallbackCheckpoints = [
    appConfig.singleModelCheckpoint,
    appConfig.qwenRapidAioDefaultCheckpoint,
    appConfig.comfyDefaultCheckpoint,
  ];
  fallbackCheckpoints.forEach((checkpoint) => {
    const normalized = normalizeCheckpointName(checkpoint);
    if (!normalized) {
      return;
    }
    upsert(normalized, {
      supportsT2I: true,
      supportsI2I: true,
      supportsT23D: true,
      isActive: true,
      priority: 5,
    });
  });

  return entryMap;
}

function isConfiguredCheckpoint(checkpointName, entryMap = null) {
  const name = normalizeCheckpointName(checkpointName);
  if (!name) {
    return false;
  }
  const map = entryMap || buildEntryMapFromConfig();
  return map.has(name);
}

function shouldTrackDiscoveredCheckpoint(checkpointName, entryMap = null) {
  const name = normalizeCheckpointName(checkpointName);
  if (!name) {
    return false;
  }
  return true;
}

function buildConfigDefaults(entryMap) {
  const list = Array.from(entryMap.keys());
  const first = list[0] || "";
  const i23dDefaultProfile = (Array.isArray(appConfig.i23dModelProfiles)
    ? appConfig.i23dModelProfiles
    : []
  ).find((profile) => profile?.default) || (Array.isArray(appConfig.i23dModelProfiles) ? appConfig.i23dModelProfiles[0] : null);

  return {
    t2i:
      normalizeCheckpointName(appConfig.qwenRapidAioDefaultCheckpoint) ||
      normalizeCheckpointName(appConfig.singleModelCheckpoint) ||
      first,
    i2i:
      normalizeCheckpointName(appConfig.singleModelCheckpoint) ||
      normalizeCheckpointName(appConfig.qwenRapidAioDefaultCheckpoint) ||
      first,
    t23d:
      normalizeCheckpointName(appConfig.singleModelCheckpoint) ||
      normalizeCheckpointName(appConfig.qwenRapidAioDefaultCheckpoint) ||
      first,
    i23d:
      normalizeCheckpointName(i23dDefaultProfile?.checkpoint || "") ||
      normalizeCheckpointName(appConfig.comfyDefaultCheckpoint) ||
      first,
  };
}

function checkpointSort(left, right) {
  const leftPriority = Number.isFinite(Number(left?.priority)) ? Number(left.priority) : 100;
  const rightPriority = Number.isFinite(Number(right?.priority)) ? Number(right.priority) : 100;
  if (leftPriority !== rightPriority) {
    return leftPriority - rightPriority;
  }
  return String(left?.displayName || left?.checkpointName || "").localeCompare(
    String(right?.displayName || right?.checkpointName || ""),
    "en",
    { sensitivity: "base" }
  );
}

function buildSnapshotFromRows(entries = [], defaults = {}) {
  const normalizedEntries = (Array.isArray(entries) ? entries : [])
    .map((entry) => ({
      id: String(entry.id || "").trim(),
      checkpointName: normalizeCheckpointName(entry.checkpoint_name || entry.checkpointName),
      displayName: String(entry.display_name || entry.displayName || entry.checkpoint_name || "").trim(),
      category: String(entry.category || "").trim().toLowerCase(),
      modelProfileId: String(entry.model_profile_id || entry.modelProfileId || "").trim(),
      supportsT2I: entry.supports_t2i === true || entry.supportsT2I === true,
      supportsI2I: entry.supports_i2i === true || entry.supportsI2I === true,
      supportsT23D: entry.supports_t23d === true || entry.supportsT23D === true,
      supportsI23D: entry.supports_i23d === true || entry.supportsI23D === true,
      isActive: entry.is_active !== false && entry.isActive !== false,
      isAvailable: entry.is_available === true || entry.isAvailable === true,
      priority: Number.isFinite(Number(entry.priority)) ? Math.floor(Number(entry.priority)) : 100,
      metadata: entry.metadata && typeof entry.metadata === "object" ? entry.metadata : {},
      updatedAt: String(entry.updated_at || entry.updatedAt || "").trim(),
    }))
    .filter((entry) => entry.checkpointName)
    .sort(checkpointSort);

  const pipelineFilters = {
    t2i: (entry) => entry.supportsT2I,
    i2i: (entry) => entry.supportsI2I,
    t23d: (entry) => entry.supportsT23D,
    i23d: (entry) => entry.supportsI23D,
  };

  const nextPipelines = {
    t2i: [],
    i2i: [],
    t23d: [],
    i23d: [],
  };

  for (const pipeline of Object.keys(nextPipelines)) {
    nextPipelines[pipeline] = normalizedEntries
      .filter((entry) => pipelineFilters[pipeline](entry))
      .sort(checkpointSort);
  }

  const nextDefaults = {
    t2i: normalizeCheckpointName(defaults.t2i),
    i2i: normalizeCheckpointName(defaults.i2i),
    t23d: normalizeCheckpointName(defaults.t23d),
    i23d: normalizeCheckpointName(defaults.i23d),
  };

  const resolvePipelineDefault = (pipeline) => {
    const candidates = nextPipelines[pipeline].filter((entry) => entry.isActive);
    const defaultName = nextDefaults[pipeline];
    const explicit = candidates.find((entry) => entry.checkpointName === defaultName);
    if (explicit) {
      return explicit.checkpointName;
    }
    const anyMatch = nextPipelines[pipeline].find((entry) => entry.checkpointName === defaultName);
    if (anyMatch) {
      return anyMatch.checkpointName;
    }
    return candidates[0]?.checkpointName || nextPipelines[pipeline][0]?.checkpointName || "";
  };

  nextDefaults.t2i = resolvePipelineDefault("t2i");
  nextDefaults.i2i = resolvePipelineDefault("i2i");
  nextDefaults.t23d = resolvePipelineDefault("t23d");
  nextDefaults.i23d = resolvePipelineDefault("i23d");

  snapshot.loadedAt = nowIso();
  snapshot.entries = normalizedEntries;
  snapshot.pipelines = nextPipelines;
  snapshot.defaults = nextDefaults;

  return getCheckpointRegistrySnapshot();
}

function getCheckpointRegistrySnapshot() {
  return {
    loadedAt: snapshot.loadedAt,
    defaults: { ...snapshot.defaults },
    entries: snapshot.entries.map((entry) => ({ ...entry })),
    pipelines: {
      t2i: snapshot.pipelines.t2i.map((entry) => ({ ...entry })),
      i2i: snapshot.pipelines.i2i.map((entry) => ({ ...entry })),
      t23d: snapshot.pipelines.t23d.map((entry) => ({ ...entry })),
      i23d: snapshot.pipelines.i23d.map((entry) => ({ ...entry })),
    },
  };
}

function getPipelineEntriesSync(pipeline, { activeOnly = true, availableOnly = false } = {}) {
  const normalizedPipeline = normalizePipeline(pipeline);
  const entries = Array.isArray(snapshot.pipelines[normalizedPipeline])
    ? snapshot.pipelines[normalizedPipeline]
    : [];
  return entries.filter((entry) => {
    if (activeOnly && entry.isActive !== true) {
      return false;
    }
    if (availableOnly && entry.isAvailable !== true) {
      return false;
    }
    return true;
  });
}

function getDefaultCheckpointForPipelineSync(pipeline, fallback = "") {
  const normalizedPipeline = normalizePipeline(pipeline);
  const defaultName = normalizeCheckpointName(snapshot.defaults[normalizedPipeline]);
  if (defaultName) {
    return defaultName;
  }
  const entries = getPipelineEntriesSync(normalizedPipeline, { activeOnly: true });
  if (entries[0]?.checkpointName) {
    return entries[0].checkpointName;
  }
  return normalizeCheckpointName(fallback);
}

function resolveRequestedCheckpointForPipelineSync(pipeline, requestedCheckpoint, fallback = "") {
  const normalizedPipeline = normalizePipeline(pipeline);
  const requested = normalizeCheckpointName(requestedCheckpoint);
  const entries = getPipelineEntriesSync(normalizedPipeline, { activeOnly: true });
  if (!requested) {
    return getDefaultCheckpointForPipelineSync(normalizedPipeline, fallback);
  }
  const selected = entries.find((entry) => entry.checkpointName === requested);
  if (!selected) {
    throw new Error(`Invalid checkpoint for ${normalizedPipeline}: ${requested}`);
  }
  return selected.checkpointName;
}

async function refreshCheckpointRegistrySnapshot() {
  const [entriesResult, defaultsResult] = await Promise.all([
    query(`
      SELECT
        id,
        checkpoint_name,
        display_name,
        category,
        model_profile_id,
        supports_t2i,
        supports_i2i,
        supports_t23d,
        supports_i23d,
        is_active,
        is_available,
        priority,
        metadata,
        updated_at
      FROM checkpoint_registry
      ORDER BY priority ASC, display_name ASC, checkpoint_name ASC
    `),
    query(`
      SELECT pipeline, checkpoint_name
      FROM checkpoint_defaults
    `),
  ]);

  const defaults = {
    t2i: "",
    i2i: "",
    t23d: "",
    i23d: "",
  };
  for (const row of defaultsResult.rows) {
    const pipeline = String(row.pipeline || "").trim().toLowerCase();
    if (SUPPORTED_PIPELINES.has(pipeline)) {
      defaults[pipeline] = normalizeCheckpointName(row.checkpoint_name);
    }
  }

  return buildSnapshotFromRows(entriesResult.rows, defaults);
}

async function upsertSeedEntry(entry) {
  const checkpointName = normalizeCheckpointName(entry.checkpointName);
  if (!checkpointName) {
    return;
  }

  await query(
    `
      INSERT INTO checkpoint_registry (
        id,
        checkpoint_name,
        display_name,
        category,
        model_profile_id,
        supports_t2i,
        supports_i2i,
        supports_t23d,
        supports_i23d,
        is_active,
        priority,
        metadata,
        created_at,
        updated_at
      )
      VALUES (
        $1,
        $2,
        $3,
        $4,
        NULLIF($5, ''),
        $6,
        $7,
        $8,
        $9,
        $10,
        $11,
        $12::jsonb,
        NOW(),
        NOW()
      )
      ON CONFLICT (checkpoint_name) DO UPDATE
      SET
        display_name = COALESCE(NULLIF(EXCLUDED.display_name, ''), checkpoint_registry.display_name),
        category = COALESCE(NULLIF(EXCLUDED.category, ''), checkpoint_registry.category),
        model_profile_id = COALESCE(NULLIF(EXCLUDED.model_profile_id, ''), checkpoint_registry.model_profile_id),
        supports_t2i = checkpoint_registry.supports_t2i OR EXCLUDED.supports_t2i,
        supports_i2i = checkpoint_registry.supports_i2i OR EXCLUDED.supports_i2i,
        supports_t23d = checkpoint_registry.supports_t23d OR EXCLUDED.supports_t23d,
        supports_i23d = checkpoint_registry.supports_i23d OR EXCLUDED.supports_i23d,
        is_active = checkpoint_registry.is_active OR EXCLUDED.is_active,
        priority = LEAST(checkpoint_registry.priority, EXCLUDED.priority),
        metadata = CASE
          WHEN checkpoint_registry.metadata = '{}'::jsonb THEN EXCLUDED.metadata
          ELSE checkpoint_registry.metadata
        END,
        updated_at = NOW()
    `,
    [
      randomUUID(),
      checkpointName,
      String(entry.displayName || checkpointName).trim() || checkpointName,
      String(entry.category || inferCategoryFromCheckpoint(checkpointName)).trim().toLowerCase(),
      String(entry.modelProfileId || "").trim(),
      Boolean(entry.supportsT2I),
      Boolean(entry.supportsI2I),
      Boolean(entry.supportsT23D),
      Boolean(entry.supportsI23D),
      entry.isActive !== false,
      Number.isFinite(Number(entry.priority)) ? Math.floor(Number(entry.priority)) : 100,
      JSON.stringify(entry.metadata && typeof entry.metadata === "object" ? entry.metadata : {}),
    ]
  );
}

async function seedCheckpointDefaults(defaults) {
  for (const pipeline of Object.keys(defaults)) {
    const normalizedPipeline = normalizePipeline(pipeline);
    const checkpointName = normalizeCheckpointName(defaults[normalizedPipeline]);
    if (!checkpointName) {
      continue;
    }
    await query(
      `
        INSERT INTO checkpoint_defaults (pipeline, checkpoint_name, updated_at)
        VALUES ($1, $2, NOW())
        ON CONFLICT (pipeline) DO UPDATE
        SET checkpoint_name = EXCLUDED.checkpoint_name,
            updated_at = NOW()
      `,
      [normalizedPipeline, checkpointName]
    );
  }
}

async function ensureCheckpointRegistrySeeded() {
  const countResult = await query(`SELECT COUNT(*)::int AS count FROM checkpoint_registry`);
  const hasEntries = Number(countResult.rows[0]?.count || 0) > 0;

  const seedMap = buildEntryMapFromConfig();
  const seedEntries = Array.from(seedMap.values());

  for (const entry of seedEntries) {
    await upsertSeedEntry(entry);
  }

  const defaultsFromConfig = buildConfigDefaults(seedMap);
  const defaultsCountResult = await query(`SELECT COUNT(*)::int AS count FROM checkpoint_defaults`);
  if (!hasEntries || Number(defaultsCountResult.rows[0]?.count || 0) === 0) {
    await seedCheckpointDefaults(defaultsFromConfig);
  }

  await refreshCheckpointAvailability({ keepExistingSnapshot: true });
  await refreshCheckpointRegistrySnapshot();
  return getCheckpointRegistrySnapshot();
}

async function ensureDiscoveredCheckpointsRegistered(items = []) {
  const seedMap = buildEntryMapFromConfig();
  const checkpoints = Array.isArray(items)
    ? items
        .map((item) => normalizeCheckpointName(item))
        .filter((item) => shouldTrackDiscoveredCheckpoint(item, seedMap))
    : [];
  if (checkpoints.length === 0) {
    return;
  }

  for (const checkpointName of checkpoints) {
    await query(
      `
        INSERT INTO checkpoint_registry (
          id,
          checkpoint_name,
          display_name,
          category,
          supports_t2i,
          supports_i2i,
          supports_t23d,
          supports_i23d,
          is_active,
          is_available,
          priority,
          metadata,
          created_at,
          updated_at
        )
        VALUES (
          $1,
          $2,
          $3,
          $4,
          FALSE,
          FALSE,
          FALSE,
          FALSE,
          FALSE,
          TRUE,
          999,
          '{}'::jsonb,
          NOW(),
          NOW()
        )
        ON CONFLICT (checkpoint_name) DO NOTHING
      `,
      [randomUUID(), checkpointName, checkpointName, inferCategoryFromCheckpoint(checkpointName)]
    );
  }
}

function supportsPipeline(entry, pipeline) {
  if (pipeline === "t2i") {
    return entry.supports_t2i === true;
  }
  if (pipeline === "i2i") {
    return entry.supports_i2i === true;
  }
  if (pipeline === "t23d") {
    return entry.supports_t23d === true;
  }
  if (pipeline === "i23d") {
    return entry.supports_i23d === true;
  }
  return false;
}

async function reconcileCheckpointDefaults() {
  const [entriesResult, defaultsResult] = await Promise.all([
    query(`
      SELECT
        checkpoint_name,
        supports_t2i,
        supports_i2i,
        supports_t23d,
        supports_i23d,
        is_active,
        is_available,
        priority,
        display_name
      FROM checkpoint_registry
      ORDER BY priority ASC, display_name ASC, checkpoint_name ASC
    `),
    query(`
      SELECT pipeline, checkpoint_name
      FROM checkpoint_defaults
    `),
  ]);

  const rows = Array.isArray(entriesResult.rows) ? entriesResult.rows : [];
  const defaults = new Map();
  for (const row of defaultsResult.rows || []) {
    const pipeline = String(row.pipeline || "").trim().toLowerCase();
    if (SUPPORTED_PIPELINES.has(pipeline)) {
      defaults.set(pipeline, normalizeCheckpointName(row.checkpoint_name));
    }
  }

  for (const pipeline of SUPPORTED_PIPELINES) {
    const candidates = rows.filter(
      (entry) => supportsPipeline(entry, pipeline) && entry.is_active === true
    );
    if (!candidates.length) {
      continue;
    }

    const currentDefault = normalizeCheckpointName(defaults.get(pipeline));
    const currentEntry = candidates.find(
      (entry) => normalizeCheckpointName(entry.checkpoint_name) === currentDefault
    );
    const availableCandidates = candidates.filter((entry) => entry.is_available === true);
    const selected =
      (currentEntry && currentEntry.is_available === true && currentEntry) ||
      availableCandidates[0] ||
      candidates[0] ||
      null;

    const nextDefault = normalizeCheckpointName(selected?.checkpoint_name);
    if (!nextDefault || nextDefault === currentDefault) {
      continue;
    }

    await query(
      `
        INSERT INTO checkpoint_defaults (pipeline, checkpoint_name, updated_at)
        VALUES ($1, $2, NOW())
        ON CONFLICT (pipeline) DO UPDATE
        SET checkpoint_name = EXCLUDED.checkpoint_name,
            updated_at = NOW()
      `,
      [pipeline, nextDefault]
    );
  }
}

async function refreshCheckpointAvailability({ keepExistingSnapshot = false } = {}) {
  const { items } = await getAvailableCheckpoints();
  const seedMap = buildEntryMapFromConfig();
  const available = Array.isArray(items)
    ? items
        .map((item) => normalizeCheckpointName(item))
        .filter((item) => shouldTrackDiscoveredCheckpoint(item, seedMap))
    : [];

  await ensureDiscoveredCheckpointsRegistered(available);

  await query(`UPDATE checkpoint_registry SET is_available = FALSE, updated_at = NOW()`);
  if (available.length > 0) {
    await query(
      `
        UPDATE checkpoint_registry
        SET is_available = TRUE,
            updated_at = NOW()
        WHERE checkpoint_name = ANY($1::text[])
      `,
      [available]
    );
  }

  await reconcileCheckpointDefaults();

  if (!keepExistingSnapshot) {
    await refreshCheckpointRegistrySnapshot();
  }

  return available;
}

async function listCheckpointRegistry({ includeInactive = true } = {}) {
  if (!snapshot.loadedAt) {
    await refreshCheckpointRegistrySnapshot();
  }
  return snapshot.entries.filter((entry) => (includeInactive ? true : entry.isActive));
}

async function listPipelineCheckpoints(pipeline, options = {}) {
  if (!snapshot.loadedAt) {
    await refreshCheckpointRegistrySnapshot();
  }
  return getPipelineEntriesSync(pipeline, options);
}

async function getDefaultCheckpointForPipeline(pipeline, fallback = "") {
  if (!snapshot.loadedAt) {
    await refreshCheckpointRegistrySnapshot();
  }
  return getDefaultCheckpointForPipelineSync(pipeline, fallback);
}

async function setDefaultCheckpointForPipeline(pipeline, checkpointName) {
  const normalizedPipeline = normalizePipeline(pipeline);
  const normalizedCheckpoint = normalizeCheckpointName(checkpointName);
  if (!normalizedCheckpoint) {
    throw new Error(`Missing checkpoint for ${normalizedPipeline}.`);
  }

  const existing = await query(
    `SELECT checkpoint_name FROM checkpoint_registry WHERE checkpoint_name = $1 LIMIT 1`,
    [normalizedCheckpoint]
  );
  if (!existing.rows[0]) {
    throw new Error(`Checkpoint not found in registry: ${normalizedCheckpoint}`);
  }

  await query(
    `
      INSERT INTO checkpoint_defaults (pipeline, checkpoint_name, updated_at)
      VALUES ($1, $2, NOW())
      ON CONFLICT (pipeline) DO UPDATE
      SET checkpoint_name = EXCLUDED.checkpoint_name,
          updated_at = NOW()
    `,
    [normalizedPipeline, normalizedCheckpoint]
  );

  await refreshCheckpointRegistrySnapshot();
  return getDefaultCheckpointForPipelineSync(normalizedPipeline, normalizedCheckpoint);
}

async function updateCheckpointRegistryEntry(id, input = {}) {
  const normalizedId = String(id || "").trim();
  if (!normalizedId) {
    throw new Error("Checkpoint id is required.");
  }

  const updates = [];
  const params = [];
  let index = 1;

  const pushUpdate = (column, value) => {
    updates.push(`${column} = $${index}`);
    params.push(value);
    index += 1;
  };

  if (Object.prototype.hasOwnProperty.call(input, "displayName")) {
    pushUpdate("display_name", String(input.displayName || "").trim());
  }
  if (Object.prototype.hasOwnProperty.call(input, "category")) {
    pushUpdate("category", String(input.category || "").trim().toLowerCase());
  }
  if (Object.prototype.hasOwnProperty.call(input, "modelProfileId")) {
    pushUpdate("model_profile_id", String(input.modelProfileId || "").trim() || null);
  }
  if (Object.prototype.hasOwnProperty.call(input, "supportsT2I")) {
    pushUpdate("supports_t2i", input.supportsT2I === true);
  }
  if (Object.prototype.hasOwnProperty.call(input, "supportsI2I")) {
    pushUpdate("supports_i2i", input.supportsI2I === true);
  }
  if (Object.prototype.hasOwnProperty.call(input, "supportsT23D")) {
    pushUpdate("supports_t23d", input.supportsT23D === true);
  }
  if (Object.prototype.hasOwnProperty.call(input, "supportsI23D")) {
    pushUpdate("supports_i23d", input.supportsI23D === true);
  }
  if (Object.prototype.hasOwnProperty.call(input, "isActive")) {
    pushUpdate("is_active", input.isActive === true);
  }
  if (Object.prototype.hasOwnProperty.call(input, "priority")) {
    const parsed = Number(input.priority);
    pushUpdate("priority", Number.isFinite(parsed) ? Math.floor(parsed) : 100);
  }

  if (updates.length === 0) {
    return null;
  }

  updates.push(`updated_at = NOW()`);

  const result = await query(
    `
      UPDATE checkpoint_registry
      SET ${updates.join(", ")}
      WHERE id = $${index}
      RETURNING *
    `,
    [...params, normalizedId]
  );

  await refreshCheckpointRegistrySnapshot();
  return result.rows[0] || null;
}

async function createCheckpointRegistryEntry(input = {}) {
  const checkpointName = normalizeCheckpointName(input.checkpointName);
  if (!checkpointName) {
    throw new Error("Checkpoint name is required.");
  }

  const result = await query(
    `
      INSERT INTO checkpoint_registry (
        id,
        checkpoint_name,
        display_name,
        category,
        model_profile_id,
        supports_t2i,
        supports_i2i,
        supports_t23d,
        supports_i23d,
        is_active,
        is_available,
        priority,
        metadata,
        created_at,
        updated_at
      )
      VALUES (
        $1,
        $2,
        $3,
        $4,
        NULLIF($5, ''),
        $6,
        $7,
        $8,
        $9,
        $10,
        FALSE,
        $11,
        '{}'::jsonb,
        NOW(),
        NOW()
      )
      ON CONFLICT (checkpoint_name) DO UPDATE
      SET
        display_name = EXCLUDED.display_name,
        category = EXCLUDED.category,
        model_profile_id = EXCLUDED.model_profile_id,
        supports_t2i = EXCLUDED.supports_t2i,
        supports_i2i = EXCLUDED.supports_i2i,
        supports_t23d = EXCLUDED.supports_t23d,
        supports_i23d = EXCLUDED.supports_i23d,
        is_active = EXCLUDED.is_active,
        priority = EXCLUDED.priority,
        updated_at = NOW()
      RETURNING *
    `,
    [
      randomUUID(),
      checkpointName,
      String(input.displayName || checkpointName).trim() || checkpointName,
      String(input.category || inferCategoryFromCheckpoint(checkpointName)).trim().toLowerCase(),
      String(input.modelProfileId || "").trim(),
      input.supportsT2I === true,
      input.supportsI2I === true,
      input.supportsT23D === true,
      input.supportsI23D === true,
      input.isActive !== false,
      Number.isFinite(Number(input.priority)) ? Math.floor(Number(input.priority)) : 100,
    ]
  );

  await refreshCheckpointRegistrySnapshot();
  return result.rows[0] || null;
}

module.exports = {
  ensureCheckpointRegistrySeeded,
  refreshCheckpointRegistrySnapshot,
  refreshCheckpointAvailability,
  listCheckpointRegistry,
  listPipelineCheckpoints,
  getDefaultCheckpointForPipeline,
  setDefaultCheckpointForPipeline,
  updateCheckpointRegistryEntry,
  createCheckpointRegistryEntry,
  getCheckpointRegistrySnapshot,
  getPipelineEntriesSync,
  getDefaultCheckpointForPipelineSync,
  resolveRequestedCheckpointForPipelineSync,
};

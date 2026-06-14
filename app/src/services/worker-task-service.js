const { randomUUID } = require("crypto");
const appConfig = require("../config/app");
const { getRedis } = require("./cache");

const TASK_KEY_PREFIX = "mdso:worker-task:";
const FALLBACK_TASK_TTL_SECONDS = 6 * 60 * 60;
const FALLBACK_MEMORY = new Map();

function nowIso() {
  return new Date().toISOString();
}

function resolveTaskTtlSeconds() {
  const parsed = Number(appConfig.workerTaskTtlSeconds);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return FALLBACK_TASK_TTL_SECONDS;
  }
  return Math.floor(parsed);
}

function taskKey(taskId) {
  return `${TASK_KEY_PREFIX}${String(taskId || "").trim()}`;
}

async function withRedisClient(fn) {
  const redis = getRedis();
  if (!redis.isOpen) {
    await redis.connect();
  }
  return fn(redis);
}

function parseTaskJson(raw) {
  if (!raw || typeof raw !== "string") {
    return null;
  }
  try {
    return JSON.parse(raw);
  } catch (_error) {
    return null;
  }
}

async function createWorkerTask(input = {}) {
  const task = {
    id: randomUUID(),
    type: String(input.type || "").trim(),
    ownerUserId: String(input.ownerUserId || "").trim(),
    ownerUsername: String(input.ownerUsername || "").trim(),
    sessionId: String(input.sessionId || "").trim(),
    status: "queued",
    error: "",
    result: null,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    startedAt: "",
    finishedAt: "",
  };

  const ttlSeconds = resolveTaskTtlSeconds();
  try {
    await withRedisClient((redis) =>
      redis.set(taskKey(task.id), JSON.stringify(task), {
        EX: ttlSeconds,
      })
    );
  } catch (_error) {
    FALLBACK_MEMORY.set(task.id, {
      task,
      expiresAt: Date.now() + ttlSeconds * 1000,
    });
  }

  return task;
}

async function readWorkerTask(taskId) {
  const normalizedTaskId = String(taskId || "").trim();
  if (!normalizedTaskId) {
    return null;
  }
  try {
    const raw = await withRedisClient((redis) => redis.get(taskKey(normalizedTaskId)));
    return parseTaskJson(raw);
  } catch (_error) {
    const entry = FALLBACK_MEMORY.get(normalizedTaskId);
    if (!entry) {
      return null;
    }
    if (entry.expiresAt <= Date.now()) {
      FALLBACK_MEMORY.delete(normalizedTaskId);
      return null;
    }
    return entry.task;
  }
}

async function updateWorkerTask(taskId, patch = {}) {
  const normalizedTaskId = String(taskId || "").trim();
  if (!normalizedTaskId) {
    return null;
  }

  const existing = await readWorkerTask(normalizedTaskId);
  if (!existing) {
    return null;
  }

  const nextTask = {
    ...existing,
    ...patch,
    id: existing.id,
    updatedAt: nowIso(),
  };
  const ttlSeconds = resolveTaskTtlSeconds();

  try {
    await withRedisClient((redis) =>
      redis.set(taskKey(normalizedTaskId), JSON.stringify(nextTask), {
        EX: ttlSeconds,
      })
    );
  } catch (_error) {
    FALLBACK_MEMORY.set(normalizedTaskId, {
      task: nextTask,
      expiresAt: Date.now() + ttlSeconds * 1000,
    });
  }

  return nextTask;
}

module.exports = {
  createWorkerTask,
  readWorkerTask,
  updateWorkerTask,
};

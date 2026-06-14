const fs = require("fs/promises");
const path = require("path");
const { randomUUID } = require("crypto");
const paths = require("../config/paths");
const { AppError } = require("../lib/errors");
const { ensureDir, readJson, splitPrompts, writeJson, slugify } = require("../lib/fs-utils");

const DEFAULT_SEED_PROMPTS = [
  "full body portrait, neutral studio lighting, sharp details",
  "three-quarter portrait, cinematic light, high contrast background",
  "dynamic action pose, motion blur accents, dramatic perspective",
  "close-up portrait, soft light, clean background",
  "street style photo, natural daylight, realistic texture",
];

function promptListPath(id) {
  return path.join(paths.promptListsDir, `${id}.json`);
}

function normalizePromptListInput(input) {
  const prompts = Array.isArray(input.prompts)
    ? input.prompts.map((entry) => String(entry).trim()).filter(Boolean)
    : splitPrompts(input.promptsText);

  if (!input.name || !String(input.name).trim()) {
    throw new AppError("Prompt list name is required.");
  }
  if (!prompts.length) {
    throw new AppError("Prompt list must contain at least one prompt.");
  }

  return {
    name: String(input.name).trim(),
    description: String(input.description || "").trim(),
    prompts,
  };
}

function normalizeStoredPromptList(item) {
  if (!item || !item.id) {
    return null;
  }

  const normalized = {
    ...item,
    name: String(item.name || "").trim(),
    description: String(item.description || "").trim(),
    prompts: Array.isArray(item.prompts)
      ? item.prompts.map((entry) => String(entry).trim()).filter(Boolean)
      : [],
    ownerUserId: item.ownerUserId ? String(item.ownerUserId).trim() : "",
    ownerUsername: item.ownerUsername ? String(item.ownerUsername).trim() : "",
    isGlobal: item.isGlobal === true,
  };

  if (!normalized.name || normalized.prompts.length === 0) {
    return null;
  }

  if (!normalized.ownerUserId) {
    normalized.ownerUsername = "";
    normalized.isGlobal = true;
  }

  if (!normalized.isGlobal && normalized.ownerUsername) {
    normalized.displayName = `${normalized.ownerUsername} / ${normalized.name}`;
  } else {
    normalized.displayName = normalized.name;
  }

  return normalized;
}

function canAccessPromptList(user, promptList) {
  if (!promptList) {
    return false;
  }
  if (user?.role === "admin") {
    return true;
  }
  if (promptList.isGlobal) {
    return true;
  }
  return Boolean(user?.id) && String(promptList.ownerUserId || "") === String(user.id);
}

function canModifyPromptList(user, promptList) {
  if (!promptList || !user?.id) {
    return false;
  }
  if (user.role === "admin") {
    return true;
  }
  return !promptList.isGlobal && String(promptList.ownerUserId || "") === String(user.id);
}

async function listPromptLists() {
  await ensureDir(paths.promptListsDir);
  const entries = await fs.readdir(paths.promptListsDir, { withFileTypes: true });
  const lists = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) {
      continue;
    }
    const item = await readJson(path.join(paths.promptListsDir, entry.name));
    const normalized = normalizeStoredPromptList(item);
    if (normalized) {
      lists.push(normalized);
    }
  }
  return lists.sort((a, b) => {
    if (a.isGlobal !== b.isGlobal) {
      return a.isGlobal ? -1 : 1;
    }
    return a.displayName.localeCompare(b.displayName);
  });
}

async function getPromptList(id) {
  const item = normalizeStoredPromptList(await readJson(promptListPath(id)));
  if (!item) {
    throw new AppError("Prompt list not found.", 404);
  }
  return item;
}

async function listPromptListsForUser(user) {
  const lists = await listPromptLists();
  return lists.filter((item) => canAccessPromptList(user, item));
}

async function getPromptListForUser(user, id) {
  const item = await getPromptList(id);
  if (!canAccessPromptList(user, item)) {
    throw new AppError("Prompt list not found.", 404);
  }
  return item;
}

async function createPromptList(input, options = {}) {
  const normalized = normalizePromptListInput(input);
  const ownerUserId = String(options.ownerUserId || "").trim();
  const ownerUsername = String(options.ownerUsername || "").trim();
  const isGlobal = options.isGlobal === true;
  if (!isGlobal && !ownerUserId) {
    throw new AppError("Prompt list owner is required.", 400);
  }
  const now = new Date().toISOString();
  const id = `${slugify(normalized.name, 40)}-${randomUUID().slice(0, 8)}`;
  const item = {
    id,
    ...normalized,
    ownerUserId: isGlobal ? "" : ownerUserId,
    ownerUsername: isGlobal ? "" : ownerUsername,
    isGlobal,
    createdAt: now,
    updatedAt: now,
  };
  await writeJson(promptListPath(id), item);
  return getPromptList(id);
}

async function updatePromptList(id, input, options = {}) {
  const existing = await getPromptList(id);
  const normalized = normalizePromptListInput(input);
  const nextIsGlobal = options.isGlobal === true;
  const fallbackOwnerUserId = String(options.ownerUserId || "").trim();
  const fallbackOwnerUsername = String(options.ownerUsername || "").trim();
  const nextOwnerUserId = nextIsGlobal
    ? ""
    : String(existing.ownerUserId || fallbackOwnerUserId || "").trim();
  const nextOwnerUsername = nextIsGlobal
    ? ""
    : String(existing.ownerUsername || fallbackOwnerUsername || "").trim();

  if (!nextIsGlobal && !nextOwnerUserId) {
    throw new AppError("Prompt list owner is required.", 400);
  }

  const item = {
    ...existing,
    ...normalized,
    isGlobal: nextIsGlobal,
    ownerUserId: nextOwnerUserId,
    ownerUsername: nextOwnerUsername,
    updatedAt: new Date().toISOString(),
  };
  await writeJson(promptListPath(id), item);
  return getPromptList(id);
}

async function deletePromptList(id) {
  await getPromptList(id);
  await fs.unlink(promptListPath(id));
}

async function updatePromptListForUser(user, id, input, options = {}) {
  const existing = await getPromptListForUser(user, id);
  if (!canModifyPromptList(user, existing)) {
    throw new AppError("Prompt list not found.", 404);
  }
  return updatePromptList(id, input, {
    isGlobal: user?.role === "admin" && options.isGlobal === true,
    ownerUserId: user?.id || "",
    ownerUsername: user?.username || "",
  });
}

async function deletePromptListForUser(user, id) {
  const existing = await getPromptListForUser(user, id);
  if (!canModifyPromptList(user, existing)) {
    throw new AppError("Prompt list not found.", 404);
  }
  return deletePromptList(id);
}

async function loadSeedPromptConfig() {
  const candidates = [
    {
      filePath: path.join(paths.docsScriptsDir, "promptlist.txt"),
      description: "Imported from doc/scripts/promptlist.txt",
    },
    {
      filePath: path.join(paths.altDocsScriptsDir, "promptlist.txt"),
      description: "Imported from docs/scripts/promptlist.txt",
    },
  ];

  for (const candidate of candidates) {
    try {
      const promptText = await fs.readFile(candidate.filePath, "utf8");
      if (splitPrompts(promptText).length > 0) {
        return {
          promptsText: promptText,
          description: candidate.description,
        };
      }
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
    }
  }

  return {
    promptsText: DEFAULT_SEED_PROMPTS.join("\n"),
    description: "Built-in fallback prompts",
  };
}

async function ensureSeedPromptList() {
  await ensureDir(paths.promptListsDir);
  const existing = await listPromptLists();
  if (existing.length) {
    return existing;
  }

  const seedConfig = await loadSeedPromptConfig();
  const seedItem = {
    name: "Default Expansion Prompts",
    description: seedConfig.description,
    promptsText: seedConfig.promptsText,
  };
  await createPromptList(seedItem, { isGlobal: true });
  return listPromptLists();
}

module.exports = {
  listPromptLists,
  listPromptListsForUser,
  getPromptList,
  getPromptListForUser,
  createPromptList,
  updatePromptList,
  deletePromptList,
  updatePromptListForUser,
  deletePromptListForUser,
  ensureSeedPromptList,
  normalizePromptListInput,
  canAccessPromptList,
  canModifyPromptList,
};

const path = require("path");
const { execFile } = require("child_process");
const { promisify } = require("util");
const appConfig = require("../config/app");
const { AppError } = require("../lib/errors");
const { getSettings } = require("./settings-service");

const execFileAsync = promisify(execFile);

class LoraSyncError extends AppError {
  constructor(message, syncResult) {
    super(message, 502);
    this.syncResult = syncResult || { targets: [], failures: [], successes: [] };
  }
}

function assertWorkerLoraSshConfigured() {
  if (!appConfig.loraSshUser || !appConfig.loraSshKeyPath || !appConfig.loraRemoteDir) {
    throw new AppError("LoRA worker sync is not configured.", 503);
  }
}

function normalizeHostForSsh(value) {
  const raw = String(value || "").trim();
  if (!raw) {
    return "";
  }

  try {
    const normalizedUrl = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
    const parsed = new URL(normalizedUrl);
    return String(parsed.hostname || "").trim();
  } catch {
    return raw
      .replace(/^https?:\/\//i, "")
      .split("/")[0]
      .split(":")[0]
      .trim();
  }
}

function normalizeTargetId(value, fallback = "backend") {
  const normalized = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized || fallback;
}

function normalizeTargetName(value, fallback) {
  const trimmed = String(value || "").trim();
  return trimmed || fallback;
}

function buildLegacyTarget() {
  const host = normalizeHostForSsh(appConfig.loraSshHost);
  if (!host) {
    return null;
  }
  return {
    id: "legacy-default",
    name: "Default Comfy",
    host,
  };
}

async function resolveLoraSyncTargets() {
  const targets = [];
  const seenHosts = new Set();
  let settings = null;

  try {
    settings = await getSettings();
  } catch {
    settings = null;
  }

  const backends = Array.isArray(settings?.comfyBackends) ? settings.comfyBackends : [];
  for (const backend of backends) {
    if (backend?.enabled === false) {
      continue;
    }
    const host = normalizeHostForSsh(backend?.host);
    if (!host || seenHosts.has(host)) {
      continue;
    }
    seenHosts.add(host);
    const fallbackName = host;
    targets.push({
      id: normalizeTargetId(backend?.id, host),
      name: normalizeTargetName(backend?.name, fallbackName),
      host,
    });
  }

  if (targets.length === 0) {
    const legacy = buildLegacyTarget();
    if (legacy) {
      targets.push(legacy);
    }
  }

  return targets;
}

function buildSshArgs(target, command) {
  const args = [
    "-o",
    "BatchMode=yes",
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "ConnectTimeout=10",
    "-p",
    String(appConfig.loraSshPort || "22"),
    "-i",
    appConfig.loraSshKeyPath,
  ];

  if (appConfig.loraSshKnownHostsPath) {
    args.push(
      "-o",
      `UserKnownHostsFile=${appConfig.loraSshKnownHostsPath}`,
      "-o",
      "GlobalKnownHostsFile=/dev/null"
    );
  }

  args.push(`${appConfig.loraSshUser}@${target.host}`, command);
  return args;
}

function buildScpArgs(target, localPath, remotePath) {
  const args = [
    "-o",
    "BatchMode=yes",
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "ConnectTimeout=10",
    "-P",
    String(appConfig.loraSshPort || "22"),
    "-i",
    appConfig.loraSshKeyPath,
  ];

  if (appConfig.loraSshKnownHostsPath) {
    args.push(
      "-o",
      `UserKnownHostsFile=${appConfig.loraSshKnownHostsPath}`,
      "-o",
      "GlobalKnownHostsFile=/dev/null"
    );
  }

  args.push(localPath, `${appConfig.loraSshUser}@${target.host}:${remotePath}`);
  return args;
}

function quoteShell(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

async function runSshCommand(target, command) {
  try {
    await execFileAsync("ssh", buildSshArgs(target, command), {
      timeout: 30000,
      maxBuffer: 10 * 1024 * 1024,
    });
  } catch (error) {
    const detail = String(error.stderr || error.stdout || error.message || "").trim();
    throw new AppError(
      detail ? `Worker SSH command failed: ${detail}` : "Worker SSH command failed.",
      502
    );
  }
}

async function ensureRemoteLoraDir(target) {
  await runSshCommand(target, `mkdir -p -- ${quoteShell(appConfig.loraRemoteDir)}`);
}

async function uploadLoraToSingleTarget(target, localTempPath, remoteFileName) {
  await ensureRemoteLoraDir(target);
  const remotePath = path.posix.join(
    appConfig.loraRemoteDir,
    path.posix.basename(remoteFileName)
  );
  await execFileAsync("scp", buildScpArgs(target, localTempPath, remotePath), {
    timeout: 5 * 60 * 1000,
    maxBuffer: 10 * 1024 * 1024,
  });
}

async function uploadLoraToWorker(localTempPath, remoteFileName) {
  assertWorkerLoraSshConfigured();
  if (!localTempPath || !remoteFileName) {
    throw new AppError("LoRA upload paths are incomplete.", 500);
  }

  const targets = await resolveLoraSyncTargets();
  if (targets.length === 0) {
    throw new AppError("No active Comfy backend is configured for LoRA sync.", 503);
  }

  const successes = [];
  const failures = [];
  for (const target of targets) {
    try {
      await uploadLoraToSingleTarget(target, localTempPath, remoteFileName);
      successes.push({
        targetId: target.id,
        targetName: target.name,
        host: target.host,
      });
    } catch (error) {
      const detail = String(error.stderr || error.stdout || error.message || "").trim();
      failures.push({
        targetId: target.id,
        targetName: target.name,
        host: target.host,
        error: detail || "Worker LoRA upload failed.",
      });
    }
  }

  const syncResult = { targets, successes, failures };
  if (failures.length > 0) {
    throw new LoraSyncError(
      `Worker LoRA upload failed on ${failures.length}/${targets.length} target(s).`,
      syncResult
    );
  }

  return syncResult;
}

async function deleteLoraFromSingleTarget(target, remoteFileName) {
  const fileName = path.posix.basename(String(remoteFileName || "").trim());
  if (!fileName) {
    return;
  }
  const remotePath = path.posix.join(appConfig.loraRemoteDir, fileName);
  await runSshCommand(target, `rm -f -- ${quoteShell(remotePath)}`);
}

async function deleteLoraFromWorker(remoteFileName) {
  assertWorkerLoraSshConfigured();
  if (!remoteFileName) {
    return { targets: [], successes: [], failures: [] };
  }

  const targets = await resolveLoraSyncTargets();
  if (targets.length === 0) {
    return { targets: [], successes: [], failures: [] };
  }

  const successes = [];
  const failures = [];
  for (const target of targets) {
    try {
      await deleteLoraFromSingleTarget(target, remoteFileName);
      successes.push({
        targetId: target.id,
        targetName: target.name,
        host: target.host,
      });
    } catch (error) {
      const detail = String(error.stderr || error.stdout || error.message || "").trim();
      failures.push({
        targetId: target.id,
        targetName: target.name,
        host: target.host,
        error: detail || "Worker LoRA delete failed.",
      });
    }
  }

  return { targets, successes, failures };
}

module.exports = {
  ensureRemoteLoraDir,
  resolveLoraSyncTargets,
  uploadLoraToWorker,
  deleteLoraFromWorker,
  LoraSyncError,
};

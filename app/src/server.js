require("dotenv").config();

const dns = require("node:dns");
const appConfig = require("./config/app");
const paths = require("./config/paths");
const { createApp } = require("./app");
const { createWorkerApp } = require("./worker-app");
const { ensureDir } = require("./lib/fs-utils");
const { initDatabase, ensureBootstrapAdmin } = require("./services/db");
const { initRedis } = require("./services/cache");
const { ensureSeedPromptList } = require("./services/prompt-list-service");
const { ensureLoraStorage, resumePendingLoraUploads } = require("./services/lora-service");
const { ensureCheckpointRegistrySeeded } = require("./services/checkpoint-registry-service");
const {
  cleanupS3PlaceholderObjects,
  isS3ArtifactsEnabled,
} = require("./services/s3-artifact-service");
const {
  recoverInterruptedJobs,
  cleanupOrphanedArchives,
  startJobQueueWorker,
  interruptActiveJobs,
} = require("./services/job-service");

try {
  dns.setDefaultResultOrder("ipv4first");
} catch (error) {
  console.warn("Failed to prefer IPv4 DNS result order.");
  console.warn(error);
}

function isRetryableListenError(error) {
  return error && (error.code === "EADDRINUSE" || error.code === "EACCES");
}

function listenOnPort(app, port) {
  return new Promise((resolve, reject) => {
    const server = app.listen(port);

    const onError = (error) => {
      cleanup();
      reject(error);
    };

    const onListening = () => {
      cleanup();
      const address = server.address();
      resolve({
        server,
        port: typeof address === "object" && address ? address.port : port,
      });
    };

    function cleanup() {
      server.off("error", onError);
      server.off("listening", onListening);
    }

    server.on("error", onError);
    server.on("listening", onListening);
  });
}

async function startAppServer(app, preferredPort, strictPort = false) {
  const parsedPort = Number(preferredPort);
  const requestedPort =
    Number.isInteger(parsedPort) && parsedPort > 0 ? parsedPort : 3000;
  if (strictPort) {
    const { server, port } = await listenOnPort(app, requestedPort);
    return {
      server,
      requestedPort,
      port,
      fallbackUsed: false,
    };
  }

  const maxSequentialRetries = 25;

  for (let offset = 0; offset <= maxSequentialRetries; offset += 1) {
    const candidatePort = requestedPort + offset;
    try {
      const { server, port } = await listenOnPort(app, candidatePort);
      return {
        server,
        requestedPort,
        port,
        fallbackUsed: offset > 0,
      };
    } catch (error) {
      if (!isRetryableListenError(error)) {
        throw error;
      }
    }
  }

  const { server, port } = await listenOnPort(app, 0);
  return {
    server,
    requestedPort,
    port,
    fallbackUsed: true,
  };
}

async function bootstrap() {
  await initDatabase();
  await ensureBootstrapAdmin();
  await initRedis();
  await ensureCheckpointRegistrySeeded();
  await Promise.all([
    ensureDir(paths.jobsDir),
    ensureDir(paths.promptListsDir),
    ensureDir(paths.lorasDir),
    ensureDir(paths.loraMetaDir),
    ensureDir(paths.canvasSessionsDir),
    ensureDir(paths.canvasV2SessionsDir),
    ensureDir(paths.fusionSessionsDir),
    ensureDir(paths.qwenQualitySessionsDir),
    ensureDir(paths.audioSessionsDir),
    ensureDir(paths.uploadCenterDir),
    ensureDir(paths.uploadsDir),
    ensureDir(paths.outputsDir),
    ensureDir(paths.tempDir),
  ]);
  await ensureSeedPromptList();
  await ensureLoraStorage();
  const processRole = appConfig.processRole;

  if (processRole === "web" || processRole === "all") {
    const app = createApp();
    const { requestedPort, port, fallbackUsed } = await startAppServer(
      app,
      appConfig.port,
      appConfig.strictPort
    );

    if (fallbackUsed) {
      console.warn(
        `Preferred port ${requestedPort} is unavailable. Using port ${port}.`
      );
    }
    console.log(
      `${appConfig.appName} web process listening on http://localhost:${port}`
    );
  }

  if (processRole === "worker" || processRole === "all") {
    const workerApp = createWorkerApp();
    const { requestedPort, port, fallbackUsed } = await startAppServer(
      workerApp,
      appConfig.workerInternalPort,
      true
    );

    if (fallbackUsed) {
      console.warn(
        `Preferred worker internal port ${requestedPort} is unavailable. Using port ${port}.`
      );
    }

    await resumePendingLoraUploads();
    await recoverInterruptedJobs();
    await runArchiveCleanup("startup");
    await runS3PlaceholderCleanup("startup");
    startJobQueueWorker();
    scheduleArchiveCleanup();
    scheduleS3PlaceholderCleanup();
    console.log(
      `${appConfig.appName} worker process started with internal API on http://localhost:${port}.`
    );
  }

  if (processRole === "worker") {
    return;
  }
}

async function runArchiveCleanup(reason) {
  try {
    const result = await cleanupOrphanedArchives();
    const prefix = `[archive-cleanup:${reason}]`;
    if (result.deleted.length > 0) {
      console.log(
        `${prefix} deleted ${result.deleted.length} orphaned zip archive(s).`
      );
      for (const archivePath of result.deleted) {
        console.log(`${prefix} removed ${archivePath}`);
      }
      return;
    }

    console.log(`${prefix} no orphaned zip archives found.`);
  } catch (error) {
    console.error(`[archive-cleanup:${reason}] failed.`);
    console.error(error);
  }
}

function scheduleArchiveCleanup() {
  const intervalMs = Number(appConfig.orphanArchiveCleanupIntervalMs);
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    console.warn("Archive cleanup scheduler is disabled.");
    return null;
  }

  const timer = setInterval(() => {
    void runArchiveCleanup("interval");
  }, intervalMs);
  timer.unref?.();
  return timer;
}

async function runS3PlaceholderCleanup(reason) {
  if (!isS3ArtifactsEnabled()) {
    return;
  }
  try {
    const result = await cleanupS3PlaceholderObjects();
    const prefix = `[s3-placeholder-cleanup:${reason}]`;
    if (result.deleted > 0) {
      console.log(
        `${prefix} deleted ${result.deleted} placeholder object(s) after scanning ${result.scanned} object(s).`
      );
      return;
    }
    console.log(`${prefix} no placeholder objects found in S3.`);
  } catch (error) {
    console.error(`[s3-placeholder-cleanup:${reason}] failed.`);
    console.error(error);
  }
}

function scheduleS3PlaceholderCleanup() {
  if (!isS3ArtifactsEnabled()) {
    return null;
  }
  const intervalMs = Number(appConfig.s3PlaceholderCleanupIntervalMs);
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    console.warn("S3 placeholder cleanup scheduler is disabled.");
    return null;
  }
  const timer = setInterval(() => {
    void runS3PlaceholderCleanup("interval");
  }, intervalMs);
  timer.unref?.();
  return timer;
}

let shutdownInFlight = false;

async function handleShutdown(signal) {
  if (shutdownInFlight) {
    return;
  }
  shutdownInFlight = true;

  try {
    console.warn(`Received ${signal}. Marking active jobs as interrupted before exit.`);
    await interruptActiveJobs(`The worker received ${signal} during application shutdown.`);
  } catch (error) {
    console.error("Failed to persist interrupted job state during shutdown.");
    console.error(error);
  } finally {
    process.exit(0);
  }
}

process.on("SIGTERM", () => {
  void handleShutdown("SIGTERM");
});

process.on("SIGINT", () => {
  void handleShutdown("SIGINT");
});

bootstrap().catch((error) => {
  console.error("Failed to bootstrap application.");
  console.error(error);
  process.exit(1);
});

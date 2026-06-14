const express = require("express");
const path = require("path");
const appConfig = require("./config/app");
const { AppError } = require("./lib/errors");
const {
  readCanvasSession,
  extendCanvasImage,
  getCanvasAssetPath,
  updateCanvasWorkspaceSource,
  buildInlineCanvasSourcePayload,
} = require("./services/canvas-service");
const {
  createImageFusionSession,
  buildInlineFusionResultPayload,
} = require("./services/fusion-service");
const {
  createQwenQualitySession,
  buildInlineQwenQualityResultPayload,
} = require("./services/qwen-quality-service");
const {
  createImageToVideoSession,
} = require("./services/i2v-service");
const {
  createAudioSession,
} = require("./services/audio-service");
const {
  iterateT2IPrompt,
} = require("./services/comfy-service");
const {
  applyCanvasV2Edit,
  changeCanvasV2Aspect,
  getCanvasV2AssetPath,
} = require("./services/canvas-v2-service");
const { readUploadCenterAsset } = require("./services/upload-center-service");
const { mirrorCaseArtifactFile, getMimeType } = require("./services/s3-artifact-service");
const { recordCaseArtifacts } = require("./services/case-service");
const {
  getJob,
  requestJobReviewSession,
  deleteJob,
  cancelJob,
  releaseJobRetention,
  resumeFailedJob,
  deleteJobImage,
  replaceJobImageFromCanvas,
  retryCleanupReview,
  getCleanupReviewStatus,
  acceptCleanupReview,
  retryJobImage,
  getRetryJobImageStatus,
  cancelRetryJobImage,
  resolveRetryJobImage,
  triggerQueueRecovery,
  nukeJobRuntimeState,
  getQueueManagerState,
  hardRemoveQueueJob,
  resetQueueManagerState,
} = require("./services/job-service");
const { resolveSelectedLoraForUser } = require("./services/lora-service");
const {
  getResolvedPromptSettingsForUser,
  isComfyWorkloadEnabled,
} = require("./services/settings-service");
const {
  createWorkerTask,
  readWorkerTask,
  updateWorkerTask,
} = require("./services/worker-task-service");

function nowIso() {
  return new Date().toISOString();
}

function normalizeUser(input) {
  return {
    id: String(input?.id || "").trim(),
    username: String(input?.username || "").trim(),
  };
}

async function assertComfyWorkloadEnabledForWorker(workload = "image") {
  const normalizedWorkload = ["image", "video", "audio"].includes(String(workload || "").trim().toLowerCase())
    ? String(workload || "").trim().toLowerCase()
    : "image";
  if (await isComfyWorkloadEnabled(normalizedWorkload)) {
    return;
  }
  throw new AppError(`${normalizedWorkload.toUpperCase()} workload is disabled in system config.`, 423);
}

function normalizeWorkerTaskForResponse(task) {
  if (!task) {
    return null;
  }
  const result = task?.result && typeof task.result === "object" ? task.result : null;
  return {
    id: String(task.id || "").trim(),
    type: String(task.type || "").trim(),
    status: String(task.status || "queued").trim(),
    ownerUserId: String(task.ownerUserId || "").trim(),
    ownerUsername: String(task.ownerUsername || "").trim(),
    sessionId:
      String(task.sessionId || "").trim() || String(result?.sessionId || "").trim(),
    workspaceId:
      String(task.workspaceId || "").trim() || String(result?.workspaceId || "").trim(),
    error: String(task.error || "").trim(),
    result,
    createdAt: String(task.createdAt || "").trim(),
    updatedAt: String(task.updatedAt || "").trim(),
    startedAt: String(task.startedAt || "").trim(),
    finishedAt: String(task.finishedAt || "").trim(),
  };
}

function assertWorkerTaskAccess(task, userId, message = "Worker task not found.") {
  const requestedUserId = String(userId || "").trim();
  if (!task || !requestedUserId || String(task.ownerUserId || "").trim() !== requestedUserId) {
    throw new AppError(message, 404);
  }
}

function extractWorkerTaskSessionId(type, payload = {}) {
  if (type === "canvas-v2-apply" || type === "canvas-v2-change-aspect" || type === "canvas-extend") {
    return String(payload.sessionId || "").trim();
  }
  return "";
}

function normalizeCanvasTaskLoras(payload = {}) {
  if (Array.isArray(payload?.loras)) {
    return payload.loras.filter((item) => item && typeof item === "object");
  }
  if (payload?.lora && typeof payload.lora === "object") {
    return [payload.lora];
  }
  return [];
}

async function resolveCanvasV2CaseIdForWorkspace(workspace, user = {}) {
  const explicitCaseId = String(workspace?.sourceCaseId || "").trim();
  if (explicitCaseId) {
    return explicitCaseId;
  }

  const uploadCenterAssetId = String(workspace?.sourceUploadCenterAssetId || "").trim();
  if (uploadCenterAssetId) {
    const asset = await readUploadCenterAsset(uploadCenterAssetId).catch(() => null);
    if (asset) {
      const ownerUserId = String(asset.ownerUserId || "").trim();
      const requestedUserId = String(user?.id || "").trim();
      if (!requestedUserId || ownerUserId === requestedUserId) {
        const assetCaseId = String(asset.caseId || "").trim();
        if (assetCaseId) {
          return assetCaseId;
        }
      }
    }
  }

  const sourceJobId = String(workspace?.sourceJobId || "").trim();
  if (sourceJobId) {
    const job = await getJob(sourceJobId).catch(() => null);
    const jobCaseId = String(job?.metadata?.caseId || "").trim();
    if (jobCaseId) {
      return jobCaseId;
    }
  }

  return "";
}

async function recordCanvasV2WorkspaceCaseArtifact(workspace, user = {}, { action = "", kind = "canvas_edit" } = {}) {
  const sessionId = String(workspace?.id || "").trim();
  if (!sessionId) {
    return null;
  }
  const caseId = await resolveCanvasV2CaseIdForWorkspace(workspace, user);
  if (!caseId) {
    return null;
  }

  const sourcePath = getCanvasV2AssetPath(sessionId, "source.png");
  const sourceJobId = String(workspace?.sourceJobId || "").trim();
  const objectKey = await mirrorCaseArtifactFile(caseId, sourcePath, {
    jobId: sourceJobId,
    kind,
    fileName: `${sessionId}.png`,
  });
  if (!objectKey) {
    return null;
  }

  let sizeBytes = 0;
  try {
    const stats = await require("fs/promises").stat(sourcePath);
    sizeBytes = Number(stats?.size || 0);
  } catch {
    sizeBytes = 0;
  }

  await recordCaseArtifacts({
    caseId,
    jobId: sourceJobId,
    artifacts: [
      {
        kind,
        s3Key: objectKey,
        fileName: "source.png",
        mimeType: getMimeType(sourcePath),
        sizeBytes,
        metadata: {
          scope: "canvas-v2",
          sessionId,
          action: String(action || "").trim() || null,
          sourceJobId: sourceJobId || null,
          sourceUploadCenterAssetId: String(workspace?.sourceUploadCenterAssetId || "").trim() || null,
        },
      },
    ],
  });

  return objectKey;
}

async function executeWorkerCommand(type, payload = {}, user = {}) {
  const normalizedType = String(type || "").trim();

  if (normalizedType === "canvas-v2-apply") {
    const sessionId = String(payload.sessionId || "").trim();
    const prompt = String(payload.prompt || "").trim();
    if (!sessionId || !prompt) {
      throw new AppError("Canvas v2 session and prompt are required.", 400);
    }

    const workspace = await applyCanvasV2Edit({
      user,
      sessionId,
      prompt,
      systemPrompt: String(payload.systemPrompt || "").trim(),
      stylePrompt: String(payload.stylePrompt || "").trim(),
      stylePresetId: String(payload.stylePresetId || "").trim(),
      negativePrompt: String(payload.negativePrompt || "").trim(),
      customTag: String(payload.customTag || "").trim(),
      model: String(payload.model || "").trim(),
      loras: normalizeCanvasTaskLoras(payload),
    });

    await recordCanvasV2WorkspaceCaseArtifact(workspace, user, {
      action: "apply",
    }).catch((error) => {
      console.warn("[case] failed to record canvas-v2 apply artifact", error?.message || error);
    });

    return {
      sessionId,
      workspaceId: String(workspace?.id || "").trim(),
    };
  }

  if (normalizedType === "canvas-v2-change-aspect") {
    const sessionId = String(payload.sessionId || "").trim();
    const targetAspectRatio = String(payload.targetAspectRatio || "").trim();
    if (!sessionId || !targetAspectRatio) {
      throw new AppError("Canvas v2 session and target aspect ratio are required.", 400);
    }

    const workspace = await changeCanvasV2Aspect({
      user,
      sessionId,
      targetAspectRatio,
      systemPrompt: String(payload.systemPrompt || "").trim(),
      stylePrompt: String(payload.stylePrompt || "").trim(),
      stylePresetId: String(payload.stylePresetId || "").trim(),
      negativePrompt: String(payload.negativePrompt || "").trim(),
      model: String(payload.model || "").trim(),
      loras: normalizeCanvasTaskLoras(payload),
    });

    await recordCanvasV2WorkspaceCaseArtifact(workspace, user, {
      action: "change-aspect",
    }).catch((error) => {
      console.warn("[case] failed to record canvas-v2 aspect artifact", error?.message || error);
    });

    return {
      sessionId,
      workspaceId: String(workspace?.id || "").trim(),
    };
  }

  if (normalizedType === "canvas-extend") {
    const sessionId = String(payload.sessionId || "").trim();
    if (!sessionId) {
      throw new AppError("Canvas session is required.", 400);
    }

    await readCanvasSession(sessionId);

    const extendTop = Math.max(0, Math.floor(Number(payload.extendTop) || 0));
    const extendRight = Math.max(0, Math.floor(Number(payload.extendRight) || 0));
    const extendBottom = Math.max(0, Math.floor(Number(payload.extendBottom) || 0));
    const extendLeft = Math.max(0, Math.floor(Number(payload.extendLeft) || 0));

    if (!extendTop && !extendRight && !extendBottom && !extendLeft) {
      throw new AppError("Provide at least one canvas extension value.", 400);
    }

    const tempOutputPath = path.join(
      path.dirname(getCanvasAssetPath(sessionId, "source.png")),
      `extended-${Date.now()}-${Math.random().toString(36).slice(2, 10)}.png`
    );

    try {
      await extendCanvasImage({
        sourcePath: getCanvasAssetPath(sessionId, "source.png"),
        outputPath: tempOutputPath,
        extendTop,
        extendRight,
        extendBottom,
        extendLeft,
      });

      const session = await updateCanvasWorkspaceSource({
        sessionId,
        nextSourceImagePath: tempOutputPath,
        pushCurrentToHistory: true,
      });

      return {
        sessionId,
        session: {
          ...session,
          inlineSource: await buildInlineCanvasSourcePayload(sessionId),
        },
      };
    } finally {
      await require("fs/promises").rm(tempOutputPath, { force: true }).catch(() => null);
    }
  }

  if (normalizedType === "fusion-generate") {
    if (!user.id) {
      throw new AppError("Fusion user context is required.", 400);
    }
    const baseImagePath = String(payload.baseImagePath || "").trim();
    const referenceImagePath = String(payload.referenceImagePath || "").trim();
    const prompt = String(payload.prompt || "").trim();
    if (!baseImagePath || !referenceImagePath || !prompt) {
      throw new AppError("Base image, reference image and prompt are required.", 400);
    }

    const promptSettings = await getResolvedPromptSettingsForUser(user.id);
    const session = await createImageFusionSession({
      user,
      baseImagePath,
      baseImageName: String(payload.baseImageName || "base-image").trim(),
      referenceImagePath,
      referenceImageName: String(payload.referenceImageName || "reference-image").trim(),
      prompt,
      systemPrompt: promptSettings.effective.systemPrompt,
      stylePrompt: "",
      negativePrompt: "",
      customTag: "",
      model: String(payload.model || "").trim(),
      targetAspectRatio: String(payload.targetAspectRatio || "").trim(),
      lora: null,
    });

    return {
      session: {
        ...session,
        inlineResult: await buildInlineFusionResultPayload(session.id),
      },
    };
  }

  if (normalizedType === "qwen-quality-run") {
    if (!user.id) {
      throw new AppError("Qwen Quality user context is required.", 400);
    }

    const sourceImagePath = String(payload.sourceImagePath || "").trim();
    if (!sourceImagePath) {
      throw new AppError("Qwen Quality source image is required.", 400);
    }

    const session = await createQwenQualitySession({
      user,
      sourceImagePath,
      sourceImageName: String(payload.sourceImageName || "quality-source").trim(),
      model: String(payload.model || "").trim(),
      toolPreset: String(payload.toolPreset || "full").trim(),
      fidelityPreset: String(payload.fidelityPreset || "strict").trim(),
      artifactPreset: String(payload.artifactPreset || "medium").trim(),
      sharpnessPreset: String(payload.sharpnessPreset || "standard").trim(),
      targetWidth: Number(payload.targetWidth) || 0,
      targetHeight: Number(payload.targetHeight) || 0,
      preserveAspectRatio: Boolean(payload.preserveAspectRatio),
    });

    return {
      session: {
        ...session,
        inlineResult: await buildInlineQwenQualityResultPayload(session.id),
      },
    };
  }

  if (normalizedType === "t2i-prompt-iterate") {
    if (!user.id) {
      throw new AppError("T2I iterate user context is required.", 400);
    }
    const prompt = String(payload.prompt || "").trim();
    if (!prompt) {
      throw new AppError("Prompt is required.", 400);
    }

    const result = await iterateT2IPrompt({
      prompt,
      model: String(payload.model || "").trim(),
      iterationCount: Number(payload.iterationCount) || 1,
      iterationProfile: String(payload.iterationProfile || "").trim(),
      maxLength: Number(payload.maxLength) || 512,
    });

    return { result };
  }

  throw new AppError("Unsupported worker command type.", 400);
}

async function executeWorkerJobAction(action, payload = {}) {
  const normalizedAction = String(action || "").trim();
  const normalizedJobId = String(payload?.jobId || "").trim();

  if (!normalizedAction) {
    throw new AppError("Job action is required.", 400);
  }

  if (normalizedAction === "get-cleanup-review-status") {
    if (!normalizedJobId) {
      throw new AppError("Job id is required.", 400);
    }
    return { review: await getCleanupReviewStatus(normalizedJobId) };
  }

  if (normalizedAction === "retry-cleanup-review") {
    if (!normalizedJobId) {
      throw new AppError("Job id is required.", 400);
    }
    return {
      review: await retryCleanupReview(normalizedJobId, {
        prompt: payload?.prompt,
        commandId: payload?.commandId,
      }),
    };
  }

  if (normalizedAction === "accept-cleanup-review") {
    if (!normalizedJobId) {
      throw new AppError("Job id is required.", 400);
    }
    return {
      job: await acceptCleanupReview(normalizedJobId, {
        candidatePath: payload?.candidatePath,
        candidateId: payload?.candidateId,
        commandId: payload?.commandId,
      }),
    };
  }

  if (normalizedAction === "request-review-session") {
    if (!normalizedJobId) {
      throw new AppError("Job id is required.", 400);
    }
    await requestJobReviewSession(normalizedJobId);
    return { job: await getJob(normalizedJobId) };
  }

  if (normalizedAction === "delete-job") {
    if (!normalizedJobId) {
      throw new AppError("Job id is required.", 400);
    }
    await deleteJob(normalizedJobId);
    return { deleted: true, jobId: normalizedJobId };
  }

  if (normalizedAction === "nuke-job") {
    if (!normalizedJobId) {
      throw new AppError("Job id is required.", 400);
    }
    await nukeJobRuntimeState(normalizedJobId, { abortRunning: true });
    await deleteJob(normalizedJobId);
    return { deleted: true, jobId: normalizedJobId, nuked: true };
  }

  if (normalizedAction === "cancel-job") {
    if (!normalizedJobId) {
      throw new AppError("Job id is required.", 400);
    }
    return { job: await cancelJob(normalizedJobId) };
  }

  if (normalizedAction === "release-retention") {
    if (!normalizedJobId) {
      throw new AppError("Job id is required.", 400);
    }
    return { job: await releaseJobRetention(normalizedJobId, payload?.options || {}) };
  }

  if (normalizedAction === "resume-failed-job") {
    if (!normalizedJobId) {
      throw new AppError("Job id is required.", 400);
    }
    await resumeFailedJob(normalizedJobId);
    return { job: await getJob(normalizedJobId) };
  }

  if (normalizedAction === "delete-job-image") {
    if (!normalizedJobId) {
      throw new AppError("Job id is required.", 400);
    }
    const imageFileName = String(payload?.imageFileName || "").trim();
    if (!imageFileName) {
      throw new AppError("Image file path is required.", 400);
    }
    await deleteJobImage(normalizedJobId, imageFileName);
    return { job: await getJob(normalizedJobId) };
  }

  if (normalizedAction === "replace-job-image-from-canvas") {
    if (!normalizedJobId) {
      throw new AppError("Job id is required.", 400);
    }
    const imageFileName = String(payload?.imageFileName || "").trim();
    const replacementFilePath = String(payload?.replacementFilePath || "").trim();
    if (!imageFileName || !replacementFilePath) {
      throw new AppError("Image file path and replacement path are required.", 400);
    }
    return {
      job: await replaceJobImageFromCanvas(
        normalizedJobId,
        imageFileName,
        replacementFilePath,
        payload?.options || {}
      ),
    };
  }

  if (normalizedAction === "retry-job-image") {
    if (!normalizedJobId) {
      throw new AppError("Job id is required.", 400);
    }
    const imageFileName = String(payload?.imageFileName || "").trim();
    if (!imageFileName) {
      throw new AppError("Image file path is required.", 400);
    }
    return {
      preview: await retryJobImage(normalizedJobId, imageFileName, {
        prompt: payload?.prompt,
      }),
    };
  }

  if (normalizedAction === "get-retry-job-image-status") {
    if (!normalizedJobId) {
      throw new AppError("Job id is required.", 400);
    }
    const imageFileName = String(payload?.imageFileName || "").trim();
    if (!imageFileName) {
      throw new AppError("Image file path is required.", 400);
    }
    return {
      preview: await getRetryJobImageStatus(normalizedJobId, imageFileName),
    };
  }

  if (normalizedAction === "cancel-retry-job-image") {
    if (!normalizedJobId) {
      throw new AppError("Job id is required.", 400);
    }
    const imageFileName = String(payload?.imageFileName || "").trim();
    if (!imageFileName) {
      throw new AppError("Image file path is required.", 400);
    }
    return {
      preview: await cancelRetryJobImage(normalizedJobId, imageFileName),
    };
  }

  if (normalizedAction === "resolve-retry-job-image") {
    if (!normalizedJobId) {
      throw new AppError("Job id is required.", 400);
    }
    return {
      job: await resolveRetryJobImage(normalizedJobId, payload?.options || {}),
    };
  }

  throw new AppError(`Unsupported job action: ${normalizedAction}`, 400);
}

async function startWorkerCommand({ type, payload = {}, user }) {
  const normalizedType = String(type || "").trim();
  if (!normalizedType) {
    throw new AppError("Worker command type is required.", 400);
  }

  const normalizedUser = normalizeUser(user || {});
  if (!normalizedUser.id) {
    throw new AppError("Worker command user context is required.", 400);
  }

  const task = await createWorkerTask({
    type: normalizedType,
    ownerUserId: normalizedUser.id,
    ownerUsername: normalizedUser.username,
    sessionId: extractWorkerTaskSessionId(normalizedType, payload),
  });

  void (async () => {
    await updateWorkerTask(task.id, {
      status: "running",
      startedAt: nowIso(),
    });

    try {
      const result = await executeWorkerCommand(normalizedType, payload, normalizedUser);
      await updateWorkerTask(task.id, {
        status: "succeeded",
        result,
        workspaceId: String(result?.workspaceId || "").trim(),
        error: "",
        finishedAt: nowIso(),
      });
    } catch (error) {
      await updateWorkerTask(task.id, {
        status: "failed",
        error: String(error?.message || "Worker command failed."),
        finishedAt: nowIso(),
      });
    }
  })();

  return task;
}

function createWorkerApp() {
  const app = express();

  app.use(express.json({ limit: "2mb" }));

  app.use((req, res, next) => {
    const token = String(req.get("X-MDSO-Internal-Token") || "").trim();
    if (!appConfig.internalApiToken || token !== appConfig.internalApiToken) {
      next(new AppError("Unauthorized internal request.", 401));
      return;
    }
    next();
  });

  app.get("/health", (_req, res) => {
    res.json({ ok: true, role: "worker" });
  });

  app.post("/internal/commands", async (req, res, next) => {
    try {
      const task = await startWorkerCommand({
        type: req.body?.type,
        payload: req.body?.payload && typeof req.body.payload === "object" ? req.body.payload : {},
        user: req.body?.user,
      });

      res.json({
        ok: true,
        task: normalizeWorkerTaskForResponse(task),
      });
    } catch (error) {
      next(error);
    }
  });

  app.get("/internal/commands/:taskId/status", async (req, res, next) => {
    try {
      const taskId = String(req.params?.taskId || "").trim();
      const userId = String(req.query?.userId || "").trim();
      if (!taskId || !userId) {
        throw new AppError("Worker task id and user id are required.", 400);
      }

      const task = await readWorkerTask(taskId);
      assertWorkerTaskAccess(task, userId);
      res.json({
        ok: true,
        task: normalizeWorkerTaskForResponse(task),
      });
    } catch (error) {
      next(error);
    }
  });

  app.post("/internal/canvas-v2/tasks/apply", async (req, res, next) => {
    try {
      await assertComfyWorkloadEnabledForWorker("image");
      const task = await startWorkerCommand({
        type: "canvas-v2-apply",
        user: req.body?.user,
        payload: {
          sessionId: req.body?.sessionId,
          prompt: req.body?.prompt,
          systemPrompt: req.body?.systemPrompt,
          stylePrompt: req.body?.stylePrompt,
          stylePresetId: req.body?.stylePresetId,
          negativePrompt: req.body?.negativePrompt,
          customTag: req.body?.customTag,
          model: req.body?.model,
          loras: req.body?.loras,
          lora: req.body?.lora,
        },
      });

      res.json({
        ok: true,
        task: {
          id: task.id,
          status: task.status,
          type: "apply",
          sessionId: task.sessionId,
        },
      });
    } catch (error) {
      next(error);
    }
  });

  app.post("/internal/canvas-v2/tasks/change-aspect", async (req, res, next) => {
    try {
      await assertComfyWorkloadEnabledForWorker("image");
      const task = await startWorkerCommand({
        type: "canvas-v2-change-aspect",
        user: req.body?.user,
        payload: {
          sessionId: req.body?.sessionId,
          targetAspectRatio: req.body?.targetAspectRatio,
          systemPrompt: req.body?.systemPrompt,
          stylePrompt: req.body?.stylePrompt,
          stylePresetId: req.body?.stylePresetId,
          negativePrompt: req.body?.negativePrompt,
          model: req.body?.model,
          loras: req.body?.loras,
          lora: req.body?.lora,
        },
      });

      res.json({
        ok: true,
        task: {
          id: task.id,
          status: task.status,
          type: "change-aspect",
          sessionId: task.sessionId,
        },
      });
    } catch (error) {
      next(error);
    }
  });

  app.get("/internal/canvas-v2/tasks/:taskId/status", async (req, res, next) => {
    try {
      const taskId = String(req.params?.taskId || "").trim();
      const userId = String(req.query?.userId || "").trim();
      if (!taskId || !userId) {
        throw new AppError("Canvas v2 task id and user id are required.", 400);
      }

      const task = await readWorkerTask(taskId);
      assertWorkerTaskAccess(task, userId, "Canvas v2 task not found.");
      const normalizedTask = normalizeWorkerTaskForResponse(task);

      res.json({
        ok: true,
        task: {
          id: normalizedTask.id,
          type: normalizedTask.type === "canvas-v2-change-aspect" ? "change-aspect" : "apply",
          status: normalizedTask.status,
          sessionId: normalizedTask.sessionId,
          workspaceId: normalizedTask.workspaceId || "",
          error: normalizedTask.error || "",
          createdAt: normalizedTask.createdAt,
          updatedAt: normalizedTask.updatedAt,
          startedAt: normalizedTask.startedAt || "",
          finishedAt: normalizedTask.finishedAt || "",
        },
      });
    } catch (error) {
      next(error);
    }
  });

  app.post("/internal/canvas/extend", async (req, res, next) => {
    try {
      await assertComfyWorkloadEnabledForWorker("image");
      const sessionId = String(req.body?.sessionId || "").trim();
      if (!sessionId) {
        throw new AppError("Canvas session is required.", 400);
      }

      await readCanvasSession(sessionId);

      const extendTop = Math.max(0, Math.floor(Number(req.body?.extendTop) || 0));
      const extendRight = Math.max(0, Math.floor(Number(req.body?.extendRight) || 0));
      const extendBottom = Math.max(0, Math.floor(Number(req.body?.extendBottom) || 0));
      const extendLeft = Math.max(0, Math.floor(Number(req.body?.extendLeft) || 0));

      if (!extendTop && !extendRight && !extendBottom && !extendLeft) {
        throw new AppError("Provide at least one canvas extension value.", 400);
      }

      const tempOutputPath = path.join(
        path.dirname(getCanvasAssetPath(sessionId, "source.png")),
        `extended-${Date.now()}-${Math.random().toString(36).slice(2, 10)}.png`
      );

      try {
        await extendCanvasImage({
          sourcePath: getCanvasAssetPath(sessionId, "source.png"),
          outputPath: tempOutputPath,
          extendTop,
          extendRight,
          extendBottom,
          extendLeft,
        });

        const session = await updateCanvasWorkspaceSource({
          sessionId,
          nextSourceImagePath: tempOutputPath,
          pushCurrentToHistory: true,
        });

        res.json({
          ok: true,
          session: {
            ...session,
            inlineSource: await buildInlineCanvasSourcePayload(sessionId),
          },
        });
      } finally {
        await require("fs/promises").rm(tempOutputPath, { force: true }).catch(() => null);
      }
    } catch (error) {
      next(error);
    }
  });

  app.post("/internal/fusion/generate", async (req, res, next) => {
    try {
      await assertComfyWorkloadEnabledForWorker("image");
      const user = normalizeUser(req.body?.user || {});
      if (!user.id) {
        throw new AppError("Fusion user context is required.", 400);
      }

      const baseImagePath = String(req.body?.baseImagePath || "").trim();
      const referenceImagePath = String(req.body?.referenceImagePath || "").trim();
      const prompt = String(req.body?.prompt || "").trim();
      if (!baseImagePath || !referenceImagePath || !prompt) {
        throw new AppError("Base image, reference image and prompt are required.", 400);
      }

      const promptSettings = await getResolvedPromptSettingsForUser(user.id);
      const session = await createImageFusionSession({
        user,
        baseImagePath,
        baseImageName: String(req.body?.baseImageName || "base-image").trim(),
        referenceImagePath,
        referenceImageName: String(req.body?.referenceImageName || "reference-image").trim(),
        prompt,
        systemPrompt: promptSettings.effective.systemPrompt,
        stylePrompt: "",
        negativePrompt: "",
        customTag: "",
        model: String(req.body?.model || "").trim(),
        targetAspectRatio: String(req.body?.targetAspectRatio || "").trim(),
        lora: null,
      });

      res.json({
        ok: true,
        session: {
          ...session,
          inlineResult: await buildInlineFusionResultPayload(session.id),
        },
      });
    } catch (error) {
      next(error);
    }
  });

  app.post("/internal/qwen-quality/run", async (req, res, next) => {
    try {
      await assertComfyWorkloadEnabledForWorker("image");
      const user = normalizeUser(req.body?.user || {});
      if (!user.id) {
        throw new AppError("Qwen Quality user context is required.", 400);
      }

      const sourceImagePath = String(req.body?.sourceImagePath || "").trim();
      if (!sourceImagePath) {
        throw new AppError("Qwen Quality source image is required.", 400);
      }

      const session = await createQwenQualitySession({
        user,
        sourceImagePath,
        sourceImageName: String(req.body?.sourceImageName || "quality-source").trim(),
        model: String(req.body?.model || "").trim(),
        toolPreset: String(req.body?.toolPreset || "full").trim(),
        fidelityPreset: String(req.body?.fidelityPreset || "strict").trim(),
        artifactPreset: String(req.body?.artifactPreset || "medium").trim(),
        sharpnessPreset: String(req.body?.sharpnessPreset || "standard").trim(),
        targetWidth: Number(req.body?.targetWidth) || 0,
        targetHeight: Number(req.body?.targetHeight) || 0,
        preserveAspectRatio: Boolean(req.body?.preserveAspectRatio),
      });

      res.json({
        ok: true,
        session: {
          ...session,
          inlineResult: await buildInlineQwenQualityResultPayload(session.id),
        },
      });
    } catch (error) {
      next(error);
    }
  });

  app.post("/internal/i2v/generate", async (req, res, next) => {
    try {
      await assertComfyWorkloadEnabledForWorker("video");
      const user = normalizeUser(req.body?.user || {});
      if (!user.id) {
        throw new AppError("I2V user context is required.", 400);
      }

      const sourceImagePath = String(req.body?.sourceImagePath || "").trim();
      const prompt = String(req.body?.prompt || "").trim();
      const targetAspectRatio = String(req.body?.targetAspectRatio || "").trim();
      if (!sourceImagePath || !prompt || !targetAspectRatio) {
        throw new AppError("Source image, prompt and target aspect ratio are required.", 400);
      }
      const selectedLora = String(req.body?.loraId || "").trim()
        ? await resolveSelectedLoraForUser(
            user,
            String(req.body?.loraId || "").trim(),
            req.body?.loraTriggerSelection || ""
          )
        : null;

      const session = await createImageToVideoSession({
        user,
        sourceImagePath,
        sourceImageName: String(req.body?.sourceImageName || "source-image").trim(),
        prompt,
        targetAspectRatio,
        durationSeconds: Number(req.body?.durationSeconds) || 3,
        audioMode: String(req.body?.audioMode || "none").trim(),
        lora: selectedLora,
      });

      res.json({
        ok: true,
        session,
      });
    } catch (error) {
      next(error);
    }
  });

  app.post("/internal/t2i/prompt-iterate", async (req, res, next) => {
    try {
      await assertComfyWorkloadEnabledForWorker("image");
      const userId = String(req.body?.user?.id || "").trim();
      if (!userId) {
        throw new AppError("T2I iterate user context is required.", 400);
      }
      const prompt = String(req.body?.prompt || "").trim();
      if (!prompt) {
        throw new AppError("Prompt is required.", 400);
      }

      const result = await iterateT2IPrompt({
        prompt,
        model: String(req.body?.model || "").trim(),
        iterationCount: Number(req.body?.iterationCount) || 1,
        iterationProfile: String(req.body?.iterationProfile || "").trim(),
        maxLength: Number(req.body?.maxLength) || 512,
      });

      res.json({
        ok: true,
        result,
      });
    } catch (error) {
      next(error);
    }
  });

  app.post("/internal/audio/generate", async (req, res, next) => {
    try {
      await assertComfyWorkloadEnabledForWorker("audio");
      const user = normalizeUser(req.body?.user || {});
      if (!user.id) {
        throw new AppError("Audio user context is required.", 400);
      }

      const tags = String(req.body?.tags || "").trim();
      const lyrics = String(req.body?.lyrics || "").trim();
      if (!tags || !lyrics) {
        throw new AppError("Music style tags and lyrics are required.", 400);
      }

      const session = await createAudioSession({
        user,
        tags,
        lyrics,
        durationSeconds: Number(req.body?.durationSeconds) || 120,
        speed: String(req.body?.speed || "normal").trim(),
        bpm: Number(req.body?.bpm) || 120,
        language: String(req.body?.language || "en").trim(),
        seed: req.body?.seed,
      });

      res.json({
        ok: true,
        session,
      });
    } catch (error) {
      next(error);
    }
  });

  app.post("/internal/jobs/queue-kick", async (_req, res, next) => {
    try {
      await triggerQueueRecovery();
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });

  app.post("/internal/jobs/actions", async (req, res, next) => {
    try {
      const result = await executeWorkerJobAction(req.body?.action, req.body?.payload || {});
      res.json({ ok: true, result });
    } catch (error) {
      next(error);
    }
  });

  app.post("/internal/jobs/:jobId/nuke-runtime", async (req, res, next) => {
    try {
      const jobId = String(req.params?.jobId || "").trim();
      if (!jobId) {
        throw new AppError("Job id is required.", 400);
      }
      await nukeJobRuntimeState(jobId, { abortRunning: true });
      res.json({ ok: true, jobId });
    } catch (error) {
      next(error);
    }
  });

  app.get("/internal/jobs/queue-state", async (_req, res, next) => {
    try {
      const state = await getQueueManagerState();
      res.json({ ok: true, state });
    } catch (error) {
      next(error);
    }
  });

  app.post("/internal/jobs/:jobId/queue-remove", async (req, res, next) => {
    try {
      const jobId = String(req.params?.jobId || "").trim();
      if (!jobId) {
        throw new AppError("Job id is required.", 400);
      }
      await hardRemoveQueueJob(jobId);
      res.json({ ok: true, jobId });
    } catch (error) {
      next(error);
    }
  });

  app.post("/internal/jobs/queue-reset", async (_req, res, next) => {
    try {
      await resetQueueManagerState();
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });

  app.use((error, _req, res, _next) => {
    const statusCode = error instanceof AppError ? error.statusCode : 500;
    res.status(statusCode).json({
      ok: false,
      error: error.message || "Unexpected worker error.",
    });
  });

  return app;
}

module.exports = {
  createWorkerApp,
};

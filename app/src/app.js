const express = require("express");
const path = require("path");
const appConfig = require("./config/app");
const paths = require("./config/paths");
const routes = require("./routes");
const { AppError } = require("./lib/errors");
const { getComfyIndicator, getComfyBackendInstances } = require("./services/comfy-status-service");
const { loadAuthContext } = require("./services/auth-service");
const { getRuntimeState } = require("./services/runtime-state-service");

function createApp() {
  const app = express();

  app.set("view engine", "ejs");
  app.set("views", paths.viewsDir);

  app.use(express.urlencoded({ extended: true, limit: "2mb" }));
  app.use(express.json({ limit: "2mb" }));
  app.use(express.static(paths.publicDir));

  app.use((req, res, next) => {
    const isMobileSite = req.path === "/m" || req.path.startsWith("/m/");
    const siteBase = isMobileSite ? "/m" : "";
    req.siteBase = siteBase;
    res.locals.isMobileSite = isMobileSite;
    res.locals.siteBase = siteBase;

    const originalRedirect = res.redirect.bind(res);
    res.redirect = function redirectWithSiteBase(statusOrUrl, maybeUrl) {
      let status = null;
      let target = null;
      if (typeof statusOrUrl === "number") {
        status = statusOrUrl;
        target = maybeUrl;
      } else {
        target = statusOrUrl;
      }

      let normalizedTarget = String(target || "");
      if (
        siteBase &&
        normalizedTarget.startsWith("/") &&
        !normalizedTarget.startsWith(`${siteBase}/`) &&
        normalizedTarget !== siteBase
      ) {
        normalizedTarget = `${siteBase}${normalizedTarget}`;
      }

      if (status !== null) {
        return originalRedirect(status, normalizedTarget);
      }
      return originalRedirect(normalizedTarget);
    };

    next();
  });

  app.use(async (req, res, next) => {
    try {
      const auth = await loadAuthContext(req);
      req.currentUser = auth.user || null;
      req.sessionToken = auth.token || "";
      res.locals.currentUser = req.currentUser;
      res.locals.reportsEnabled =
        Boolean(req.currentUser) &&
        Boolean(appConfig.reportButtonEnabled) &&
        Boolean(appConfig.reportApiToken);
      res.locals.reportSubmitPath = `${req.siteBase || ""}/reports/submit`;
      next();
    } catch (error) {
      next(error);
    }
  });

  app.use(async (req, res, next) => {
    const includeSensitive = req.currentUser?.role === "admin";
    const [indicator, instances] = await Promise.all([
      getComfyIndicator({ includeSensitive }).catch(() => ({
        valueText: "No host",
        tone: "danger",
        title: "ComfyUI status unavailable.",
      })),
      getComfyBackendInstances({ includeSensitive }).catch(() => []),
    ]);
    res.locals.comfyStatus = indicator;
    res.locals.comfyBackendInstances = Array.isArray(instances) ? instances : [];
    res.locals.backendMaintenanceActive = res.locals.comfyStatus?.valueText === "Offline/Maintenance";
    next();
  });

  app.use(async (req, res, next) => {
    try {
      const runtimeState = await getRuntimeState();
      const canvasReservation = runtimeState.canvasReservation || {
        active: false,
        ownerUserId: "",
        ownerUsername: "",
        reservedAt: "",
      };
      const adminOnlyMode = runtimeState.adminOnlyMode || {
        active: false,
        enabledByUserId: "",
        enabledByUsername: "",
        enabledAt: "",
      };
      const blockedByCanvasReservation =
        Boolean(canvasReservation.active) &&
        String(canvasReservation.ownerUserId || "").trim() !== String(req.currentUser?.id || "").trim();
      const blockedByAdminOnly =
        Boolean(adminOnlyMode.active) && req.currentUser?.role !== "admin";
      res.locals.canvasReservation = canvasReservation;
      res.locals.canvasReservationActive = Boolean(canvasReservation.active);
      res.locals.canvasReservationBlocked = blockedByCanvasReservation;
      res.locals.canvasReservationMessage = blockedByCanvasReservation
        ? `Canvas session reserved by ${canvasReservation.ownerUsername || "another user"}`
        : "";
      res.locals.adminOnlyMode = adminOnlyMode;
      res.locals.adminOnlyModeActive = Boolean(adminOnlyMode.active);
      res.locals.generationBlockedForCurrentUser = blockedByAdminOnly;
      res.locals.generationBlockMessage = blockedByAdminOnly
        ? `Admin-only mode active. Generative actions are reserved for ${adminOnlyMode.enabledByUsername || "the administrator"}.`
        : "";
      if (res.locals.adminOnlyModeActive) {
        res.locals.comfyStatus = {
          ...(res.locals.comfyStatus || {}),
          valueText: "Admin Only",
          tone: blockedByAdminOnly ? "warning" : "success",
          title: adminOnlyMode.enabledByUsername
            ? `Generative actions currently reserved for ${adminOnlyMode.enabledByUsername}.`
            : "Generative actions currently reserved for administrators.",
        };
      }
      if (res.locals.canvasReservationActive) {
        res.locals.comfyStatus = {
          ...(res.locals.comfyStatus || {}),
          valueText: "Admin Only",
          tone: blockedByCanvasReservation ? "warning" : "success",
          title: canvasReservation.ownerUsername
            ? `Canvas reservation active for ${canvasReservation.ownerUsername}.`
            : "Canvas reservation active.",
        };
      }
      next();
    } catch (error) {
      next(error);
    }
  });

  app.use("/m", routes);
  app.use(routes);

  app.use((error, req, res, next) => {
    const isAppError = error instanceof AppError;
    const statusCode = isAppError ? error.statusCode : 500;
    const isFetchRequest =
      String(req.get("X-Requested-With") || "").toLowerCase() === "fetch";
    const shouldExposeDetailsInHtml = process.env.NODE_ENV !== "production";
    const fetchErrorDetails = isAppError
      ? error.details || null
      : shouldExposeDetailsInHtml
        ? error.details || error.stack || null
        : null;
    const payload = {
      appName: appConfig.appName,
      pageTitle: "Error",
      errorMessage: error.message || "Unexpected server error.",
      errorDetails: shouldExposeDetailsInHtml ? error.details || error.stack || null : null,
    };

    console.error("[web:error]", {
      method: req.method,
      path: req.originalUrl || req.url,
      statusCode,
      isAppError,
      message: payload.errorMessage,
      details: isAppError ? error.details || null : null,
    });

    if (isFetchRequest) {
      res.status(statusCode).json({
        ok: false,
        error: payload.errorMessage,
        details: fetchErrorDetails,
      });
      return;
    }

    res.status(statusCode).send(`
      <!DOCTYPE html>
      <html lang="en">
        <head>
          <meta charset="UTF-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1.0" />
          <title>Error | ${payload.appName}</title>
          <link rel="stylesheet" href="/css/app.css" />
          ${res.locals.isMobileSite ? '<link rel="stylesheet" href="/css/mobile.css" />' : ""}
        </head>
        <body class="${res.locals.isMobileSite ? "mobile-site" : ""}" data-site-base="${res.locals.siteBase || ""}">
          <main class="page-shell">
            <section class="form-panel">
              <p class="eyebrow">Error</p>
              <h1>${payload.errorMessage}</h1>
              ${payload.errorDetails ? `<pre>${String(payload.errorDetails)}</pre>` : ""}
              <p><a class="button" href="${res.locals.siteBase || ""}/">Back to Dashboard</a></p>
            </section>
          </main>
          ${res.locals.isMobileSite ? '<script src="/js/mobile-site.js"></script>' : ""}
        </body>
      </html>
    `);
  });

  return app;
}

module.exports = {
  createApp,
};

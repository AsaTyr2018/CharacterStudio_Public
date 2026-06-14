(() => {
  const body = document.body;
  const userId = String(body?.dataset?.currentUserId || "").trim();
  if (!userId) {
    return;
  }

  const siteBase = String(body?.dataset?.siteBase || window.__SITE_BASE__ || "").trim();
  const supportsNotifications =
    typeof window !== "undefined" &&
    "Notification" in window &&
    "serviceWorker" in navigator &&
    typeof window.fetch === "function";
  const toggleButtons = Array.from(document.querySelectorAll("[data-notification-toggle='1']"));
  const toastRoot =
    document.getElementById("site-toast-root") ||
    (() => {
      const node = document.createElement("div");
      node.id = "site-toast-root";
      node.className = "site-toast-root";
      document.body.appendChild(node);
      return node;
    })();

  const sitePath = (value) => {
    const text = String(value || "");
    if (!siteBase || !text.startsWith("/") || text.startsWith(`${siteBase}/`) || text === siteBase) {
      return text;
    }
    return `${siteBase}${text}`;
  };

  if (!supportsNotifications) {
    toggleButtons.forEach((button) => {
      button.hidden = false;
      button.disabled = true;
      button.textContent = "Alerts Unsupported";
      button.classList.add("is-blocked");
      button.title = "This browser session does not support site notifications.";
    });
    return;
  }

  const stateStorageKey = `mdso-notify:job-states:v1:${userId}`;
  const sentStoragePrefix = `mdso-notify:sent:v1:${userId}:`;
  const pollIntervalMs = 5000;
  const sentRetentionMs = 6 * 60 * 60 * 1000;
  const stateRetentionMs = 7 * 24 * 60 * 60 * 1000;
  const maxNotificationLagMs = 20 * 60 * 1000;
  const staleToleranceMs = 1500;
  let serviceWorkerRegistration = null;
  let requestInFlight = false;
  let hydrated = false;

  const readJson = (key, fallback) => {
    try {
      const raw = window.localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  };

  const writeJson = (key, value) => {
    try {
      window.localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Ignore quota/storage errors.
    }
  };

  const loadKnownStates = () => readJson(stateStorageKey, {});
  const persistKnownStates = (value) => writeJson(stateStorageKey, value);

  const pruneSentMarkers = () => {
    const threshold = Date.now() - sentRetentionMs;
    try {
      for (let index = window.localStorage.length - 1; index >= 0; index -= 1) {
        const key = window.localStorage.key(index);
        if (!key || !key.startsWith(sentStoragePrefix)) {
          continue;
        }
        const createdAt = Number(window.localStorage.getItem(key) || 0);
        if (!Number.isFinite(createdAt) || createdAt < threshold) {
          window.localStorage.removeItem(key);
        }
      }
    } catch {
      // Ignore storage errors.
    }
  };

  const markSent = (jobId, status) => {
    try {
      window.localStorage.setItem(`${sentStoragePrefix}${jobId}:${status}`, String(Date.now()));
    } catch {
      // Ignore storage errors.
    }
  };

  const wasSentRecently = (jobId, status) => {
    try {
      const raw = window.localStorage.getItem(`${sentStoragePrefix}${jobId}:${status}`);
      const timestamp = Number(raw || 0);
      return Number.isFinite(timestamp) && Date.now() - timestamp < sentRetentionMs;
    } catch {
      return false;
    }
  };

  const showToast = ({ title, bodyText, tone = "success", url = "" }) => {
    const toast = document.createElement("button");
    toast.type = "button";
    toast.className = `site-toast toast-${tone}`;

    const titleNode = document.createElement("span");
    titleNode.className = "site-toast-title";
    titleNode.textContent = title;

    const bodyNode = document.createElement("span");
    bodyNode.className = "site-toast-body";
    bodyNode.textContent = bodyText;

    const metaNode = document.createElement("span");
    metaNode.className = "site-toast-meta";
    metaNode.textContent = "Character Studio";

    toast.append(titleNode, bodyNode, metaNode);
    if (url) {
      toast.addEventListener("click", () => {
        window.location.href = url;
      });
    }
    toastRoot.appendChild(toast);
    requestAnimationFrame(() => toast.classList.add("is-visible"));

    const removeToast = () => {
      toast.classList.remove("is-visible");
      window.setTimeout(() => toast.remove(), 180);
    };

    toast.addEventListener("click", removeToast, { once: true });
    window.setTimeout(removeToast, 5200);
  };

  const updateToggleButtons = () => {
    const permission = Notification.permission;
    toggleButtons.forEach((button) => {
      button.hidden = false;
      button.disabled = false;
      button.classList.remove("is-enabled", "is-blocked");
      if (permission === "granted") {
        button.textContent = "Alerts On";
        button.classList.add("is-enabled");
        button.title = "Browser notifications are enabled.";
      } else if (permission === "denied") {
        button.textContent = "Alerts Blocked";
        button.classList.add("is-blocked");
        button.title = "Notifications are blocked in the browser settings.";
      } else {
        button.textContent = "Enable Alerts";
        button.title = "Enable browser notifications for finished and failed jobs.";
      }
    });
  };

  const ensureServiceWorker = async () => {
    if (serviceWorkerRegistration) {
      return serviceWorkerRegistration;
    }
    serviceWorkerRegistration = await navigator.serviceWorker.register(sitePath("/sw.js"), {
      scope: sitePath("/") || "/",
    });
    return serviceWorkerRegistration;
  };

  const requestPermission = async () => {
    try {
      await ensureServiceWorker();
      const permission = await Notification.requestPermission();
      updateToggleButtons();
      if (permission === "granted") {
        showToast({
          title: "Alerts enabled",
          bodyText: "Finished and failed jobs can now notify you in the browser.",
          tone: "success",
        });
      } else if (permission === "denied") {
        showToast({
          title: "Alerts blocked",
          bodyText: "Notifications are blocked. Re-enable them in the browser site settings if needed.",
          tone: "warning",
        });
      }
    } catch {
      showToast({
        title: "Alerts unavailable",
        bodyText: "The browser notification setup failed in this session.",
        tone: "danger",
      });
    }
  };

  const sendSystemNotification = async ({ title, bodyText, url, tag }) => {
    if (Notification.permission !== "granted") {
      return;
    }
    try {
      const registration = await ensureServiceWorker();
      await registration.showNotification(title, {
        body: bodyText,
        tag,
        renotify: false,
        data: {
          url,
        },
      });
    } catch {
      // Ignore browser notification failures.
    }
  };

  const buildNotificationPayload = (job, nextStatus) => {
    const jobTitle = String(job.title || "Job");
    const typeLabel = String(job.type || "job").toUpperCase();
    const url = sitePath(`/jobs/${encodeURIComponent(job.id)}`);

    if (nextStatus === "completed") {
      return {
        title: `${typeLabel} finished`,
        bodyText: `${jobTitle} completed successfully.`,
        tone: "success",
        url,
      };
    }
    if (nextStatus === "failed") {
      return {
        title: `${typeLabel} failed`,
        bodyText: `${jobTitle} ended with an error.`,
        tone: "danger",
        url,
      };
    }
    if (nextStatus === "canceled") {
      return {
        title: `${typeLabel} canceled`,
        bodyText: `${jobTitle} was canceled.`,
        tone: "warning",
        url,
      };
    }
    if (nextStatus === "running") {
      return {
        title: `${typeLabel} started`,
        bodyText: `${jobTitle} is now running.`,
        tone: "warning",
        url,
      };
    }
    if (nextStatus === "retained" || nextStatus === "awaiting_cleanup_review") {
      return {
        title: `${typeLabel} review ready`,
        bodyText: `${jobTitle} needs a review decision.`,
        tone: "warning",
        url,
      };
    }
    return null;
  };

  const parseTimestampMs = (value) => {
    const raw = String(value || "").trim();
    if (!raw) {
      return 0;
    }
    const timestamp = Date.parse(raw);
    return Number.isFinite(timestamp) ? timestamp : 0;
  };

  const resolveEffectiveStatus = (job) => {
    const status = String(job?.status || "queued").trim().toLowerCase();
    if (status !== "awaiting_cleanup_review") {
      return status;
    }
    const cleanupDone =
      Boolean(job?.result?.cleanupReviewDone) ||
      Boolean(String(job?.result?.cleanup?.outputFile || "").trim());
    if (!cleanupDone) {
      return status;
    }
    if (String(job?.completedAt || "").trim()) {
      return "completed";
    }
    const progressMessage = String(job?.progress?.message || "").trim().toLowerCase();
    if (
      progressMessage.includes("continuing optimization") ||
      progressMessage.includes("running") ||
      progressMessage.includes("processing") ||
      progressMessage.includes("generating")
    ) {
      return "running";
    }
    return "queued";
  };

  const resolveStatusTimestampMs = (job, status) => {
    const candidates = [
      parseTimestampMs(job?.updatedAt),
      parseTimestampMs(job?.createdAt),
    ];
    if (status === "completed") {
      candidates.unshift(parseTimestampMs(job?.completedAt));
    }
    if (status === "awaiting_cleanup_review") {
      const firstCandidate = Array.isArray(job?.result?.cleanupReview?.candidates)
        ? job.result.cleanupReview.candidates[0]
        : null;
      candidates.unshift(parseTimestampMs(firstCandidate?.createdAt));
    }
    return candidates.find((value) => Number.isFinite(value) && value > 0) || Date.now();
  };

  const isFreshEnoughForNotification = (statusTimestampMs) =>
    Date.now() - Number(statusTimestampMs || 0) <= maxNotificationLagMs;

  const shouldNotifyTransition = (previousStatus, nextStatus) => {
    if (!previousStatus) {
      return new Set([
        "completed",
        "failed",
        "canceled",
        "retained",
        "awaiting_cleanup_review",
      ]).has(nextStatus);
    }
    if (previousStatus === nextStatus) {
      return false;
    }
    return new Set([
      "running",
      "completed",
      "failed",
      "canceled",
      "retained",
      "awaiting_cleanup_review",
    ]).has(nextStatus);
  };

  const pollJobs = async () => {
    if (requestInFlight) {
      return;
    }
    requestInFlight = true;
    try {
      const response = await fetch(sitePath("/jobs.json"), { cache: "no-store" });
      if (!response.ok) {
        return;
      }

      const jobs = await response.json();
      if (!Array.isArray(jobs)) {
        return;
      }

      const knownStates = loadKnownStates();
      const nextStates = { ...knownStates };
      const now = Date.now();

      jobs.forEach((job) => {
        if (!job?.id) {
          return;
        }
        const nextStatus = resolveEffectiveStatus(job);
        const statusTimestampMs = resolveStatusTimestampMs(job, nextStatus);
        const previousStatus = knownStates[job.id]?.status || "";
        const previousStatusTimestampMs = Number(knownStates[job.id]?.statusAtMs || 0);

        if (
          previousStatusTimestampMs > 0 &&
          statusTimestampMs + staleToleranceMs < previousStatusTimestampMs
        ) {
          return;
        }

        nextStates[job.id] = {
          status: nextStatus,
          statusAtMs: statusTimestampMs,
          updatedAt: now,
        };

        if (!hydrated || !shouldNotifyTransition(previousStatus, nextStatus)) {
          return;
        }
        if (!isFreshEnoughForNotification(statusTimestampMs)) {
          return;
        }
        if (wasSentRecently(job.id, nextStatus)) {
          return;
        }

        const payload = buildNotificationPayload(job, nextStatus);
        if (!payload) {
          return;
        }

        markSent(job.id, nextStatus);
        showToast(payload);
        void sendSystemNotification({
          ...payload,
          tag: `mdso-job-${job.id}-${nextStatus}`,
        });
      });

      Object.entries(nextStates).forEach(([jobId, value]) => {
        const updatedAt = Number(value?.updatedAt || 0);
        if (!Number.isFinite(updatedAt) || now - updatedAt > stateRetentionMs) {
          delete nextStates[jobId];
        }
      });

      persistKnownStates(nextStates);
      hydrated = true;
      pruneSentMarkers();
    } catch {
      // Ignore transient polling failures.
    } finally {
      requestInFlight = false;
    }
  };

  toggleButtons.forEach((button) => {
    button.addEventListener("click", () => {
      if (Notification.permission === "denied") {
        showToast({
          title: "Alerts blocked",
          bodyText: "Notifications are blocked in the browser. Re-enable them in the site settings to continue.",
          tone: "warning",
        });
        return;
      }
      void requestPermission();
    });
  });

  updateToggleButtons();
  void ensureServiceWorker().catch(() => {
    toggleButtons.forEach((button) => {
      button.hidden = false;
      button.disabled = true;
      button.textContent = "Alerts Limited";
      button.classList.add("is-blocked");
      button.title = "Service worker registration failed. In-page alerts may still work, but off-site browser alerts are unavailable.";
    });
  });
  void pollJobs();
  window.setInterval(pollJobs, pollIntervalMs);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      void pollJobs();
    }
  });
})();

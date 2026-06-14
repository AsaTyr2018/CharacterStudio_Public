const appConfig = require("../config/app");
const { AppError } = require("../lib/errors");

const REPORT_TYPE_CONFIG = {
  request: {
    columnId: () => appConfig.reportRequestBucketId,
    fallbackTitleForUser: (username) => `Feature request from ${username}`,
    label: "Request",
    categoryTagTitle: "REQUEST",
  },
  bug: {
    columnId: () => appConfig.reportBugBucketId,
    fallbackTitleForUser: (username) => `Bug report from ${username}`,
    label: "Bug",
    categoryTagTitle: "BUG",
  },
  issue: {
    columnId: () => appConfig.reportIssueBucketId,
    fallbackTitleForUser: (username) => `Issue report from ${username}`,
    label: "Issue",
    categoryTagTitle: "ISSUE",
  },
};

const REPORT_SOURCE_TAG = "WebSiteReporter";

function isReportButtonEnabled() {
  return Boolean(
    appConfig.reportButtonEnabled &&
      appConfig.reportApiBaseUrl &&
      appConfig.reportApiUsername &&
      appConfig.reportApiPassword &&
      appConfig.reportProjectId > 0 &&
      appConfig.reportRequestBucketId > 0 &&
      appConfig.reportBugBucketId > 0 &&
      appConfig.reportIssueBucketId > 0
  );
}

function normalizeReportText(value) {
  return String(value || "")
    .replace(/\r\n/g, "\n")
    .trim();
}

function normalizeReportTitle(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function buildTaskTitle({ reporterUsername, reportType, reportTitle = "" }) {
  const normalizedTitle = normalizeReportTitle(reportTitle);
  if (normalizedTitle) {
    return normalizedTitle;
  }

  return REPORT_TYPE_CONFIG[reportType]?.fallbackTitleForUser(reporterUsername) || `Report from ${reporterUsername}`;
}

function buildTaskDescription({ reporterUsername, reportType, reportTitle = "", message, sourcePath = "", pageTitle = "" }) {
  const typeLabel = REPORT_TYPE_CONFIG[reportType]?.label || reportType;
  const lines = [
    "## Report Intake",
    "",
    `- Reporter: \`${reporterUsername}\``,
    `- Category: \`${typeLabel}\``,
  ];

  if (reportTitle) {
    lines.push(`- Title: ${reportTitle}`);
  }

  if (pageTitle) {
    lines.push(`- Page: ${pageTitle}`);
  }

  if (sourcePath) {
    lines.push(`- Path: \`${sourcePath}\``);
  }

  lines.push("");
  lines.push("## Details");
  lines.push("");
  lines.push(message);

  return lines.join("\n");
}

async function apiRequest(method, params = []) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);

  try {
    const authHeader = Buffer.from(`${appConfig.reportApiUsername}:${appConfig.reportApiPassword}`, "utf8").toString("base64");
    const response = await fetch(appConfig.reportApiBaseUrl, {
      method: "POST",
      headers: {
        Authorization: `Basic ${authHeader}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method,
        id: 1,
        params,
      }),
      signal: controller.signal,
    });

    const rawBody = await response.text();
    let parsed = null;

    if (rawBody) {
      try {
        parsed = JSON.parse(rawBody);
      } catch (_error) {
        parsed = null;
      }
    }

    if (!response.ok) {
      const message = parsed?.error?.message || `Report submission failed with status ${response.status}.`;
      throw new AppError(message, response.status >= 400 && response.status < 600 ? response.status : 502);
    }

    if (!parsed || typeof parsed !== "object") {
      throw new AppError("The report board returned an invalid response.", 502);
    }

    if (parsed.error) {
      throw new AppError(parsed.error.message || "The report board rejected the request.", 502);
    }

    return parsed.result;
  } catch (error) {
    if (error?.name === "AbortError") {
      throw new AppError("The report submission timed out.", 504);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function createBoardReport({ reporterUsername, reportType, reportTitle = "", message, sourcePath = "", pageTitle = "" }) {
  if (!isReportButtonEnabled()) {
    throw new AppError("The report button integration is not configured.", 503);
  }

  const typeConfig = REPORT_TYPE_CONFIG[reportType];
  if (!typeConfig) {
    throw new AppError("Unsupported report type.", 400);
  }

  const normalizedReporterUsername = String(reporterUsername || "").trim() || "unknown-user";
  const normalizedReportTitle = normalizeReportTitle(reportTitle);
  const normalizedMessage = normalizeReportText(message);

  if (!normalizedMessage) {
    throw new AppError("The report message is required.", 400);
  }

  const payload = {
    title: buildTaskTitle({
      reporterUsername: normalizedReporterUsername,
      reportType,
      reportTitle: normalizedReportTitle,
    }),
    description: buildTaskDescription({
      reporterUsername: normalizedReporterUsername,
      reportType,
      reportTitle: normalizedReportTitle,
      message: normalizedMessage,
      sourcePath: String(sourcePath || "").trim(),
      pageTitle: String(pageTitle || "").trim(),
    }),
    columnId: typeConfig.columnId(),
  };

  const taskId = await apiRequest("createTask", [
    payload.title,
    appConfig.reportProjectId,
    "",
    payload.columnId,
    0,
    0,
    "",
    payload.description,
  ]);

  if (!taskId || taskId <= 0) {
    throw new AppError("The report board did not return a task id.", 502);
  }

  await apiRequest("setTaskTags", [
    appConfig.reportProjectId,
    taskId,
    [REPORT_SOURCE_TAG, typeConfig.categoryTagTitle],
  ]);

  const task = await apiRequest("getTask", [taskId]);

  return {
    id: taskId,
    identifier: `#${taskId}`,
    title: task?.title || payload.title,
    bucketId: payload.columnId,
    labels: [REPORT_SOURCE_TAG, typeConfig.categoryTagTitle],
  };
}

module.exports = {
  isReportButtonEnabled,
  createBoardReport,
};

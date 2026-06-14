const path = require("path");

const projectRoot = path.resolve(__dirname, "..", "..");
const dataDir = path.join(projectRoot, "data");

module.exports = {
  projectRoot,
  dataDir,
  promptListsDir: path.join(dataDir, "prompt-lists"),
  lorasDir: path.join(dataDir, "loras"),
  loraMetaDir: path.join(dataDir, "loras", "meta"),
  canvasSessionsDir: path.join(dataDir, "canvas-sessions"),
  canvasV2SessionsDir: path.join(dataDir, "canvas-v2-sessions"),
  fusionSessionsDir: path.join(dataDir, "fusion-sessions"),
  qwenQualitySessionsDir: path.join(dataDir, "qwen-quality-sessions"),
  i2vSessionsDir: path.join(dataDir, "i2v-sessions"),
  i2vScenaryDraftsDir: path.join(dataDir, "i2v-scenary-drafts"),
  i23dSessionsDir: path.join(dataDir, "i23d-sessions"),
  audioSessionsDir: path.join(dataDir, "audio-sessions"),
  uploadCenterDir: path.join(dataDir, "upload-center"),
  jobsDir: path.join(dataDir, "jobs"),
  archiveEntriesDir: path.join(dataDir, "archive", "entries"),
  archivePreviewsDir: path.join(dataDir, "archive", "previews"),
  uploadsDir: path.join(dataDir, "uploads"),
  outputsDir: path.join(dataDir, "outputs"),
  tempDir: path.join(dataDir, "temp"),
  docsScriptsDir: path.join(projectRoot, "doc", "scripts"),
  altDocsScriptsDir: path.join(projectRoot, "docs", "scripts"),
  publicDir: path.join(projectRoot, "public"),
  viewsDir: path.join(projectRoot, "src", "views"),
};

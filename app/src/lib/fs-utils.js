const fs = require("fs/promises");
const path = require("path");

async function ensureDir(dirPath) {
  await fs.mkdir(dirPath, { recursive: true });
}

async function readJson(filePath, fallbackValue = null) {
  const maxParseRetries = 3;
  for (let attempt = 0; attempt <= maxParseRetries; attempt += 1) {
    try {
      const content = await fs.readFile(filePath, "utf8");
      return JSON.parse(content);
    } catch (error) {
      if (error.code === "ENOENT") {
        return fallbackValue;
      }
      if (error instanceof SyntaxError && attempt < maxParseRetries) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        continue;
      }
      throw error;
    }
  }
  return fallbackValue;
}

async function writeJson(filePath, value) {
  await ensureDir(path.dirname(filePath));
  const payload = JSON.stringify(value, null, 2);
  const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random()
    .toString(16)
    .slice(2)}`;
  await fs.writeFile(tempPath, payload, "utf8");
  await fs.rename(tempPath, filePath);
}

function slugify(value, maxLength = 64) {
  const slug = String(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug.slice(0, maxLength) || "item";
}

function splitPrompts(rawText) {
  return String(rawText || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
}

function formatDate(dateValue) {
  return new Date(dateValue).toLocaleString("de-DE", {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

module.exports = {
  ensureDir,
  readJson,
  writeJson,
  slugify,
  splitPrompts,
  formatDate,
};

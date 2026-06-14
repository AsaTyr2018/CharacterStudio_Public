const fs = require("fs/promises");
const path = require("path");
const os = require("os");
const { execFile } = require("child_process");
const { randomUUID } = require("crypto");
const puppeteer = require("puppeteer-core");
const sharp = require("sharp");
const { ensureDir } = require("../lib/fs-utils");

const MODEL_VIEWER_ASSET_PATH = "/app/public/js/vendor/model-viewer.min.js";
const GRADIENT_ENV_MAP_PATH = "/app/public/media/env_maps/gradient.jpg";

async function resolveChromiumExecutablePath() {
  const candidates = [
    process.env.PUPPETEER_EXECUTABLE_PATH,
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ]
    .map((value) => String(value || "").trim())
    .filter(Boolean);

  for (const candidate of candidates) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      continue;
    }
  }

  throw new Error("Chromium executable not found for GLB thumbnail rendering.");
}

function execFileAsync(command, args) {
  return new Promise((resolve, reject) => {
    execFile(command, args, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

async function generateImageThumbnail(sourcePath, outputPath, options = {}) {
  const width = Number(options.width) || 640;
  const height = Number(options.height) || 640;
  await ensureDir(path.dirname(outputPath));
  await sharp(sourcePath)
    .rotate()
    .resize(width, height, {
      fit: "cover",
      position: "attention",
      withoutEnlargement: false,
    })
    .jpeg({ quality: 82, mozjpeg: true })
    .toFile(outputPath);
  return outputPath;
}

async function generateVideoThumbnail(videoPath, outputPath, options = {}) {
  const width = Number(options.width) || 640;
  const quality = Number(options.quality) || 2;
  await ensureDir(path.dirname(outputPath));
  await execFileAsync("ffmpeg", [
    "-y",
    "-i",
    videoPath,
    "-frames:v",
    "1",
    "-vf",
    `scale=${width}:-1:force_original_aspect_ratio=decrease`,
    "-q:v",
    String(quality),
    outputPath,
  ]);
  return outputPath;
}

async function generateI23DFallbackThumbnail(sourceImagePath, outputPath, options = {}) {
  const width = Number(options.width) || 640;
  const height = Number(options.height) || 640;
  const label = String(options.label || "3D").trim() || "3D";
  const overlaySvg = Buffer.from(`
    <svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
      <rect x="0" y="${height - 92}" width="${width}" height="92" fill="rgba(0,0,0,0.52)" />
      <rect x="24" y="${height - 68}" width="84" height="44" rx="12" fill="rgba(255,255,255,0.9)" />
      <text x="66" y="${height - 38}" text-anchor="middle" font-family="Arial, sans-serif" font-size="24" font-weight="700" fill="#111">${label}</text>
    </svg>
  `);

  await ensureDir(path.dirname(outputPath));
  await sharp(sourceImagePath)
    .rotate()
    .resize(width, height, {
      fit: "cover",
      position: "attention",
      withoutEnlargement: false,
    })
    .composite([{ input: overlaySvg, top: 0, left: 0 }])
    .jpeg({ quality: 84, mozjpeg: true })
    .toFile(outputPath);
  return outputPath;
}

async function generateModelThumbnail(modelPath, outputPath, options = {}) {
  const width = Number(options.width) || 720;
  const height = Number(options.height) || 720;
  const cameraOrbit = String(options.cameraOrbit || "-32deg 72deg 115%").trim();
  const fieldOfView = String(options.fieldOfView || "28deg").trim();
  const cameraTarget = String(options.cameraTarget || "0m 0.18m 0m").trim();
  const tempRoot = path.join(os.tmpdir(), `mdso-glb-thumb-${randomUUID()}`);
  const htmlPath = path.join(tempRoot, "index.html");
  const localModelViewerPath = path.join(tempRoot, "model-viewer.min.js");
  const localModelPath = path.join(tempRoot, "model.glb");
  const localEnvMapPath = path.join(tempRoot, "gradient.jpg");

  await ensureDir(tempRoot);
  await ensureDir(path.dirname(outputPath));
  await fs.copyFile(MODEL_VIEWER_ASSET_PATH, localModelViewerPath);
  await fs.copyFile(GRADIENT_ENV_MAP_PATH, localEnvMapPath);
  await fs.symlink(modelPath, localModelPath);

  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <style>
      html, body {
        margin: 0;
        width: ${width}px;
        height: ${height}px;
        overflow: hidden;
        background: linear-gradient(180deg, #0d1117 0%, #141a22 100%);
      }
      body {
        display: grid;
        place-items: center;
      }
      .frame {
        width: ${width}px;
        height: ${height}px;
        display: grid;
        place-items: center;
      }
      model-viewer {
        width: ${width}px;
        height: ${height}px;
        --poster-color: transparent;
        background: transparent;
      }
    </style>
    <script src="./model-viewer.min.js"></script>
  </head>
  <body>
    <div class="frame">
      <model-viewer
        id="viewer"
        src="./model.glb"
        camera-controls
        auto-rotate
        rotation-per-second="12deg"
        camera-orbit="${cameraOrbit}"
        field-of-view="${fieldOfView}"
        camera-target="${cameraTarget}"
        environment-image="./gradient.jpg"
        shadow-intensity="0.9"
        exposure="1.05"
        interaction-prompt="none"
        disable-tap
      ></model-viewer>
    </div>
    <script>
      const markReady = () => {
        document.body.dataset.ready = "1";
      };
      const viewer = document.getElementById("viewer");
      if (viewer) {
        viewer.addEventListener("load", () => setTimeout(markReady, 450), { once: true });
        viewer.addEventListener("error", () => {
          document.body.dataset.ready = "error";
        }, { once: true });
      }
      setTimeout(() => {
        if (!document.body.dataset.ready) {
          document.body.dataset.ready = "timeout";
        }
      }, 10000);
    </script>
  </body>
</html>`;
  await fs.writeFile(htmlPath, html, "utf8");

  const executablePath = await resolveChromiumExecutablePath();
  const browser = await puppeteer.launch({
    executablePath,
    headless: true,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--allow-file-access-from-files",
      "--enable-webgl",
      "--ignore-gpu-blocklist",
    ],
  });

  try {
    const page = await browser.newPage();
    await page.setViewport({ width, height, deviceScaleFactor: 1 });
    await page.goto(`file://${htmlPath}`, { waitUntil: "load", timeout: 15000 });
    await page.waitForFunction(
      () => document.body.dataset.ready === "1" || document.body.dataset.ready === "error" || document.body.dataset.ready === "timeout",
      { timeout: 15000 }
    );
    const readyState = await page.evaluate(() => document.body.dataset.ready || "");
    if (readyState !== "1") {
      throw new Error(`GLB viewer did not become ready (state: ${readyState || "unknown"}).`);
    }

    const viewerHandle = await page.$("#viewer");
    if (!viewerHandle) {
      throw new Error("GLB viewer element not found.");
    }
    await viewerHandle.screenshot({
      path: outputPath,
      type: "jpeg",
      quality: 88,
      omitBackground: false,
    });
  } finally {
    await browser.close().catch(() => {});
    await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }

  return outputPath;
}

async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  generateImageThumbnail,
  generateVideoThumbnail,
  generateModelThumbnail,
  generateI23DFallbackThumbnail,
  fileExists,
};

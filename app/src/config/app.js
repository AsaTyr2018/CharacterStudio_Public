const fs = require("fs");
const path = require("path");
const paths = require("./paths");
const SINGLE_MODEL_CHECKPOINT = "Qwen-Rapid-AIO-NSFW-v23.safetensors";
const SINGLE_MODEL_CATEGORY = "qwen";

function parseBooleanEnv(value) {
  const normalized = String(value || "")
    .trim()
    .toLowerCase();
  return ["1", "true", "yes", "on"].includes(normalized);
}

function parseNonNegativeIntegerEnv(value, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return fallback;
  }
  return Math.floor(parsed);
}

function readComfyHostFallback() {
  return String(process.env.COMFYUI_HOST || "").trim();
}

function readComfyApiKeyFallback() {
  return String(process.env.COMFYUI_API_KEY || "").trim();
}

const qwenRapidAioProfiles = [
  {
    id: "anime-v19",
    label: "Anime / Flat 2D (v19)",
    checkpoint: "Qwen-Rapid-AIO-SFW-v19.safetensors",
    nsfwCheckpoint: "Qwen-Rapid-AIO-NSFW-v19.safetensors",
    steps: 8,
    cfg: 1,
    samplerName: "sa_solver",
    schedulerName: "beta",
    denoise: 1,
    width: 1024,
    height: 1024,
    cleanupSamplerName: "sa_solver",
    cleanupSchedulerName: "beta",
    cleanupDenoise: 1,
    cleanupWidth: 768,
    cleanupHeight: 768,
  },
  {
    id: "real-v23",
    label: "Realism / Photoreal (v23)",
    checkpoint: "Qwen-Rapid-AIO-SFW-v23.safetensors",
    nsfwCheckpoint: "Qwen-Rapid-AIO-NSFW-v23.safetensors",
    steps: 8,
    cfg: 1,
    samplerName: "sa_solver",
    schedulerName: "beta",
    denoise: 1,
    width: 1024,
    height: 1024,
    cleanupSamplerName: "sa_solver",
    cleanupSchedulerName: "beta",
    cleanupDenoise: 1,
    cleanupWidth: 768,
    cleanupHeight: 768,
  },
];

const CHARACTER_BASE_NEGATIVE_PROMPT = [
  "deformed anatomy",
  "bad anatomy",
  "bad proportions",
  "mutated body",
  "disfigured",
  "malformed limbs",
  "extra limbs",
  "missing limbs",
  "extra arms",
  "extra legs",
  "extra hands",
  "missing hands",
  "fused fingers",
  "extra fingers",
  "missing fingers",
  "broken hands",
  "twisted arms",
  "twisted legs",
  "disconnected limbs",
  "double torso",
  "duplicated body parts",
  "distorted face",
  "asymmetrical eyes",
  "cross-eyed",
  "misaligned facial features",
  "mangled pose",
  "awkward pose",
  "blurry",
  "low detail",
].join(", ");

function buildStylePreset(id, label, prompt, negativePrompt = "") {
  return {
    id,
    label,
    prompt,
    negativePrompt: [CHARACTER_BASE_NEGATIVE_PROMPT, String(negativePrompt || "").trim()]
      .filter(Boolean)
      .join(", "),
  };
}

const stylePresets = [
  { id: "", label: "No Style Preset", prompt: "", negativePrompt: CHARACTER_BASE_NEGATIVE_PROMPT },
  buildStylePreset(
    "original-style",
    "Original style",
    "preserve the exact original style and appearance of the input image, keep the same visual language, rendering approach, color palette, lighting mood, materials, texture behavior, and composition feel, no restyling",
    "style transfer, different art style, look change, artistic reinterpretation, medium shift, render-style change, color-grade overhaul"
  ),
  buildStylePreset("anime-flat-2d", "Anime / Flat 2D", "flat 2D anime illustration, clean lineart, cel shading", "photorealistic skin, realistic pores, 3D render, CGI, heavy painterly texture"),
  buildStylePreset("anime-painterly", "Anime / Painterly", "painterly anime illustration, soft brushwork, stylized shading", "photorealistic skin, hard 3D shading, CGI, plastic materials, realistic pores"),
  buildStylePreset("manga-ink", "Manga / Inked", "manga illustration, crisp black ink lines, screentone aesthetic", "full color rendering, photorealistic skin, 3D render, painterly oil texture"),
  buildStylePreset("semi-real", "Semi-Real", "semi-realistic illustration, detailed shading, grounded proportions", "flat cel shading, crude lineart, exaggerated cartoon features, plastic skin"),
  buildStylePreset("photoreal", "Photoreal", "professional digital photography, photorealistic, natural skin texture, realistic lighting", "anime lineart, cel shading, cartoon look, CGI look, plastic skin"),
  buildStylePreset("studio-photo", "Studio Photo", "studio photography, softbox lighting, sharp focus, clean commercial look", "anime lineart, painterly strokes, CGI render, cartoon shading, plastic skin"),
  buildStylePreset("cinematic-photo", "Cinematic Photo", "cinematic photography, dramatic lighting, filmic contrast, detailed realism", "anime lineart, cel shading, cartoon look, low contrast flat lighting, plastic skin"),
  buildStylePreset("fashion-editorial", "Fashion Editorial", "fashion editorial photography, premium styling, magazine-grade composition", "anime lineart, cartoon shading, CGI toy look, plastic skin, messy styling"),
  buildStylePreset("beauty-glamour", "Beauty / Glamour", "beauty photography, polished skin, elegant makeup, soft glamour lighting", "anime lineart, heavy cartoon shading, CGI materials, waxy skin, distorted facial features"),
  buildStylePreset("fantasy-art", "Fantasy Art", "fantasy artwork, rich atmosphere, dramatic composition, detailed illustration", "photographic realism, modern casual snapshot, flat lighting, crude anatomy"),
  buildStylePreset("dark-fantasy", "Dark Fantasy", "dark fantasy artwork, moody atmosphere, dramatic shadows, ornate detail", "bright cheerful cartoon look, flat comic colors, clean studio photo look"),
  buildStylePreset("scifi-concept", "Sci-Fi Concept", "science fiction concept art, futuristic design language, cinematic detail", "historical fantasy look, flat anime lineart, low-detail cartoon rendering"),
  buildStylePreset("cyberpunk", "Cyberpunk", "cyberpunk character art, neon city glow, futuristic fashion, holographic accents, high-contrast night lighting, reflective surfaces", "medieval fantasy props, pastoral daylight scene, rustic materials, soft watercolor wash, low-tech clothing"),
  buildStylePreset("clockworks", "Clockworks", "clockwork fantasy, intricate gears, brass machinery, victorian-inspired design, mechanical ornamentation, warm metallic lighting", "sleek neon sci-fi, plastic futurism, modern streetwear, minimal surfaces, organic low-detail fantasy robes"),
  buildStylePreset("3d-render", "3D Render", "high quality 3D render, CGI, detailed materials, studio lighting", "2D lineart, painterly brushstrokes, comic ink, photobash artifacts"),
  buildStylePreset("stylized-3d", "Stylized 3D", "stylized 3D render, clean shapes, polished materials, animated-film look", "photographic grain, 2D lineart, painterly texture, gritty realism"),
  buildStylePreset("animated-3d-render", "Animated 3D Render", "animated 3D render, stylized character design, smooth forms, polished materials, expressive facial features, soft global illumination", "photorealistic pores, gritty realism, 2D lineart, painterly brush texture, harsh uncanny facial detail, rough plastic artifacts"),
  buildStylePreset("toy-render", "Toy / Figure Render", "toy figure render, collectible statue look, detailed sculpted surfaces", "soft organic skin texture, 2D lineart, painterly canvas texture, loose anatomy"),
  buildStylePreset("pixel-art", "Pixel Art", "pixel art, crisp sprite shading, limited palette aesthetic", "photorealism, smooth gradients, 3D render, painterly blur, anti-aliased realism"),
  buildStylePreset("watercolor", "Watercolor", "watercolor painting, soft pigment bloom, textured paper feel", "photorealistic skin, hard CGI edges, cel shading, glossy 3D materials"),
  buildStylePreset("oil-painting", "Oil Painting", "oil painting, visible brush texture, rich painterly depth", "flat vector look, anime lineart, CGI plastic surfaces, photo snapshot"),
  buildStylePreset("comic-western", "Western Comic", "western comic book art, bold inks, punchy colors, dynamic composition", "photoreal skin texture, watercolor bloom, CGI shading, soft blurry lineart"),
  buildStylePreset("noir", "Noir", "noir style, high contrast lighting, moody shadows, dramatic atmosphere", "bright colorful anime look, glossy CGI materials, flat sitcom lighting"),
  buildStylePreset("nsfw-spicy", "NSFW / Spicy", "sensual glamour styling, provocative pose direction, intimate mood, soft skin lighting, sultry editorial atmosphere", "bulky armor, goofy comedy tone, clinical flat lighting, heavy sci-fi machinery blocking the body"),
];

const generatorModelProfiles = [
  {
    id: "qwen-rapid-aio-nsfw-v23",
    label: "Qwen Rapid AIO NSFW v23",
    checkpoint: SINGLE_MODEL_CHECKPOINT,
    category: SINGLE_MODEL_CATEGORY,
    steps: 8,
    cfg: 1,
    samplerName: "sa_solver",
    schedulerName: "beta",
  },
  {
    id: "pony-diffusion-v6-xl",
    label: "Pony Diffusion V6 XL",
    checkpoint: "ponyDiffusionV6XL.safetensors",
    category: "ponyxl",
    vae: "ponyDiffusionV6XL_vae.safetensors",
    steps: 60,
    cfg: 7,
    samplerName: "dpmpp_2m_sde_gpu",
    schedulerName: "karras",
  },
  {
    id: "blendermix-v20",
    label: "Blendermix v20",
    checkpoint: "blendermix_v20.safetensors",
    category: "ponyxl",
    vae: "ponyDiffusionV6XL_vae.safetensors",
    steps: 60,
    cfg: 7,
    samplerName: "dpmpp_2m_sde_gpu",
    schedulerName: "karras",
  },
];

const i2vModelProfiles = [
  {
    id: "ltx-gguf-dev",
    label: "LTX 2.3 GGUF Dev",
    category: "ltx",
    kind: "gguf_dev",
    default: true,
    supportedGenerationProfiles: ["standard", "high_fps", "fast_gen_8", "fast_gen_16"],
    conditioningStrength: 0.7,
    directedConditioningStrength: 0.66,
    ggufUnet: "ltx-2.3-22b-dev-Q4_K_M.gguf",
    ggufTextEncoder: "gemma-3-12b-it-qat-UD-Q4_K_XL.gguf",
    textProjection: "ltx-2.3-22b-dev_embeddings_connectors.safetensors",
    videoVae: "ltx-2.3-22b-dev_video_vae.safetensors",
    audioVae: "ltx-2.3-22b-dev_audio_vae.safetensors",
    distilledLora: "ltx-2.3-22b-distilled-lora-384-1.1.safetensors",
    distilledLoraStrength: 0.5,
    availability: [
      { node: "UnetLoaderGGUF", input: "unet_name", value: "ltx-2.3-22b-dev-Q4_K_M.gguf" },
      { node: "DualCLIPLoaderGGUF", input: "clip_name1", value: "gemma-3-12b-it-qat-UD-Q4_K_XL.gguf" },
      { node: "DualCLIPLoaderGGUF", input: "clip_name2", value: "ltx-2.3-22b-dev_embeddings_connectors.safetensors" },
      { node: "VAELoaderKJ", input: "vae_name", value: "ltx-2.3-22b-dev_video_vae.safetensors" },
      { node: "VAELoaderKJ", input: "vae_name", value: "ltx-2.3-22b-dev_audio_vae.safetensors" },
    ],
  },
  {
    id: "ltx-custom-fp8",
    label: "LTX 2.3 Custom FP8",
    category: "ltx",
    kind: "checkpoint_fp8",
    supportedGenerationProfiles: ["standard", "high_fps", "fast_gen_8", "fast_gen_16"],
    conditioningStrength: 0.65,
    directedConditioningStrength: 0.62,
    workflowVariant: "ltx_fp8_enhanced_i2v",
    fp8ModelSource: "diffusion_model_kj",
    checkpoint: "10Eros_v1-fp8mixed_learned.safetensors",
    unet: "ltx-2.3-22b-distilled_transformer_only_fp8_input_scaled_v3.safetensors",
    textEncoder: "gemma_3_12B_it_fp8_e4m3fn.safetensors",
    textProjection: "ltx-2.3_text_projection_bf16.safetensors",
    videoVae: "LTX23_video_vae_bf16.safetensors",
    audioVae: "LTX23_audio_vae_bf16.safetensors",
    previewVae: "taeltx2_3.safetensors",
    previewRate: 8,
    chunkFeedForwardCount: 2,
    chunkFeedForwardThreshold: 4096,
    latentUpscaleModel: "ltx-2.3-spatial-upscaler-x2-1.0.safetensors",
    fp8FirstPassSigmas: "1.0, 0.99375, 0.9875, 0.98125, 0.975, 0.909375, 0.725, 0.421875, 0.0",
    fp8FinalPassSigmas: "0.85, 0.7250, 0.4219, 0.0",
    fp8FirstPassDistilledLora: "ltx-2.3-22b-distilled-lora-dynamic_fro09_avg_rank_105_bf16.safetensors",
    fp8FirstPassDistilledLoraStrength: 1.0,
    fp8SecondPassDistilledLora: "ltx-2.3-22b-distilled-lora-384-1.1.safetensors",
    fp8SecondPassDistilledLoraStrength: 0.5,
    distilledLora: "ltx-2.3-22b-distilled-lora-dynamic_fro09_avg_rank_105_bf16.safetensors",
    distilledLoraStrength: 1.0,
    enableRifeInterpolation: true,
    rifeModel: "flownet.pkl",
    highFpsInterpolationTargetFps: 60,
    upscaleModel: "nmkdSiaxCX_200k.safetensors",
    availability: [
      { node: "DiffusionModelLoaderKJ", input: "model_name", value: "10Eros_v1-fp8mixed_learned.safetensors" },
      { node: "UNETLoader", input: "unet_name", value: "ltx-2.3-22b-distilled_transformer_only_fp8_input_scaled_v3.safetensors" },
      { node: "DualCLIPLoader", input: "clip_name1", value: "gemma_3_12B_it_fp8_e4m3fn.safetensors" },
      { node: "DualCLIPLoader", input: "clip_name2", value: "ltx-2.3_text_projection_bf16.safetensors" },
      { node: "VAELoader", input: "vae_name", value: "LTX23_video_vae_bf16.safetensors" },
      { node: "LTXVAudioVAELoader", input: "ckpt_name", value: "10Eros_v1-fp8mixed_learned.safetensors" },
      { node: "VAELoader", input: "vae_name", value: "taeltx2_3.safetensors" },
      { node: "LatentUpscaleModelLoader", input: "model_name", value: "ltx-2.3-spatial-upscaler-x2-1.0.safetensors" },
    ],
  },
];

const i23dModelProfiles = [
  {
    id: "hunyuan3d-v2",
    label: "Hunyuan3D-2",
    category: "hunyuan3d",
    kind: "single_view_shape",
    default: true,
    checkpoint: "hunyuan3d-dit-v2_fp16.safetensors",
    latentResolution: 3072,
    modelSamplingShift: 1.0,
    steps: 20,
    cfg: 8,
    samplerName: "euler",
    schedulerName: "normal",
    vaeNumChunks: 8000,
    octreeResolution: 256,
    meshAlgorithm: "surface net",
    meshThreshold: 0.6,
    availability: [
      { node: "ImageOnlyCheckpointLoader", input: "ckpt_name", value: "hunyuan3d-dit-v2_fp16.safetensors" },
      { node: "Hunyuan3Dv2Conditioning", input: "clip_vision_output" },
      { node: "VAEDecodeHunyuan3D", input: "vae" },
      { node: "SaveGLB", input: "mesh" },
    ],
  },
];

function parseAlignmentEnv(value, fallback) {
  const parsed = parseNonNegativeIntegerEnv(value, fallback);
  return parsed > 0 ? parsed : fallback;
}

function readOptionalEnv(name) {
  return String(process.env[name] || "").trim();
}

function parseBooleanEnvWithFallback(value, fallback = false) {
  const normalized = String(value || "").trim();
  if (!normalized) {
    return fallback;
  }
  return parseBooleanEnv(normalized);
}

function parseProcessRole(value) {
  const normalized = String(value || "")
    .trim()
    .toLowerCase();
  if (normalized === "web" || normalized === "worker" || normalized === "all") {
    return normalized;
  }
  return "all";
}

module.exports = {
  appName: "Character Studio",
  shortName: "CS",
  providerName: "Image Backend",
  port: Number(process.env.PORT || 3000),
  strictPort: parseBooleanEnv(process.env.PORT_STRICT),
  databaseUrl: String(process.env.MDSO_DATABASE_URL || "").trim(),
  redisUrl: String(process.env.MDSO_REDIS_URL || "").trim(),
  sessionCookieName: String(process.env.MDSO_SESSION_COOKIE_NAME || "character_studio_session").trim(),
  sessionTtlDays: parseNonNegativeIntegerEnv(process.env.MDSO_SESSION_TTL_DAYS, 7),
  bootstrapAdminUsername: String(
    process.env.MDSO_BOOTSTRAP_ADMIN_USERNAME || "admin"
  ).trim(),
  bootstrapAdminEmail: String(
    process.env.MDSO_BOOTSTRAP_ADMIN_EMAIL || "admin@example.local"
  ).trim(),
  bootstrapAdminPassword: String(process.env.MDSO_BOOTSTRAP_ADMIN_PASSWORD || "").trim(),
  processRole: parseProcessRole(process.env.MDSO_PROCESS_ROLE),
  orphanArchiveCleanupIntervalMs: parseNonNegativeIntegerEnv(
    process.env.ORPHAN_ARCHIVE_CLEANUP_INTERVAL_MS,
    24 * 60 * 60 * 1000
  ),
  s3PlaceholderCleanupIntervalMs: parseNonNegativeIntegerEnv(
    process.env.MDSO_S3_PLACEHOLDER_CLEANUP_INTERVAL_MS,
    24 * 60 * 60 * 1000
  ),
  reviewRetentionMinutes: parseNonNegativeIntegerEnv(
    process.env.MDSO_REVIEW_RETENTION_MINUTES,
    5
  ),
  comfyRequestTimeoutMs: Number(process.env.COMFYUI_REQUEST_TIMEOUT_MS || 600000),
  comfyPollIntervalMs: parseNonNegativeIntegerEnv(process.env.COMFYUI_POLL_INTERVAL_MS, 2000),
  comfyPollTimeoutMs: parseNonNegativeIntegerEnv(process.env.COMFYUI_POLL_TIMEOUT_MS, 600000),
  comfyDefaultCheckpoint: String(process.env.COMFYUI_CHECKPOINT_NAME || "").trim(),
  comfyNegativePrompt: String(process.env.COMFYUI_NEGATIVE_PROMPT || "").trim(),
  comfySamplerName: String(process.env.COMFYUI_SAMPLER_NAME || "euler").trim(),
  comfySchedulerName: String(process.env.COMFYUI_SCHEDULER_NAME || "normal").trim(),
  comfySteps: parseNonNegativeIntegerEnv(process.env.COMFYUI_STEPS, 25),
  comfyCfg: Number(process.env.COMFYUI_CFG || 7),
  comfyDenoise: Number(process.env.COMFYUI_DENOISE || 0.65),
  qwenRapidAioSteps: parseNonNegativeIntegerEnv(process.env.QWEN_RAPID_AIO_STEPS, 8),
  qwenRapidAioCfg: Number(process.env.QWEN_RAPID_AIO_CFG || 1),
  qwenRapidAioSamplerName: String(process.env.QWEN_RAPID_AIO_SAMPLER_NAME || "sa_solver").trim(),
  qwenRapidAioSchedulerName: String(process.env.QWEN_RAPID_AIO_SCHEDULER_NAME || "beta").trim(),
  qwenRapidAioWidth: parseNonNegativeIntegerEnv(process.env.QWEN_RAPID_AIO_WIDTH, 768),
  qwenRapidAioHeight: parseNonNegativeIntegerEnv(process.env.QWEN_RAPID_AIO_HEIGHT, 768),
  qwenRapidAioDimensionAlignment: parseAlignmentEnv(
    process.env.QWEN_RAPID_AIO_DIMENSION_ALIGNMENT,
    64
  ),
  qwenRapidAioProfiles,
  generatorModelProfiles,
  i2vModelProfiles,
  i23dModelProfiles,
  stylePresets,
  singleModelCheckpoint: SINGLE_MODEL_CHECKPOINT,
  singleModelCategory: SINGLE_MODEL_CATEGORY,
  qwenRapidAioDefaultCheckpoint: SINGLE_MODEL_CHECKPOINT,
  aceStepAudioCheckpoint: String(process.env.ACE_STEP_AUDIO_CHECKPOINT || "ace_step_1.5_turbo_aio.safetensors").trim(),
  cleanupPrompt:
    process.env.COMFYUI_CLEANUP_PROMPT ||
    "upscale. remove all but character. normalize pose standing",
  systemPrompt:
    process.env.COMFYUI_SYSTEM_PROMPT ||
    "Keep Original Style",
  loraSshHost: readOptionalEnv("MDSO_LORA_SSH_HOST"),
  loraSshUser: readOptionalEnv("MDSO_LORA_SSH_USER"),
  loraSshPort: readOptionalEnv("MDSO_LORA_SSH_PORT") || "22",
  loraSshKeyPath: readOptionalEnv("MDSO_LORA_SSH_KEY"),
  loraSshKnownHostsPath: readOptionalEnv("MDSO_LORA_SSH_KNOWN_HOSTS"),
  loraRemoteDir:
    readOptionalEnv("MDSO_LORA_REMOTE_DIR"),
  s3ArtifactsEnabled: parseBooleanEnv(process.env.MDSO_S3_ENABLED),
  s3Endpoint: readOptionalEnv("MDSO_S3_ENDPOINT"),
  s3Bucket: readOptionalEnv("MDSO_S3_BUCKET"),
  s3Region: readOptionalEnv("MDSO_S3_REGION"),
  s3AccessKeyId: readOptionalEnv("MDSO_S3_ACCESS_KEY_ID"),
  s3SecretAccessKey: readOptionalEnv("MDSO_S3_SECRET_ACCESS_KEY"),
  s3ForcePathStyle: parseBooleanEnvWithFallback(process.env.MDSO_S3_FORCE_PATH_STYLE, true),
  s3KeyPrefix: readOptionalEnv("MDSO_S3_KEY_PREFIX"),
  workerInternalPort: Number(process.env.MDSO_WORKER_INTERNAL_PORT || 3004),
  workerInternalUrl:
    readOptionalEnv("MDSO_WORKER_INTERNAL_URL") || "http://character-studio-worker-internal:3004",
  internalApiToken: readOptionalEnv("MDSO_INTERNAL_API_TOKEN"),
  workerTaskTtlSeconds: parseNonNegativeIntegerEnv(process.env.MDSO_WORKER_TASK_TTL_SECONDS, 6 * 60 * 60),
  workerQueueLockTtlMs: parseNonNegativeIntegerEnv(process.env.MDSO_WORKER_QUEUE_LOCK_TTL_MS, 8000),
  postprocessSshHost:
    readOptionalEnv("MDSO_POSTPROCESS_SSH_HOST") || readOptionalEnv("MDSO_LORA_SSH_HOST"),
  postprocessSshUser:
    readOptionalEnv("MDSO_POSTPROCESS_SSH_USER") || readOptionalEnv("MDSO_LORA_SSH_USER"),
  postprocessSshPort:
    readOptionalEnv("MDSO_POSTPROCESS_SSH_PORT") || readOptionalEnv("MDSO_LORA_SSH_PORT") || "22",
  postprocessSshKeyPath:
    readOptionalEnv("MDSO_POSTPROCESS_SSH_KEY") || readOptionalEnv("MDSO_LORA_SSH_KEY"),
  postprocessSshKnownHostsPath:
    readOptionalEnv("MDSO_POSTPROCESS_SSH_KNOWN_HOSTS") || readOptionalEnv("MDSO_LORA_SSH_KNOWN_HOSTS"),
  postprocessRemoteDir:
    readOptionalEnv("MDSO_POSTPROCESS_REMOTE_DIR") || "/tmp/character-studio-postprocess",
  comfyRemoteOutputDir:
    readOptionalEnv("COMFYUI_REMOTE_OUTPUT_DIR") || "/opt/comfyui/ComfyUI/output",
  comfyRemotePython:
    readOptionalEnv("COMFYUI_REMOTE_PYTHON") || "/opt/comfyui/ComfyUI/venv/bin/python",
  reportButtonEnabled: parseBooleanEnvWithFallback(process.env.MDSO_REPORTS_ENABLED, false),
  reportApiBaseUrl:
    readOptionalEnv("MDSO_REPORTS_API_BASE_URL"),
  reportApiUsername: readOptionalEnv("MDSO_REPORTS_API_USERNAME"),
  reportApiPassword: readOptionalEnv("MDSO_REPORTS_API_PASSWORD"),
  reportApiToken: readOptionalEnv("MDSO_REPORTS_API_TOKEN"),
  reportProjectId: parseNonNegativeIntegerEnv(process.env.MDSO_REPORTS_PROJECT_ID, 1),
  reportRequestBucketId: parseNonNegativeIntegerEnv(process.env.MDSO_REPORTS_REQUEST_BUCKET_ID, 3),
  reportBugBucketId: parseNonNegativeIntegerEnv(process.env.MDSO_REPORTS_BUG_BUCKET_ID, 2),
  reportIssueBucketId: parseNonNegativeIntegerEnv(process.env.MDSO_REPORTS_ISSUE_BUCKET_ID, 1),
  readComfyHostFallback,
  readComfyApiKeyFallback,
};

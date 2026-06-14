const bootstrap = window.__canvasV2Bootstrap || {};

const LOCAL_WORKSPACE_KEY = "mdso.canvasV2.workspaceId";
const MASK_OVERLAY_COLOR = "#2de2ff";
const MASK_OUTLINE_COLOR = "#081018";
const MASK_OVERLAY_ALPHA = 0.34;
const MASK_OUTLINE_ALPHA = 0.72;
const MASK_OUTLINE_OFFSETS = [
  [-2, 0],
  [2, 0],
  [0, -2],
  [0, 2],
  [-1, -1],
  [-1, 1],
  [1, -1],
  [1, 1],
];

const state = {
  workspaceId: "",
  workspaceInitializing: false,
  sourceFileName: "canvas-source.png",
  sourceUrl: "",
  linkedJobId: "",
  linkedJobPath: "",
  historyPastDepth: 0,
  historyFutureDepth: 0,
  applying: false,
  drawing: false,
  panning: false,
  panStartX: 0,
  panStartY: 0,
  panOriginX: 0,
  panOriginY: 0,
  zoom: 1,
  offsetX: 0,
  offsetY: 0,
  strokeFilterPoint: null,
  lastStampPoint: null,
  renderToken: 0,
  maskDirty: false,
  maskSaveTimer: null,
  maskSaving: false,
  pendingMaskSave: false,
  objectUrls: [],
  loraSelections: [],
};

const controls = {
  imageInput: document.getElementById("canvas-v2-image-input"),
  sendToI2IButton: document.getElementById("canvas-v2-send-to-i2i"),
  saveToJobButton: document.getElementById("canvas-v2-save-to-job"),
  downloadButton: document.getElementById("canvas-v2-download"),
  applyButton: document.getElementById("canvas-v2-apply"),
  extendButton: document.getElementById("canvas-v2-extend"),
  changeAspectButton: document.getElementById("canvas-v2-change-aspect"),
  targetAspectSelect: document.getElementById("canvas-v2-target-aspect"),
  extendAllInput: document.getElementById("canvas-v2-extend-all"),
  extendTopInput: document.getElementById("canvas-v2-extend-top"),
  extendRightInput: document.getElementById("canvas-v2-extend-right"),
  extendBottomInput: document.getElementById("canvas-v2-extend-bottom"),
  extendLeftInput: document.getElementById("canvas-v2-extend-left"),
  qualityRunButton: document.getElementById("canvas-v2-quality-run"),
  qualityToolPreset: document.getElementById("canvas-v2-quality-tool-preset"),
  qualityTargetMode: document.getElementById("canvas-v2-quality-target-mode"),
  qualityCustomSizeRow: document.getElementById("canvas-v2-quality-custom-size-row"),
  qualityCustomWidth: document.getElementById("canvas-v2-quality-custom-width"),
  qualityCustomHeight: document.getElementById("canvas-v2-quality-custom-height"),
  qualityFidelity: document.getElementById("canvas-v2-quality-fidelity"),
  qualityArtifact: document.getElementById("canvas-v2-quality-artifact"),
  qualitySharpness: document.getElementById("canvas-v2-quality-sharpness"),
  qualityKeepAspectRatio: document.getElementById("canvas-v2-quality-keep-ar"),
  clearWorkspaceButton: document.getElementById("canvas-v2-clear-workspace"),
  undoButton: document.getElementById("canvas-v2-undo"),
  redoButton: document.getElementById("canvas-v2-redo"),
  originalButton: document.getElementById("canvas-v2-original"),
  clearMaskButton: document.getElementById("canvas-v2-clear-mask"),
  statusNode: document.getElementById("canvas-v2-status"),
  emptyState: document.getElementById("canvas-v2-empty-state"),
  stageViewport: document.getElementById("canvas-v2-stage-viewport"),
  stageWrap: document.getElementById("canvas-v2-stage-wrap"),
  stage: document.getElementById("canvas-v2-stage"),
  baseImage: document.getElementById("canvas-v2-base-image"),
  maskCanvas: document.getElementById("canvas-v2-mask-layer"),
  promptInput: document.getElementById("canvas-v2-prompt"),
  iterateButton: document.getElementById("canvas-v2-iterate-button"),
  iterateStatus: document.getElementById("canvas-v2-iterate-status"),
  toolSelect: document.getElementById("canvas-v2-tool"),
  brushSizeInput: document.getElementById("canvas-v2-brush-size"),
  brushHardnessInput: document.getElementById("canvas-v2-brush-hardness"),
  brushFlowInput: document.getElementById("canvas-v2-brush-flow"),
  brushSpacingInput: document.getElementById("canvas-v2-brush-spacing"),
  brushSmoothingInput: document.getElementById("canvas-v2-brush-smoothing"),
  brushSizeValue: document.getElementById("canvas-v2-brush-size-value"),
  brushHardnessValue: document.getElementById("canvas-v2-brush-hardness-value"),
  brushFlowValue: document.getElementById("canvas-v2-brush-flow-value"),
  brushSpacingValue: document.getElementById("canvas-v2-brush-spacing-value"),
  brushSmoothingValue: document.getElementById("canvas-v2-brush-smoothing-value"),
  loraAddButton: document.getElementById("canvas-v2-lora-add"),
  loraList: document.getElementById("canvas-v2-lora-list"),
  tabButtons: Array.from(document.querySelectorAll("[data-canvas-v2-tab]")),
  tabPanels: Array.from(document.querySelectorAll("[data-canvas-v2-panel]")),
};

if (!controls.stageViewport || !controls.maskCanvas || !controls.baseImage || !controls.promptInput) {
  throw new Error("Canvas Edit controls are incomplete.");
}

const reservationLocked = Boolean(bootstrap.reservationLocked);
const generationLocked = Boolean(bootstrap.generationLocked);
const canvasDefaults = {
  model: String(bootstrap.defaults?.model || ""),
  stylePresetId: String(bootstrap.defaults?.stylePresetId || ""),
  loraId: String(bootstrap.defaults?.loraId || ""),
  useNsfw: Boolean(bootstrap.defaults?.useNsfw),
  loraTriggerSelection: Array.isArray(bootstrap.defaults?.loraTriggerSelection)
    ? bootstrap.defaults.loraTriggerSelection.map((item) => String(item || "").trim()).filter(Boolean)
    : [],
  loraSelections: Array.isArray(bootstrap.defaults?.loraSelections) ? bootstrap.defaults.loraSelections : [],
};
const loraCatalog = Array.isArray(bootstrap.loras)
  ? bootstrap.loras
      .map((item) => ({
        id: String(item?.id || "").trim(),
        name: String(item?.name || "").trim(),
        triggers: Array.isArray(item?.triggers)
          ? item.triggers.map((trigger) => String(trigger || "").trim()).filter(Boolean)
          : [],
      }))
      .filter((item) => item.id && item.name)
  : [];

function normalizeLoraWeight(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return 1;
  }
  const bounded = Math.max(-1, Math.min(1, numeric));
  return Math.round(bounded * 100) / 100;
}

function getLoraCatalogEntry(id) {
  const normalizedId = String(id || "").trim();
  if (!normalizedId) {
    return null;
  }
  return loraCatalog.find((entry) => entry.id === normalizedId) || null;
}

function normalizeCanvasLoraSelections(input) {
  const source = Array.isArray(input) ? input : [];
  const normalized = [];
  for (const item of source) {
    const id = String(item?.id || "").trim();
    if (!id || normalized.some((entry) => entry.id === id)) {
      continue;
    }
    if (!getLoraCatalogEntry(id)) {
      continue;
    }
    normalized.push({
      id,
      weight: normalizeLoraWeight(item?.weight),
      selectedTrigger: String(item?.selectedTrigger || "").trim(),
    });
    if (normalized.length >= 5) {
      break;
    }
  }
  return normalized;
}

function buildInitialCanvasLoraSelections() {
  const fromDefaults = normalizeCanvasLoraSelections(canvasDefaults.loraSelections);
  if (fromDefaults.length > 0) {
    return fromDefaults;
  }
  if (canvasDefaults.loraId && getLoraCatalogEntry(canvasDefaults.loraId)) {
    return [
      {
        id: canvasDefaults.loraId,
        weight: 1,
        selectedTrigger: canvasDefaults.loraTriggerSelection[0] || "",
      },
    ];
  }
  return [];
}

function getNextAvailableLoraId() {
  const usedIds = new Set(state.loraSelections.map((item) => item.id));
  const available = loraCatalog.find((entry) => !usedIds.has(entry.id));
  return available ? available.id : "";
}

function syncLoraAddButtonState() {
  if (!controls.loraAddButton) {
    return;
  }
  controls.loraAddButton.disabled = false;
}

function collectCanvasLoraSelections() {
  return normalizeCanvasLoraSelections(state.loraSelections);
}

function renderCanvasLoraSelections() {
  if (!controls.loraList) {
    return;
  }

  controls.loraList.innerHTML = "";

  if (loraCatalog.length === 0) {
    const empty = document.createElement("p");
    empty.className = "canvas-lora-empty muted";
    empty.textContent = "No LoRAs available.";
    controls.loraList.appendChild(empty);
    syncLoraAddButtonState();
    return;
  }

  if (state.loraSelections.length === 0) {
    const empty = document.createElement("p");
    empty.className = "canvas-lora-empty muted";
    empty.textContent = "No LoRAs selected.";
    controls.loraList.appendChild(empty);
    syncLoraAddButtonState();
    return;
  }

  state.loraSelections.forEach((selection, index) => {
    const row = document.createElement("div");
    row.className = "canvas-lora-row";

    const select = document.createElement("select");
    select.className = "canvas-lora-select";
    for (const entry of loraCatalog) {
      const option = document.createElement("option");
      option.value = entry.id;
      option.textContent = entry.name;
      option.selected = entry.id === selection.id;
      select.appendChild(option);
    }
    select.addEventListener("change", () => {
      const nextId = String(select.value || "").trim();
      if (!nextId) {
        return;
      }
      if (state.loraSelections.some((item, itemIndex) => item.id === nextId && itemIndex !== index)) {
        select.value = selection.id;
        return;
      }
      state.loraSelections[index].id = nextId;
      const entry = getLoraCatalogEntry(nextId);
      const selectedTrigger = entry?.triggers?.length === 1 ? entry.triggers[0] : "";
      state.loraSelections[index].selectedTrigger = selectedTrigger;
      renderCanvasLoraSelections();
    });

    const weightWrap = document.createElement("div");
    weightWrap.className = "canvas-lora-weight";

    const slider = document.createElement("input");
    slider.type = "range";
    slider.min = "-1";
    slider.max = "1";
    slider.step = "0.05";
    slider.value = String(normalizeLoraWeight(selection.weight));

    const valueNode = document.createElement("strong");
    valueNode.className = "canvas-lora-weight-value";
    valueNode.textContent = normalizeLoraWeight(selection.weight).toFixed(2);

    slider.addEventListener("input", () => {
      const nextWeight = normalizeLoraWeight(slider.value);
      state.loraSelections[index].weight = nextWeight;
      valueNode.textContent = nextWeight.toFixed(2);
    });

    weightWrap.appendChild(slider);
    weightWrap.appendChild(valueNode);

    const removeButton = document.createElement("button");
    removeButton.type = "button";
    removeButton.className = "button button-secondary button-compact canvas-lora-remove";
    removeButton.textContent = "Remove";
    removeButton.addEventListener("click", () => {
      state.loraSelections = state.loraSelections.filter((_, itemIndex) => itemIndex !== index);
      renderCanvasLoraSelections();
    });

    row.appendChild(select);
    row.appendChild(weightWrap);
    row.appendChild(removeButton);
    controls.loraList.appendChild(row);
  });

  syncLoraAddButtonState();
}

const maskStateCanvas = document.createElement("canvas");
const maskStateContext = maskStateCanvas.getContext("2d");
const maskDisplayCanvas = document.createElement("canvas");
const maskDisplayContext = maskDisplayCanvas.getContext("2d");
const maskContext = controls.maskCanvas.getContext("2d");
state.loraSelections = buildInitialCanvasLoraSelections();

const hasWorkspace = () => Boolean(state.workspaceId);
const activePaintTool = () => String(controls.toolSelect.value || "").trim();
const brushSize = () => Math.max(1, Number(controls.brushSizeInput.value) || 1);
const brushHardness = () => Math.min(1, Math.max(0.01, Number(controls.brushHardnessInput.value) || 0.9));
const brushFlow = () => Math.min(1, Math.max(0.01, Number(controls.brushFlowInput.value) || 0.9));
const brushSpacing = () => Math.min(1.5, Math.max(0.01, Number(controls.brushSpacingInput.value) || 0.2));
const brushSmoothing = () => {
  const value = Number(controls.brushSmoothingInput.value);
  return Math.min(0.95, Math.max(0, Number.isFinite(value) ? value : 0.65));
};

function setStatus(message = "", tone = "") {
  if (!message) {
    controls.statusNode.hidden = true;
    controls.statusNode.textContent = "";
    controls.statusNode.className = "notice";
    return;
  }
  controls.statusNode.hidden = false;
  controls.statusNode.textContent = message;
  controls.statusNode.className = tone ? `notice ${tone}` : "notice";
}

function apiPath(target) {
  return window.__sitePath ? window.__sitePath(target) : target;
}

function base64ToBlob(base64, mimeType = "image/png") {
  const binary = atob(String(base64 || ""));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new Blob([bytes], { type: mimeType || "image/png" });
}

function syncStageVisibility(hasCanvas) {
  controls.stageViewport.hidden = !hasCanvas;
  controls.emptyState.hidden = hasCanvas;
  controls.stageViewport.style.display = hasCanvas ? "block" : "none";
  controls.emptyState.style.display = hasCanvas ? "none" : "grid";
  controls.stageWrap.classList.toggle("has-canvas", hasCanvas);
}

function revokeObjectUrls() {
  for (const objectUrl of state.objectUrls) {
    URL.revokeObjectURL(objectUrl);
  }
  state.objectUrls = [];
}

function applyStageTransform() {
  controls.stage.style.transform = `translate(${Math.round(state.offsetX)}px, ${Math.round(state.offsetY)}px) scale(${state.zoom})`;
}

function computeViewportSize() {
  const width = controls.stageViewport.clientWidth || controls.stageWrap.clientWidth || 0;
  const height = controls.stageViewport.clientHeight || controls.stageWrap.clientHeight || 0;
  return {
    width: Math.max(width, 320),
    height: Math.max(height, 240),
  };
}

function computeFitScale(width, height) {
  const viewport = computeViewportSize();
  const viewportWidth = Math.max(viewport.width - 24, 320);
  const viewportHeight = Math.max(viewport.height - 24, 240);
  if (!width || !height) {
    return 1;
  }
  return Math.min(viewportWidth / width, viewportHeight / height, 1);
}

function centerStage(width, height) {
  const viewport = computeViewportSize();
  state.zoom = computeFitScale(width, height);
  state.offsetX = Math.round((viewport.width - width * state.zoom) / 2);
  state.offsetY = Math.round((viewport.height - height * state.zoom) / 2);
  applyStageTransform();
}

function applyViewportCursor() {
  if (activePaintTool() === "navigate") {
    controls.stageWrap.style.cursor = state.panning ? "grabbing" : "grab";
    controls.maskCanvas.style.pointerEvents = "none";
    return;
  }
  controls.stageWrap.style.cursor = "default";
  controls.maskCanvas.style.pointerEvents = "auto";
}

function setActiveToolbarTab(tabName) {
  const activeTabName = String(tabName || "file").trim() || "file";
  for (const button of controls.tabButtons) {
    const buttonTab = String(button.dataset.canvasV2Tab || "").trim();
    const isActive = buttonTab === activeTabName;
    button.classList.toggle("is-active", isActive);
    button.setAttribute("aria-selected", isActive ? "true" : "false");
  }
  for (const panel of controls.tabPanels) {
    const panelTab = String(panel.dataset.canvasV2Panel || "").trim();
    const isActive = panelTab === activeTabName;
    panel.classList.toggle("is-active", isActive);
    panel.hidden = !isActive;
  }
}

function normalizeExtendValue(value) {
  return Math.max(0, Math.floor(Number(value || 0) || 0));
}

function updateBrushLabels() {
  controls.brushSizeValue.textContent = String(brushSize());
  controls.brushHardnessValue.textContent = brushHardness().toFixed(2);
  controls.brushFlowValue.textContent = brushFlow().toFixed(2);
  controls.brushSpacingValue.textContent = brushSpacing().toFixed(2);
  controls.brushSmoothingValue.textContent = brushSmoothing().toFixed(2);
}

function collectBrushPayload() {
  return {
    brushSize: String(brushSize()),
    brushHardness: String(brushHardness()),
    brushFlow: String(brushFlow()),
    brushSpacing: String(brushSpacing()),
    brushSmoothing: String(brushSmoothing()),
  };
}

function applyBrushPreset(brush = {}) {
  const size = Math.max(1, Number(brush.size) || 28);
  const hardness = Math.min(1, Math.max(0.01, Number(brush.hardness) || 0.9));
  const flow = Math.min(1, Math.max(0.01, Number(brush.flow) || 0.9));
  const spacing = Math.min(1.5, Math.max(0.01, Number(brush.spacing) || 0.2));
  const rawSmoothing = Number(brush.smoothing);
  const smoothing = Math.min(0.95, Math.max(0, Number.isFinite(rawSmoothing) ? rawSmoothing : 0.65));
  controls.brushSizeInput.value = String(Math.round(size));
  controls.brushHardnessInput.value = hardness.toFixed(2);
  controls.brushFlowInput.value = flow.toFixed(2);
  controls.brushSpacingInput.value = spacing.toFixed(2);
  controls.brushSmoothingInput.value = smoothing.toFixed(2);
  updateBrushLabels();
}

function redrawMaskDisplay() {
  maskContext.clearRect(0, 0, controls.maskCanvas.width, controls.maskCanvas.height);
  if (!controls.maskCanvas.width || !controls.maskCanvas.height) {
    return;
  }

  maskDisplayContext.clearRect(0, 0, maskDisplayCanvas.width, maskDisplayCanvas.height);

  maskDisplayContext.save();
  maskDisplayContext.globalAlpha = MASK_OUTLINE_ALPHA;
  for (const [offsetX, offsetY] of MASK_OUTLINE_OFFSETS) {
    maskDisplayContext.drawImage(maskStateCanvas, offsetX, offsetY);
  }
  maskDisplayContext.globalCompositeOperation = "source-in";
  maskDisplayContext.fillStyle = MASK_OUTLINE_COLOR;
  maskDisplayContext.fillRect(0, 0, maskDisplayCanvas.width, maskDisplayCanvas.height);
  maskDisplayContext.restore();

  maskDisplayContext.save();
  maskDisplayContext.globalAlpha = MASK_OVERLAY_ALPHA;
  maskDisplayContext.drawImage(maskStateCanvas, 0, 0);
  maskDisplayContext.globalCompositeOperation = "source-in";
  maskDisplayContext.fillStyle = MASK_OVERLAY_COLOR;
  maskDisplayContext.fillRect(0, 0, maskDisplayCanvas.width, maskDisplayCanvas.height);
  maskDisplayContext.restore();

  maskContext.drawImage(maskDisplayCanvas, 0, 0);
}

function clearMaskLocal() {
  maskStateContext.clearRect(0, 0, maskStateCanvas.width, maskStateCanvas.height);
  redrawMaskDisplay();
}

function hasMaskPixels() {
  const imageData = maskStateContext.getImageData(0, 0, maskStateCanvas.width, maskStateCanvas.height).data;
  for (let index = 3; index < imageData.length; index += 4) {
    if (imageData[index] > 16) {
      return true;
    }
  }
  return false;
}

async function loadImageFromUrl(url) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("Failed to load image."));
    image.src = url;
  });
}

async function renderWorkspace(workspace) {
  revokeObjectUrls();
  const renderToken = state.renderToken + 1;
  state.renderToken = renderToken;

  state.workspaceId = String(workspace?.id || "").trim();
  state.sourceFileName = String(workspace?.sourceImageName || "canvas-source.png").trim() || "canvas-source.png";
  state.sourceUrl = String(workspace?.sourceUrl || "").trim();
  state.linkedJobId = String(workspace?.sourceJobId || "").trim();
  state.linkedJobPath = String(workspace?.sourceJobPath || "").trim();
  state.historyPastDepth = Array.isArray(workspace?.historyPast) ? workspace.historyPast.length : 0;
  state.historyFutureDepth = Array.isArray(workspace?.historyFuture) ? workspace.historyFuture.length : 0;
  applyBrushPreset(workspace?.brush || {});

  const sourceBlob = workspace?.inlineSource?.base64
    ? base64ToBlob(workspace.inlineSource.base64, workspace.inlineSource.mimeType || "image/png")
    : null;
  const maskBlob = workspace?.inlineMask?.base64
    ? base64ToBlob(workspace.inlineMask.base64, workspace.inlineMask.mimeType || "image/png")
    : null;

  const sourceUrl = sourceBlob ? URL.createObjectURL(sourceBlob) : state.sourceUrl;
  const maskUrl = maskBlob ? URL.createObjectURL(maskBlob) : String(workspace?.maskUrl || "").trim();
  if (sourceBlob) {
    state.objectUrls.push(sourceUrl);
  }
  if (maskBlob) {
    state.objectUrls.push(maskUrl);
  }

  const sourceImage = await loadImageFromUrl(sourceUrl);
  if (renderToken !== state.renderToken) {
    return;
  }

  controls.baseImage.src = sourceUrl;
  controls.baseImage.alt = state.sourceFileName;

  const width = sourceImage.naturalWidth || sourceImage.width || 0;
  const height = sourceImage.naturalHeight || sourceImage.height || 0;
  controls.stage.style.width = `${width}px`;
  controls.stage.style.height = `${height}px`;
  controls.maskCanvas.width = width;
  controls.maskCanvas.height = height;
  maskStateCanvas.width = width;
  maskStateCanvas.height = height;
  maskDisplayCanvas.width = width;
  maskDisplayCanvas.height = height;

  clearMaskLocal();
  if (maskUrl) {
    try {
      const maskImage = await loadImageFromUrl(maskUrl);
      if (renderToken !== state.renderToken) {
        return;
      }
      maskStateContext.clearRect(0, 0, width, height);
      maskStateContext.drawImage(maskImage, 0, 0, width, height);
    } catch (_error) {
      maskStateContext.clearRect(0, 0, width, height);
    }
  }

  redrawMaskDisplay();
  syncStageVisibility(true);
  centerStage(width, height);
  syncWorkspaceButtons();
}

function clearWorkspace() {
  if (state.maskSaveTimer) {
    clearTimeout(state.maskSaveTimer);
    state.maskSaveTimer = null;
  }
  state.workspaceId = "";
  state.workspaceInitializing = false;
  state.sourceFileName = "canvas-source.png";
  state.sourceUrl = "";
  state.linkedJobId = "";
  state.linkedJobPath = "";
  state.historyPastDepth = 0;
  state.historyFutureDepth = 0;
  state.maskDirty = false;
  state.pendingMaskSave = false;
  state.strokeFilterPoint = null;
  state.lastStampPoint = null;
  revokeObjectUrls();

  controls.baseImage.removeAttribute("src");
  controls.baseImage.alt = "Canvas source";
  controls.stage.style.width = "";
  controls.stage.style.height = "";
  controls.stage.style.transform = "";
  controls.maskCanvas.width = 0;
  controls.maskCanvas.height = 0;
  maskStateCanvas.width = 0;
  maskStateCanvas.height = 0;
  maskDisplayCanvas.width = 0;
  maskDisplayCanvas.height = 0;

  if (controls.imageInput) {
    controls.imageInput.value = "";
  }
  window.localStorage.removeItem(LOCAL_WORKSPACE_KEY);
  syncStageVisibility(false);
  syncWorkspaceButtons();
}

function workspaceBusy() {
  return state.workspaceInitializing || state.applying;
}

function syncWorkspaceButtons() {
  const hasLoadedWorkspace = hasWorkspace();
  const hasSource = hasLoadedWorkspace && Boolean(state.sourceUrl);
  const hasPrompt = String(controls.promptInput.value || "").trim().length > 0;

  controls.applyButton.disabled =
    reservationLocked || generationLocked || workspaceBusy() || !hasLoadedWorkspace || !hasPrompt;
  controls.sendToI2IButton.disabled = workspaceBusy() || !hasLoadedWorkspace;
  controls.saveToJobButton.disabled =
    workspaceBusy() || !hasLoadedWorkspace || !state.linkedJobId || !state.linkedJobPath;
  controls.downloadButton.disabled = !hasSource;
  controls.changeAspectButton.disabled =
    reservationLocked || generationLocked || workspaceBusy() || !hasLoadedWorkspace;
  controls.extendButton.disabled =
    reservationLocked || generationLocked || workspaceBusy() || !hasLoadedWorkspace;
  controls.qualityRunButton.disabled =
    reservationLocked || generationLocked || workspaceBusy() || !hasLoadedWorkspace;
  controls.undoButton.disabled = workspaceBusy() || !hasLoadedWorkspace || state.historyPastDepth <= 0;
  controls.redoButton.disabled = workspaceBusy() || !hasLoadedWorkspace || state.historyFutureDepth <= 0;
  controls.originalButton.disabled = workspaceBusy() || !hasLoadedWorkspace;
  controls.clearMaskButton.disabled = workspaceBusy() || !hasLoadedWorkspace;
}

async function exportMaskBlob() {
  const exportCanvas = document.createElement("canvas");
  exportCanvas.width = controls.maskCanvas.width;
  exportCanvas.height = controls.maskCanvas.height;
  const exportContext = exportCanvas.getContext("2d");
  if (!exportContext) {
    return null;
  }

  const sourceImageData = maskStateContext.getImageData(0, 0, maskStateCanvas.width, maskStateCanvas.height);
  const targetImageData = exportContext.createImageData(controls.maskCanvas.width, controls.maskCanvas.height);
  const source = sourceImageData.data;
  const target = targetImageData.data;

  for (let index = 0; index < source.length; index += 4) {
    const alpha = source[index + 3];
    if (alpha > 16) {
      target[index] = 255;
      target[index + 1] = 255;
      target[index + 2] = 255;
      target[index + 3] = 255;
    }
  }

  exportContext.putImageData(targetImageData, 0, 0);
  return new Promise((resolve) => exportCanvas.toBlob(resolve, "image/png"));
}

async function fetchWorkspaceState(workspaceId) {
  const response = await fetch(apiPath(`/canvas-v2/workspace/${encodeURIComponent(workspaceId)}/state`), {
    credentials: "same-origin",
    headers: {
      "X-Requested-With": "fetch",
    },
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload?.ok || !payload?.workspace) {
    throw new Error(payload?.error || "Failed to load canvas workspace state.");
  }
  return payload.workspace;
}

async function initWorkspaceFromBlob(blob, fileName = "canvas-source.png", sourceLink = null) {
  const formData = new FormData();
  formData.append("image", new File([blob], fileName, { type: blob.type || "image/png" }));
  if (sourceLink?.sourceJobId && sourceLink?.sourcePath) {
    formData.append("sourceJobId", String(sourceLink.sourceJobId));
    formData.append("sourceJobPath", String(sourceLink.sourcePath));
  }
  if (sourceLink?.uploadCenterAssetId) {
    formData.append("uploadCenterAssetId", String(sourceLink.uploadCenterAssetId));
  }

  const response = await fetch(apiPath("/canvas-v2/workspace/init"), {
    method: "POST",
    body: formData,
    credentials: "same-origin",
    headers: {
      "X-Requested-With": "fetch",
    },
  });

  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload?.ok || !payload?.workspace) {
    throw new Error(payload?.error || "Failed to initialize canvas workspace.");
  }
  return payload.workspace;
}

function scheduleMaskAutosave() {
  state.maskDirty = true;
  if (state.maskSaveTimer) {
    clearTimeout(state.maskSaveTimer);
  }
  state.maskSaveTimer = setTimeout(() => {
    state.maskSaveTimer = null;
    flushMaskAutosave().catch(() => null);
  }, 900);
}

async function flushMaskAutosave() {
  if (!hasWorkspace() || !state.maskDirty) {
    return;
  }
  if (state.maskSaving) {
    state.pendingMaskSave = true;
    return;
  }

  const maskBlob = await exportMaskBlob();
  if (!maskBlob) {
    return;
  }

  state.maskSaving = true;
  try {
    const formData = new FormData();
    formData.append("mask", new File([maskBlob], "canvas-v2-mask.png", { type: "image/png" }));
    const brushPayload = collectBrushPayload();
    Object.entries(brushPayload).forEach(([key, value]) => formData.append(key, value));

    const response = await fetch(apiPath(`/canvas-v2/workspace/${encodeURIComponent(state.workspaceId)}/mask`), {
      method: "PUT",
      body: formData,
      credentials: "same-origin",
      headers: {
        "X-Requested-With": "fetch",
      },
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok || !payload?.ok) {
      throw new Error(payload?.error || "Failed to persist mask state.");
    }
    state.maskDirty = false;
  } catch (error) {
    setStatus(String(error?.message || "Failed to persist mask state."), "warning");
  } finally {
    state.maskSaving = false;
    if (state.pendingMaskSave) {
      state.pendingMaskSave = false;
      await flushMaskAutosave();
    }
  }
}

function getCanvasPoint(event) {
  const rect = controls.maskCanvas.getBoundingClientRect();
  const scaleX = controls.maskCanvas.width / rect.width;
  const scaleY = controls.maskCanvas.height / rect.height;
  return {
    x: (event.clientX - rect.left) * scaleX,
    y: (event.clientY - rect.top) * scaleY,
    pressure: Number(event.pressure) > 0 ? Number(event.pressure) : 0.5,
  };
}

function lerpPoint(from, to, t) {
  return {
    x: from.x + (to.x - from.x) * t,
    y: from.y + (to.y - from.y) * t,
    pressure: from.pressure + (to.pressure - from.pressure) * t,
  };
}

function distanceBetween(a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  return Math.sqrt(dx * dx + dy * dy);
}

function stampBrush(point) {
  const erase = activePaintTool() === "erase";
  const pressure = Math.max(0.2, Math.min(1, Number(point.pressure) || 0.5));
  const size = brushSize() * pressure;
  const hardness = brushHardness();
  const flow = brushFlow();
  const radius = Math.max(0.5, size / 2);
  const innerRadius = Math.max(0, radius * hardness);

  maskStateContext.save();
  maskStateContext.globalCompositeOperation = erase ? "destination-out" : "source-over";

  if (innerRadius >= radius - 0.25) {
    maskStateContext.fillStyle = `rgba(255,255,255,${flow.toFixed(3)})`;
  } else {
    const gradient = maskStateContext.createRadialGradient(
      point.x,
      point.y,
      innerRadius,
      point.x,
      point.y,
      radius
    );
    gradient.addColorStop(0, `rgba(255,255,255,${flow.toFixed(3)})`);
    gradient.addColorStop(Math.max(0.001, innerRadius / radius), `rgba(255,255,255,${flow.toFixed(3)})`);
    gradient.addColorStop(1, "rgba(255,255,255,0)");
    maskStateContext.fillStyle = gradient;
  }

  maskStateContext.beginPath();
  maskStateContext.arc(point.x, point.y, radius, 0, Math.PI * 2);
  maskStateContext.fill();
  maskStateContext.restore();
}

function paintStrokePoint(rawPoint) {
  const smoothing = brushSmoothing();
  const previous = state.strokeFilterPoint || rawPoint;
  const filtered = {
    x: previous.x + (rawPoint.x - previous.x) * (1 - smoothing),
    y: previous.y + (rawPoint.y - previous.y) * (1 - smoothing),
    pressure: previous.pressure + (rawPoint.pressure - previous.pressure) * (1 - smoothing),
  };

  const spacing = Math.max(1, brushSize() * brushSpacing());
  if (!state.lastStampPoint) {
    stampBrush(filtered);
    state.lastStampPoint = filtered;
    state.strokeFilterPoint = filtered;
    return;
  }

  const segmentLength = distanceBetween(state.lastStampPoint, filtered);
  if (segmentLength <= spacing) {
    state.strokeFilterPoint = filtered;
    return;
  }

  const steps = Math.max(1, Math.floor(segmentLength / spacing));
  for (let step = 1; step <= steps; step += 1) {
    const point = lerpPoint(state.lastStampPoint, filtered, step / steps);
    stampBrush(point);
  }

  state.lastStampPoint = filtered;
  state.strokeFilterPoint = filtered;
}

function startStroke(event) {
  if (!hasWorkspace() || activePaintTool() === "navigate") {
    return;
  }
  event.preventDefault();
  state.drawing = true;
  state.strokeFilterPoint = null;
  state.lastStampPoint = null;
  paintStrokePoint(getCanvasPoint(event));
  redrawMaskDisplay();
  controls.maskCanvas.setPointerCapture(event.pointerId);
}

function continueStroke(event) {
  if (!state.drawing) {
    return;
  }
  event.preventDefault();
  paintStrokePoint(getCanvasPoint(event));
  redrawMaskDisplay();
  scheduleMaskAutosave();
}

function stopStroke() {
  if (!state.drawing) {
    return;
  }
  state.drawing = false;
  state.strokeFilterPoint = null;
  state.lastStampPoint = null;
  scheduleMaskAutosave();
}

function startPanning(event) {
  if (!hasWorkspace() || activePaintTool() !== "navigate") {
    return;
  }
  state.panning = true;
  state.panStartX = event.clientX;
  state.panStartY = event.clientY;
  state.panOriginX = state.offsetX;
  state.panOriginY = state.offsetY;
  controls.stageWrap.setPointerCapture?.(event.pointerId);
  applyViewportCursor();
}

function continuePanning(event) {
  if (!state.panning) {
    return;
  }
  state.offsetX = state.panOriginX + (event.clientX - state.panStartX);
  state.offsetY = state.panOriginY + (event.clientY - state.panStartY);
  applyStageTransform();
}

function stopPanning() {
  if (!state.panning) {
    return;
  }
  state.panning = false;
  applyViewportCursor();
}

async function handleWorkspaceAction(action, { busyMessage = "Working...", successMessage = "Done." } = {}) {
  if (!hasWorkspace() || workspaceBusy()) {
    return;
  }
  state.applying = true;
  syncWorkspaceButtons();
  setStatus(busyMessage, "");

  try {
    await flushMaskAutosave();
    const result = await action();
    if (result?.workspace) {
      await renderWorkspace(result.workspace);
      window.localStorage.setItem(LOCAL_WORKSPACE_KEY, state.workspaceId);
    }
    if (successMessage) {
      setStatus(successMessage, "success");
    }
  } catch (error) {
    setStatus(String(error?.message || "Request failed."), "danger");
  } finally {
    state.applying = false;
    syncWorkspaceButtons();
  }
}

async function parseJsonResponse(response, fallbackMessage) {
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload?.ok) {
    throw new Error(payload?.error || fallbackMessage);
  }
  return payload;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
}

async function waitForCanvasV2TaskStatus(taskId, sessionId, statusMessage = "Waiting for worker result...") {
  const normalizedTaskId = String(taskId || "").trim();
  const normalizedSessionId = String(sessionId || "").trim();
  if (!normalizedTaskId || !normalizedSessionId) {
    throw new Error("Canvas Edit task context is incomplete.");
  }

  const timeoutMs = 14 * 60 * 1000;
  const intervalMs = 1400;
  const startedAt = Date.now();
  let tick = 0;
  let transientFailures = 0;
  const maxTransientFailures = 10;

  while (Date.now() - startedAt <= timeoutMs) {
    try {
      tick += 1;
      if (tick % 5 === 0) {
        setStatus(statusMessage, "");
      }

      const response = await fetch(
        apiPath(`/canvas-v2/tasks/${encodeURIComponent(normalizedTaskId)}/status?sessionId=${encodeURIComponent(normalizedSessionId)}`),
        {
          method: "GET",
          credentials: "same-origin",
          headers: {
            "X-Requested-With": "fetch",
          },
        }
      );
      const payload = await parseJsonResponse(response, "Canvas task status failed.");
      const status = String(payload?.task?.status || "").trim();
      if (status === "succeeded") {
        return payload.task;
      }
      if (status === "failed") {
        throw new Error(String(payload?.task?.error || "Canvas task failed.").trim() || "Canvas task failed.");
      }
      transientFailures = 0;
    } catch (error) {
      transientFailures += 1;
      if (transientFailures > maxTransientFailures) {
        throw error;
      }
      setStatus("Worker status check retrying...", "warning");
    }
    await sleep(intervalMs);
  }

  throw new Error("Canvas task timed out while waiting for worker result.");
}

function syncExtendAllToSides() {
  const allValue = normalizeExtendValue(controls.extendAllInput.value);
  controls.extendTopInput.value = String(allValue);
  controls.extendRightInput.value = String(allValue);
  controls.extendBottomInput.value = String(allValue);
  controls.extendLeftInput.value = String(allValue);
}

function clearExtendAllWhenUsingSides() {
  const sideValues = [
    normalizeExtendValue(controls.extendTopInput.value),
    normalizeExtendValue(controls.extendRightInput.value),
    normalizeExtendValue(controls.extendBottomInput.value),
    normalizeExtendValue(controls.extendLeftInput.value),
  ];
  if (sideValues.some((value) => value > 0)) {
    controls.extendAllInput.value = "0";
  }
}

function syncQualityTargetMode() {
  const mode = String(controls.qualityTargetMode?.value || "2x").trim() || "2x";
  const customMode = mode === "custom";
  if (controls.qualityCustomSizeRow) {
    controls.qualityCustomSizeRow.hidden = !customMode;
  }
  if (controls.qualityCustomWidth) {
    controls.qualityCustomWidth.disabled = !customMode;
  }
  if (controls.qualityCustomHeight) {
    controls.qualityCustomHeight.disabled = !customMode;
  }
}

async function restoreSavedWorkspaceIfAvailable() {
  const storedId = String(window.localStorage.getItem(LOCAL_WORKSPACE_KEY) || "").trim();
  if (!storedId) {
    return false;
  }

  try {
    state.workspaceInitializing = true;
    syncWorkspaceButtons();
    const workspace = await fetchWorkspaceState(storedId);
    await renderWorkspace(workspace);
    setStatus("Recovered previous workspace.", "success");
    return true;
  } catch (_error) {
    window.localStorage.removeItem(LOCAL_WORKSPACE_KEY);
    return false;
  } finally {
    state.workspaceInitializing = false;
    syncWorkspaceButtons();
  }
}

async function bootstrapPrefillSource(prefillSource) {
  if (!prefillSource?.assetUrl) {
    return false;
  }

  state.workspaceInitializing = true;
  syncWorkspaceButtons();
  setStatus("Loading source image...", "");

  try {
    const response = await fetch(prefillSource.assetUrl, {
      credentials: "same-origin",
    });
    if (!response.ok) {
      throw new Error("Failed to load the selected source image.");
    }

    const blob = await response.blob();
    const workspace = await initWorkspaceFromBlob(blob, prefillSource.fileName || "canvas-source.png", {
      sourceJobId: prefillSource.sourceJobId,
      sourcePath: prefillSource.sourcePath,
      uploadCenterAssetId: prefillSource.uploadCenterAssetId,
    });

    await renderWorkspace(workspace);
    window.localStorage.setItem(LOCAL_WORKSPACE_KEY, state.workspaceId);
    setStatus("Loaded image into canvas.", "success");
    return true;
  } finally {
    state.workspaceInitializing = false;
    syncWorkspaceButtons();
  }
}

function clearPrefillQueryFromUrl() {
  try {
    const url = new URL(window.location.href);
    [
      "uploadCenterAssetId",
      "sourceJobId",
      "sourcePath",
      "sourceFusionSessionId",
      "sourceFusionFile",
      "sourceCanvasSessionId",
      "sourceCanvasFile",
    ].forEach((key) => url.searchParams.delete(key));
    window.history.replaceState({}, document.title, `${url.pathname}${url.search}${url.hash}`);
  } catch {
    // ignore URL cleanup failures
  }
}

function getInitialToolbarTab() {
  try {
    const url = new URL(window.location.href);
    const requestedTab = String(url.searchParams.get("toolTab") || "").trim().toLowerCase();
    if (!requestedTab) {
      return "file";
    }
    const allowedTabs = new Set(["file", "aspect", "quality", "brush"]);
    return allowedTabs.has(requestedTab) ? requestedTab : "file";
  } catch {
    return "file";
  }
}

controls.imageInput.addEventListener("change", async () => {
  const file = controls.imageInput.files && controls.imageInput.files[0];
  if (!file) {
    return;
  }

  state.workspaceInitializing = true;
  syncWorkspaceButtons();
  setStatus("Preparing canvas workspace...", "");

  try {
    const workspace = await initWorkspaceFromBlob(file, file.name);
    await renderWorkspace(workspace);
    clearPrefillQueryFromUrl();
    window.localStorage.setItem(LOCAL_WORKSPACE_KEY, state.workspaceId);
    setStatus("Loaded image into canvas.", "success");
  } catch (error) {
    clearWorkspace();
    setStatus(String(error?.message || "Failed to prepare canvas workspace."), "danger");
  } finally {
    state.workspaceInitializing = false;
    syncWorkspaceButtons();
  }
});

controls.promptInput.addEventListener("input", syncWorkspaceButtons);
controls.promptInput.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing) {
    return;
  }
  event.preventDefault();
  controls.applyButton.click();
});

if (typeof window.mdsoAttachPromptIteration === "function") {
  window.mdsoAttachPromptIteration({
    promptField: controls.promptInput,
    button: controls.iterateButton,
    statusNode: controls.iterateStatus,
    idleMessage: "Refine prompt with LLM before edit.",
    isEnabled: () => !state.workspaceApplying && !reservationLocked && !generationLocked,
  });
}

if (controls.loraAddButton) {
  controls.loraAddButton.addEventListener("click", () => {
    if (loraCatalog.length === 0) {
      setStatus("No ready LoRAs available. Upload or wait for sync to complete.", "warning");
      return;
    }
    if (state.loraSelections.length >= 5) {
      setStatus("LoRA limit reached (max 5). Remove one before adding another.", "warning");
      return;
    }
    const nextId = getNextAvailableLoraId();
    if (!nextId) {
      setStatus("All available LoRAs are already selected.", "warning");
      return;
    }
    const entry = getLoraCatalogEntry(nextId);
    state.loraSelections.push({
      id: nextId,
      weight: 1,
      selectedTrigger: entry?.triggers?.length === 1 ? entry.triggers[0] : "",
    });
    setStatus("", "");
    renderCanvasLoraSelections();
  });
}
renderCanvasLoraSelections();

controls.toolSelect.addEventListener("change", applyViewportCursor);
[
  controls.brushSizeInput,
  controls.brushHardnessInput,
  controls.brushFlowInput,
  controls.brushSpacingInput,
  controls.brushSmoothingInput,
].forEach((input) => {
  input.addEventListener("input", () => {
    updateBrushLabels();
    if (hasWorkspace()) {
      scheduleMaskAutosave();
    }
  });
});

controls.extendAllInput.addEventListener("input", syncExtendAllToSides);
[controls.extendTopInput, controls.extendRightInput, controls.extendBottomInput, controls.extendLeftInput].forEach((input) => {
  input.addEventListener("input", clearExtendAllWhenUsingSides);
});
controls.qualityTargetMode.addEventListener("change", syncQualityTargetMode);

controls.maskCanvas.addEventListener("pointerdown", startStroke);
controls.maskCanvas.addEventListener("pointermove", continueStroke);
controls.maskCanvas.addEventListener("pointerup", stopStroke);
controls.maskCanvas.addEventListener("pointerleave", stopStroke);
controls.maskCanvas.addEventListener("pointercancel", stopStroke);

controls.stageWrap.addEventListener("pointerdown", startPanning);
controls.stageWrap.addEventListener("pointermove", continuePanning);
controls.stageWrap.addEventListener("pointerup", stopPanning);
controls.stageWrap.addEventListener("pointerleave", stopPanning);
controls.stageWrap.addEventListener("pointercancel", stopPanning);

controls.stageWrap.addEventListener(
  "wheel",
  (event) => {
    if (!hasWorkspace()) {
      return;
    }
    event.preventDefault();
    const rect = controls.stageWrap.getBoundingClientRect();
    const cursorX = event.clientX - rect.left;
    const cursorY = event.clientY - rect.top;
    const worldX = (cursorX - state.offsetX) / state.zoom;
    const worldY = (cursorY - state.offsetY) / state.zoom;
    const zoomFactor = event.deltaY < 0 ? 1.1 : 0.9;
    state.zoom = Math.max(0.05, Math.min(8, state.zoom * zoomFactor));
    state.offsetX = cursorX - worldX * state.zoom;
    state.offsetY = cursorY - worldY * state.zoom;
    applyStageTransform();
  },
  { passive: false }
);

["dragenter", "dragover"].forEach((eventName) => {
  controls.stageWrap.addEventListener(eventName, (event) => {
    event.preventDefault();
    if (!hasWorkspace()) {
      controls.stageWrap.classList.add("is-dragover");
    }
  });
});

["dragleave", "dragend", "drop"].forEach((eventName) => {
  controls.stageWrap.addEventListener(eventName, (event) => {
    event.preventDefault();
    controls.stageWrap.classList.remove("is-dragover");
  });
});

controls.stageWrap.addEventListener("drop", async (event) => {
  const files = event.dataTransfer && event.dataTransfer.files;
  if (!files || files.length === 0) {
    return;
  }
  const [file] = Array.from(files).filter((item) => String(item.type || "").startsWith("image/"));
  if (!file) {
    setStatus("Drop a valid image file.", "danger");
    return;
  }

  state.workspaceInitializing = true;
  syncWorkspaceButtons();
  setStatus("Preparing canvas workspace...", "");

  try {
    const workspace = await initWorkspaceFromBlob(file, file.name);
    await renderWorkspace(workspace);
    clearPrefillQueryFromUrl();
    window.localStorage.setItem(LOCAL_WORKSPACE_KEY, state.workspaceId);
    setStatus("Loaded image into canvas.", "success");
  } catch (error) {
    clearWorkspace();
    setStatus(String(error?.message || "Failed to prepare canvas workspace."), "danger");
  } finally {
    state.workspaceInitializing = false;
    syncWorkspaceButtons();
  }
});

controls.applyButton.addEventListener("click", async () => {
  if (reservationLocked || generationLocked || !hasWorkspace()) {
    return;
  }
  const prompt = String(controls.promptInput.value || "").trim();
  if (!prompt) {
    setStatus("Enter a prompt first.", "danger");
    return;
  }

  await handleWorkspaceAction(
    async () => {
      const body = new URLSearchParams();
      body.set("sessionId", state.workspaceId);
      body.set("prompt", prompt);
      body.set("stylePresetId", canvasDefaults.stylePresetId);
      const selectedLoras = collectCanvasLoraSelections();
      selectedLoras.forEach((item) => {
        body.append("loraIds", item.id);
        body.append("loraWeights", String(normalizeLoraWeight(item.weight)));
        if (item.selectedTrigger) {
          body.append("loraTriggerSelections", item.selectedTrigger);
        }
      });

      const response = await fetch(apiPath("/canvas-v2/apply"), {
        method: "POST",
        body,
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
          "X-Requested-With": "fetch",
        },
      });
      const startPayload = await parseJsonResponse(response, "Canvas edit failed.");
      const taskId = String(startPayload?.taskId || "").trim();
      if (!taskId) {
        throw new Error("Canvas edit task id is missing.");
      }
      await waitForCanvasV2TaskStatus(taskId, state.workspaceId, "Canvas edit running on worker...");
      return {
        workspace: await fetchWorkspaceState(state.workspaceId),
      };
    },
    {
      busyMessage: "Starting canvas edit...",
      successMessage: "Canvas edit applied.",
    }
  );
});

controls.changeAspectButton.addEventListener("click", async () => {
  if (!hasWorkspace()) {
    return;
  }
  if (!controls.targetAspectSelect.value) {
    setStatus("Select a target aspect ratio first.", "danger");
    return;
  }

  await handleWorkspaceAction(
    async () => {
      const body = new URLSearchParams();
      body.set("sessionId", state.workspaceId);
      body.set("targetAspectRatio", controls.targetAspectSelect.value);
      body.set("stylePresetId", canvasDefaults.stylePresetId);
      const selectedLoras = collectCanvasLoraSelections();
      selectedLoras.forEach((item) => {
        body.append("loraIds", item.id);
        body.append("loraWeights", String(normalizeLoraWeight(item.weight)));
        if (item.selectedTrigger) {
          body.append("loraTriggerSelections", item.selectedTrigger);
        }
      });

      const response = await fetch(apiPath("/canvas-v2/change-aspect"), {
        method: "POST",
        body,
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
          "X-Requested-With": "fetch",
        },
      });
      const startPayload = await parseJsonResponse(response, "Aspect change failed.");
      const taskId = String(startPayload?.taskId || "").trim();
      if (!taskId) {
        throw new Error("Aspect change task id is missing.");
      }
      await waitForCanvasV2TaskStatus(taskId, state.workspaceId, "Aspect change running on worker...");
      return {
        workspace: await fetchWorkspaceState(state.workspaceId),
      };
    },
    {
      busyMessage: "Starting aspect change...",
      successMessage: `Canvas changed to ${controls.targetAspectSelect.value}.`,
    }
  );
});

controls.extendButton.addEventListener("click", async () => {
  if (!hasWorkspace()) {
    return;
  }

  const extendAll = normalizeExtendValue(controls.extendAllInput.value);
  const extendTop = normalizeExtendValue(controls.extendTopInput.value);
  const extendRight = normalizeExtendValue(controls.extendRightInput.value);
  const extendBottom = normalizeExtendValue(controls.extendBottomInput.value);
  const extendLeft = normalizeExtendValue(controls.extendLeftInput.value);

  if (!extendAll && !extendTop && !extendRight && !extendBottom && !extendLeft) {
    setStatus("Enter at least one canvas extension value.", "danger");
    return;
  }

  await handleWorkspaceAction(
    async () => {
      const body = new URLSearchParams();
      body.set("sessionId", state.workspaceId);
      body.set("extendAll", String(extendAll));
      body.set("extendTop", String(extendTop));
      body.set("extendRight", String(extendRight));
      body.set("extendBottom", String(extendBottom));
      body.set("extendLeft", String(extendLeft));

      const response = await fetch(apiPath("/canvas-v2/extend"), {
        method: "POST",
        body,
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
          "X-Requested-With": "fetch",
        },
      });
      return parseJsonResponse(response, "Canvas extension failed.");
    },
    {
      busyMessage: "Extending canvas...",
      successMessage: "Canvas extended.",
    }
  );
});

controls.qualityRunButton.addEventListener("click", async () => {
  if (!hasWorkspace()) {
    return;
  }

  const targetMode = String(controls.qualityTargetMode.value || "2x").trim() || "2x";
  const customWidth = Math.max(0, Math.floor(Number(controls.qualityCustomWidth.value) || 0));
  const customHeight = Math.max(0, Math.floor(Number(controls.qualityCustomHeight.value) || 0));
  if (targetMode === "custom" && (!customWidth || !customHeight)) {
    setStatus("Custom target width and height are required.", "danger");
    return;
  }

  await handleWorkspaceAction(
    async () => {
      const body = new URLSearchParams();
      body.set("sessionId", state.workspaceId);
      body.set("toolPreset", String(controls.qualityToolPreset.value || "full"));
      body.set("targetMode", targetMode);
      body.set("customWidth", customWidth > 0 ? String(customWidth) : "");
      body.set("customHeight", customHeight > 0 ? String(customHeight) : "");
      body.set("fidelityPreset", String(controls.qualityFidelity.value || "strict"));
      body.set("artifactPreset", String(controls.qualityArtifact.value || "medium"));
      body.set("sharpnessPreset", String(controls.qualitySharpness.value || "standard"));
      if (controls.qualityKeepAspectRatio.checked) {
        body.set("preserveAspectRatio", "1");
      }

      const response = await fetch(apiPath("/canvas-v2/quality"), {
        method: "POST",
        body,
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
          "X-Requested-With": "fetch",
        },
      });
      return parseJsonResponse(response, "Quality run failed.");
    },
    {
      busyMessage: "Running quality toolchain...",
      successMessage: "Quality pass applied to canvas.",
    }
  );
});

controls.undoButton.addEventListener("click", async () => {
  await handleWorkspaceAction(
    async () => {
      const response = await fetch(apiPath(`/canvas-v2/workspace/${encodeURIComponent(state.workspaceId)}/undo`), {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "X-Requested-With": "fetch",
        },
      });
      return parseJsonResponse(response, "Failed to restore previous version.");
    },
    {
      busyMessage: "Restoring previous version...",
      successMessage: "Previous canvas version restored.",
    }
  );
});

controls.redoButton.addEventListener("click", async () => {
  await handleWorkspaceAction(
    async () => {
      const response = await fetch(apiPath(`/canvas-v2/workspace/${encodeURIComponent(state.workspaceId)}/redo`), {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "X-Requested-With": "fetch",
        },
      });
      return parseJsonResponse(response, "Failed to redo canvas version.");
    },
    {
      busyMessage: "Reapplying next version...",
      successMessage: "Redo applied.",
    }
  );
});

controls.originalButton.addEventListener("click", async () => {
  await handleWorkspaceAction(
    async () => {
      const response = await fetch(apiPath(`/canvas-v2/workspace/${encodeURIComponent(state.workspaceId)}/original`), {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "X-Requested-With": "fetch",
        },
      });
      return parseJsonResponse(response, "Failed to restore original image.");
    },
    {
      busyMessage: "Restoring original image...",
      successMessage: "Returned to original image.",
    }
  );
});

controls.clearMaskButton.addEventListener("click", async () => {
  await handleWorkspaceAction(
    async () => {
      const response = await fetch(apiPath(`/canvas-v2/workspace/${encodeURIComponent(state.workspaceId)}/clear-mask`), {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "X-Requested-With": "fetch",
        },
      });
      return parseJsonResponse(response, "Failed to clear mask.");
    },
    {
      busyMessage: "Clearing mask...",
      successMessage: "Mask cleared.",
    }
  );
});

controls.clearWorkspaceButton.addEventListener("click", () => {
  clearWorkspace();
  setStatus("Canvas cleared.", "success");
});

controls.sendToI2IButton.addEventListener("click", async () => {
  if (!hasWorkspace()) {
    return;
  }

  try {
    await flushMaskAutosave();
    controls.sendToI2IButton.disabled = true;
    setStatus("Preparing I2I prefill...", "");

    const body = new URLSearchParams();
    body.set("sessionId", state.workspaceId);
    const response = await fetch(apiPath("/canvas-v2/prefill-expand"), {
      method: "POST",
      body,
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
        "X-Requested-With": "fetch",
      },
    });
    const payload = await parseJsonResponse(response, "Failed to send canvas image to I2I.");
    if (!payload.redirectUrl) {
      throw new Error("Missing redirect URL.");
    }
    window.location.href = apiPath(payload.redirectUrl);
  } catch (error) {
    setStatus(String(error?.message || "Failed to send canvas image to I2I."), "danger");
    syncWorkspaceButtons();
  }
});

controls.saveToJobButton.addEventListener("click", async () => {
  if (!hasWorkspace()) {
    return;
  }

  try {
    await flushMaskAutosave();
    controls.saveToJobButton.disabled = true;
    setStatus("Saving edited image back to job...", "");

    const response = await fetch(apiPath(`/canvas-v2/workspace/${encodeURIComponent(state.workspaceId)}/save-to-job`), {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "X-Requested-With": "fetch",
      },
    });
    const payload = await parseJsonResponse(response, "Failed to save the edited image back to the job.");
    if (!payload.jobId) {
      throw new Error("Missing job id.");
    }
    window.location.href = apiPath(`/jobs/${encodeURIComponent(payload.jobId)}`);
  } catch (error) {
    setStatus(String(error?.message || "Failed to save edited image."), "danger");
    syncWorkspaceButtons();
  }
});

controls.downloadButton.addEventListener("click", async () => {
  if (!state.sourceUrl) {
    return;
  }

  try {
    const response = await fetch(state.sourceUrl, { credentials: "same-origin" });
    if (!response.ok) {
      throw new Error("Failed to load current source image.");
    }
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    const baseName = String(state.sourceFileName || "canvas-edit-export.png").replace(/\.[^.]+$/, "");
    anchor.href = url;
    anchor.download = `${baseName || "canvas-edit-export"}.png`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) {
    setStatus(String(error?.message || "Failed to download PNG."), "danger");
  }
});

for (const tabButton of controls.tabButtons) {
  tabButton.addEventListener("click", () => {
    setActiveToolbarTab(tabButton.dataset.canvasV2Tab || "file");
  });
}

window.addEventListener("resize", () => {
  if (!controls.baseImage.naturalWidth || !controls.baseImage.naturalHeight || !hasWorkspace()) {
    return;
  }
  centerStage(controls.baseImage.naturalWidth, controls.baseImage.naturalHeight);
});

updateBrushLabels();
applyViewportCursor();
syncStageVisibility(false);
setActiveToolbarTab(getInitialToolbarTab());
syncQualityTargetMode();
syncWorkspaceButtons();

(async () => {
  const prefillSource = bootstrap.prefillSource || null;
  const hasPrefillRequest = Boolean(prefillSource?.assetUrl);

  if (hasPrefillRequest) {
    window.localStorage.removeItem(LOCAL_WORKSPACE_KEY);
    const prefillLoaded = await bootstrapPrefillSource(prefillSource).catch((error) => {
      setStatus(String(error?.message || "Failed to load prefill source."), "danger");
      return false;
    });
    if (prefillLoaded) {
      clearPrefillQueryFromUrl();
    }
    return;
  }

  const restored = await restoreSavedWorkspaceIfAvailable();
  if (restored) {
    return;
  }
})();

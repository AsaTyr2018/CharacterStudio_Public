const path = require("path");
const paths = require("../config/paths");
const { readJson, writeJson } = require("../lib/fs-utils");

const runtimeStatePath = path.join(paths.dataDir, "runtime-state.json");

function defaultRuntimeState() {
  return {
    currentLoadedCheckpoint: "",
    updatedAt: "",
    adminOnlyMode: {
      active: false,
      enabledByUserId: "",
      enabledByUsername: "",
      enabledAt: "",
    },
    canvasReservation: {
      active: false,
      ownerUserId: "",
      ownerUsername: "",
      reservedAt: "",
    },
  };
}

async function getRuntimeState() {
  const stored = await readJson(runtimeStatePath, defaultRuntimeState());
  return {
    ...defaultRuntimeState(),
    ...stored,
  };
}

async function setCurrentLoadedCheckpoint(checkpoint) {
  const normalizedCheckpoint = String(checkpoint || "").trim();
  const currentState = await getRuntimeState();
  const nextState = {
    ...currentState,
    currentLoadedCheckpoint: normalizedCheckpoint,
    updatedAt: new Date().toISOString(),
  };
  await writeJson(runtimeStatePath, nextState);
  return nextState;
}

async function setAdminOnlyMode(active, user = null) {
  const currentState = await getRuntimeState();
  const nextState = {
    ...currentState,
    adminOnlyMode: {
      active: Boolean(active),
      enabledByUserId: active ? String(user?.id || "").trim() : "",
      enabledByUsername: active ? String(user?.username || "").trim() : "",
      enabledAt: active ? new Date().toISOString() : "",
    },
    updatedAt: new Date().toISOString(),
  };
  await writeJson(runtimeStatePath, nextState);
  return nextState;
}

async function setCanvasReservation(user) {
  const currentState = await getRuntimeState();
  const nextState = {
    ...currentState,
    canvasReservation: {
      active: true,
      ownerUserId: String(user?.id || "").trim(),
      ownerUsername: String(user?.username || "").trim(),
      reservedAt: new Date().toISOString(),
    },
    updatedAt: new Date().toISOString(),
  };
  await writeJson(runtimeStatePath, nextState);
  return nextState;
}

async function clearCanvasReservation() {
  const currentState = await getRuntimeState();
  const nextState = {
    ...currentState,
    canvasReservation: defaultRuntimeState().canvasReservation,
    updatedAt: new Date().toISOString(),
  };
  await writeJson(runtimeStatePath, nextState);
  return nextState;
}

module.exports = {
  clearCanvasReservation,
  getRuntimeState,
  setCurrentLoadedCheckpoint,
  setAdminOnlyMode,
  setCanvasReservation,
};

const { createHash, randomBytes, randomUUID } = require("crypto");
const appConfig = require("../config/app");
const { AppError } = require("../lib/errors");
const { query, hashPassword, verifyPassword } = require("./db");

function parseCookies(headerValue) {
  return String(headerValue || "")
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean)
    .reduce((acc, part) => {
      const index = part.indexOf("=");
      if (index <= 0) {
        return acc;
      }
      const key = part.slice(0, index).trim();
      const value = decodeURIComponent(part.slice(index + 1).trim());
      acc[key] = value;
      return acc;
    }, {});
}

function sha256(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

function serializeCookie(name, value, options = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`];
  if (options.maxAge !== undefined) {
    parts.push(`Max-Age=${Math.max(0, Math.floor(options.maxAge))}`);
  }
  if (options.expires instanceof Date) {
    parts.push(`Expires=${options.expires.toUTCString()}`);
  }
  parts.push(`Path=${options.path || "/"}`);
  if (options.httpOnly !== false) {
    parts.push("HttpOnly");
  }
  if (options.sameSite) {
    parts.push(`SameSite=${options.sameSite}`);
  }
  if (options.secure) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

async function getUserById(userId) {
  const result = await query(
    `SELECT id, username, email, role, can_use_canvas_editor, can_use_image_fusion, can_use_i2v, can_use_i23d, is_active, created_at, updated_at
     FROM users WHERE id = $1 LIMIT 1`,
    [userId]
  );
  return result.rows[0] || null;
}

async function getUserByLogin(login) {
  const normalized = String(login || "").trim().toLowerCase();
  if (!normalized) {
    return null;
  }
  const result = await query(
    `SELECT * FROM users
     WHERE lower(username) = $1 OR lower(email) = $1
     LIMIT 1`,
    [normalized]
  );
  return result.rows[0] || null;
}

async function authenticateUser(login, password) {
  const user = await getUserByLogin(login);
  if (!user || !user.is_active) {
    return null;
  }
  if (!verifyPassword(password, user.password_hash)) {
    return null;
  }
  return {
    id: user.id,
    username: user.username,
    email: user.email,
    role: user.role,
    can_use_canvas_editor: user.can_use_canvas_editor,
    can_use_image_fusion: user.can_use_image_fusion,
    can_use_i2v: user.can_use_i2v,
    can_use_i23d: user.can_use_i23d,
    is_active: user.is_active,
    created_at: user.created_at,
    updated_at: user.updated_at,
  };
}

async function createSession(userId) {
  const rawToken = randomBytes(32).toString("base64url");
  const sessionId = randomUUID();
  const expiresAt = new Date(
    Date.now() + Math.max(1, Number(appConfig.sessionTtlDays) || 7) * 24 * 60 * 60 * 1000
  );
  await query(
    `INSERT INTO sessions (id, user_id, token_hash, expires_at)
     VALUES ($1, $2, $3, $4)`,
    [sessionId, userId, sha256(rawToken), expiresAt.toISOString()]
  );
  return {
    token: rawToken,
    expiresAt,
  };
}

async function getSessionUser(token) {
  const normalized = String(token || "").trim();
  if (!normalized) {
    return null;
  }
  const result = await query(
    `SELECT
       s.id AS session_id,
       s.expires_at,
       u.id,
       u.username,
       u.email,
       u.role,
       u.can_use_canvas_editor,
       u.can_use_image_fusion,
       u.can_use_i2v,
       u.can_use_i23d,
       u.is_active
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1
     LIMIT 1`,
    [sha256(normalized)]
  );
  const row = result.rows[0];
  if (!row) {
    return null;
  }
  if (!row.is_active || new Date(row.expires_at).getTime() <= Date.now()) {
    await query(`DELETE FROM sessions WHERE id = $1`, [row.session_id]);
    return null;
  }
  await query(`UPDATE sessions SET last_seen_at = NOW() WHERE id = $1`, [row.session_id]);
  return {
    id: row.id,
    username: row.username,
    email: row.email,
    role: row.role,
    can_use_canvas_editor: row.can_use_canvas_editor,
    can_use_image_fusion: row.can_use_image_fusion,
    can_use_i2v: row.can_use_i2v,
    can_use_i23d: row.can_use_i23d,
    is_active: row.is_active,
  };
}

async function destroySession(token) {
  const normalized = String(token || "").trim();
  if (!normalized) {
    return;
  }
  await query(`DELETE FROM sessions WHERE token_hash = $1`, [sha256(normalized)]);
}

async function listUsers() {
  const result = await query(
    `SELECT id, username, email, role, can_use_canvas_editor, can_use_image_fusion, can_use_i2v, can_use_i23d, is_active, created_at, updated_at
     FROM users
     ORDER BY created_at ASC`
  );
  return result.rows;
}

async function createUser({
  username,
  email,
  password,
  role = "user",
  canUseCanvasEditor = false,
  canUseImageFusion = false,
  canUseI2V = false,
  canUseI23D = false,
}) {
  const normalizedUsername = String(username || "").trim();
  const normalizedEmail = String(email || "").trim().toLowerCase();
  const normalizedRole = String(role || "user").trim().toLowerCase();
  if (!normalizedUsername || !normalizedEmail || !password) {
    throw new AppError("Username, email and password are required.", 400);
  }
  if (!["admin", "user"].includes(normalizedRole)) {
    throw new AppError("Invalid role.", 400);
  }

  const id = randomUUID();
  await query(
    `INSERT INTO users (id, username, email, password_hash, role, can_use_canvas_editor, can_use_image_fusion, can_use_i2v, can_use_i23d, is_active)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, TRUE)`,
    [
      id,
      normalizedUsername,
      normalizedEmail,
      hashPassword(password),
      normalizedRole,
      Boolean(canUseCanvasEditor) || normalizedRole === "admin",
      Boolean(canUseImageFusion) || normalizedRole === "admin",
      Boolean(canUseI2V) || normalizedRole === "admin",
      Boolean(canUseI23D) || normalizedRole === "admin",
    ]
  );
  return getUserById(id);
}

async function changeOwnPassword({ userId, currentPassword, newPassword, currentSessionToken = "" }) {
  const normalizedUserId = String(userId || "").trim();
  if (!normalizedUserId) {
    throw new AppError("User not found.", 404);
  }
  if (!currentPassword || !newPassword) {
    throw new AppError("Current and new password are required.", 400);
  }
  if (String(newPassword).length < 8) {
    throw new AppError("New password must be at least 8 characters long.", 400);
  }

  const result = await query(
    `SELECT id, password_hash, is_active
     FROM users
     WHERE id = $1
     LIMIT 1`,
    [normalizedUserId]
  );
  const user = result.rows[0];
  if (!user || !user.is_active) {
    throw new AppError("User not found.", 404);
  }
  if (!verifyPassword(currentPassword, user.password_hash)) {
    throw new AppError("Current password is incorrect.", 400);
  }

  await query(
    `UPDATE users
     SET password_hash = $1, updated_at = NOW()
     WHERE id = $2`,
    [hashPassword(newPassword), normalizedUserId]
  );

  if (currentSessionToken) {
    await query(
      `DELETE FROM sessions
       WHERE user_id = $1 AND token_hash <> $2`,
      [normalizedUserId, sha256(currentSessionToken)]
    );
    return;
  }

  await query(`DELETE FROM sessions WHERE user_id = $1`, [normalizedUserId]);
}

async function updateUser(userId, { role, isActive, canUseCanvasEditor, canUseImageFusion, canUseI2V, canUseI23D }) {
  const patches = [];
  const params = [];
  let normalizedRole;
  if (role !== undefined) {
    normalizedRole = String(role || "").trim().toLowerCase();
    if (!["admin", "user"].includes(normalizedRole)) {
      throw new AppError("Invalid role.", 400);
    }
    params.push(normalizedRole);
    patches.push(`role = $${params.length}`);
  }
  if (canUseCanvasEditor !== undefined) {
    params.push(Boolean(canUseCanvasEditor));
    patches.push(`can_use_canvas_editor = $${params.length}`);
  }
  if (canUseImageFusion !== undefined) {
    params.push(Boolean(canUseImageFusion));
    patches.push(`can_use_image_fusion = $${params.length}`);
  }
  if (canUseI2V !== undefined) {
    params.push(Boolean(canUseI2V));
    patches.push(`can_use_i2v = $${params.length}`);
  }
  if (canUseI23D !== undefined) {
    params.push(Boolean(canUseI23D));
    patches.push(`can_use_i23d = $${params.length}`);
  }
  if (isActive !== undefined) {
    params.push(Boolean(isActive));
    patches.push(`is_active = $${params.length}`);
  }
  if (patches.length === 0) {
    return getUserById(userId);
  }
  params.push(userId);
  await query(
    `UPDATE users SET ${patches.join(", ")}, updated_at = NOW() WHERE id = $${params.length}`,
    params
  );
  if (normalizedRole === "admin") {
    await query(
      `UPDATE users
       SET can_use_canvas_editor = TRUE, can_use_image_fusion = TRUE, can_use_i2v = TRUE, can_use_i23d = TRUE, updated_at = NOW()
       WHERE id = $1`,
      [userId]
    );
  }
  return getUserById(userId);
}

async function loadAuthContext(req) {
  const cookies = parseCookies(req.headers.cookie || "");
  const token = cookies[appConfig.sessionCookieName] || "";
  const user = await getSessionUser(token);
  return {
    token,
    user,
  };
}

function setSessionCookie(res, token, expiresAt) {
  res.setHeader(
    "Set-Cookie",
    serializeCookie(appConfig.sessionCookieName, token, {
      httpOnly: true,
      sameSite: "Lax",
      secure: true,
      path: "/",
      expires: expiresAt,
      maxAge: Math.max(1, Math.floor((expiresAt.getTime() - Date.now()) / 1000)),
    })
  );
}

function clearSessionCookie(res) {
  res.setHeader(
    "Set-Cookie",
    serializeCookie(appConfig.sessionCookieName, "", {
      httpOnly: true,
      sameSite: "Lax",
      secure: true,
      path: "/",
      expires: new Date(0),
      maxAge: 0,
    })
  );
}

function requireAuth(req, res, next) {
  if (req.currentUser) {
    return next();
  }
  if (String(req.get("X-Requested-With") || "").toLowerCase() === "fetch") {
    return next(new AppError("Authentication required.", 401));
  }
  return res.redirect(`/login?next=${encodeURIComponent(req.originalUrl || "/")}`);
}

function requireAdmin(req, res, next) {
  if (req.currentUser?.role === "admin") {
    return next();
  }
  return next(new AppError("Administrator access required.", 403));
}

function canUseCanvasEditor(user) {
  return Boolean(user && (user.role === "admin" || user.can_use_canvas_editor));
}

function canUseImageFusion(user) {
  return Boolean(user && (user.role === "admin" || user.can_use_image_fusion));
}

function canUseI2V(user) {
  return Boolean(user && (user.role === "admin" || user.can_use_i2v));
}

function canUseI23D(user) {
  return Boolean(user && (user.role === "admin" || user.can_use_i23d));
}

function requireCanvasAccess(req, res, next) {
  if (canUseCanvasEditor(req.currentUser)) {
    return next();
  }
  return next(new AppError("Canvas access required.", 403));
}

function requireImageFusionAccess(req, res, next) {
  if (canUseImageFusion(req.currentUser)) {
    return next();
  }
  return next(new AppError("ImageFusion access required.", 403));
}

function requireI2VAccess(req, res, next) {
  if (canUseI2V(req.currentUser)) {
    return next();
  }
  return next(new AppError("I2V access required.", 403));
}

function requireI23DAccess(req, res, next) {
  if (canUseI23D(req.currentUser)) {
    return next();
  }
  return next(new AppError("3D access required.", 403));
}

module.exports = {
  authenticateUser,
  canUseCanvasEditor,
  canUseImageFusion,
  canUseI2V,
  canUseI23D,
  changeOwnPassword,
  createSession,
  destroySession,
  loadAuthContext,
  setSessionCookie,
  clearSessionCookie,
  requireAuth,
  requireAdmin,
  requireCanvasAccess,
  requireImageFusionAccess,
  requireI2VAccess,
  requireI23DAccess,
  listUsers,
  createUser,
  updateUser,
};

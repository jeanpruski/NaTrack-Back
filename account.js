const bcrypt = require("bcryptjs");
const { randomUUID } = require("node:crypto");

const publicFields =
  "u.id, u.name, u.description, u.avg_distance_m, u.preferred_sport, u.is_bot, " +
  "u.shoe_name, DATE_FORMAT(u.shoe_start_date, '%Y-%m-%d') AS shoe_start_date, u.shoe_target_km, " +
  "s.profile_slug AS slug, COALESCE(s.shoe_initial_m,0) AS shoe_initial_m";
const source = " FROM users u LEFT JOIN account_settings s ON s.user_id = u.id ";
const privateFields =
  "SELECT " +
  publicFields +
  ", u.email, u.role, u.tracker_active, u.publish_synced_stats, " +
  "s.avatar, s.avatar_public, s.avatar_version, COALESCE(s.auth_version,0) AS auth_version";

// Le rôle vient de la base. L’identifiant du gestionnaire est fixé côté hébergement.
function canManageSessions(user) {
  return !!process.env.NATRACK_ACTIVITY_ADMIN_ID && user?.role === "admin" &&
    String(user.id) === process.env.NATRACK_ACTIVITY_ADMIN_ID;
}

function userDetails({ password_hash, auth_version, avatar, ...row }) {
  return {
    ...row,
    can_manage_sessions: !!row.tracker_active && !row.is_bot && canManageSessions(row),
    avatar: avatar ? "data:image/jpeg;base64," + avatar.toString("base64") : null,
    avatar_public: !!row.avatar_public,
    tracker_active: !!row.tracker_active,
    is_bot: !!row.is_bot,
    publish_synced_stats: !!row.tracker_active && !!row.publish_synced_stats,
  };
}

function slugFor(user) {
  return (
    user.slug ||
    user.name
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^A-Za-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .toLowerCase() ||
    user.id
  );
}

function fail(status, code) {
  throw Object.assign(new Error(code), { accountStatus: status });
}

function label(value, max) {
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]/.test(value)) fail(400, "invalid_label");
  const clean = value.normalize("NFC").trim().replace(/\s+/g, " ");
  if (!clean || Array.from(clean).length > max) fail(400, "invalid_label");
  return clean;
}

function profileFields(input) {
  const name = label(input?.name, 32);
  if (!/[\p{L}\p{N}]/u.test(name)) fail(400, "invalid_name");
  if (!["walk", "run", "swim", "strength"].includes(input.preferred_sport)) fail(400, "invalid_sport");
  return { name, preferred_sport: input.preferred_sport };
}

function shoeFields(input) {
  if (input?.clear === true) return { shoe_name: null, shoe_start_date: null, shoe_target_km: null };
  const shoe_name = label(input?.shoe_name, 100);
  const { shoe_start_date, shoe_target_km, shoe_initial_m = 0 } = input;
  if (
    typeof shoe_start_date !== "string" ||
    !/^[1-9]\d{3}-\d\d-\d\d$/.test(shoe_start_date) ||
    !Number.isFinite(Date.parse(shoe_start_date)) ||
    new Date(shoe_start_date).toISOString().slice(0, 10) !== shoe_start_date
  )
    fail(400, "invalid_date");
  if (
    !Number.isInteger(shoe_target_km) ||
    shoe_target_km < 1 ||
    shoe_target_km > 100000 ||
    !Number.isInteger(shoe_initial_m) ||
    shoe_initial_m < 0 ||
    shoe_initial_m > 100000000
  )
    fail(400, "invalid_distance");
  return { shoe_name, shoe_start_date, shoe_target_km };
}

// La photo est un aperçu JPEG produit sur l'appareil. Ne pas accepter de chemins,
// d'URL, de données de localisation ou de métadonnées provenant de l'original.
function photoBytes(data) {
  if (data === null) return null;
  const prefix = "data:image/jpeg;base64,";
  if (typeof data !== "string" || !data.startsWith(prefix) || data.length > 88000) fail(400, "invalid_photo");
  const encoded = data.slice(prefix.length);
  const bytes = Buffer.from(encoded, "base64");
  if (
    bytes.length < 80 ||
    bytes.length > 65535 ||
    bytes.toString("base64") !== encoded ||
    bytes.readUInt16BE(0) !== 0xffd8 ||
    bytes.readUInt16BE(bytes.length - 2) !== 0xffd9
  )
    fail(400, "invalid_photo");
  let frame = false;
  const parts = [bytes.subarray(0, 2)];
  for (let i = 2; i + 4 < bytes.length;) {
    if (bytes[i] !== 255) break;
    const marker = bytes[i + 1];
    const length = bytes.readUInt16BE(i + 2);
    if (length < 2 || i + 2 + length > bytes.length - 2) break;
    if (marker === 0xda && frame && length >= 6) return Buffer.concat([...parts, bytes.subarray(i)]);
    if (marker === 0xc0 || marker === 0xc2) {
      if (length < 11) break;
      const w = bytes.readUInt16BE(i + 7),
        h = bytes.readUInt16BE(i + 5);
      if (!w || !h || w > 720 || h > 720) break;
      frame = true;
    }
    if ((marker < 0xe1 || marker > 0xef) && marker !== 0xfe) parts.push(bytes.subarray(i, i + 2 + length));
    i += 2 + length;
  }
  fail(400, "invalid_photo");
}

async function currentUser(pool, id) {
  const [[user]] = await pool.query(privateFields + source + "WHERE u.id = ? AND COALESCE(u.is_bot,0) = 0", [
    id,
  ]);
  if (!user) fail(401, "unauthorized");
  return user;
}

async function sessionActive(pool, payload) {
  const [[user]] = await pool.query(
    "SELECT COALESCE(s.auth_version,0) AS version" + source + "WHERE u.id = ? AND COALESCE(u.is_bot,0) = 0",
    [payload.id],
  );
  return !!user && Number(user.version) === (payload.version ?? 0);
}

async function changePassword(db, user, input, signToken) {
  const { currentPassword, newPassword } = input || {};
  if (
    typeof currentPassword !== "string" ||
    !currentPassword ||
    typeof newPassword !== "string" ||
    Array.from(newPassword).length < 12 ||
    Buffer.byteLength(newPassword) > 72 ||
    newPassword === currentPassword ||
    !newPassword.trim()
  )
    fail(400, "invalid_password");
  if (!(await bcrypt.compare(currentPassword, user.password_hash))) fail(403, "wrong_password");
  const password = await bcrypt.hash(newPassword, 12);
  await db.query("UPDATE users SET password_hash = ? WHERE id = ?", [password, user.id]);
  await db.query("UPDATE account_settings SET auth_version = auth_version + 1 WHERE user_id = ?", [user.id]);
  const token = signToken({ ...user, auth_version: Number(user.auth_version) + 1 });
  if (!token) fail(500, "missing_jwt_secret");
  return { token };
}

async function saveAccount(pool, identity, section, input, signToken) {
  const db = await pool.getConnection();
  try {
    await db.beginTransaction();
    const [[user]] = await db.query(
      privateFields + ", u.password_hash" + source + "WHERE u.id = ? AND COALESCE(u.is_bot,0) = 0 FOR UPDATE",
      [identity.id],
    );
    if (!user || Number(user.auth_version) !== (identity.version ?? 0)) fail(401, "unauthorized");
    await db.query(
      "INSERT INTO account_settings (user_id) VALUES (?) ON DUPLICATE KEY UPDATE user_id = user_id",
      [user.id],
    );
    let response;
    if (section === "password") {
      response = await changePassword(db, user, input, signToken);
    } else {
      const profile = section === "profile";
      const fields = profile ? profileFields(input) : shoeFields(input);
      const settings = profile
        ? { profile_slug: slugFor(user) }
        : { shoe_initial_m: input.clear === true ? 0 : (input.shoe_initial_m ?? 0) };
      if (profile && fields.name !== user.name) {
        const [duplicates] = await db.query(
          "SELECT id FROM users WHERE name = ? AND id <> ? LIMIT 1 FOR UPDATE",
          [fields.name, user.id],
        );
        if (duplicates.length) fail(409, "name_taken");
      }
      if (profile) {
        if (input.photo !== undefined) {
          settings.avatar = photoBytes(input.photo);
          settings.avatar_version = settings.avatar ? randomUUID() : null;
        }
        const hasPhoto = input.photo === undefined ? !!user.avatar : !!settings.avatar;
        settings.avatar_public = hasPhoto && !!user.tracker_active && input.avatar_public === true;
      }
      await db.query("UPDATE users SET ? WHERE id = ?", [fields, user.id]);
      await db.query("UPDATE account_settings SET ? WHERE user_id = ?", [settings, user.id]);
      response = { user: userDetails(await currentUser(db, user.id)) };
    }
    await db.commit();
    return response;
  } catch (error) {
    await db.rollback();
    if (error.code === "ER_DUP_ENTRY") fail(409, "name_taken");
    throw error;
  } finally {
    db.release();
  }
}

function registerAccount(api, pool, auth, signToken) {
  const handle = (fn) => async (req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    try {
      await fn(req, res);
    } catch (error) {
      if (error.accountStatus) return res.status(error.accountStatus).json({ error: error.message });
      next(error);
    }
  };
  api.post(
    "/auth/login",
    handle(async (req, res) => {
      const { email, password } = req.body || {};
      if (typeof email !== "string" || typeof password !== "string" || !password)
        fail(400, "missing_credentials");
      const [[user]] = await pool.query(
        privateFields + ", u.password_hash" + source + "WHERE u.email = ? LIMIT 1",
        [email.trim().toLowerCase()],
      );
      if (!user || user.is_bot || !(await bcrypt.compare(password, user.password_hash)))
        fail(401, "invalid_credentials");
      const token = signToken(user);
      if (!token) fail(500, "missing_jwt_secret");
      res.json({ token, user: userDetails(user) });
    }),
  );
  api.get(
    "/auth/me",
    auth,
    handle(async (req, res) => {
      res.json({ user: userDetails(await currentUser(pool, req.user.id)) });
    }),
  );
  for (const section of ["profile", "shoes", "password"]) {
    api.put(
      "/me/" + section,
      auth,
      handle(async (req, res) => {
        res.json(await saveAccount(pool, req.user, section, req.body, signToken));
      }),
    );
  }
  api.get(
    "/users/public",
    handle(async (_req, res) => {
      const [rows] = await pool.query(
        "SELECT " +
          publicFields +
          ", u.created_at, IF(s.avatar_public=1,s.avatar_version,NULL) AS avatar_version" +
          source +
          "WHERE COALESCE(u.is_bot,0)=0 AND u.tracker_active=1 ORDER BY u.name",
      );
      res.json(rows);
    }),
  );
  api.get(
    "/users/:userId/avatar/:version",
    handle(async (req, res) => {
      const { userId, version } = req.params;
      const [[image]] = await pool.query(
        "SELECT s.avatar AS data" +
          source +
          "WHERE u.id=? AND u.tracker_active=1 AND COALESCE(u.is_bot,0)=0 AND s.avatar_public=1 AND s.avatar_version=?",
        [userId, version],
      );
      if (!image?.data) fail(404, "not_found");
      res.set("X-Content-Type-Options", "nosniff");
      res.set("Content-Security-Policy", "default-src 'none'; sandbox");
      res.type("image/jpeg").send(image.data);
    }),
  );
}

module.exports = {
  registerAccount,
  canManageSessions,
  sessionActive,
  profileFields,
  shoeFields,
  slugFor,
  photoBytes,
  userDetails,
  saveAccount,
};

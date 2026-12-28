// app.js — API NaTrack (Express + MariaDB) + auth (JWT)
// -----------------------------------------------------
require("dotenv").config();

const express = require("express");
const cors = require("cors");
const { v4: uuidv4 } = require("uuid");
const mysql = require("mysql2/promise");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");

const app = express();
const PORT = process.env.PORT || 3001;
const JWT_SECRET = process.env.JWT_SECRET || "";
const STRAVA_CLIENT_ID = process.env.STRAVA_CLIENT_ID || "";
const STRAVA_CLIENT_SECRET = process.env.STRAVA_CLIENT_SECRET || "";
const STRAVA_REDIRECT_URI = process.env.STRAVA_REDIRECT_URI || "";
const STRAVA_WEBHOOK_VERIFY_TOKEN = process.env.STRAVA_WEBHOOK_VERIFY_TOKEN || "";
const STRAVA_POST_AUTH_REDIRECT =
  process.env.STRAVA_POST_AUTH_REDIRECT ||
  (process.env.CORS_ORIGIN || "").split(",").map((s) => s.trim()).filter(Boolean)[0] ||
  "";

/* =========================
   CORS (prod + dev)
   - Exemple: CORS_ORIGIN="https://natrack.prjski.com,http://localhost:3000"
   ========================= */
const WHITELIST = (process.env.CORS_ORIGIN || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const corsOptions = {
  origin(origin, cb) {
    if (!origin) return cb(null, true);
    if (WHITELIST.length === 0 || WHITELIST.includes(origin)) return cb(null, true);
    return cb(null, false);
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "X-API-Key"],
};

app.use(cors(corsOptions));
app.options("*", cors(corsOptions));

app.use(express.json());

/* =========================
   MySQL pool
   ========================= */
const pool = mysql.createPool({
  host: process.env.DB_HOST || "localhost",
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  socketPath: process.env.DB_SOCKET || undefined,
  waitForConnections: true,
  connectionLimit: 10,
  enableKeepAlive: true,
});

/* =========================
   Auth helpers (JWT)
   ========================= */
function getBearerToken(req) {
  const header = req.get("authorization") || "";
  if (header.startsWith("Bearer ")) return header.slice(7);
  return null;
}

function signToken(user) {
  if (!JWT_SECRET) return null;
  return jwt.sign({ id: user.id, role: user.role, email: user.email }, JWT_SECRET, {
    expiresIn: "14d",
  });
}

function requireAuth(req, res, next) {
  try {
    const token = getBearerToken(req);
    if (!token) return res.status(401).json({ error: "unauthorized" });
    if (!JWT_SECRET) return res.status(500).json({ error: "missing_jwt_secret" });
    const payload = jwt.verify(token, JWT_SECRET);
    if (!payload.id) return res.status(401).json({ error: "unauthorized" });
    req.user = payload;
    return next();
  } catch (e) {
    return res.status(401).json({ error: "unauthorized" });
  }
}

async function requireAdmin(req, res, next) {
  if (req.user?.role !== "admin") return res.status(403).json({ error: "forbidden" });
  try {
    // Révocation immédiate, même avec un jeton émis avant le changement de rôle.
    const [[admin]] = await pool.query(
      "SELECT id FROM users WHERE id = ? AND role = 'admin' AND tracker_active = 1 AND COALESCE(is_bot,0) = 0",
      [req.user.id]
    );
    if (!admin) return res.status(403).json({ error: "forbidden" });
    next();
  } catch (error) {
    next(error);
  }
}

const { registerSessions, publicSessionWhere } = require("./sessions");
const { registerStravaActivities } = require("./strava-activities");

function createStravaState(userId) {
  if (!JWT_SECRET) return null;
  return jwt.sign({ strava_user_id: userId }, JWT_SECRET, { expiresIn: "10m" });
}

function parseStravaState(state) {
  if (!JWT_SECRET) return null;
  try {
    const payload = jwt.verify(state, JWT_SECRET);
    return payload?.strava_user_id || null;
  } catch {
    return null;
  }
}

async function stravaTokenRequest(params) {
  const res = await fetch("https://www.strava.com/oauth/token", {
    signal: AbortSignal.timeout(10000),
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
  });
  const data = await res.json();
  if (!res.ok) {
    const msg = data?.message || "strava_token_error";
    throw Object.assign(new Error(msg), { status: res.status === 400 ? 401 : res.status });
  }
  return data;
}

async function exchangeStravaCode({ code, state }) {
  if (!code || !state) throw new Error("missing_code_or_state");
  if (!STRAVA_CLIENT_ID || !STRAVA_CLIENT_SECRET) throw new Error("missing_strava_config");
  const userId = parseStravaState(state);
  if (!userId) throw new Error("invalid_state");
  const tokenData = await stravaTokenRequest({
    client_id: STRAVA_CLIENT_ID,
    client_secret: STRAVA_CLIENT_SECRET,
    code,
    grant_type: "authorization_code",
  });
  const athleteId = tokenData?.athlete?.id;
  if (!athleteId) throw new Error("missing_athlete");
  await upsertStravaAccount({
    userId,
    athleteId,
    accessToken: tokenData.access_token,
    refreshToken: tokenData.refresh_token,
    expiresAt: tokenData.expires_at,
  });
  return { userId, athleteId };
}

async function upsertStravaAccount({ userId, athleteId, accessToken, refreshToken, expiresAt }) {
  const [accounts] = await pool.query(
    "SELECT user_id FROM strava_accounts WHERE athlete_id = ? LIMIT 1", [athleteId]
  );
  if (accounts.length && String(accounts[0].user_id) !== String(userId)) throw new Error("athlete_already_connected");
  const values = { athlete_id: athleteId, access_token: accessToken, refresh_token: refreshToken, expires_at: expiresAt };
  const [result] = await pool.query("UPDATE strava_accounts SET ?, updated_at = NOW() WHERE user_id = ?", [values, userId]);
  if (!result.affectedRows) await pool.query("INSERT INTO strava_accounts SET ?", { user_id: userId, ...values });
  await pool.query("DELETE FROM import_reviews WHERE user_id = ? AND athlete_id <> ? AND payload IS NOT NULL", [userId, athleteId]);
  await pool.query("DELETE FROM route_access WHERE owner_id = ? AND athlete_id <> ?", [userId, athleteId]);
}

async function getStravaAccountByAthlete(athleteId) {
  const [rows] = await pool.query(
    "SELECT user_id, athlete_id, access_token, refresh_token, expires_at " +
      "FROM strava_accounts WHERE athlete_id = ? LIMIT 1",
    [athleteId]
  );
  return rows?.[0] || null;
}

async function getStravaAccountByUser(userId) {
  const [rows] = await pool.query(
    "SELECT user_id, athlete_id, access_token, refresh_token, expires_at " +
      "FROM strava_accounts WHERE user_id = ? LIMIT 1",
    [userId]
  );
  return rows?.[0] || null;
}

async function ensureStravaAccessByAthlete(athleteId) {
  const account = await getStravaAccountByAthlete(athleteId);
  if (!account) return null;
  const now = Math.floor(Date.now() / 1000);
  if (account.expires_at && Number(account.expires_at) > now + 60) return account;
  if (!STRAVA_CLIENT_ID || !STRAVA_CLIENT_SECRET || !account.refresh_token) return account;
  const refreshed = await stravaTokenRequest({
    client_id: STRAVA_CLIENT_ID,
    client_secret: STRAVA_CLIENT_SECRET,
    grant_type: "refresh_token",
    refresh_token: account.refresh_token,
  });
  if (refreshed.athlete?.id && String(refreshed.athlete.id) !== String(account.athlete_id)) return null;
  // Ne jamais rétablir une connexion supprimée pendant le renouvellement du jeton.
  const [result] = await pool.query(
    "UPDATE strava_accounts SET access_token = ?, refresh_token = ?, expires_at = ?, updated_at = NOW() " +
      "WHERE user_id = ? AND athlete_id = ? AND refresh_token = ?",
    [refreshed.access_token, refreshed.refresh_token, refreshed.expires_at,
      account.user_id, account.athlete_id, account.refresh_token]
  );
  if (!result.affectedRows) return null;
  return {
    user_id: account.user_id,
    athlete_id: account.athlete_id,
    access_token: refreshed.access_token,
    refresh_token: refreshed.refresh_token,
    expires_at: refreshed.expires_at,
  };
}

async function getActiveSeasonInfo() {
  const [rows] = await pool.query(
    "SELECT season_number, DATE_FORMAT(start_date, '%Y-%m-%d') AS start_date " +
      "FROM seasons WHERE start_date <= CURDATE() " +
      "ORDER BY start_date DESC, season_number DESC LIMIT 1"
  );
  const active = rows?.[0] || { season_number: null, start_date: null };
  if (active.start_date) {
    const [nextRows] = await pool.query(
      "SELECT DATE_FORMAT(start_date, '%Y-%m-%d') AS start_date FROM seasons " +
        "WHERE start_date > ? ORDER BY start_date ASC LIMIT 1",
      [active.start_date]
    );
    active.next_start_date = nextRows?.[0]?.start_date || null;
  } else {
    active.next_start_date = null;
  }
  return active;
}

/* =========================
   Bloquer la navigation directe (GET document) => 204
   ========================= */
function blockBrowserNav(req, res, next) {
  try {
    if (req.method === "GET" && req.path !== "/health") {
      if (req.path === "/strava/callback" || req.path === "/strava/webhook") {
        return next();
      }
      const dest = (req.get("sec-fetch-dest") || "").toLowerCase();
      const mode = (req.get("sec-fetch-mode") || "").toLowerCase();
      const accept = (req.get("accept") || "").toLowerCase();

      const isDocumentNav =
        mode === "navigate" ||
        dest === "document" ||
        (accept.includes("text/html") && !accept.includes("application/json"));

      if (isDocumentNav) {
        return res.status(204).end();
      }
    }
  } catch (e) {
    console.error("blockBrowserNav error:", e);
  }
  return next();
}

/* =========================
   Router API
   ========================= */
const api = express.Router();

/* =========================
   News (événements spéciaux)
   ========================= */
api.get("/news", async (req, res) => {
  try {
    const limitRaw = Number(req.query.limit);
    const offsetRaw = Number(req.query.offset);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 50) : null;
    const offset = Number.isFinite(offsetRaw) && offsetRaw >= 0 ? offsetRaw : 0;
    const baseSql =
      "SELECT id, title, subtitle, city, image_url, image_focus_y, link_url, show_event_date, " +
      "DATE_FORMAT(event_date, '%Y-%m-%d') AS event_date, " +
      "DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s') AS created_at " +
      "FROM news_items ORDER BY created_at DESC, event_date DESC";
    const [rows] = limit
      ? await pool.query(`${baseSql} LIMIT ? OFFSET ?`, [limit, offset])
      : await pool.query(baseSql);
    res.json(Array.isArray(rows) ? rows : []);
  } catch (e) {
    console.error("GET /news error:", e);
    res.status(500).json({ error: "news_error" });
  }
});
api.use(blockBrowserNav);

// Healthcheck DB + app
api.get("/health", async (_req, res) => {
  try {
    const [rows] = await pool.query("SELECT 1 AS ok");
    res.json({ ok: true, db: rows?.[0]?.ok === 1 });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Login email/mot de passe
api.post("/auth/login", async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (!email || !password) return res.status(400).json({ error: "missing_credentials" });

    const [rows] = await pool.query(
      "SELECT id, email, name, description, avg_distance_m, role, password_hash, shoe_name, preferred_sport, tracker_active, publish_synced_stats, is_bot, " +
        "DATE_FORMAT(shoe_start_date, '%Y-%m-%d') AS shoe_start_date, " +
        "shoe_target_km FROM users WHERE email = ? LIMIT 1",
      [String(email).trim().toLowerCase()]
    );

    const user = rows?.[0];
    if (!user) return res.status(401).json({ error: "invalid_credentials" });

    if (user.is_bot) return res.status(403).json({ error: "bot_account" });

    const ok = await bcrypt.compare(String(password), user.password_hash);
    if (!ok) return res.status(401).json({ error: "invalid_credentials" });

    const token = signToken(user);
    if (!token) return res.status(500).json({ error: "missing_jwt_secret" });

    res.json({
      token,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        preferred_sport: user.preferred_sport,
        tracker_active: !!user.tracker_active,
        publish_synced_stats: !!user.tracker_active && !!user.publish_synced_stats,
        avg_distance_m: user.avg_distance_m ?? null,
        description: user.description || null,
        role: user.role,
        is_bot: !!user.is_bot,
        shoe_name: user.shoe_name || null,
        shoe_start_date: user.shoe_start_date || null,
        shoe_target_km: user.shoe_target_km ?? null,
      },
    });
  } catch (e) {
    console.error("POST /auth/login error:", e);
    res.status(500).json({ error: e.message });
  }
});

// Strava OAuth connect
api.get("/strava/connect", requireAuth, (req, res) => {
  if (!STRAVA_CLIENT_ID || !STRAVA_REDIRECT_URI) {
    return res.status(500).json({ error: "missing_strava_config" });
  }
  const state = createStravaState(req.user.id);
  if (!state) return res.status(500).json({ error: "missing_jwt_secret" });
  const params = new URLSearchParams({
    client_id: STRAVA_CLIENT_ID,
    redirect_uri: STRAVA_REDIRECT_URI,
    response_type: "code",
    approval_prompt: req.query.reauthorize === "1" ? "force" : "auto",
    scope: "activity:read_all",
    state,
  });
  const url = `https://www.strava.com/oauth/authorize?${params.toString()}`;
  if (String(req.query?.redirect) === "1") return res.redirect(url);
  return res.json({ url });
});

// Strava status (user)
api.get("/strava/status", requireAuth, async (req, res) => {
  try {
    const account = await getStravaAccountByUser(req.user.id);
    if (!account) return res.json({ connected: false });
    res.json({
      connected: true,
      athlete_id: account.athlete_id,
      expires_at: account.expires_at,
    });
  } catch (e) {
    console.error("GET /strava/status error:", e);
    res.status(500).json({ error: "strava_status_error" });
  }
});

// Strava disconnect (user)
api.post("/strava/disconnect", requireAuth, async (req, res) => {
  try {
    await pool.query(
      `DELETE a, r, pending FROM strava_accounts a
       LEFT JOIN route_access r ON r.owner_id = a.user_id
       LEFT JOIN import_reviews pending ON pending.user_id = a.user_id AND pending.athlete_id IS NOT NULL AND pending.payload IS NOT NULL
       WHERE a.user_id = ?`,
      [req.user.id]
    );
    res.json({ disconnected: true });
  } catch (e) {
    console.error("POST /strava/disconnect error:", e);
    res.status(500).json({ error: "strava_disconnect_error" });
  }
});

// Strava import logs (user)
api.get("/strava/logs", requireAuth, async (req, res) => {
  try {
    const limit = Math.min(Number(req.query?.limit) || 10, 50);
    const [rows] = await pool.query(
      "SELECT id, DATE_FORMAT(date, '%Y-%m-%d') AS date, distance, type, duration_s, CAST(strava_activity_id AS CHAR) AS strava_activity_id, " +
        "DATE_FORMAT(start_datetime, '%Y-%m-%d %H:%i:%s') AS start_datetime, " +
        "DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s') AS created_at " +
        "FROM sessions WHERE user_id = ? AND strava_activity_id IS NOT NULL " +
        "ORDER BY COALESCE(start_datetime, created_at, date) DESC LIMIT ?",
      [req.user.id, limit]
    );
    res.json(rows || []);
  } catch (e) {
    console.error("GET /strava/logs error:", e);
    res.status(500).json({ error: "strava_logs_error" });
  }
});

// Strava OAuth callback
api.get("/strava/callback", async (req, res) => {
  try {
    const code = req.query?.code;
    const state = req.query?.state;
    await exchangeStravaCode({ code, state });
    if (STRAVA_POST_AUTH_REDIRECT) {
      const sep = STRAVA_POST_AUTH_REDIRECT.includes("?") ? "&" : "?";
      return res.redirect(`${STRAVA_POST_AUTH_REDIRECT}${sep}strava=connected`);
    }
    return res.json({ connected: true });
  } catch (e) {
    console.error("GET /strava/callback error:", e);
    if (STRAVA_POST_AUTH_REDIRECT) {
      const sep = STRAVA_POST_AUTH_REDIRECT.includes("?") ? "&" : "?";
      return res.redirect(`${STRAVA_POST_AUTH_REDIRECT}${sep}strava=error`);
    }
    return res.status(500).json({ error: "strava_callback_error" });
  }
});

// Strava exchange (manual finalize)
api.post("/strava/exchange", requireAuth, async (req, res) => {
  try {
    const code = req.body?.code;
    const state = req.body?.state;
    const userId = parseStravaState(state);
    if (!userId) return res.status(401).json({ error: "invalid_state" });
    if (String(userId) !== String(req.user.id)) return res.status(403).json({ error: "forbidden" });
    const result = await exchangeStravaCode({ code, state });
    res.json({ connected: true, athlete_id: result.athleteId });
  } catch (e) {
    console.error("POST /strava/exchange error:", e);
    res.status(500).json({ error: e.message || "strava_exchange_error" });
  }
});

// Strava Webhook verification
api.get("/strava/webhook", (req, res) => {
  const mode = req.query?.["hub.mode"];
  const token = req.query?.["hub.verify_token"];
  const challenge = req.query?.["hub.challenge"];
  if (mode === "subscribe" && token && token === STRAVA_WEBHOOK_VERIFY_TOKEN) {
    return res.json({ "hub.challenge": challenge });
  }
  return res.status(403).json({ error: "forbidden" });
});

registerStravaActivities(api, {
  pool, requireAuth, requireAdmin, getStravaAccountByUser, ensureStravaAccessByAthlete,
  subscriptionId: process.env.STRAVA_WEBHOOK_SUBSCRIPTION_ID,
});

// Infos user courant
api.get("/auth/me", requireAuth, async (req, res) => {
  try {
    const [rows] = await pool.query(
      "SELECT id, email, name, description, avg_distance_m, role, shoe_name, preferred_sport, tracker_active, publish_synced_stats, is_bot, " +
        "DATE_FORMAT(shoe_start_date, '%Y-%m-%d') AS shoe_start_date, " +
        "shoe_target_km FROM users WHERE id = ? LIMIT 1",
      [req.user.id]
    );
    const user = rows?.[0];
    if (!user) return res.status(404).json({ error: "not_found" });
    res.json({
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        preferred_sport: user.preferred_sport,
        tracker_active: !!user.tracker_active,
        publish_synced_stats: !!user.tracker_active && !!user.publish_synced_stats,
        avg_distance_m: user.avg_distance_m ?? null,
        description: user.description || null,
        role: user.role,
        is_bot: !!user.is_bot,
        shoe_name: user.shoe_name || null,
        shoe_start_date: user.shoe_start_date || null,
        shoe_target_km: user.shoe_target_km ?? null,
      },
    });
  } catch (e) {
    console.error("GET /auth/me error:", e);
    res.status(500).json({ error: e.message });
  }
});

// Compat: check auth (ancien endpoint)
api.get("/auth/check", requireAuth, (_req, res) => {
  res.json({ ok: true });
});

registerSessions(api, pool, requireAuth, requireAdmin);

// Likes des sessions du user courant
api.get("/me/session-likes", requireAuth, async (req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT l.session_id FROM session_likes l JOIN sessions s ON s.id = l.session_id JOIN users u ON u.id = s.user_id WHERE l.user_id = ? AND ${publicSessionWhere}`,
      [req.user.id]
    );
    res.json(rows.map((r) => r.session_id));
  } catch (e) {
    console.error("GET /me/session-likes error:", e);
    res.status(500).json({ error: e.message });
  }
});

// Like / unlike d'une session
api.post("/sessions/:id/like", requireAuth, async (req, res) => {
  try {
    const sessionId = req.params?.id;
    if (!sessionId) return res.status(400).json({ error: "session_id requis" });

    const [sessionRows] = await pool.query(`SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ? AND ${publicSessionWhere} LIMIT 1`, [sessionId]);
    if (!sessionRows?.length) return res.status(404).json({ error: "session introuvable" });

    if (String(sessionRows[0].user_id) === String(req.user.id)) {
      return res.status(403).json({ error: "auto-like interdit" });
    }

    const [likeRows] = await pool.query(
      "SELECT id FROM session_likes WHERE session_id = ? AND user_id = ? LIMIT 1",
      [sessionId, req.user.id]
    );

    let liked = false;
    if (likeRows?.length) {
      await pool.query("DELETE FROM session_likes WHERE id = ?", [likeRows[0].id]);
      liked = false;
    } else {
      await pool.query(
        "INSERT INTO session_likes (id, session_id, user_id) VALUES (?, ?, ?)",
        [uuidv4(), sessionId, req.user.id]
      );
      liked = true;
    }

    const [countRows] = await pool.query(
      "SELECT COUNT(*) AS total FROM session_likes WHERE session_id = ?",
      [sessionId]
    );
    res.json({ liked, likes_count: countRows?.[0]?.total || 0 });
  } catch (e) {
    console.error("POST /sessions/:id/like error:", e);
    res.status(500).json({ error: e.message });
  }
});

// Dashboard global public
api.get("/dashboard/global", async (_req, res) => {
  try {
    const [users] = await pool.query(
      `SELECT s.user_id, u.name AS user_name, COUNT(*) AS sessions, SUM(s.distance) AS distance,
        SUM(CASE WHEN s.type='swim' THEN s.distance ELSE 0 END) AS swim_distance,
        SUM(CASE WHEN s.type='run' THEN s.distance ELSE 0 END) AS run_distance,
        SUM(CASE WHEN s.type='walk' THEN s.distance ELSE 0 END) AS walk_distance,
        SUM(CASE WHEN s.type='strength' THEN 1 ELSE 0 END) AS strength_sessions,
        SUM(CASE WHEN s.type='strength' THEN s.duration_s ELSE 0 END) AS strength_duration_s,
        SUM(s.duration_s) AS duration_s
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE ${publicSessionWhere}
       GROUP BY s.user_id, u.name ORDER BY distance DESC`
    );
    const totals = {};
    for (const key of ["sessions", "distance", "swim_distance", "run_distance", "walk_distance", "strength_sessions", "strength_duration_s", "duration_s"]) {
      totals[key] = users.reduce((sum, user) => sum + Number(user[key] || 0), 0);
    }
    res.set("Cache-Control", "no-store");
    res.json({ totals, users });

  } catch (e) {
    console.error("GET /dashboard/global error:", e);
    res.status(500).json({ error: e.message });
  }
});

// Saison active (public)
api.get("/season/active", async (_req, res) => {
  try {
    const active = await getActiveSeasonInfo();
    res.json(active);
  } catch (e) {
    console.error("GET /season/active error:", e);
    res.status(500).json({ error: e.message });
  }
});

// Liste des saisons (public)
api.get("/seasons", async (_req, res) => {
  try {
    const [rows] = await pool.query(
      "SELECT season_number, DATE_FORMAT(start_date, '%Y-%m-%d') AS start_date " +
        "FROM seasons ORDER BY start_date ASC, season_number ASC"
    );
    res.json(rows || []);
  } catch (e) {
    console.error("GET /seasons error:", e);
    res.status(500).json({ error: e.message });
  }
});

// Profils publics des membres de l'équipe.
api.get("/users/public", async (_req, res, next) => {
  try {
    const [rows] = await pool.query(
      "SELECT id, name, description, avg_distance_m, shoe_name, preferred_sport, is_bot, created_at, " +
        "DATE_FORMAT(shoe_start_date, '%Y-%m-%d') AS shoe_start_date, shoe_target_km " +
        "FROM users WHERE COALESCE(is_bot, 0) = 0 AND tracker_active = 1 ORDER BY name"
    );
    res.json(rows);
  } catch (error) {
    next(error);
  }
});

// Progression chaussures (user courant)
api.get("/me/shoe-progress", requireAuth, async (req, res) => {
  try {
    const [rows] = await pool.query(
      "SELECT shoe_name, DATE_FORMAT(shoe_start_date, '%Y-%m-%d') AS shoe_start_date, shoe_target_km " +
        "FROM users WHERE id = ? LIMIT 1",
      [req.user.id]
    );
    const user = rows?.[0] || null;
    if (!user || !user.shoe_start_date) {
      return res.json({ shoe_name: user?.shoe_name || null, shoe_start_date: null, shoe_target_km: user?.shoe_target_km || null, used_m: 0 });
    }
    const [sumRows] = await pool.query(
      "SELECT SUM(distance) AS total_m FROM sessions WHERE user_id = ? AND type = 'run' AND date >= ?",
      [req.user.id, user.shoe_start_date]
    );
    const used_m = Number(sumRows?.[0]?.total_m) || 0;
    res.json({
      shoe_name: user.shoe_name || null,
      shoe_start_date: user.shoe_start_date,
      shoe_target_km: user.shoe_target_km || null,
      used_m
    });
  } catch (e) {
    console.error("GET /me/shoe-progress error:", e);
    res.status(500).json({ error: e.message });
  }
});

// Admin

api.get("/users", requireAuth, requireAdmin, async (_req, res) => {
  try {
    const [rows] = await pool.query(
      "SELECT id, email, name, description, avg_distance_m, role, created_at, shoe_name, is_bot, " +
        "DATE_FORMAT(shoe_start_date, '%Y-%m-%d') AS shoe_start_date, " +
        "shoe_target_km FROM users WHERE COALESCE(is_bot, 0) = 0 ORDER BY created_at ASC"
    );
    res.json(rows);
  } catch (e) {
    console.error("GET /users error:", e);
    res.status(500).json({ error: e.message });
  }
});

/* =========================
   Montage: couvre / ET /api
   ========================= */
app.use("/api", api);
app.use("/", api);

// Ping simple
app.get("/", (_req, res) => res.send("API up"));

/* =========================
   Error handler global (JSON)
   ========================= */
app.use((err, req, res, _next) => {
  try {
    console.error("Unhandled error:", err);
  } catch {}
  if (res.headersSent) return;
  res.status(500).json({ error: "internal_error" });
});

/* =========================
   Start
   ========================= */
module.exports = { app, pool };
// Passenger and LiteSpeed load the entry point with require() instead of node app.js.
if (require.main === module || global.PhusionPassenger || global.LsNode) {
  app.listen(PORT, () => {
    console.log("Listening on", PORT);
  });
}

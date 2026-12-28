"use strict";

// Les mesures circulent hors des objets de séance pour ne jamais entrer dans un résumé ou un litige d'import.
function reading(activity) {
  const valid = (value) => Number.isFinite(value) && value > 0 && value <= 300;
  if (activity.has_heartrate === false || !valid(activity.average_heartrate)) return null;
  const bpm = Math.round(activity.average_heartrate * 10) / 10;
  if (bpm === 0) return null;
  const peak =
    valid(activity.max_heartrate) && activity.max_heartrate >= bpm
      ? Math.round(activity.max_heartrate)
      : null;
  return { bpm, peak };
}

async function cardioFor(db, userId) {
  const [rows] = await db.query(
    `SELECT t.user_id IS NOT NULL AS enabled, s.id, h.average_bpm, h.max_bpm
     FROM strava_accounts a
     LEFT JOIN cardio_tracking t ON t.user_id = a.user_id AND t.athlete_id = a.athlete_id
     LEFT JOIN session_cardio h ON h.user_id = t.user_id
     LEFT JOIN sessions s ON s.id = h.session_id AND s.user_id = t.user_id AND s.type = h.sport
       AND s.strava_activity_id IS NOT NULL
     WHERE a.user_id = ?`,
    [userId],
  );
  return {
    connected: !!rows.length,
    enabled: !!rows[0]?.enabled,
    readings: rows
      .filter((r) => r.id != null)
      .map((r) => ({
        id: r.id,
        bpm: Number(r.average_bpm),
        peak: r.max_bpm == null ? null : Number(r.max_bpm),
      })),
  };
}

// L'appelant détient le verrou de la liaison Strava. Aucune création de séance ni fusion approximative.
async function saveReadings(db, userId, athleteId, metrics) {
  if (!metrics?.size) return 0;
  const [[tracking]] = await db.query(
    "SELECT user_id FROM cardio_tracking WHERE user_id = ? AND athlete_id = ? FOR UPDATE",
    [userId, athleteId],
  );
  if (String(tracking?.user_id) !== String(userId)) return 0;
  const [sessions] = await db.query(
    `SELECT id, type, DATE_FORMAT(date, '%Y-%m-%d') AS day, CAST(strava_activity_id AS CHAR) AS external
     FROM sessions WHERE user_id = ? AND strava_activity_id IN (?) FOR UPDATE`,
    [userId, [...metrics.keys()]],
  );
  const writes = [],
    removals = [];
  for (const session of sessions) {
    const item = metrics.get(session.external);
    if (!item || session.type !== item.type || session.day !== item.date) continue;
    if (item.value) writes.push([session.id, userId, session.type, item.value.bpm, item.value.peak]);
    else removals.push(session.id);
  }
  if (removals.length) {
    await db.query("DELETE FROM session_cardio WHERE user_id = ? AND session_id IN (?)", [userId, removals]);
  }
  if (writes.length) {
    await db.query(
      `INSERT INTO session_cardio (session_id, user_id, sport, average_bpm, max_bpm) VALUES ?
       ON DUPLICATE KEY UPDATE sport = VALUES(sport), average_bpm = VALUES(average_bpm), max_bpm = VALUES(max_bpm)`,
      [writes],
    );
  }
  return writes.length;
}

async function syncCardio(pool, account, body, loadYear) {
  const { year, enable } = body || {};
  if (
    !Number.isInteger(year) ||
    year < 1900 ||
    year > new Date().getUTCFullYear() + 1 ||
    typeof enable !== "boolean"
  )
    throw Object.assign(new Error("invalid_cardio_request"), { status: 400 });
  const { user_id: userId, athlete_id: athleteId } = account;
  const metrics = new Map();
  await loadYear(account, year, metrics);
  const db = await pool.getConnection();
  try {
    await db.beginTransaction();
    const [linked] = await db.query(
      "SELECT user_id FROM strava_accounts WHERE user_id = ? AND athlete_id = ? FOR UPDATE",
      [userId, athleteId],
    );
    if (!linked.length) throw new Error("strava_disconnected");
    if (enable) {
      await db.query(
        "INSERT INTO cardio_tracking (user_id, athlete_id) VALUES (?, ?) ON DUPLICATE KEY UPDATE user_id = user_id",
        [userId, athleteId],
      );
    }
    const saved = await saveReadings(db, userId, athleteId, metrics);
    const result = await cardioFor(db, userId);
    if (!result.enabled) throw new Error("strava_disconnected");
    await db.commit();
    return { ...result, saved };
  } catch (error) {
    await db.rollback();
    throw error;
  } finally {
    db.release();
  }
}

function registerCardio(api, pool, auth, handle) {
  api.get(
    "/me/cardio",
    auth,
    handle(async (req, res) => {
      res.set("Cache-Control", "private, no-store");
      res.json(await cardioFor(pool, req.user.id));
    }),
  );
  api.delete(
    "/me/cardio",
    auth,
    handle(async (req, res) => {
      res.set("Cache-Control", "private, no-store");
      await pool.query("DELETE FROM cardio_tracking WHERE user_id = ?", [req.user.id]);
      res.json({ enabled: false });
    }),
  );
}

module.exports = { reading, saveReadings, syncCardio, registerCardio, cardioFor };

const { v4: uuid } = require("uuid");
const { canManageSessions } = require("./account");
const { extractRunEfforts } = require("./run-efforts");
const { saveReadings, registerCardio } = require("./cardio");

const { loadIndex, decision, queueReview, attach, archiveFields, registerReviews } = require("./import-reviews");

const types = new Set(["run", "walk", "swim", "bike", "strength"]);
const stravaTypes = new Map([
  ["Run", "run"], ["TrailRun", "run"], ["VirtualRun", "run"],
  ["Walk", "walk"], ["Hike", "walk"], ["Swim", "swim"],
  ["Ride", "bike"], ["MountainBikeRide", "bike"], ["GravelRide", "bike"],
  ["WeightTraining", "strength"], ["Workout", "strength"], ["Pilates", "strength"],
]);

function validDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\d$/.test(value) || value < "1000-01-01") return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function positive(value) {
  return ["string", "number"].includes(typeof value) && Number.isFinite(+value) && +value > 0;
}

function secondsFromSpeed(meters, kmh) {
  if (!positive(meters) || !positive(kmh)) return null;
  const seconds = Math.round((Number(meters) * 3.6) / Number(kmh));
  return seconds > 0 && seconds <= 4294967295 ? seconds : null;
}

// Whitelist fields for both full inserts and partial updates.
function sessionFields(body, partial = false, current = {}) {
  if (!body || typeof body !== "object") return null;
  const result = {};
  if (!partial || body.date !== undefined) {
    if (!validDate(body.date)) return null;
    result.date = body.date;
  }
  if (!partial || body.type !== undefined) {
    const type = String(body.type ?? "swim").trim().toLowerCase();
    if (!types.has(type)) return null;
    result.type = type;
  }
  const strength = (result.type || current.type) === "strength";
  if (strength) {
    if (body.distance != null && body.distance !== 0 && body.distance !== "0") return null;
    if (!partial || result.type || body.distance !== undefined) result.distance = 0;
  } else if (!partial || body.distance !== undefined || current.type === "strength") {
    if (!positive(body.distance)) return null;
    result.distance = Number(body.distance);
  }
  const missingTime = body.duration_s == null || body.duration_s === "" ||
    ((body.duration_s === 0 || body.duration_s === "0") && (result.type || current.type) === "run");
  if (!strength && missingTime && body.speed_kmh != null && body.speed_kmh !== "") {
    const calculated = secondsFromSpeed(result.distance ?? current.distance, body.speed_kmh);
    if (calculated || !partial) result.duration_s = calculated;
  } else if (body.duration_s !== undefined) {
    const seconds = missingTime ? null : body.duration_s;
    if (seconds !== null && (!positive(seconds) || !Number.isInteger(+seconds) || +seconds > 4294967295)) return null;
    result.duration_s = seconds === null ? null : Number(seconds);
  }
  if (strength && !(body.duration_s === undefined ? current.duration_s : result.duration_s)) return null;
  return Object.keys(result).length ? result : null;
}

function importFields(body) {
  const values = sessionFields(body);
  if (!values || !body.type) return null;
  if (body.strava_activity_id != null) {
    const id = String(body.strava_activity_id);
    if (!/^[1-9]\d{0,18}$/.test(id) || BigInt(id) > 9223372036854775807n) return null;
    values.strava_activity_id = id;
    if (body.start_datetime != null) {
      const dt = body.start_datetime;
      if (typeof dt !== "string" || !/^\d{4}-\d\d-\d\d ([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(dt)
          || dt.slice(0, 10) !== values.date) return null;
      values.start_datetime = dt;
      if (Number.isInteger(body.elapsed_s) && body.elapsed_s > 0 && body.elapsed_s <= 4294967295) {
        values.elapsed_s = body.elapsed_s;
      }
    }
  }
  return values;
}

function stravaSport(activity) {
  const sport = stravaTypes.get(activity.sport_type || activity.type);
  if (sport === "bike" && (activity.trainer || activity.indoor ||
    ["EBikeRide", "EMountainBikeRide", "VirtualRide"].includes(activity.type))) return undefined;
  return sport;
}

function fromStrava(activity) {
  const type = stravaSport(activity);
  const local = activity.start_date_local || activity.start_date;
  if (!type || typeof local !== "string" || !(activity.id_str || activity.id)) return null;
  const row = importFields({
    type,
    date: local.slice(0, 10),
    distance: type === "strength" ? 0 : Math.round(activity.distance),
    start_datetime: local.slice(0, 19).replace("T", " "),
    elapsed_s: activity.elapsed_time,
    duration_s: type === "strength"
      ? activity.elapsed_time || activity.moving_time || null
      : activity.moving_time || activity.elapsed_time || secondsFromSpeed(activity.distance, activity.average_speed * 3.6),
    strava_activity_id: activity.id_str || activity.id,
  });
  if (row && type === "run" && Array.isArray(activity.best_efforts)) {
    row.run_efforts = extractRunEfforts(activity, row.distance);
  }
  if (row && typeof activity.name === "string") {
    row.strava_name = Array.from(activity.name.trim()).slice(0, 255).join("") || null;
  }
  return row;
}

// Une liste Strava peut omettre les efforts. Les conserver si la course n'a pas changé.
function invalidateChangedEfforts(prior, patch) {
  if (prior.type === "run" && patch.run_efforts === undefined &&
      ((patch.type && patch.type !== prior.type) ||
       (patch.distance !== undefined && Number(patch.distance) !== Number(prior.distance)))) {
    patch.run_efforts = null;
  }
}

// Never merge two different Strava IDs, even on identical laps.
// CSV may fill missing times. Only verified API data can replace linked fields.
async function importOne(db, userId, values, options, index, strengths) {
  const { date, distance, type, duration_s, strava_activity_id: externalId } = values;
  if (externalId) {
    const prior = index.linked.get(externalId);
    if (prior) {
      if (options.athleteId && !options.recover) {
        const patch = { ...values };
        invalidateChangedEfforts(prior, patch);
        if (!duration_s && prior.duration_s) delete patch.duration_s;
        const [result] = await db.query(
          "UPDATE sessions SET ? WHERE user_id = ? AND strava_activity_id = ?",
          [patch, userId, externalId]
        );
        return result.changedRows ? "updated" : "skipped";
      }
      if (options.recover && (prior.type !== type || prior.date !== date)) return "skipped";
      if (values.elapsed_s && prior.date === date && prior.type === type) {
        const [result] = await db.query(
          `UPDATE sessions SET elapsed_s = COALESCE(elapsed_s, ?),
             start_datetime = COALESCE(start_datetime, ?),
             duration_s = COALESCE(NULLIF(duration_s, 0), ?)
           WHERE id = ? AND user_id = ? AND (elapsed_s IS NULL OR start_datetime IS NULL OR COALESCE(duration_s,0) = 0)`,
          [values.elapsed_s, values.start_datetime, duration_s || null, prior.id, userId]
        );
        return result.changedRows ? "updated" : "skipped";
      }
      if (!duration_s || prior.duration_s) return "skipped";
      await db.query("UPDATE sessions SET duration_s = ? WHERE id = ? AND user_id = ? AND COALESCE(duration_s,0) = 0",
        [duration_s, prior.id, userId]);
      return "updated";
    }
    const match = decision(index, values, options);
    if (match === "skipped") return match;
    if (match === "review") {
      await queueReview(db, userId, values, options, index);
      return "uncertain";
    }
    if (match !== "create") {
      if (!await attach(db, userId, values, match)) throw new Error("manual_session_changed");
      return "updated";
    }
  } else {
    // Réimport NaTrack sans référence externe. Ne jamais associer de compte.
    // Sans mètres ni identifiant, conserver le nombre de renforcements du
    // fichier par jour. Un second envoi du même fichier reste sans effet.
    if (type === "strength") {
      const occurrence = (strengths.get(date) || 0) + 1;
      strengths.set(date, occurrence);
      const [[{ count }]] = await db.query(
        "SELECT COUNT(*) AS count FROM sessions WHERE user_id = ? AND date = ? AND type = ? AND strava_activity_id IS NULL",
        [userId, date, type]
      );
      if (count >= occurrence) return "skipped";
    } else {
      const [matches] = await db.query(
        "SELECT id, duration_s, strava_activity_id FROM sessions WHERE user_id = ? AND date = ? AND type = ? AND distance = ? LIMIT 2",
        [userId, date, type, distance]
      );
      if (matches.length) {
        const match = matches[0];
        if (matches.length > 1 || match.strava_activity_id || !duration_s || match.duration_s) return "skipped";
        await db.query("UPDATE sessions SET duration_s = ? WHERE id = ? AND user_id = ? AND strava_activity_id IS NULL",
          [duration_s, match.id, userId]);
        return "updated";
      }
    }
  }
  await db.query("INSERT INTO sessions SET ?", { id: uuid(), user_id: userId, ...values });
  return "created";
}

// Revérifier les deux comptes sous verrou après les appels à Strava.
async function lockImportOwner(db, userId, adminId) {
  if (adminId != null) {
    const [[member]] = await db.query(
      `SELECT u.id FROM users u JOIN users a ON a.id = ? AND a.role = 'admin'
       WHERE u.id = ? AND u.tracker_active = 1 AND COALESCE(u.is_bot,0) = 0
       AND a.tracker_active = 1 AND COALESCE(a.is_bot,0) = 0 FOR UPDATE`, [adminId, userId]
    );
    if (!member) throw Object.assign(new Error("admin_access_lost"), { code: "ADMIN_ACCESS_LOST" });
    return;
  }
  const [[member]] = await db.query("SELECT id FROM users WHERE id = ? FOR UPDATE", [userId]);
  if (!member) throw new Error("unknown_user");
}

async function importSessions(pool, userId, rows, options = {}) {
  const db = await pool.getConnection();
  const totals = { created: 0, updated: 0, skipped: 0 };
  try {
    await db.beginTransaction();
    // Serialize a CSV batch and webhook retries for the same athlete.
    await lockImportOwner(db, userId, options.adminId);
    if (options.athleteId) {
      const [linked] = await db.query(
        "SELECT user_id FROM strava_accounts WHERE user_id = ? AND athlete_id = ? FOR UPDATE",
        [userId, options.athleteId]
      );
      if (!linked.length) throw new Error("strava_disconnected");
    }
    if (options.recover) totals.uncertain = 0;
    const index = rows.some(r => r.strava_activity_id) && await loadIndex(db, userId, rows);
    const processed = new Set();
    const strengths = new Map();
    for (const row of rows) {
      if (row.strava_activity_id) {
        if (processed.has(row.strava_activity_id)) {
          totals.skipped++;
          continue;
        }
        processed.add(row.strava_activity_id);
      }
      try {
        let outcome = await importOne(db, userId, row, options, index, strengths);
        // Only a member's explicit file upload can supply the four team fields.
        // Never copy data from the private session or refresh it from a webhook.
        if (options.shareArchive && !options.athleteId && row.strava_activity_id && outcome !== "uncertain") {
          const [published] = await db.query(
            "UPDATE sessions SET team_csv = ? WHERE user_id = ? AND strava_activity_id = ?",
            [archiveFields(row), userId, row.strava_activity_id]
          );
          if (published.changedRows && outcome === "skipped") outcome = "updated";
        }
        totals[outcome] = (totals[outcome] || 0) + 1;
      } catch (error) {
        if (error.code !== "ER_DUP_ENTRY" || !row.strava_activity_id) throw error;
        totals.skipped++;
      }
    }
    if (options.athleteId && options.cardio) {
      await saveReadings(db, userId, options.athleteId, options.cardio);
    }
    await db.commit();
    return totals;
  } catch (error) {
    await db.rollback();
    throw error;
  } finally {
    db.release();
  }
}

// Only the dedicated manual form can attach a route. The GPX itself stays on the device.
function manualFields(body, current) {
  const routeOnly = current && body?.team_route !== undefined &&
    Object.keys(body).every((key) => key === "team_route" || key === "share_route");
  const values = routeOnly ? {} : sessionFields(body, !!current, current);
  if (!values) return null;
  const points = body.team_route;
  if (current?.strava_activity_id) return points === undefined ? values : null;
  if (points === null || (current?.has_route && values.type === "strength")) {
    values.team_route = null;
  } else if (points !== undefined) {
    if ((values.type || current?.type) === "strength" || body.share_route !== true ||
        !Array.isArray(points) || points.length < 2 || points.length > 1800) return null;
    const valid = points.every((pair) => Array.isArray(pair) && pair.length === 2 &&
      pair.every(Number.isFinite) && Math.abs(pair[0]) <= 90 && Math.abs(pair[1]) <= 180);
    if (!valid) return null;
    const clean = points.map((pair) => pair.map((n) => Math.round(n * 1e5) / 1e5));
    if (clean.every(([y, x]) => y === clean[0][0] && x === clean[0][1])) return null;
    values.team_route = JSON.stringify(clean);
  }
  return values;
}

// Même périmètre pour le fil, les profils, les totaux et les mentions « J’aime ».
const visibleSession = (table) => `COALESCE(u.is_bot, 0) = 0 AND u.tracker_active = 1
  AND (${table}.strava_activity_id IS NULL OR u.publish_synced_stats = 1)`;
const publicSessionWhere = visibleSession("s");

// Strava fournit l'heure locale du départ. Pour une saisie sans départ,
// conserver la date choisie et prendre uniquement l'heure de création à Paris.
const parisClock = new Intl.DateTimeFormat("fr-FR", {
  timeZone: "Europe/Paris", hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit",
});
const clockColumns = "TIME_FORMAT(s.start_datetime, '%H:%i:%s') AS local_start, COALESCE(NULLIF(s.elapsed_s, 0), s.duration_s, 0) AS finish_offset, UNIX_TIMESTAMP(s.created_at) AS saved_epoch";

async function orderSessions(rows, own, pool) {
  // Pour insérer les sorties privées du propriétaire dans le fil, compter
  // les résumés publics qui les précèdent, sans divulguer d'horaire.
  const hiddenDays = own ? [...new Set(rows.filter(r => r.synced && !r.summary_public).map(r => r.date))] : [];
  const [publicRows] = hiddenDays.length ? await pool.query(
    `SELECT s.id, DATE_FORMAT(s.date, '%Y-%m-%d') AS date, ${clockColumns}
     FROM sessions s JOIN users u ON u.id = s.user_id WHERE ${publicSessionWhere} AND s.date IN (?)`,
    [hiddenDays]
  ) : [[]];
  const all = new Map([...publicRows, ...rows].map(row => [row.id, row]));
  const times = new Map();
  for (const row of all.values()) {
    const clock = row.local_start || (row.saved_epoch != null && parisClock.format(row.saved_epoch * 1000));
    // Une fin après minuit reste au-delà de 24 h dans la journée du départ.
    const seconds = clock ? clock.split(":").reduce((n, part) => n * 60 + Number(part), 0) : -1;
    times.set(row.id, seconds + (row.local_start ? Number(row.finish_offset || 0) : 0));
    delete row.finish_offset;
    delete row.local_start;
    delete row.saved_epoch;
  }
  const compare = (a, b) => b.date.localeCompare(a.date) ||
    times.get(b.id) - times.get(a.id) || String(b.id).localeCompare(String(a.id));
  let day, position, hiddenIndex;
  for (const row of [...all.values()].sort(compare)) {
    if (day !== row.date) { day = row.date; position = 0; hiddenIndex = 0; }
    if (own && row.synced && !row.summary_public) row.recent_order = position + (++hiddenIndex / (hiddenIndex + 1));
    else row.recent_order = ++position;
  }
  return rows.sort(compare);
}

function registerSessions(api, pool, auth, admin) {
  const handle = (fn) => (req, res, next) => fn(req, res).catch(next);
  registerReviews(api, pool, auth, handle);
  registerCardio(api, pool, auth, handle);
  const invalid = (res) => res.status(400).json({ error: "Séance invalide" });
  const missing = (res) => res.status(404).json({ error: "Séance introuvable" });

  const list = (scope) => handle(async (req, res) => {
    const { type, from, to } = req.query;
    const userId = scope === "self" ? req.user.id : req.params.userId || req.query.user_id;
    if ((type && !types.has(type)) || (from && !validDate(from)) || (to && !validDate(to))) return invalid(res);
    const where = [];
    const params = [];
    const own = scope === "self" || (scope === "admin" && String(userId) === String(req.user.id));
    if (!own) where.push(publicSessionWhere);
    res.set("Cache-Control", own ? "private, no-store" : "no-store");
    for (const [clause, value] of [["s.user_id = ?", userId], ["s.type = ?", type], ["s.date >= ?", from], ["s.date <= ?", to]]) {
      if (value) {
        if (typeof value !== "string" && typeof value !== "number") return invalid(res);
        where.push(clause);
        params.push(value);
      }
    }
    const source = " FROM sessions s JOIN users u ON u.id = s.user_id WHERE " + where.join(" AND ");
    const limit = Math.min(200, Math.max(0, parseInt(req.query.limit, 10) || 0));
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    // Les heures, le titre et la référence externe ne quittent jamais la vue du propriétaire.
    const ownerColumns = own ? `
        DATE_FORMAT(s.created_at, '%Y-%m-%d %H:%i:%s') AS created_at,
        DATE_FORMAT(s.start_datetime, '%Y-%m-%d %H:%i:%s') AS start_datetime,
        s.strava_name, CAST(s.strava_activity_id AS CHAR) AS strava_activity_id,
        (u.tracker_active = 1 AND u.publish_synced_stats = 1) AS summary_public,` : "";
    const [rows] = await pool.query(
      `SELECT s.id, DATE_FORMAT(s.date, '%Y-%m-%d') AS date,
        s.distance, s.duration_s, s.type, s.user_id, u.name AS user_name, u.is_bot,
        s.run_efforts, ${limit ? "" : clockColumns + ","}
        (s.team_route IS NOT NULL AND s.strava_activity_id IS NULL) AS has_route,
        (s.strava_activity_id IS NOT NULL) AS synced,${ownerColumns}
        (SELECT COUNT(*) FROM session_likes l WHERE l.session_id = s.id) AS likes_count` +
        source + " ORDER BY s.date, s.created_at, s.id" + (limit ? " LIMIT ? OFFSET ?" : ""),
      limit ? [...params, limit, (page - 1) * limit] : params
    );
    for (const row of rows) {
      if (row.type === "run" && row.synced && row.run_efforts) row.run_efforts = JSON.parse(row.run_efforts);
      else delete row.run_efforts;
    }
    if (!limit) return res.json(await orderSessions(rows, own, pool));
    const [[{ total }]] = await pool.query("SELECT COUNT(*) AS total" + source, params);
    res.json({ rows, page, limit, total });
  });
  api.put("/me/sync-visibility", auth, handle(async (req, res) => {
    const published = req.body?.published;
    if (typeof published !== "boolean") return res.status(400).json({ error: "Visibilité invalide" });
    const [result] = await pool.query(
      `UPDATE users SET publish_synced_stats = ?
       WHERE id = ? AND tracker_active = 1 AND COALESCE(is_bot,0) = 0`,
      [published, req.user.id]
    );
    if (!result.affectedRows) return res.status(403).json({ error: "Membre inactif" });
    res.json({ published });
  }));
  api.get("/team/imports", auth, handle(async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    const [rows] = await pool.query(
      `SELECT s.id, s.user_id, owner.name AS user_name, s.team_csv FROM sessions s
       JOIN users owner ON owner.id = s.user_id AND owner.tracker_active = 1 AND COALESCE(owner.is_bot,0) = 0
       JOIN users viewer ON viewer.id = ? AND viewer.tracker_active = 1 AND COALESCE(viewer.is_bot,0) = 0
       WHERE s.team_csv IS NOT NULL AND s.strava_activity_id IS NOT NULL AND owner.publish_synced_stats = 0`,
      [req.user.id]
    );
    res.json(rows.map(({ id, user_id, user_name, team_csv }) => {
      const { date, type, distance, duration_s } = JSON.parse(team_csv);
      return { id, user_id, user_name, date, type, distance, duration_s, from_archive: true };
    }));
  }));
  api.delete("/me/team-imports", auth, handle(async (req, res) => {
    await pool.query("UPDATE import_reviews SET team_csv = NULL WHERE user_id = ? AND team_csv IS NOT NULL", [req.user.id]);
    const [result] = await pool.query(
      "UPDATE sessions SET team_csv = NULL WHERE user_id = ? AND team_csv IS NOT NULL", [req.user.id]
    );
    res.json({ withdrawn: result.affectedRows });
  }));
  // L’état vient des likes eux-mêmes. Un retrait ou une séance dépubliée
  // disparaît directement de la liste sans conserver de notification séparée.
  api.get("/me/like-notifications", auth, handle(async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    const [rows] = await pool.query(
      `SELECT l.id, s.id AS session_id, s.type, DATE_FORMAT(s.date, '%Y-%m-%d') AS date,
              COALESCE(liker.name, 'Un membre') AS name,
              GREATEST(0, TIMESTAMPDIFF(SECOND, l.created_at, NOW())) AS age_s
       FROM session_likes l
       JOIN sessions s ON s.id = l.session_id
       JOIN users u ON u.id = s.user_id
       LEFT JOIN users liker ON liker.id = l.user_id AND liker.tracker_active = 1 AND COALESCE(liker.is_bot,0) = 0
       WHERE s.user_id = ? AND l.user_id <> s.user_id AND ${publicSessionWhere}
       ORDER BY l.created_at DESC, l.id DESC LIMIT 40`,
      [req.user.id]
    );
    res.json(rows.map(({ id, session_id, type, date, name, age_s }) =>
      ({ id, session_id, type, date, name, age_s: Number(age_s) })));
  }));

  api.get("/sessions/:id/likes", auth, handle(async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    const [rows] = await pool.query(
      `SELECT l.session_id IS NOT NULL AS has_like, liker.name
       FROM sessions s JOIN users u ON u.id = s.user_id
       JOIN users viewer ON viewer.id = ? AND viewer.tracker_active = 1 AND COALESCE(viewer.is_bot,0) = 0
       LEFT JOIN session_likes l ON l.session_id = s.id
       LEFT JOIN users liker ON liker.id = l.user_id AND liker.tracker_active = 1 AND COALESCE(liker.is_bot,0) = 0
       WHERE s.id = ? AND ${publicSessionWhere}
       ORDER BY liker.name`,
      [req.user.id, req.params.id]
    );
    if (!rows.length) return missing(res);
    res.json({ names: rows.filter((row) => row.has_like).map((row) => row.name || "un membre") });
  }));
  api.get("/sessions/:id/team-route", auth, handle(async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    const [[row]] = await pool.query(
      `SELECT s.team_route FROM sessions s
       JOIN users owner ON owner.id = s.user_id AND owner.tracker_active = 1 AND COALESCE(owner.is_bot,0) = 0
       JOIN users viewer ON viewer.id = ? AND viewer.tracker_active = 1 AND COALESCE(viewer.is_bot,0) = 0
       WHERE s.id = ? AND s.strava_activity_id IS NULL AND s.team_route IS NOT NULL`,
      [req.user.id, req.params.id]
    );
    if (!row) return missing(res);
    res.json({ points: JSON.parse(row.team_route) });
  }));
  api.get("/sessions", list("public"));
  api.get("/users/:userId/sessions/public", list("public"));
  api.get("/me/sessions", auth, list("self"));
  api.get("/users/:userId/sessions", auth, admin, list("admin"));

  for (const [base, ...guards] of [["/me/sessions", auth], ["/users/:userId/sessions", auth, admin]]) {
    const owner = (req) => req.params.userId || req.user.id;
    // Sur le profil d’un tiers, requireAdmin contrôle le rôle en base avant
    // de vérifier le gestionnaire désigné et la visibilité au moment de l’écriture.
    const self = (req) => String(owner(req)) === String(req.user.id);
    const filter = (req) => " WHERE id = ? AND user_id = ?" + (self(req) ? "" :
      ` AND EXISTS (SELECT 1 FROM users u WHERE u.id = sessions.user_id
         AND ${visibleSession("sessions")})`);

    api.post(base, ...guards, handle(async (req, res) => {
      const fields = manualFields(req.body);
      if (!fields) return invalid(res);
      const id = req.body.id || uuid();
      if (typeof id !== "string" || id.length > 36) return invalid(res);
      const row = { id, user_id: owner(req), ...fields };
      await pool.query("INSERT INTO sessions SET ?", row);
      delete row.team_route;
      res.status(201).json(row);
    }));

    api.post(base + "/import", ...guards, handle(async (req, res) => {
      const rows = req.body?.rows;
      if (!Array.isArray(rows) || !rows.length || rows.length > 200) return invalid(res);
      const values = rows.map(importFields);
      if (values.some((v) => !v)) return invalid(res);
      if (String(owner(req)) !== String(req.user.id) && values.some((v) => v.strava_activity_id)) {
        return res.status(403).json({ error: "Import Strava réservé au propriétaire" });
      }
      const shareArchive = req.body.shareArchive === true;
      if (shareArchive) {
        if (req.body.linkManual || values.some((v) => !v.strava_activity_id)) return invalid(res);
        const [[member]] = await pool.query(
          "SELECT id FROM users WHERE id = ? AND tracker_active = 1 AND COALESCE(is_bot,0) = 0 AND publish_synced_stats = 0", [req.user.id]
        );
        if (!member) return res.status(403).json({ error: "Partage réservé aux membres de l’équipe" });
      }
      res.json(await importSessions(pool, owner(req), values, { linkManual: req.body.linkManual === true, shareArchive }));
    }));

    api.put(base + "/:id", ...guards, handle(async (req, res) => {
      if (!self(req) && !canManageSessions(req.user)) return res.status(403).json({ error: "forbidden" });
      const db = await pool.getConnection();
      const params = [req.params.id, owner(req)];
      try {
        await db.beginTransaction();
        // Valider les modifications partielles avec le sport et la durée réellement enregistrés.
        const [[current]] = await db.query(
          "SELECT type, distance, duration_s, strava_activity_id, team_route IS NOT NULL AS has_route FROM sessions" + filter(req) + " FOR UPDATE", params
        );
        const fields = current && manualFields(req.body, current);
        if (!fields) {
          await db.rollback();
          return current ? invalid(res) : missing(res);
        }
        const patch = { ...fields };
        if (current.strava_activity_id) invalidateChangedEfforts(current, patch);
        await db.query("UPDATE sessions SET ?" + filter(req), [patch, ...params]);
        await db.commit();
        delete fields.team_route;
        res.json({ id: req.params.id, user_id: owner(req), ...fields });
      } catch (error) {
        await db.rollback();
        throw error;
      } finally {
        db.release();
      }
    }));

    api.delete(base + "/:id", ...guards, handle(async (req, res) => {
      if (!self(req) && !canManageSessions(req.user)) return res.status(403).json({ error: "forbidden" });
      const [result] = await pool.query("DELETE FROM sessions" + filter(req), [req.params.id, owner(req)]);
      if (!result.affectedRows) return missing(res);
      res.status(204).end();
    }));
  }
}

module.exports = { orderSessions, lockImportOwner, publicSessionWhere, manualFields, registerSessions, stravaSport, fromStrava, importFields, importSessions, sessionFields };

const { randomUUID } = require("node:crypto");

const key = (row) => row.date + ":" + row.type;
const close = (manual, incoming) => {
  const difference = Math.abs(manual.distance - incoming.distance);
  return manual.distance > 0 && difference <= 1000 && difference * 20 <= manual.distance;
};

// Un seul instantané par transaction. L'ordre des lignes du CSV ne doit pas
// départager deux activités qui visent la même saisie.
function matchingIndex(local, reviews, rows) {
  const linked = new Map(local.filter((s) => s.external_id).map((s) => [s.external_id, s]));
  const pending = new Map(reviews.map((r) => [r.external_id, r]));
  const byDay = new Map();
  const group = (row) => {
    const day = key(row);
    if (!byDay.has(day)) byDay.set(day, { manual: [], incoming: [], orphan: false });
    return byDay.get(day);
  };
  const incoming = new Map();
  for (const row of rows) {
    if (row.strava_activity_id && !incoming.has(row.strava_activity_id))
      incoming.set(row.strava_activity_id, row);
  }
  for (const row of local) {
    if (!row.external_id) group(row).manual.push(row);
    else if (!incoming.has(row.external_id)) group(row).orphan = true;
  }
  for (const review of reviews) {
    if (!review.payload) incoming.delete(review.external_id);
    else if (!incoming.has(review.external_id)) incoming.set(review.external_id, JSON.parse(review.payload));
  }
  for (const [id, row] of incoming) if (!linked.has(id)) group(row).incoming.push(row);
  return { linked, pending, group };
}

function decision(index, row, options) {
  const prior = index.pending.get(row.strava_activity_id);
  if (prior) return prior.payload ? "review" : "skipped";
  const { manual, incoming, orphan } = index.group(row);
  if (options.recover && orphan) return "review";
  if (!manual.length) return "create";
  if (options.shareArchive || (!options.athleteId && !options.linkManual)) return "review";
  const eligible = manual.filter((m) => close(m, row));
  if (eligible.length !== 1 || eligible[0].has_route) return "review";
  const target = eligible[0];
  if (incoming.some((other) => other.strava_activity_id !== row.strava_activity_id && close(target, other)))
    return "review";
  return target;
}

async function loadIndex(db, userId, rows) {
  const [local] = await db.query(
    `SELECT id, duration_s, DATE_FORMAT(date, '%Y-%m-%d') AS date, type, distance,
      CAST(strava_activity_id AS CHAR) AS external_id, team_route IS NOT NULL AS has_route
     FROM sessions WHERE user_id = ? FOR UPDATE`,
    [userId],
  );
  const [reviews] = await db.query(
    `SELECT id, CAST(external_id AS CHAR) AS external_id, CAST(athlete_id AS CHAR) AS athlete_id,
      payload, team_csv FROM import_reviews WHERE user_id = ? FOR UPDATE`,
    [userId],
  );
  return matchingIndex(local, reviews, rows);
}

function archiveFields({ date, type, distance, duration_s = null }) {
  return JSON.stringify({ date, type, distance, duration_s });
}

async function queueReview(db, userId, row, options, index) {
  const externalId = row.strava_activity_id;
  const prior = index.pending.get(externalId);
  // Un fichier ne remplace jamais le détail vérifié par l'API.
  const payload = prior?.athlete_id && !options.athleteId ? prior.payload : JSON.stringify(row);
  const athlete = options.athleteId ? String(options.athleteId) : (prior?.athlete_id ?? null);
  const archive = options.shareArchive ? archiveFields(row) : (prior?.team_csv ?? null);
  if (prior && prior.payload === payload && prior.athlete_id === athlete && prior.team_csv === archive)
    return;
  // Changer l'identifiant invalide les décisions affichées avant une correction Strava.
  const review = {
    id: randomUUID(),
    user_id: userId,
    external_id: externalId,
    athlete_id: athlete,
    payload,
    team_csv: archive,
  };
  if (prior) await db.query("UPDATE import_reviews SET ? WHERE id = ?", [review, prior.id]);
  else await db.query("INSERT INTO import_reviews SET ?", review);
  index.pending.set(externalId, review);
}

async function attach(db, userId, row, candidate) {
  const patch = { ...row, team_route: null };
  if (!patch.duration_s) delete patch.duration_s;
  const [result] = await db.query(
    `UPDATE sessions SET ? WHERE id = ? AND user_id = ? AND date = ? AND type = ?
      AND strava_activity_id IS NULL AND distance = ? AND (team_route IS NOT NULL) = ?`,
    [patch, candidate.id, userId, row.date, row.type, candidate.distance, Number(candidate.has_route)],
  );
  return result.affectedRows === 1;
}

// Les choix n'élargissent pas la visibilité des résumés synchronisés.
const visible = ` FROM import_reviews r
  JOIN users u ON u.id = r.user_id AND u.tracker_active = 1 AND COALESCE(u.is_bot,0) = 0
  JOIN users viewer ON viewer.id = ? AND viewer.tracker_active = 1 AND COALESCE(viewer.is_bot,0) = 0
  LEFT JOIN strava_accounts a ON a.user_id = r.user_id AND a.athlete_id = r.athlete_id
  WHERE r.payload IS NOT NULL AND (r.athlete_id IS NULL OR a.user_id IS NOT NULL)
    AND (viewer.id = r.user_id OR (viewer.role = 'admin' AND u.publish_synced_stats = 1))
    AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.user_id = r.user_id AND s.strava_activity_id = r.external_id)`;

async function listReviews(pool, viewer) {
  const [reviews] = await pool.query(
    "SELECT r.id, r.user_id, u.name, r.payload, r.team_csv IS NOT NULL AS shared, u.publish_synced_stats AS published" +
      visible +
      " ORDER BY r.created_at, r.id",
    [viewer],
  );
  if (!reviews.length) return [];
  const [manual] = await pool.query(
    `SELECT s.id, s.user_id, s.type, DATE_FORMAT(s.date, '%Y-%m-%d') AS date, s.distance,
      s.team_route IS NOT NULL AS has_route,
      (SELECT COUNT(*) FROM session_likes l WHERE l.session_id = s.id) AS likes_count
     FROM sessions s WHERE s.user_id IN (?) AND s.strava_activity_id IS NULL ORDER BY s.created_at, s.id`,
    [[...new Set(reviews.map((r) => r.user_id))]],
  );
  return reviews.map(({ payload, ...review }) => {
    const { date, type, distance, start_datetime } = JSON.parse(payload);
    const time =
      String(viewer) === String(review.user_id) && start_datetime ? start_datetime.slice(11, 16) : null;
    const candidates = manual
      .filter((m) => m.user_id === review.user_id && m.date === date && m.type === type)
      .map(({ id, distance, has_route, likes_count }) => ({ id, distance, has_route, likes_count }));
    return { ...review, date, type, distance, candidates, ...(time && { time }) };
  });
}

async function resolveReview(pool, viewer, id, body) {
  const { action, candidate } = body || {};
  if (!["update", "create", "ignore"].includes(action)) return 400;
  if (
    action === "update" &&
    (typeof candidate?.id !== "string" ||
      !Number.isFinite(candidate.distance) ||
      ![0, 1].includes(candidate.has_route))
  )
    return 400;
  const db = await pool.getConnection();
  try {
    await db.beginTransaction();
    const [[owner]] = await db.query("SELECT user_id FROM import_reviews WHERE id = ?", [id]);
    if (owner) await db.query("SELECT id FROM users WHERE id = ? FOR UPDATE", [owner.user_id]);
    const [[review]] = await db.query(
      "SELECT r.user_id, r.payload, r.team_csv" + visible + " AND r.id = ? FOR UPDATE",
      [viewer, id],
    );
    if (!review) {
      await db.rollback();
      return 409;
    }
    const row = JSON.parse(review.payload);
    if (action === "ignore") {
      await db.query("UPDATE import_reviews SET payload = NULL, team_csv = NULL WHERE id = ?", [id]);
    } else {
      if (review.team_csv) row.team_csv = review.team_csv;
      if (action === "create") {
        await db.query("INSERT INTO sessions SET ?", { id: randomUUID(), user_id: review.user_id, ...row });
      } else if (!(await attach(db, review.user_id, row, candidate))) {
        await db.rollback();
        return 409;
      }
      await db.query("DELETE FROM import_reviews WHERE id = ?", [id]);
    }
    await db.commit();
    return 200;
  } catch (error) {
    await db.rollback();
    if (error.code === "ER_DUP_ENTRY") return 409;
    throw error;
  } finally {
    db.release();
  }
}

function registerReviews(api, pool, auth, handle) {
  api.get(
    "/me/import-reviews",
    auth,
    handle(async (req, res) => {
      res.set("Cache-Control", "private, no-store");
      res.json(await listReviews(pool, req.user.id));
    }),
  );
  api.post(
    "/me/import-reviews/:id",
    auth,
    handle(async (req, res) => {
      const status = await resolveReview(pool, req.user.id, req.params.id, req.body);
      if (status !== 200)
        return res
          .status(status)
          .json({ error: status === 409 ? "Choix périmé ou inaccessible" : "Choix invalide" });
      res.json({ resolved: true });
    }),
  );
}

module.exports = {
  matchingIndex,
  decision,
  loadIndex,
  archiveFields,
  queueReview,
  attach,
  registerReviews,
  listReviews,
  resolveReview,
};

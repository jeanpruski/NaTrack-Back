const { routePreviews, invalidateRoutes, samplesFromStreams, metricSplits } = require("./route-analysis");
const { registerRouteAccess } = require("./route-access");
const { randomUUID } = require("node:crypto");
const { fromStrava, importSessions, lockImportOwner, stravaSport } = require("./sessions");

function stravaId(value) {
  if (typeof value !== "string" && !Number.isSafeInteger(value)) return null;
  const id = String(value);
  return /^[1-9]\d{0,18}$/.test(id) && BigInt(id) <= 9223372036854775807n ? id : null;
}

function readEvent(body, subscriptionId) {
  if (body?.object_type !== "activity" || !["create", "update", "delete"].includes(body.aspect_type))
    return null;
  if (subscriptionId && stravaId(body.subscription_id) !== String(subscriptionId)) return null;
  const athlete = stravaId(body.owner_id_str ?? body.owner_id);
  const activity = stravaId(body.object_id_str ?? body.object_id);
  return athlete && activity ? { athlete, activity, aspect: body.aspect_type } : null;
}

function failure(status) {
  return Object.assign(new Error("Strava HTTP " + status), { status });
}

async function request(account, path) {
  const response = await fetch("https://www.strava.com/api/v3/" + path, {
    headers: { Authorization: "Bearer " + account.access_token },
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw failure(response.status);
  return response.json();
}

function belongsTo(account, activity) {
  return stravaId(activity?.athlete?.id_str ?? activity?.athlete?.id) === String(account.athlete_id);
}

async function detail(account, id) {
  let data;
  try {
    data = await request(account, "activities/" + id);
  } catch (error) {
    if (error.status === 404) invalidateRoutes(account.athlete_id);
    throw error;
  }
  if (!belongsTo(account, data) || stravaId(data.id_str ?? data.id) !== id) throw failure(403);
  return data;
}

function routeData(data) {
  const polyline = [data.map?.polyline, data.map?.summary_polyline].find(
    (line) => typeof line === "string" && line.length > 0 && line.length <= 1000000
  );
  return { polyline: polyline || null, name: typeof data.name === "string" ? data.name : null };
}

async function removeLinked(pool, account, id) {
  const db = await pool.getConnection();
  try {
    await db.beginTransaction();
    const [rows] = await db.query(
      `SELECT s.id FROM sessions s JOIN strava_accounts a ON a.user_id = s.user_id
       WHERE s.user_id = ? AND s.strava_activity_id = ? AND a.athlete_id = ? FOR UPDATE`,
      [account.user_id, id, account.athlete_id]
    );
    if (rows.length) {
      await db.query("DELETE FROM session_likes WHERE session_id = ?", [rows[0].id]);
      await db.query("DELETE FROM sessions WHERE id = ? AND user_id = ? AND strava_activity_id = ?", [
        rows[0].id,
        account.user_id,
        id,
      ]);
    }
    await db.commit();
    return { removed: rows.length };
  } catch (error) {
    await db.rollback();
    throw error;
  } finally {
    db.release();
  }
}

async function reconcile(pool, account, id, aspect) {
  invalidateRoutes(account.athlete_id);
  // Les notifications ne sont pas signées. Toujours relire Strava, y compris avant suppression.
  let data;
  try {
    data = await detail(account, id);
  } catch (error) {
    if (aspect === "delete" && error.status === 404) return removeLinked(pool, account, id);
    throw error;
  }
  // Suppression non encore propagée, événement périmé ou non authentique.
  if (aspect === "delete") throw failure(409);
  if (!stravaSport(data) && (data.sport_type || data.type)) return removeLinked(pool, account, id);
  const row = fromStrava(data);
  if (!row) throw failure(422);
  return importSessions(pool, account.user_id, [row], { athleteId: account.athlete_id });
}

// Une relivraison remplace le travail en attente. L’ancien traitement ne peut
// acquitter la nouvelle version, identifiée par un autre UUID.
function eventQueue(pool, processEvent) {
  let running = false;
  async function drain() {
    if (running) return;
    running = true;
    try {
      while (true) {
        const [[job]] = await pool.query(
          `SELECT id, user_id, CAST(athlete_id AS CHAR) AS athlete, CAST(activity_id AS CHAR) AS activity,
             aspect, attempts FROM strava_events WHERE available_at <= NOW() ORDER BY available_at LIMIT 1`
        );
        if (!job) break;
        const [claim] = await pool.query(
          `UPDATE strava_events SET available_at = DATE_ADD(NOW(), INTERVAL 2 MINUTE), attempts = attempts + 1
           WHERE id = ? AND available_at <= NOW()`,
          [job.id]
        );
        if (!claim.affectedRows) continue;
        try {
          await processEvent(job);
        } catch (error) {
          const status = error.status;
          const retry = !status || status >= 500 || [404, 409, 429].includes(status);
          const attempts = status === 404 || status === 409 ? 3 : 12;
          if (retry && job.attempts + 1 < attempts) {
            const delay = status === 429 ? 900 : Math.min(3600, 30 * 2 ** job.attempts);
            await pool.query(
              "UPDATE strava_events SET available_at = DATE_ADD(NOW(), INTERVAL ? SECOND) WHERE id = ?",
              [delay, job.id]
            );
            continue;
          }
          console.warn("Strava webhook abandonné", job.id, status || error.code || "indisponible");
        }
        await pool.query("DELETE FROM strava_events WHERE id = ?", [job.id]);
      }
    } catch (error) {
      console.error("File des notifications Strava", error.code || "indisponible");
    } finally {
      running = false;
    }
  }
  // Relance après une coupure de l'API ou une limitation de débit Strava.
  setInterval(drain, 30000).unref();
  return async (event) => {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO strava_events (id, user_id, athlete_id, activity_id, aspect)
       SELECT ?, user_id, athlete_id, ?, ? FROM strava_accounts WHERE athlete_id = ?
       ON DUPLICATE KEY UPDATE id = ?, attempts = 0, available_at = NOW()`,
      [id, event.activity, event.aspect, event.athlete, id]
    );
    void drain();
  };
}

// Rattrapage explicite d'une année. La liste Strava n'est jamais consultée à l'affichage.
async function yearActivities(account, year) {
  // La recherche Strava utilise des instants UTC, NaTrack la date locale de la sortie.
  const after = Date.UTC(year, 0, 1) / 1000 - 86400;
  const before = Date.UTC(year + 1, 0, 1) / 1000 + 86400;
  const incoming = new Map();
  for (let page = 1; page <= 25; page++) {
    const data = await request(account, `athlete/activities?after=${after}&before=${before}&per_page=200&page=${page}`);
    if (!Array.isArray(data)) throw failure(502);
    if (!data.length) return [...incoming.values()];
    for (const activity of data) {
      if (!belongsTo(account, activity)) throw failure(403);
      const row = fromStrava(activity);
      if (row && row.date.startsWith(year + "-")) incoming.set(row.strava_activity_id, row);
    }
  }
  // Rien n'est écrit quand la pagination échoue.
  throw failure(502);
}

function planRecovery(local, incoming) {
  const linked = new Map(local.filter((s) => s.external_id).map((s) => [s.external_id, s]));
  const known = new Set(incoming.map((s) => s.strava_activity_id));
  const uncertainDays = new Set(local.filter((s) => !known.has(s.external_id)).map((s) => s.date + s.type));
  const plan = { create: [], complete: [], skipped: 0, uncertain: 0 };
  for (const row of incoming) {
    const prior = linked.get(row.strava_activity_id);
    if (prior) {
      if (prior.date !== row.date || prior.type !== row.type) plan.uncertain++;
      else if (!prior.duration_s && row.duration_s) plan.complete.push(row);
      else plan.skipped++;
    } else if (uncertainDays.has(row.date + row.type)) {
      // Saisie manuelle ou ancien identifiant le même jour. Ne jamais les relier par supposition.
      plan.uncertain++;
    } else {
      plan.create.push(row);
    }
  }
  return plan;
}

async function recoverYear(pool, account, year, adminId) {
  if (!Number.isInteger(year) || year < 1000 || year > new Date().getUTCFullYear() + 1) throw failure(400);
  const incoming = await yearActivities(account, year);
  invalidateRoutes(account.athlete_id);
  const db = await pool.getConnection();
  try {
    await db.beginTransaction();
    const userId = account.user_id;
    await lockImportOwner(db, userId, adminId);
    const [[link]] = await db.query(
      "SELECT user_id FROM strava_accounts WHERE user_id = ? AND athlete_id = ? FOR UPDATE",
      [userId, account.athlete_id]
    );
    if (!link) throw failure(401);
    const [existing] = await db.query(
      `SELECT DATE_FORMAT(date, '%Y-%m-%d') AS date, type, duration_s,
         CAST(strava_activity_id AS CHAR) AS external_id FROM sessions WHERE user_id = ? FOR UPDATE`,
      [userId]
    );
    const plan = planRecovery(existing, incoming);
    for (const row of plan.complete) {
      await db.query(
        `UPDATE sessions SET duration_s = ? WHERE user_id = ? AND strava_activity_id = ?
         AND date = ? AND type = ? AND (duration_s IS NULL OR duration_s = 0)`,
        [row.duration_s, userId, row.strava_activity_id, row.date, row.type]
      );
    }
    for (const row of plan.create) {
      await db.query("INSERT INTO sessions SET ?", { id: randomUUID(), user_id: userId, ...row });
    }
    await db.commit();
    return { created: plan.create.length, updated: plan.complete.length, skipped: plan.skipped, uncertain: plan.uncertain };
  } catch (error) {
    await db.rollback();
    throw error;
  } finally {
    db.release();
  }
}

async function syncRecent(pool, account, adminId) {
  invalidateRoutes(account.athlete_id);
  const after = Math.floor(Date.now() / 1000) - 30 * 86400;
  const activities = await request(account, `athlete/activities?after=${after}&per_page=200`);
  if (!Array.isArray(activities)) throw failure(502);
  if (!activities.every((item) => belongsTo(account, item))) throw failure(403);
  const rows = activities.map(fromStrava).filter(Boolean);
  return importSessions(pool, account.user_id, rows, { athleteId: account.athlete_id, adminId });
}

function registerStravaActivities(
  api,
  { pool, requireAuth, requireAdmin, getStravaAccountByUser, ensureStravaAccessByAthlete, subscriptionId }
) {
  // Évite de rejouer une liste ancienne après une notification, et de renouveler deux fois le même jeton.
  const active = new Map();
  function withAccount(athleteId, userId, fn) {
    const key = String(athleteId);
    const previous = active.get(key) || Promise.resolve();
    const task = previous
      .catch(() => {})
      .then(async () => {
        const account = await ensureStravaAccessByAthlete(key);
        if (
          !account?.access_token ||
          String(account.athlete_id) !== key ||
          String(account.user_id) !== String(userId)
        ) {
          throw failure(401);
        }
        return fn(account);
      })
      .finally(() => {
        if (active.get(key) === task) active.delete(key);
      });
    active.set(key, task);
    return task;
  }

  registerRouteAccess(api, {
    pool, requireAuth,
    previews: (athlete, owner, year) => withAccount(athlete, owner, (account) =>
      routePreviews(pool, account, year, { request, belongsTo, stravaId, failure, shared: true })),
  });

  const enqueue = eventQueue(pool, (job) =>
    withAccount(job.athlete, job.user_id, (account) => reconcile(pool, account, job.activity, job.aspect))
  );

  api.post("/strava/webhook", async (req, res) => {
    const event = readEvent(req.body, subscriptionId);
    try {
      if (event) await enqueue(event);
      res.json({ received: true });
    } catch (error) {
      // Strava pourra réessayer si l'écriture n'a pas abouti.
      console.error("Réception Strava", error.code);
      res.sendStatus(503);
    }
  });

  function personal(fn) {
    return async (req, res) => {
      res.set("Cache-Control", "private, no-store");
      try {
        const userId = req.user.id;
        let id;
        if (req.params.id) {
          const [[session]] = await pool.query(
            "SELECT CAST(strava_activity_id AS CHAR) AS external_id FROM sessions WHERE id = ? AND user_id = ?",
            [req.params.id, userId]
          );
          id = stravaId(session?.external_id);
          if (!id) return res.status(404).json({ error: "session_not_found" });
        }
        const linked = await getStravaAccountByUser(userId);
        if (!linked) throw failure(401);
        const result = await withAccount(linked.athlete_id, userId, (account) => fn(account, id, req));
        res.json(result);
      } catch (error) {
        const status = { 400: 400, 401: 409, 403: 409, 404: 404, 429: 429 }[error.status] || 502;
        res.status(status).json({ error: "strava_activity_error" });
      }
    };
  }

  api.get(
    "/me/route-previews",
    requireAuth,
    personal((account, _id, req) => routePreviews(pool, account, Number(req.query.year),
      { request, belongsTo, stravaId, failure }))
  );
  api.get(
    "/me/sessions/:id/route",
    requireAuth,
    personal(async (account, id, req) => {
      const activity = await detail(account, id);
      let samples = [];
      let stream_error = null;
      if (req.query.analysis === "1" && routeData(activity).polyline) {
        try {
          const streams = await request(account,
            "activities/" + id + "/streams?keys=latlng,distance,time,altitude,velocity_smooth&key_by_type=true");
          samples = samplesFromStreams(streams);
        } catch (error) {
          // Un flux absent ne doit jamais empêcher l'ouverture de la carte.
          stream_error = error.status === 429 ? "limit" : "unavailable";
        }
      }
      const values = fromStrava(activity);
      return {
        ...routeData(activity),
        samples, stream_error, splits: metricSplits(activity),
        duration_s: values?.duration_s || null,
        elevation_m: Number.isFinite(activity.total_elevation_gain) ? activity.total_elevation_gain : null,
      };
    })
  );
  api.post(
    "/me/sessions/:id/sync",
    requireAuth,
    personal((account, id) => reconcile(pool, account, id, "sync"))
  );
  api.post(
    "/strava/recover",
    requireAuth,
    personal((account, _id, req) => recoverYear(pool, account, req.body?.year))
  );
  api.post("/strava/sync", requireAuth, personal((account) => syncRecent(pool, account)));

  // Seul le rattachement existant du profil détermine l’athlète. Aucun jeton,
  // identifiant Strava ou détail de séance n’est envoyé à l’administrateur.
  if (!requireAdmin) return;
  const adminAction = (action) => async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    try {
      const [[member]] = await pool.query(
        `SELECT u.id, CAST(a.athlete_id AS CHAR) AS athlete
         FROM users u LEFT JOIN strava_accounts a ON a.user_id = u.id
         WHERE u.id = ? AND u.tracker_active = 1 AND COALESCE(u.is_bot,0) = 0`,
        [req.params.userId]
      );
      if (!member) return res.status(404).json({ error: "member_not_found" });
      if (action === "status") return res.json({ connected: !!member.athlete });
      if (!member.athlete) throw failure(401);
      const year = req.body?.year;
      if (action === "recover" && (!Number.isInteger(year) || year < 1000 || year > new Date().getFullYear()))
        throw failure(400);
      const report = await withAccount(member.athlete, member.id, async (account) => {
        if (action === "recover") return recoverYear(pool, account, year, req.user.id);
        if (action === "sync") return syncRecent(pool, account, req.user.id);
        const sample = await request(account, "athlete/activities?per_page=1");
        if (!Array.isArray(sample)) throw failure(502);
        if (!sample.every((item) => belongsTo(account, item))) throw failure(403);
        return { verified: true };
      });
      return res.json(report);
    } catch (error) {
      if (error.code === "ADMIN_ACCESS_LOST") return res.status(403).json({ error: "forbidden" });
      const status = error.message === "strava_disconnected" ? 409 :
        { 400: 400, 401: 409, 403: 409, 429: 429 }[error.status] || 502;
      return res.status(status).json({ error: "strava_admin_error" });
    }
  };
  const path = "/users/:userId/strava/";
  api.get(path + "status", requireAuth, requireAdmin, adminAction("status"));
  for (const action of ["check", "sync", "recover"]) {
    api.post(path + action, requireAuth, requireAdmin, adminAction(action));
  }
}

module.exports = { registerStravaActivities, readEvent, routeData, reconcile, yearActivities, planRecovery, recoverYear };

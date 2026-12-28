const { randomUUID } = require("node:crypto");

const members = ` FROM users o
  JOIN users v ON v.id <> o.id
  JOIN strava_accounts a ON a.user_id = o.id`;
const eligible = `o.tracker_active = 1 AND COALESCE(o.is_bot,0) = 0 AND o.publish_synced_stats = 1
  AND v.tracker_active = 1 AND COALESCE(v.is_bot,0) = 0`;
const access = ` JOIN route_access r ON r.owner_id = o.id AND r.viewer_id = v.id AND r.athlete_id = a.athlete_id`;

async function grant(pool, viewer, owner) {
  const [[row]] = await pool.query(
    `SELECT r.id, CAST(a.athlete_id AS CHAR) AS athlete ${members} ${access}
     WHERE v.id = ? AND o.id = ? AND ${eligible} AND r.granted_at IS NOT NULL`, [viewer, owner]
  );
  return row;
}

function registerRouteAccess(api, { pool, requireAuth, previews }) {
  const handle = (handler) => async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    try {
      return await handler(req, res);
    } catch (error) {
      const status = [400, 404, 429].includes(error.status) ? error.status : 502;
      return res.status(status).json({ error: "route_access_unavailable" });
    }
  };
  const missing = (res) => res.status(404).json({ error: "route_access_unavailable" });

  api.get("/me/route-access", requireAuth, handle(async (req, res) => {
    const me = req.user.id;
    const [available] = await pool.query(
      `SELECT o.id ${members} WHERE v.id = ? AND ${eligible}`, [me]
    );
    // Les autorisations en pause restent révocables même si la publication est désactivée.
    const [links] = await pool.query(
      `SELECT r.id, r.owner_id, r.viewer_id, r.granted_at IS NOT NULL AS accepted,
        (${eligible}) AS enabled ${members} ${access}
       WHERE (v.id = ? OR o.id = ?) AND o.tracker_active = 1 AND v.tracker_active = 1
       AND COALESCE(o.is_bot,0) = 0 AND COALESCE(v.is_bot,0) = 0 ORDER BY r.requested_at DESC`, [me, me]
    );
    res.json({ available: available.map(row => row.id), links });
  }));

  api.post("/users/:id/route-request", requireAuth, handle(async (req, res) => {
    const me = req.user.id;
    // Un doublon ne doit ni remplacer une demande, ni modifier un accord.
    const [result] = await pool.query(
      `INSERT INTO route_access (id, owner_id, viewer_id, athlete_id)
       SELECT ?, o.id, v.id, a.athlete_id ${members}
       WHERE v.id = ? AND o.id = ? AND ${eligible}
       ON DUPLICATE KEY UPDATE id = route_access.id`, [randomUUID(), me, req.params.id]
    );
    if (!result.affectedRows) return missing(res);
    res.json({ ok: true });
  }));

  api.post("/me/route-access/:id", requireAuth, handle(async (req, res) => {
    const { action } = req.body || {};
    const args = [req.params.id, req.user.id];
    let result;
    if (action === "accept") {
      // Un administrateur n'a aucun droit supplémentaire sur le GPS.
      [result] = await pool.query(
        `UPDATE route_access r
         JOIN users o ON o.id = r.owner_id JOIN users v ON v.id = r.viewer_id AND v.id <> o.id
         JOIN strava_accounts a ON a.user_id = o.id AND a.athlete_id = r.athlete_id
         SET r.granted_at = NOW()
         WHERE r.id = ? AND r.owner_id = ? AND r.granted_at IS NULL AND ${eligible}`, args
      );
    } else if (action === "withdraw" || action === "cancel") {
      const side = action === "withdraw" ? "owner_id" : "viewer_id";
      [result] = await pool.query(`DELETE FROM route_access WHERE id = ? AND ${side} = ?`, args);
    } else return res.status(400).json({ error: "invalid_action" });
    if (!result.affectedRows) return missing(res);
    res.json({ ok: true });
  }));

  api.get("/users/:id/route-previews", requireAuth, handle(async (req, res) => {
    const owner = req.params.id, viewer = req.user.id;
    const { year, session } = req.query;
    if (typeof year !== "string" || !/^\d{4}$/.test(year) ||
        (session !== undefined && (typeof session !== "string" || !session)))
      return res.status(400).json({ error: "invalid_request" });
    const allowed = await grant(pool, viewer, owner);
    if (!allowed) return missing(res);
    const rows = await previews(allowed.athlete, owner, Number(year));
    // Le retrait pendant un appel à Strava doit aussi interrompre une lecture en cours.
    const current = await grant(pool, viewer, owner);
    if (current?.id !== allowed.id || current.athlete !== allowed.athlete) return missing(res);
    res.json(rows.filter(row => !session || String(row.id) === session)
      .map(({ id, polyline }) => ({ id, polyline })));
  }));
}

module.exports = { registerRouteAccess };

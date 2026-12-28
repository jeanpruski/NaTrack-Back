// Seuls les identifiants locaux du propriétaire sont utilisés comme clés côté client.
const previews = new Map();
const ttl = 20 * 60 * 1000;
function invalidateRoutes(athlete) {
  for (const [key, entry] of previews) {
    if (entry.athlete === String(athlete) || entry.until <= Date.now()) previews.delete(key);
  }
}
setInterval(() => invalidateRoutes(null), 60000).unref();

async function routePreviews(pool, account, year, { request, belongsTo, stravaId, failure, shared = false }) {
  if (!Number.isInteger(year) || year < 1900 || year > new Date().getUTCFullYear() + 1) throw failure(400);
  const [rows] = await pool.query(
    `SELECT s.id, CAST(s.strava_activity_id AS CHAR) AS external_id
     FROM sessions s JOIN strava_accounts a ON a.user_id = s.user_id
     WHERE s.user_id = ? AND a.athlete_id = ? AND s.date >= ? AND s.date < ?
     AND s.strava_activity_id IS NOT NULL AND s.type <> 'strength'`,
    [account.user_id, account.athlete_id, year + "-01-01", year + 1 + "-01-01"],
  );
  if (!rows.length) return [];
  const athlete = String(account.athlete_id);
  const key = JSON.stringify([account.user_id, athlete, year]);
  let cached = previews.get(key);
  if (!cached || cached.until <= Date.now()) {
    const lines = new Map();
    const shareable = new Set();
    const after = Date.UTC(year, 0, 1) / 1000 - 86400;
    const before = Date.UTC(year + 1, 0, 1) / 1000 + 86400;
    const wanted = new Set(rows.map((r) => r.external_id));
    let bytes = 0;
    for (let page = 1; page <= 25; page++) {
      const result = await request(
        account,
        `athlete/activities?after=${after}&before=${before}&per_page=200&page=${page}`,
      );
      if (!Array.isArray(result)) throw failure(502);
      for (const item of result) {
        if (!belongsTo(account, item)) throw failure(403);
        const id = stravaId(item.id_str ?? item.id);
        if (!wanted.delete(id)) continue;
        const line = item.map?.summary_polyline;
        if (typeof line !== "string" || !line.length || line.length > 100000) continue;
        bytes += line.length;
        if (bytes > 8000000) throw failure(502);
        // Ne pas deviner la visibilité si Strava ne la fournit pas.
        const visible = item.visibility == null
          ? item.private === false
          : ["everyone", "followers_only"].includes(item.visibility) && item.private !== true;
        if (visible) shareable.add(id);
        lines.set(id, {
          polyline: line,
          elevation_m: Number.isFinite(item.total_elevation_gain) ? item.total_elevation_gain : null,
        });
      }
      if (!wanted.size || !result.length) break;
      if (page === 25) throw failure(502);
    }
    cached = { athlete, lines, shareable, until: Date.now() + ttl };
    if (previews.size >= 24) previews.delete(previews.keys().next().value);
    previews.set(key, cached);
  }
  return rows
    .filter((r) => cached.lines.has(r.external_id) && (!shared || cached.shareable.has(r.external_id)))
    .map((r) => ({ id: r.id, ...cached.lines.get(r.external_id) }));
}

function samplesFromStreams(data) {
  const values = (key) => (Array.isArray(data?.[key]?.data) ? data[key].data : []);
  const distances = values("distance");
  const times = values("time");
  const coords = values("latlng");
  const height = values("altitude");
  const velocity = values("velocity_smooth");
  const count = distances.length;
  if (count < 2 || count > 500000) return [];
  const result = [];
  const step = Math.max(1, Math.ceil(count / 3000));
  for (let i = 0; i < count; i++) {
    if (i % step && i !== count - 1) continue;
    const d = distances[i];
    if (!Number.isFinite(d) || d < 0 || (result.length && d <= result.at(-1).d)) continue;
    const xy = coords.length === count && coords[i];
    const valid =
      Array.isArray(xy) &&
      xy.length === 2 &&
      xy.every(Number.isFinite) &&
      Math.abs(xy[0]) <= 90 &&
      Math.abs(xy[1]) <= 180;
    const read = (series) => (series.length === count && Number.isFinite(series[i]) ? series[i] : null);
    result.push({ d, t: read(times), z: read(height), v: read(velocity), xy: valid ? xy : null });
  }
  return result.length > 1 ? result : [];
}

function metricSplits(activity) {
  const list = activity.splits_metric;
  if (!Array.isArray(list)) return [];
  const splits = [];
  for (const { distance, moving_time } of list) {
    if (
      !Number.isFinite(distance) ||
      distance < 990 ||
      distance > 1010 ||
      !Number.isFinite(moving_time) ||
      moving_time <= 0
    )
      break;
    splits.push(Math.round(moving_time));
  }
  return splits;
}
module.exports = { routePreviews, invalidateRoutes, samplesFromStreams, metricSplits };

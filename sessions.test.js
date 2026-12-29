const test = require("node:test");
const assert = require("node:assert/strict");
const { sessionFields, importFields, fromStrava } = require("./sessions");

const activity = {
  id_str: "12345678901234567",
  type: "Run",
  distance: 5250.4,
  start_date_local: "2026-03-08T00:15:34Z",
  start_date: "2026-03-07T23:15:34Z",
  moving_time: 2700,
  elapsed_time: 3000,
};
test("Strava utilise le sport précis, la date locale, les mètres et le temps de déplacement", () => {
  for (const [sport_type, type] of Object.entries({
    Run: "run",
    VirtualRun: "run",
    TrailRun: "run",
    Walk: "walk",
    Hike: "walk",
    Swim: "swim",
    Ride: "bike",
    MountainBikeRide: "bike",
    GravelRide: "bike",
  })) {
    assert.deepEqual(fromStrava({ ...activity, sport_type }), {
      date: "2026-03-08",
      start_datetime: "2026-03-08 00:15:34",
      distance: 5250,
      elapsed_s: 3000,
      duration_s: 2700,
      strava_activity_id: activity.id_str,
      type,
    });
  }
  assert.equal(fromStrava({ ...activity, type: "Walk", moving_time: 0 }).duration_s, 3000);
  assert.equal(fromStrava({ ...activity, type: "Ride" }).type, "bike");
  for (const sport_type of ["EBikeRide", "EMountainBikeRide", "VirtualRide", "IndoorRide"]) {
    assert.equal(fromStrava({ ...activity, type: "Ride", sport_type }), null);
  }
  assert.equal(fromStrava({ ...activity, type: "Ride", trainer: true }), null);
  assert.equal(fromStrava({ ...activity, distance: 0 }), null);
});
test("création, mise à jour partielle et validation des imports", () => {
  const row = { date: "2026-01-03", type: "walk", distance: 4000 };
  assert.deepEqual(sessionFields(row), row);
  assert.deepEqual(sessionFields({ duration_s: null }, true), { duration_s: null });
  assert.equal(sessionFields({ date: "2025-02-29" }, true), null);
  assert.equal(sessionFields({ ...row, type: "bike" }).type, "bike");
  assert.equal(sessionFields({ ...row, type: "ebike" }), null);
  for (const duration_s of [-1, 0, 0.1, "xx", true]) {
    assert.equal(sessionFields({ ...row, duration_s }), null);
  }
  assert.equal(importFields({ ...row, strava_activity_id: "bad" }), null);
  assert.equal(
    importFields({ ...row, strava_activity_id: "1", start_datetime: "2026-01-03 25:00:00" }),
    null
  );
});
test("renforcement chronométré sans mètres, y compris les changements de sport", () => {
  const row = { date: "2026-09-10", type: "strength", duration_s: 2100 };
  assert.deepEqual(sessionFields(row), { ...row, distance: 0 });
  assert.equal(sessionFields({ ...row, distance: 10 }), null);
  assert.equal(sessionFields({ ...row, duration_s: null }), null);
  assert.equal(sessionFields({ ...row, duration_s: 0 }), null);
  assert.equal(sessionFields({ duration_s: null }, true, row), null);
  assert.equal(sessionFields({ type: "run" }, true, row), null);
  assert.equal(sessionFields({ type: "strength" }, true, { type: "run", duration_s: null }), null);
  assert.deepEqual(sessionFields({ type: "strength" }, true, { type: "walk", duration_s: 900 }), {
    type: "strength",
    distance: 0,
  });
  assert.deepEqual(sessionFields({ type: "run", distance: 4000 }, true, row), {
    type: "run",
    distance: 4000,
  });
  assert.deepEqual(sessionFields({ date: "2026-09-11" }, true, row), { date: "2026-09-11" });
  assert.equal(importFields({ ...row, distance: 0 }).duration_s, 2100);
});

test("Strava WeightTraining inclut le repos et ignore les distances GPS parasites", () => {
  const session = { ...activity, sport_type: "WeightTraining" };
  assert.deepEqual(fromStrava(session), {
    date: "2026-03-08",
    start_datetime: "2026-03-08 00:15:34",
    distance: 0,
    elapsed_s: 3000,
    duration_s: 3000,
    strava_activity_id: activity.id_str,
    type: "strength",
  });
  assert.equal(fromStrava({ ...session, distance: undefined, elapsed_time: 0 }).duration_s, 2700);
  assert.equal(fromStrava({ ...session, distance: 0, elapsed_time: 0, moving_time: 0 }), null);
  assert.deepEqual(fromStrava({ ...activity, sport_type: "Workout", distance: 0 }), fromStrava(session));
  assert.deepEqual(fromStrava({ ...activity, type: "Workout", moving_time: 0 }), fromStrava(session));
  assert.equal(fromStrava({ ...activity, type: "Workout", sport_type: "Yoga" }), null);
  assert.equal(fromStrava({ ...activity, sport_type: "Workout", elapsed_time: 0, moving_time: 0 }), null);
});
test("le Pilates Strava compte en renforcement, avec ou sans type générique Workout", () => {
  const pilates = { ...activity, type: "Workout", sport_type: "Pilates" };
  assert.deepEqual(fromStrava(pilates), fromStrava({ ...activity, sport_type: "WeightTraining" }));
  const fallback = fromStrava({ ...activity, type: "Pilates", elapsed_time: 0, distance: 0 });
  assert.equal(fallback.type, "strength");
  assert.equal(fallback.duration_s, activity.moving_time);
  assert.equal(fromStrava({ ...pilates, elapsed_time: 0, moving_time: 0 }), null);
});
test("course sans chrono, vitesse en km/h et vitesse Strava en mètres par seconde", () => {
  const run = { type: "run", distance: 5000, date: "2026-03-30" };
  assert.deepEqual(sessionFields(run), run);
  assert.equal(sessionFields({ ...run, duration_s: 0 }).duration_s, null);
  assert.equal(sessionFields({ ...run, speed_kmh: 10 }).duration_s, 1800);
  assert.equal(sessionFields({ ...run, duration_s: 1900, speed_kmh: 10 }).duration_s, 1900);
  assert.deepEqual(sessionFields({ speed_kmh: 12 }, true, run), { duration_s: 1500 });
  assert.equal(sessionFields({ ...run, speed_kmh: 0 }).duration_s, null);
  assert.equal(sessionFields({ ...run, speed_kmh: 0.0000001 }).duration_s, null);
  const remote = { ...activity, distance: 5000, moving_time: 0, elapsed_time: null };
  assert.equal(fromStrava(remote).duration_s, null);
  assert.equal(fromStrava({ ...remote, average_speed: 2.5 }).duration_s, 2000);
});

test("une mise à jour Strava sans mesure ne supprime pas le temps déjà connu", async () => {
  const { importSessions } = require("./sessions");
  let updated;
  const db = {
    beginTransaction() {},
    commit() {},
    rollback() {},
    release() {},
    async query(sql, params) {
      if (sql.includes("FROM import_reviews")) return [[]];
      if (sql.startsWith("SELECT")) return [[{ id: "s", external_id: row.strava_activity_id, duration_s: 1800 }]];
      assert.match(sql, /^UPDATE sessions/);
      updated = params[0];
      return [{ changedRows: 1 }];
    },
  };
  const row = fromStrava({ ...activity, moving_time: 0, elapsed_time: null });
  await importSessions({ getConnection: async () => db }, "u", [row], { athleteId: 1 });
  assert.equal(Object.hasOwn(updated, "duration_s"), false);
  assert.equal(updated.distance, 5250);
});

test("les tracés d’équipe exigent des coordonnées valides et un partage explicite hors Strava", () => {
  const { manualFields } = require("./sessions");
  const points = [[48.123456, 2.5], [48.3, 2.6]];
  const data = { type: "walk", date: "2026-02-01", distance: 500, team_route: points, share_route: true };
  assert.deepEqual(JSON.parse(manualFields(data).team_route), [[48.12346, 2.5], [48.3, 2.6]]);
  assert.equal(manualFields({ ...data, share_route: false }), null);
  assert.equal(manualFields(data, { strava_activity_id: "123" }), null);
  assert.equal(manualFields({ team_route: null }, { type: "walk" }).team_route, null);
  assert.equal(manualFields({ type: "strength", duration_s: 20 }, { type: "run", has_route: true }).team_route, null);
  for (const team_route of [[], [points[0]], [[0, 0], [91, 0]], [[0, 0], [0, 0]], Array(1801).fill([0, 0])])
    assert.equal(manualFields({ ...data, team_route }), null);
  assert.equal(importFields(data).team_route, undefined);
});

test("un dépôt volontaire ne partage que les quatre valeurs du fichier, même si la séance existe", async () => {
  const { importSessions } = require("./sessions");
  const shared = [];
  const db = {
    beginTransaction() {}, commit() {}, rollback() {}, release() {},
    async query(sql, params) {
      if (sql.startsWith("SELECT id FROM users")) return [[{ id: "membre" }]];
      if (sql.startsWith("SELECT user_id FROM strava_accounts")) return [[{ user_id: "membre" }]];
      if (sql.includes("FROM import_reviews")) return [[]];
      if (sql.startsWith("SELECT id, duration_s")) return [[{ id: "a", external_id: activity.id_str, duration_s: 7200 }]];
      if (sql.startsWith("UPDATE sessions SET team_csv")) shared.push(params);
      else assert.ok(sql.startsWith("UPDATE sessions SET ?"));
      return [{ changedRows: 1 }];
    },
  };
  const upload = (options) => importSessions({ getConnection: async () => db }, "membre",
    [fromStrava({ ...activity, sport_type: "Workout", name: "Titre privé" })], options);
  await upload({});
  await upload({ athleteId: 10, shareArchive: true });
  assert.equal(shared.length, 0);
  assert.equal((await upload({ shareArchive: true })).updated, 1);
  assert.equal(shared.length, 1);
  const [snapshot, owner, external] = shared[0];
  assert.deepEqual(JSON.parse(snapshot), {
    date: activity.start_date_local.slice(0, 10), type: "strength", distance: 0, duration_s: activity.elapsed_time
  });
  assert.equal(owner, "membre");
  assert.equal(external, activity.id_str);
});

test("la vue publique et la vue administrateur ne sélectionnent que les résumés autorisés", async () => {
  const { registerSessions, publicSessionWhere } = require("./sessions");
  const routes = new Map();
  const api = Object.fromEntries(["get", "put", "post", "delete"].map(method =>
    [method, (url, ...handlers) => routes.set(method + url, handlers.at(-1))]));
  const queries = [];
  registerSessions(api, { query: async (sql, params) => {
    queries.push({ sql, params });
    return [sql.startsWith("UPDATE") ? { affectedRows: 1 } : []];
  } });
  const res = { set() {}, json() {}, status(code) { this.code = code; return this; } };
  const req = { query: {}, params: { userId: "other" }, user: { id: "me" } };
  for (const url of ["/sessions", "/users/:userId/sessions/public", "/users/:userId/sessions"]) {
    await routes.get("get" + url)(req, res);
    const { sql } = queries.pop();
    assert.ok(sql.includes(publicSessionWhere));
    assert.doesNotMatch(sql, /AS start_datetime|created_at AS|AS created_at|strava_name|AS strava_activity_id|polyline/i);
  }
  await routes.get("get/me/sessions")(req, res);
  assert.match(queries.pop().sql, /AS strava_activity_id/);
  const update = routes.get("put/me/sync-visibility");
  await update({ ...req, body: { published: "false" } }, res);
  assert.equal(res.code, 400);
  assert.equal(queries.length, 0);
  await update({ ...req, body: { published: false, user_id: "other" } }, res);
  assert.deepEqual(queries.pop().params, [false, "me"]);
});

test("les prénoms des encouragements restent réservés aux membres actifs sur une séance publique", async () => {
  const { registerSessions, publicSessionWhere } = require("./sessions");
  const auth = () => {};
  let route;
  const api = {
    get(path, ...handlers) { if (path === "/sessions/:id/likes") route = handlers; },
    post() {}, put() {}, delete() {},
  };
  let rows = [{ has_like: 1, name: "Alex", email: "secret" }, { has_like: 1, name: null }];
  registerSessions(api, { query: async (sql, params) => {
    assert.ok(sql.includes(publicSessionWhere));
    assert.match(sql, /viewer\.tracker_active = 1/);
    assert.match(sql, /liker\.tracker_active = 1/);
    assert.match(sql, /ORDER BY liker\.name/);
    assert.deepEqual(params, ["viewer", "session"]);
    return [rows];
  } }, auth);
  assert.equal(route[0], auth);
  const req = { user: { id: "viewer" }, params: { id: "session" } };
  const res = {
    set(key, value) { assert.deepEqual([key, value], ["Cache-Control", "private, no-store"]); },
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; },
  };
  await route[1](req, res);
  assert.deepEqual(res.body, { names: ["Alex", "un membre"] });
  rows = [{ has_like: 0, name: null }];
  await route[1](req, res);
  assert.deepEqual(res.body, { names: [] });
  rows = [];
  await route[1](req, res);
  assert.equal(res.code, 404);
});

test("un export manuel peut contenir deux renforcements le même jour sans comparer leurs durées", async () => {
  const { importSessions } = require("./sessions");
  const sessions = [];
  const db = {
    beginTransaction() {}, commit() {}, rollback() {}, release() {},
    async query(sql, params) {
      if (sql.startsWith("SELECT id FROM users")) return [[{ id: "membre" }]];
      if (sql.startsWith("SELECT COUNT")) return [[{ count: sessions.length }]];
      assert.match(sql, /^INSERT INTO sessions/);
      sessions.push(params);
      return [{ affectedRows: 1 }];
    },
  };
  const strength = { date: "2026-03-08", type: "strength", distance: 0, duration_s: 1200 };
  const upload = () => importSessions({ getConnection: async () => db }, "membre", [strength, strength]);
  assert.equal((await upload()).created, 2);
  assert.equal((await upload()).skipped, 2);
  assert.equal(sessions.length, 2);
});

test("la cloche ne montre que les encouragements publics reçus par le compte connecté", async () => {
  const { registerSessions, publicSessionWhere } = require("./sessions");
  const auth = () => {};
  let route;
  const api = {
    get(path, ...handlers) { if (path === "/me/like-notifications") route = handlers; },
    post() {}, put() {}, delete() {},
  };
  const entry = { id: "like", session_id: "s", type: "run", name: "Alex", date: "2026-03-08", age_s: 61 };
  registerSessions(api, { query: async (sql, params) => {
    assert.ok(sql.includes(publicSessionWhere));
    assert.match(sql, /WHERE s.user_id = \? AND l.user_id <> s.user_id/);
    assert.match(sql, /liker\.tracker_active = 1/);
    assert.match(sql, /ORDER BY l.created_at DESC, l.id DESC LIMIT 40/);
    assert.deepEqual(params, ["owner"]);
    return [[{ ...entry, age_s: "61", email: "private" }]];
  } }, auth);
  assert.equal(route[0], auth);
  const res = {
    set(key, val) { assert.deepEqual([key, val], ["Cache-Control", "private, no-store"]); },
    json(data) { this.data = data; },
  };
  await route[1]({ user: { id: "owner" }, query: { id: "someone-else" } }, res);
  assert.deepEqual(res.data, [entry]);
});

test("ordre local des départs et saisies antidatées, sans exposer les horaires", async () => {
  const { orderSessions } = require("./sessions");
  const date = "2026-01-03";
  const rows = [
    { id: "z", date, local_start: "10:14:59" },
    { id: "a", date, saved_epoch: Date.parse("2026-07-12T08:15:00Z") / 1000 },
    { id: "b", date, saved_epoch: Date.parse("2026-12-01T09:14:00Z") / 1000 },
    { id: "c", date: "2026-01-04", local_start: "00:00:00" },
  ];
  await orderSessions(rows, false);
  assert.deepEqual(rows.map(r => [r.id, r.recent_order]), [["c", 1], ["a", 1], ["z", 2], ["b", 3]]);
  for (const row of rows) assert.deepEqual(Object.keys(row).sort(), ["date", "id", "recent_order"]);
});

test("une séance privée se place entre deux résumés publics", async () => {
  const { orderSessions } = require("./sessions");
  const date = "2026-01-03";
  const rows = [{ id: "a", date, synced: 1, summary_public: 0, local_start: "11:00:00" }];
  const pool = { query: async () => [[{ id: "b", date, local_start: "12:00:00" }, { id: "c", date, local_start: "10:00:00" }]] };
  await orderSessions(rows, true, pool);
  assert.equal(rows[0].recent_order, 1.5);
});

test("fin de séance, pauses comprises, sans ajouter la durée aux saisies manuelles", async () => {
  const { orderSessions } = require("./sessions");
  const date = "2026-03-08";
  const rows = [
    { id: "courte", date, local_start: "10:30:00", finish_offset: 600 },
    { id: "longue", date, local_start: "10:00:00", finish_offset: 3000, duration_s: 1800 },
    { id: "saisie", date, saved_epoch: Date.parse("2026-03-08T09:45:00Z") / 1000, finish_offset: 3600 },
    { id: "nuit", date, local_start: "23:55:00", finish_offset: 900 },
  ];
  await orderSessions(rows, false);
  assert.deepEqual(rows.map(r => r.id), ["nuit", "longue", "saisie", "courte"]);
  assert.ok(rows.every(r => !("finish_offset" in r)));
});

const test = require("node:test");
const assert = require("node:assert/strict");
const { readEvent, routeData, reconcile } = require("./strava-activities");

const event = {
  object_type: "activity",
  aspect_type: "update",
  subscription_id: 7,
  owner_id: 33,
  object_id: 10,
  object_id_str: "12345678901234567",
  updates: { title: "ignoré" },
};
const account = { user_id: "u", athlete_id: 33, access_token: "mock" };
const activity = {
  id: 10,
  athlete: { id: 33 },
  sport_type: "Hike",
  distance: 3510.4,
  start_date_local: "2026-03-08T10:15:00Z",
  moving_time: 3162,
  name: "Les quais 🌳",
  map: { polyline: "detail", summary_polyline: "summary" },
};

test("notifications de titre, confidentialité et suppression, contrôle de l’abonnement et des ID", () => {
  for (const aspect of ["create", "update", "delete"]) {
    assert.deepEqual(readEvent({ ...event, aspect_type: aspect }, "7"), {
      athlete: "33",
      activity: event.object_id_str,
      aspect,
    });
  }
  assert.equal(readEvent({ ...event, updates: { private: "true" } }).aspect, "update");
  assert.equal(readEvent(event, "8"), null);
  for (const patch of [
    { owner_id: 0 },
    { object_type: "athlete" },
    { object_id_str: "a" },
    { object_id_str: "1/2" },
    { object_id_str: null, object_id: 2 ** 55 },
    { aspect_type: "add" },
  ])
    assert.equal(readEvent({ ...event, ...patch }), null);
});

test("seuls le titre et la ligne GPS sont renvoyés, avec repli sur le tracé simplifié", () => {
  assert.deepEqual(routeData(activity), { name: activity.name, polyline: "detail" });
  assert.equal(routeData({ map: { polyline: "", summary_polyline: "short" } }).polyline, "short");
  assert.equal(routeData({ map: null }).polyline, null);
});

// La base de test ne fournit que des séances liées. Toute tentative d'insertion échoue.
function database() {
  const writes = [];
  const db = {
    beginTransaction() {},
    commit() {},
    rollback() {},
    release() {},
    async query(sql, params) {
      if (sql.startsWith("SELECT") && sql.includes("FROM import_reviews")) return [[]];
      if (sql.startsWith("SELECT")) return [[{ id: "local", external_id: "10", duration_s: 500 }]];
      assert.match(sql, /^(UPDATE sessions|DELETE FROM sessions|DELETE FROM session_likes|DELETE r FROM import_reviews)/);
      writes.push({ sql, params });
      return [{ changedRows: 1 }];
    },
  };
  return { writes, getConnection: async () => db };
}

test("une mise à jour Strava vers Pilates conserve la séance en renforcement", async (t) => {
  const pool = database();
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ ...activity, type: "Workout", sport_type: "Pilates", elapsed_time: 1800 })
  );
  const result = await reconcile(pool, account, "10", "update");
  assert.equal(result.updated, 1);
  assert.equal(pool.writes.length, 1);
  const [values] = pool.writes[0].params;
  assert.equal(values.type, "strength");
  assert.equal(values.distance, 0);
  assert.equal(values.duration_s, 1800);
});

test("un changement de titre actualise toutes les métriques par identifiant, sans stocker le trajet", async (t) => {
  const pool = database();
  t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(url, "https://www.strava.com/api/v3/activities/10");
    return Response.json(activity);
  });
  const result = await reconcile(pool, account, "10", "update");
  assert.equal(result.updated, 1);
  assert.equal(pool.writes.length, 1);
  assert.deepEqual(pool.writes[0].params, [
    {
      type: "walk",
      date: "2026-03-08",
      start_datetime: "2026-03-08 10:15:00",
      strava_activity_id: "10",
      duration_s: 3162,
      distance: 3510,
      strava_name: activity.name,
    },
    "u",
    "10",
  ]);
});

test("une notification seule, une erreur ou une réponse d’un autre propriétaire ne supprime rien", async (t) => {
  const pool = database();
  let status = 200;
  t.mock.method(globalThis, "fetch", async () => Response.json(activity, { status }));
  for (status of [200, 401, 403, 429, 503]) {
    await assert.rejects(reconcile(pool, account, "10", "delete"));
  }
  status = 200;
  await assert.rejects(reconcile(pool, { ...account, athlete_id: 55 }, "10", "update"));
  await assert.rejects(reconcile(pool, account, "11", "update"));
  status = 404;
  await assert.rejects(reconcile(pool, account, "10", "update"));
  assert.equal(pool.writes.length, 0);
  assert.deepEqual(await reconcile(pool, account, "10", "delete"), { removed: 1 });
  assert.equal(pool.writes.length, 3);
  assert.match(pool.writes[2].sql, /DELETE r FROM import_reviews/);
  assert.match(
    pool.writes[1].sql,
    /DELETE FROM sessions WHERE id = \? AND user_id = \? AND strava_activity_id = \?/
  );
  assert.deepEqual(pool.writes[1].params, ["local", "u", "10"]);
});

test("rattrapage annuel par identifiant, pas de réécriture des durées ni de doublon manuel", async () => {
  const { importSessions } = require("./sessions");
  const base = { type: "run", date: "2026-03-08", duration_s: 500 };
  const existing = [
    { ...base, external_id: "1", duration_s: null },
    { ...base, external_id: "2", duration_s: 400 },
    { ...base, date: "2026-03-09", external_id: null },
    { ...base, date: "2026-03-10", external_id: "42" },
  ];
  const batch = [
    { ...base, strava_activity_id: "1" },
    { ...base, strava_activity_id: "2" },
    { ...base, strava_activity_id: "3" },
    { ...base, date: "2026-03-09", strava_activity_id: "4" },
    { ...base, date: "2026-03-10", strava_activity_id: "5" },
    { ...base, date: "2026-03-10", strava_activity_id: "6", type: "walk" },
  ];
  const writes = [];
  const db = {
    beginTransaction() {}, commit() {}, rollback() {}, release() {},
    async query(sql, params) {
      if (sql.includes("FROM sessions")) return [existing];
      if (sql.startsWith("SELECT") && sql.includes("FROM import_reviews")) return [[]];
      if (sql.startsWith("SELECT")) return [[{ id: "u" }]];
      writes.push([sql.split(" ")[0], params.strava_activity_id || params.external_id || params[0]]);
      return [{ affectedRows: 1 }];
    },
  };
  const result = await importSessions({ getConnection: async () => db }, "u", batch, { athleteId: 12, recover: true });
  assert.deepEqual(result, { created: 2, updated: 1, skipped: 1, uncertain: 2 });
  assert.deepEqual(writes, [["UPDATE", 500], ["INSERT", "3"], ["INSERT", "4"], ["INSERT", "5"], ["INSERT", "6"]]);
});

test("rattrapage paginé, année locale, identifiants uniques et vérification du propriétaire", async (t) => {
  const { yearActivities } = require("./strava-activities");
  const pages = [[activity, { ...activity, id: 11, start_date_local: "2025-12-31T23:58:00Z" }],
    [activity, { ...activity, id: 12, start_date_local: "2026-01-01T00:01:00Z" }], []];
  t.mock.method(globalThis, "fetch", async (url) => {
    const index = Number(new URL(url).searchParams.get("page")) - 1;
    return Response.json(pages[index]);
  });
  const result = await yearActivities(account, 2026);
  assert.deepEqual(result.map((s) => s.strava_activity_id), ["10", "12"]);
  await assert.rejects(yearActivities({ ...account, athlete_id: "99" }, 2026), { status: 403 });
});

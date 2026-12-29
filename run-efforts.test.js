const test = require("node:test");
const assert = require("node:assert/strict");
const { fromStrava, sessionFields, importFields, importSessions, registerSessions } = require("./sessions");
const { reconcile } = require("./strava-activities");

const run = {
  athlete: { id: 8 }, id: 20, sport_type: "Run", distance: 10275, start_date_local: "2026-11-15T10:00:00Z",
  moving_time: 3346, elapsed_time: 3358,
};
const effort = { distance: 10000, elapsed_time: 3238, moving_time: 3235, name: "private", start_index: 300 };

test("les efforts gardent le temps écoulé sur la distance précise, sans les détails ni les temps invalides", () => {
  const values = fromStrava({ ...run, best_efforts: [
    effort, { ...effort, elapsed_time: 3240 }, null, { distance: 5000, elapsed_time: 1500 },
    { distance: 5000, elapsed_time: -1 }, { distance: 5000, elapsed_time: 1.2 },
    { distance: 1000, elapsed_time: 260 }, { distance: 42195, elapsed_time: 3000 },
  ] });
  assert.equal(values.duration_s, 3346);
  assert.deepEqual(JSON.parse(values.run_efforts), { 5000: 1500, 10000: 3238 });
  assert.equal(fromStrava({ ...run, best_efforts: [{ ...effort, elapsed_time: 4000 }] }).run_efforts, null);
  assert.equal(fromStrava({ ...run, best_efforts: [effort], sport_type: "Walk" }).run_efforts, undefined);
  assert.equal(sessionFields(values).run_efforts, undefined);
  assert.equal(importFields(values).run_efforts, undefined);
  const race = fromStrava({ ...run, distance: 42400, elapsed_time: 17000, best_efforts: [
    { distance: 21097, elapsed_time: 6900 }, { distance: 42195, elapsed_time: 14800 },
  ] });
  assert.deepEqual(JSON.parse(race.run_efforts), { "21097.5": 6900, 42195: 14800 });
});

test("le webhook actualise les efforts, la liste les préserve tant que la course ne change pas", async (t) => {
  let patch;
  const db = {
    beginTransaction() {}, commit() {}, rollback() {}, release() {},
    async query(sql, params) {
      if (sql.includes("FROM import_reviews")) return [[]];
      if (sql.startsWith("SELECT")) return [[{ id: "s", external_id: "20", type: "run", distance: 10275 }]];
      assert.match(sql, /^UPDATE sessions/);
      patch = params[0];
      return [{ changedRows: 1 }];
    },
  };
  const pool = { getConnection: async () => db };
  const account = { user_id: "u", athlete_id: 8, access_token: "mock" };
  let detail = { ...run, best_efforts: [effort] };
  t.mock.method(globalThis, "fetch", async () => Response.json(detail));
  await reconcile(pool, account, "20", "create");
  assert.deepEqual(JSON.parse(patch.run_efforts), { 10000: 3238 });
  await importSessions(pool, "u", [fromStrava(run)], { athleteId: 8 });
  assert.ok(!Object.hasOwn(patch, "run_efforts"));
  await importSessions(pool, "u", [fromStrava({ ...run, distance: 8000 })], { athleteId: 8 });
  assert.equal(patch.run_efforts, null);
  detail = run;
  await reconcile(pool, account, "20", "update");
  assert.equal(patch.run_efforts, null);
  detail = { ...run, sport_type: "Walk" };
  await reconcile(pool, account, "20", "update");
  assert.equal(patch.run_efforts, null);
});

test("seuls les résumés des courses liées exposent leurs durées par distance", async () => {
  let list;
  const api = { get(path, fn) { if (path === "/sessions") list = fn; }, post() {}, put() {}, delete() {} };
  const row = { date: "2026-03-01", type: "run", synced: 1, run_efforts: JSON.stringify({ 10000: 3238 }) };
  registerSessions(api, { query: async (sql) => {
    assert.match(sql, /s\.run_efforts/);
    assert.match(sql, /u\.publish_synced_stats = 1/);
    return [[{ ...row, id: "c" }, { ...row, id: "b", type: "walk" }, { ...row, id: "a", synced: 0 }]];
  } });
  let results;
  await list({ params: {}, query: {} }, { set() {}, json(rows) { results = rows; } });
  assert.deepEqual(results.map(r => r.run_efforts), [{ 10000: 3238 }, undefined, undefined]);
});

const test = require("node:test");
const assert = require("node:assert/strict");
const { reading, saveReadings, syncCardio, registerCardio } = require("./cardio");
const { yearActivities, reconcile } = require("./strava-activities");
const { fromStrava, importFields } = require("./sessions");

const account = { user_id: "member", athlete_id: "82", access_token: "mock" };
const activity = {
  athlete: { id: 82 },
  id: 22,
  sport_type: "Run",
  distance: 5250,
  start_date_local: "2026-03-08T10:00:00Z",
  moving_time: 1800,
  has_heartrate: true,
  average_heartrate: 145.41,
  max_heartrate: 167,
};
const sample = { type: "run", date: "2026-03-08", value: { bpm: 145.4, peak: 167 } };
const measures = new Map([["22", sample]]);

test("mesures facultatives et privées, hors séance, import, demande et export", () => {
  assert.deepEqual(reading(activity), sample.value);
  for (const patch of [
    { has_heartrate: false },
    { average_heartrate: 0 },
    { average_heartrate: null },
    { average_heartrate: Infinity },
    { average_heartrate: -10 },
    { average_heartrate: "160" },
  ])
    assert.equal(reading({ ...activity, ...patch }), null);
  assert.deepEqual(reading({ ...activity, max_heartrate: 50 }), { bpm: 145.4, peak: null });
  const row = fromStrava(activity);
  assert.doesNotMatch(JSON.stringify(row), /heart|bpm|cardio/i);
  assert.doesNotMatch(JSON.stringify(importFields({ ...row, average_bpm: 120, cardio: true })), /bpm|cardio/);
});

test("l’import cardio est limité à l’année et à l’athlète et ne modifie pas les séances", async (t) => {
  const mock = t.mock.method(globalThis, "fetch", async (url) =>
    Response.json(
      url.endsWith("&page=1")
        ? [activity, { ...activity, id: 21, start_date_local: "2025-12-31T23:00:00Z" }]
        : [],
    ),
  );
  const map = new Map();
  const result = await yearActivities(account, 2026, map);
  assert.deepEqual(map, measures);
  assert.doesNotMatch(JSON.stringify(result), /heart|bpm|cardio/i);
  await assert.rejects(yearActivities({ ...account, athlete_id: "7" }, 2026, new Map()), { status: 403 });
  for (const body of [null, { year: 2026 }, { year: 2026, enable: "true" }, { year: 1820, enable: true }])
    await assert.rejects(syncCardio({}, account, body, yearActivities), { status: 400 });
  assert.equal(mock.mock.callCount(), 3);
});

test("le webhook respecte l’activation et le propriétaire, même si le résumé est public", async (t) => {
  const writes = [];
  let enabled = false;
  const db = {
    beginTransaction() {},
    commit() {},
    rollback() {},
    release() {},
    async query(sql, params) {
      if (sql.includes("FROM import_reviews")) return [[]];
      if (sql.includes("FROM cardio_tracking")) {
        assert.deepEqual(params, ["member", "82"]);
        return [enabled ? [{ user_id: "member" }] : []];
      }
      if (sql.includes("strava_activity_id IN (?)")) {
        assert.deepEqual(params, ["member", ["22"]]);
        return [
          [
            { id: "s", type: "run", day: sample.date, external: "22" },
            { id: "other", type: "walk", day: sample.date, external: "22" },
          ],
        ];
      }
      if (sql.startsWith("SELECT")) return [[{ id: "s", external_id: "22", type: "run", distance: 5250 }]];
      if (sql.startsWith("UPDATE sessions")) {
        assert.doesNotMatch(JSON.stringify(params), /cardio|bpm|heart/i);
        return [{ changedRows: 1 }];
      }
      writes.push({ sql, params });
      return [{}];
    },
  };
  const pool = { getConnection: async () => db };
  t.mock.method(globalThis, "fetch", async () => Response.json(activity));
  await reconcile(pool, account, "22", "create");
  assert.deepEqual(writes, []);
  enabled = true;
  await reconcile(pool, account, "22", "update");
  assert.deepEqual(writes[0].params, [[["s", "member", "run", 145.4, 167]]]);
  await saveReadings(db, "member", "82", new Map([["22", { ...sample, value: null }]]));
  assert.match(writes[1].sql, /^DELETE FROM session_cardio/);
  assert.deepEqual(writes[1].params, ["member", ["s"]]);
});

test("lecture et retrait privés, même pour un administrateur qui indique un autre membre", async () => {
  const auth = () => {},
    routes = {},
    calls = [];
  const register = (key) => (path, guard, fn) => {
    assert.equal(path, "/me/cardio");
    assert.equal(guard, auth);
    routes[key] = fn;
  };
  registerCardio(
    { get: register("read"), delete: register("remove") },
    {
      query: async (sql, params) => {
        calls.push({ sql, params });
        return [[]];
      },
    },
    auth,
    (fn) => fn,
  );
  for (const action of Object.values(routes)) {
    await action(
      { user: { id: "me", role: "admin" }, params: { id: "other" }, body: { user_id: "other" } },
      { set: (k, v) => assert.equal(v, "private, no-store"), json() {} },
    );
  }
  assert.deepEqual(
    calls.map((c) => c.params),
    [["me"], ["me"]],
  );
  assert.match(calls[0].sql, /WHERE a.user_id = \?/);
  assert.match(calls[1].sql, /DELETE FROM cardio_tracking WHERE user_id = \?/);
});

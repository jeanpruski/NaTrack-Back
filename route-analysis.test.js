const test = require("node:test");
const assert = require("node:assert/strict");
const { routePreviews, invalidateRoutes, samplesFromStreams, metricSplits } = require("./route-analysis");
const { registerStravaActivities } = require("./strava-activities");

test("aucune route hors des séances du propriétaire, même avec le cache et après suppression", async () => {
  let ids = ["11", "12"];
  const pool = {
    query: async (sql, params) => {
      assert.match(sql, /s.user_id = \? AND a.athlete_id = \?/);
      assert.deepEqual(params, ["7", "99", "2025-01-01", "2026-01-01"]);
      return [ids.map((external_id) => ({ id: "local" + external_id, external_id }))];
    },
  };
  let calls = 0;
  const utils = {
    request: async () => {
      calls++;
      return [11, 12, 13].map((id) => ({ id, owner: "99", map: { summary_polyline: "example" } }));
    },
    belongsTo: (a, b) => a.athlete_id === b.owner,
    stravaId: String,
    failure: (status) => new Error(String(status)),
  };
  const load = (year) => routePreviews(pool, { user_id: "7", athlete_id: "99" }, year, utils);
  await assert.rejects(load(22), /400/);
  assert.deepEqual(
    (await load(2025)).map((r) => r.id),
    ["local11", "local12"],
  );
  ids = ["12"];
  assert.deepEqual(await load(2025), [{ id: "local12", polyline: "example", elevation_m: null }]);
  assert.equal(calls, 1);
  invalidateRoutes("99");
  utils.belongsTo = () => false;
  await assert.rejects(load(2025), /403/);
});

test("données GPS alignées, valeurs absentes, pas de kilomètres incomplets", () => {
  const values = {
    distance: { data: [0, 20, 20, 50] },
    time: { data: [0, 8, 9, 16] },
    latlng: {
      data: [
        [0, 1],
        [93, 0],
        [1, 1],
        [2, 2],
      ],
    },
    altitude: { data: [6] },
  };
  assert.deepEqual(
    samplesFromStreams(values).map((r) => [r.d, r.t, r.z, r.xy]),
    [
      [0, 0, null, [0, 1]],
      [20, 8, null, null],
      [50, 16, null, [2, 2]],
    ],
  );
  assert.deepEqual(samplesFromStreams({}), []);
  assert.deepEqual(
    metricSplits({
      splits_metric: [
        { distance: 1000.2, moving_time: 300 },
        { distance: 580, moving_time: 180 },
      ],
    }),
    [300],
  );
});

test("le détail contrôle le propriétaire avant tout flux et survit à la limite Strava", async (t) => {
  const routes = {};
  const api = {
    get: (p, ...handlers) => {
      routes[p] = handlers.at(-1);
    },
    post() {},
  };
  const account = { user_id: "7", athlete_id: 9, access_token: "fake" };
  let match = false;
  registerStravaActivities(api, {
    pool: {
      query: async (sql, params) => {
        assert.deepEqual(params, ["abc", "7"]);
        return [match ? [{ external_id: "42" }] : []];
      },
    },
    requireAuth() {},
    getStravaAccountByUser: async () => account,
    ensureStravaAccessByAthlete: async () => account,
  });
  const spy = t.mock.method(globalThis, "fetch", async (url) =>
    url.includes("streams?")
      ? new Response("", { status: 429 })
      : Response.json({ id: 42, athlete: { id: 9 }, map: { polyline: "test" } }),
  );
  const req = { user: { id: "7" }, params: { id: "abc" }, query: { analysis: "1" } };
  const res = {
    set() {},
    status(code) {
      this.code = code;
      return this;
    },
    json(data) {
      this.body = data;
    },
  };
  await routes["/me/sessions/:id/route"](req, res);
  assert.equal(res.code, 404);
  assert.equal(spy.mock.calls.length, 0);
  match = true;
  await routes["/me/sessions/:id/route"](req, res);
  assert.equal(res.body.stream_error, "limit");
  assert.equal(res.body.polyline, "test");
  assert.equal(spy.mock.calls.length, 2);
});

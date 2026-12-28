const test = require("node:test");
const assert = require("node:assert/strict");
const { registerRouteAccess } = require("./route-access");
const { routePreviews, invalidateRoutes } = require("./route-analysis");

test("le cache du propriétaire n’expose ni séance privée ni visibilité inconnue au destinataire", async () => {
  const account = { user_id: "a", athlete_id: "512" };
  const activities = [{ private: true }, { visibility: "only_me", private: false }, {},
    { visibility: "everyone" }, { private: false }, { visibility: "followers_only" },
    { visibility: "everyone", private: true }, { visibility: "unknown", private: false }];
  const pool = { query: async () => [activities.map((_, i) => ({ id: i, external_id: String(i) }))] };
  let calls = 0;
  const utils = {
    request: async () => {
      calls++;
      return activities.map((a, id) => ({ ...a, id, map: { summary_polyline: "route" } }));
    },
    belongsTo: () => true, stravaId: String, failure: Error,
  };
  const load = (shared) => routePreviews(pool, account, 2025, { ...utils, shared });
  assert.equal((await load(false)).length, activities.length);
  assert.deepEqual((await load(true)).map(r => r.id), [3, 4, 5]);
  assert.equal(calls, 1);
  invalidateRoutes(account.athlete_id);
});

test("l’accès est vérifié avant et après lecture et ne livre que la ligne du parcours demandé", async () => {
  let allowed, calls = 0, revoked = false;
  const auth = () => {};
  let endpoint;
  const api = {
    get(path, guard, handler) {
      assert.equal(guard, auth);
      if (path === "/users/:id/route-previews") endpoint = handler;
    },
    post(path, guard) { assert.equal(guard, auth); },
  };
  const pool = { query: async (sql, args) => {
    assert.match(sql, /r.granted_at IS NOT NULL/);
    assert.match(sql, /o.publish_synced_stats = 1/);
    assert.match(sql, /v.tracker_active = 1/);
    assert.deepEqual(args, ["viewer", "owner"]);
    return [allowed ? [allowed] : []];
  }};
  registerRouteAccess(api, { pool, requireAuth: auth, previews: async (athlete, owner, year) => {
    calls++;
    assert.deepEqual([athlete, owner, year], ["20", "owner", 2026]);
    if (revoked) allowed = null;
    return [{ id: "s", polyline: "gps", elevation_m: 2, name: "secret" }, { id: "other", polyline: "gps" }];
  }});
  const read = async () => {
    const res = {
      set(header, value) { assert.equal(header, "Cache-Control"); assert.match(value, /no-store/); },
      json(body) { this.body = body; }, status(code) { this.code = code; return this; },
    };
    await endpoint({ user: { id: "viewer", role: "admin" }, params: { id: "owner" },
      query: { year: "2026", session: "s" } }, res);
    return res;
  };
  assert.equal((await read()).code, 404);
  assert.equal(calls, 0);
  allowed = { id: "grant", athlete: "20" };
  assert.deepEqual((await read()).body, [{ id: "s", polyline: "gps" }]);
  revoked = true;
  assert.equal((await read()).code, 404);
  assert.equal(calls, 2);
});

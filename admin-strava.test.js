const { test } = require("node:test");
const assert = require("node:assert/strict");
const { registerStravaActivities } = require("./strava-activities");

const linked = { user_id: "member", athlete_id: "123", access_token: "mock" };
const activity = {
  id: 33,
  athlete: { id: 123 },
  sport_type: "Walk",
  distance: 5400,
  start_date_local: "2025-03-08T10:15:00Z",
  moving_time: 3000,
  name: "private",
};

function setup(t, overrides = {}) {
  const handlers = {};
  const guard = () => {},
    admin = () => {};
  const register = (path, ...chain) => {
    if (!path.startsWith("/users/:userId/strava/")) return;
    assert.equal(chain.length, 3);
    assert.equal(chain[0], guard);
    assert.equal(chain[1], admin);
    handlers[path.split("/").at(-1)] = chain[2];
  };
  const writes = [],
    grants = [];
  let rollback = false;
  const db = {
    beginTransaction() {},
    release() {},
    commit() {},
    rollback() {
      rollback = true;
    },
    async query(sql, params) {
      if (sql.includes("JOIN users a")) {
        assert.match(sql, /a.role = 'admin'/);
        assert.match(sql, /FOR UPDATE/);
        assert.deepEqual(params, ["admin", "member"]);
        return [overrides.revoked ? [] : [{ id: "member" }]];
      }
      if (sql.includes("FROM strava_accounts")) {
        assert.deepEqual(params, ["member", "123"]);
        return [overrides.disconnected ? [] : [{ user_id: "member" }]];
      }
      if (sql.includes("FROM import_reviews") || sql.includes("FROM cardio_tracking")) return [[]];
      if (sql.startsWith("INSERT INTO sessions")) {
        writes.push(params);
        return [{ affectedRows: 1 }];
      }
      assert.match(sql, /FROM sessions WHERE user_id = \?/);
      assert.equal(params[0], "member");
      return [[]];
    },
  };
  const pool = {
    async query(sql, params) {
      assert.match(sql, /u.tracker_active = 1/);
      assert.match(sql, /COALESCE\(u.is_bot,0\) = 0/);
      assert.deepEqual(params, ["member"]);
      return [overrides.inactive ? [] : [{ id: "member", athlete: overrides.manual ? null : "123" }]];
    },
    getConnection: async () => db,
  };
  const calls = t.mock.method(globalThis, "fetch", async (url, opts) => {
    assert.equal(opts.headers.Authorization, "Bearer mock");
    if (overrides.error) return new Response(null, { status: overrides.error });
    return Response.json(url.endsWith("&page=2") ? [] : [activity]);
  });
  registerStravaActivities(
    { get: register, post: register },
    {
      pool,
      requireAuth: guard,
      requireAdmin: admin,
      ensureStravaAccessByAthlete: async (id) => {
        grants.push(id);
        return overrides.mismatch ? { ...linked, user_id: "another" } : linked;
      },
    },
  );
  assert.deepEqual(Object.keys(handlers).sort(), ["check", "recover", "status", "sync"]);
  async function invoke(action, body = {}) {
    const res = {
      code: 200,
      set(name, value) {
        assert.equal(name, "Cache-Control");
        assert.match(value, /no-store/);
      },
      json(data) {
        this.body = data;
      },
      status(code) {
        this.code = code;
        return this;
      },
    };
    await handlers[action]({ user: { id: "admin" }, params: { userId: "member" }, body }, res);
    return res;
  }
  return { invoke, calls, grants, writes, rolledBack: () => rollback };
}

test("les quatre routes Strava du profil exigent un admin et ne renvoient ni secrets ni activités", async (t) => {
  const { invoke, calls, grants, writes } = setup(t);
  assert.deepEqual((await invoke("status")).body, { connected: true });
  assert.equal(calls.mock.callCount(), 0);
  assert.deepEqual((await invoke("check")).body, { verified: true });
  assert.deepEqual(grants, ["123"]);
  assert.equal(writes.length, 0);
});

test("l’admin synchronise le seul profil demandé avec sa liaison existante", async (t) => {
  const { invoke, writes, grants } = setup(t);
  const spoof = { user_id: "admin", athlete_id: 900, access_token: "ignored", linkManual: true };
  assert.deepEqual((await invoke("sync", spoof)).body, { created: 1, updated: 0, skipped: 0 });
  assert.deepEqual((await invoke("recover", { ...spoof, year: 2025 })).body, {
    created: 1,
    updated: 0,
    skipped: 0,
    uncertain: 0,
  });
  assert.deepEqual(grants, ["123", "123"]);
  assert.deepEqual(
    writes.map((r) => [r.user_id, r.type, r.distance]),
    [
      ["member", "walk", 5400],
      ["member", "walk", 5400],
    ],
  );
});

for (const [flag, code] of [
  ["inactive", 404],
  ["manual", 409],
  ["mismatch", 409],
]) {
  test("aucun import pour un profil inaccessible · " + flag, async (t) => {
    const { invoke, calls, writes } = setup(t, { [flag]: true });
    if (flag === "manual") assert.deepEqual((await invoke("status")).body, { connected: false });
    for (const action of ["check", "sync", "recover"])
      assert.equal((await invoke(action, { year: 2025 })).code, code);
    assert.equal(calls.mock.callCount(), 0);
    assert.equal(writes.length, 0);
  });
}
for (const [flag, code] of [
  ["revoked", 403],
  ["disconnected", 409],
]) {
  test("retrait des droits pendant la récupération · " + flag, async (t) => {
    const { invoke, writes, rolledBack } = setup(t, { [flag]: true });
    for (const action of ["sync", "recover"]) assert.equal((await invoke(action, { year: 2025 })).code, code);
    assert.equal(writes.length, 0);
    assert.equal(rolledBack(), true);
  });
}
test("année invalide sans appel, réautorisation si Strava refuse la lecture", async (t) => {
  const { invoke, calls } = setup(t, { error: 401 });
  assert.equal((await invoke("recover", { year: "2025" })).code, 400);
  assert.equal(calls.mock.callCount(), 0);
  assert.equal((await invoke("check")).code, 409);
});
test("limitation Strava distincte d’une autorisation manquante", async (t) => {
  const { invoke } = setup(t, { error: 429 });
  assert.equal((await invoke("sync")).code, 429);
});

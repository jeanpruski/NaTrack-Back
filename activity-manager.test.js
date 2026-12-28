const test = require("node:test");
const assert = require("node:assert/strict");
const { registerSessions } = require("./sessions");
const { userDetails } = require("./account");

function configure(t) {
  const prior = process.env.NATRACK_ACTIVITY_ADMIN_ID;
  t.after(() => {
    if (prior === undefined) delete process.env.NATRACK_ACTIVITY_ADMIN_ID;
    else process.env.NATRACK_ACTIVITY_ADMIN_ID = prior;
  });
  process.env.NATRACK_ACTIVITY_ADMIN_ID = "manager";
}

const manager = { id: "manager", role: "admin", tracker_active: 1 };

test("seul le compte actif désigné reçoit le droit de gérer les séances des autres", (t) => {
  configure(t);
  assert.equal(userDetails(manager).can_manage_sessions, true);
  for (const changes of [{ id: "other" }, { role: "user" }, { tracker_active: 0 }, { is_bot: 1 }]) {
    assert.equal(userDetails({ ...manager, ...changes }).can_manage_sessions, false);
  }
  delete process.env.NATRACK_ACTIVITY_ADMIN_ID;
  assert.equal(userDetails(manager).can_manage_sessions, false);
});

test("l’API contrôle le gestionnaire et la publication avant de modifier ou supprimer une séance liée", async (t) => {
  configure(t);
  const routes = new Map(),
    queries = [];
  const api = Object.fromEntries(
    ["get", "put", "post", "delete"].map((method) => [
      method,
      (url, ...handlers) => routes.set(method + url, handlers),
    ]),
  );
  const db = {
    beginTransaction() {},
    commit() {},
    rollback() {},
    release() {},
    async getConnection() {
      return this;
    },
    async query(sql, params) {
      queries.push({ sql, params });
      if (sql.startsWith("SELECT")) return [[{ type: "run", distance: 5000, strava_activity_id: 42 }]];
      return [{ affectedRows: 1 }];
    },
  };
  const auth = () => {},
    admin = () => {};
  registerSessions(api, db, auth, admin);
  const res = {
    status(code) {
      this.code = code;
      return this;
    },
    json(body) {
      this.body = body;
    },
    end() {},
  };
  const req = {
    params: { userId: "athlete", id: "session" },
    body: { distance: 5100, user_id: "x", strava_activity_id: "55" },
  };
  for (const verb of ["put", "delete"]) {
    const [checkAuth, checkRole, action] = routes.get(verb + "/users/:userId/sessions/:id");
    assert.equal(checkAuth, auth);
    assert.equal(checkRole, admin);
    await action({ ...req, user: { ...manager, id: "other" } }, res);
    assert.equal(res.code, 403);
    assert.equal(queries.length, 0);
    await action({ ...req, user: manager }, res);
    assert.equal(queries.length, verb === "put" ? 2 : 1);
    for (const { sql, params } of queries) {
      assert.match(sql, /sessions.strava_activity_id IS NULL OR u.publish_synced_stats = 1/);
      assert.match(sql, /u.tracker_active = 1/);
      assert.deepEqual(params.slice(-2), ["session", "athlete"]);
    }
    if (verb === "put") {
      assert.deepEqual(queries.at(-1).params[0], { distance: 5100, run_efforts: null });
      assert.deepEqual(res.body, { id: "session", user_id: "athlete", distance: 5100 });
    } else assert.equal(res.code, 204);
    queries.length = 0;
  }
});

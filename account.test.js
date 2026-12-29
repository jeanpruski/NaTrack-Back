const test = require("node:test");
const assert = require("node:assert/strict");
const {
  profileFields,
  slugFor,
  shoeFields,
  sessionActive,
  photoBytes,
  userDetails,
  saveAccount,
} = require("./account");

test("le profil ne change ni propriétaire, ni rôle, ni email, et garde son URL d’origine", () => {
  assert.deepEqual(
    profileFields({ id: 42, name: "  Alice    R. ", role: "admin", email: "x", preferred_sport: "strength" }),
    { name: "Alice R.", preferred_sport: "strength" },
  );
  assert.equal(slugFor({ name: "Élise  D." }), "elise-d");
  assert.equal(slugFor({ name: "Eli", slug: "elise-d" }), "elise-d");
  for (const name of ["  ", "*", "x".repeat(33), [], null])
    assert.throws(() => profileFields({ name, preferred_sport: "run" }));
  assert.throws(() => profileFields({ name: "Ana", preferred_sport: "other" }));
});
test("la paire accepte une date civile et des kilomètres valides, le retrait est explicite", () => {
  const shoes = { shoe_name: "  Route ", shoe_start_date: "2024-02-29", shoe_target_km: 600 };
  assert.equal(shoeFields(shoes).shoe_name, "Route");
  for (const item of [
    { shoe_start_date: "2026-02-29" },
    { shoe_target_km: 0 },
    { shoe_initial_m: -1 },
    { shoe_target_km: "600" },
    { shoe_initial_m: 0.1 },
    { shoe_name: "" },
  ]) {
    assert.throws(() => shoeFields({ ...shoes, ...item }));
  }
  assert.deepEqual(shoeFields({ clear: true }), {
    shoe_name: null,
    shoe_start_date: null,
    shoe_target_km: null,
  });
});
test("un jeton antérieur reste valide jusqu’au changement du mot de passe", async () => {
  const pool = (version) => ({ query: async () => [[{ version }]] });
  assert.equal(await sessionActive(pool(0), { id: "a" }), true);
  assert.equal(await sessionActive(pool(1), { id: "a" }), false);
  assert.equal(await sessionActive(pool(1), { id: "a", version: 1 }), true);
  assert.equal(await sessionActive({ query: async () => [[]] }, { id: "b" }), false);
});
test("un jeton révoqué ne peut pas modifier le profil pendant une autre transaction", async () => {
  const calls = [];
  const conn = {
    beginTransaction: async () => {},
    query: async (sql, params) => {
      calls.push(params);
      return [[{ id: "a", auth_version: 2 }]];
    },
    rollback: async () => calls.push("rollback"),
    release: () => calls.push("release"),
  };
  await assert.rejects(
    saveAccount({ getConnection: async () => conn }, { id: "a", version: 1 }, "profile", { id: "b" }),
    { accountStatus: 401 },
  );
  assert.deepEqual(calls, [["a"], "rollback", "release"]);
});
test("les réponses privées excluent le hash et la version de session", () => {
  const result = userDetails({
    password_hash: "fake",
    auth_version: 2,
    avatar: null,
    avatar_public: 0,
    tracker_active: 0,
    publish_synced_stats: 1,
  });
  assert.equal(result.publish_synced_stats, false);
  assert.equal(result.avatar_public, false);
  assert.equal("password_hash" in result, false);
  assert.equal("auth_version" in result, false);
});
test("photo facultative, aucun lien externe ni format actif", () => {
  assert.equal(photoBytes(null), null);
  for (const value of [
    "https://example.test/x.jpg",
    "data:image/svg+xml;base64,AAAA",
    "data:image/jpeg;base64,AAAA",
    "data:image/jpeg;base64," + "A".repeat(90000),
    {},
  ])
    assert.throws(() => photoBytes(value), { accountStatus: 400 });
});

test("la photo d’un profil actif est publique et peut être retirée", async () => {
  const account = { id: "a", name: "Anne", auth_version: 0, avatar: Buffer.from("photo"), avatar_public: 0, tracker_active: 1 };
  const db = {
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release() {},
    async query(sql, params) {
      if (sql.startsWith("UPDATE account_settings SET")) Object.assign(account, params[0]);
      return [[{ ...account }]];
    },
  };
  const save = (extra) => saveAccount({ getConnection: async () => db }, { id: "a" }, "profile", {
    name: account.name, preferred_sport: "walk", ...extra,
  });
  assert.equal((await save({ avatar_public: false })).user.avatar_public, true);
  account.tracker_active = 0;
  assert.equal((await save({ avatar_public: true })).user.avatar_public, false);
  account.tracker_active = 1;
  const removed = (await save({ photo: null })).user;
  assert.equal(removed.avatar_public, false);
  assert.equal(removed.avatar, null);
  assert.equal(account.avatar_version, null);
});

test("le profil accepte Tout et Terrestre comme filtres par défaut", () => {
  for (const preferred_sport of ["all", "land"]) {
    assert.equal(profileFields({ name: "Ana", preferred_sport }).preferred_sport, preferred_sport);
  }
});

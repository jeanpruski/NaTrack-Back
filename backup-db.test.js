const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { gzipSync } = require("node:zlib");
const { verify, dumpGroups, monthToSave, monthlyBackup } = require("./backup-db");
const { purgeBots, prepareTables } = require("./purge-bots");
const { botCriteria } = require("./bot-data");
const { configureTeam } = require("./configure-team");

test("la vérification refuse une archive tronquée ou sans les comptes Strava", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "natrack-test-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "test.sql.gz");
  const prefix = "CREATE TABLE `users` (\nCREATE TABLE `sessions` (\n";
  await fs.writeFile(file, gzipSync(prefix));
  await assert.rejects(verify(file), /strava_accounts/);
  const data = gzipSync(prefix + "CREATE TABLE `strava_accounts` (\n");
  await fs.writeFile(file, data);
  assert.match(await verify(file), /^[a-f0-9]{64}$/);
  await assert.rejects(verify(file, ["account_settings"]), /account_settings/);
  await fs.writeFile(file, data.subarray(0, data.length - 4));
  await assert.rejects(verify(file));
});

test("équipe non reconnue, aucune écriture et annulation de la transaction", async () => {
  let rollback = false;
  const db = {
    beginTransaction() {},
    rollback() {
      rollback = true;
    },
    async query(sql) {
      assert.match(sql, /^SELECT/);
      if (sql.includes("information_schema")) return [[{ ENGINE: "InnoDB" }, { ENGINE: "InnoDB" }]];
      return [[{ id: "1", name: "Antoinette" }]];
    },
  };
  await assert.rejects(configureTeam(db, true), /huit comptes/);
  assert.equal(rollback, true);
});
test("chaque table liée aux bots est filtrée une seule fois et exclue du reste du dump", () => {
  const tables = new Set([...botCriteria.keys(), "seasons"]);
  const calls = dumpGroups("natrack", tables);
  const rest = calls.pop();
  for (const [table, criterion] of botCriteria) {
    const groups = calls.filter((args) => args.slice(2).includes(table));
    assert.equal(groups.length, 1);
    assert.deepEqual(groups[0].slice(0, 2), ["--where=COALESCE((" + criterion + "), 0) = 0", "natrack"]);
    assert(rest.includes("--ignore-table=natrack." + table));
  }
  assert(!rest.includes("--ignore-table=natrack.seasons"));
  const minimal = dumpGroups("base", new Set(["users", "sessions", "strava_accounts"]));
  assert.equal(minimal.length, 3);
  assert(!minimal.flat().includes("notifications"));
});

function purgeFixture({ conflict = false, mismatch = false, legacy = false } = {}) {
  const actions = [];
  const tables = ["users", "sessions", "strava_accounts", "session_likes"];
  const db = {
    beginTransaction() {
      actions.push("begin");
    },
    rollback() {
      actions.push("rollback");
    },
    commit() {
      actions.push("commit");
    },
    async query(sql) {
      if (sql.includes("information_schema.TABLES"))
        return [
          tables.map((name) => ({ name, engine: legacy && name === "session_likes" ? "MyISAM" : "InnoDB" })),
        ];
      if (sql === "ALTER TABLE session_likes ENGINE=InnoDB") {
        actions.push("convert");
        legacy = false;
        return [{}];
      }
      if (sql === "SELECT id FROM users FOR UPDATE") return [[]];
      if (sql.startsWith("SELECT users.id")) return [conflict ? [{ id: "protected" }] : []];
      if (sql.includes("COUNT(CASE WHEN")) {
        const bots = sql.endsWith("FROM strava_accounts") ? 0 : 1;
        return [[{ total: 2 + bots, bots }]];
      }
      if (sql.startsWith("DELETE FROM")) {
        const table = sql.split(" ")[2];
        assert.equal(sql, "DELETE FROM " + table + " WHERE " + botCriteria.get(table));
        actions.push(table);
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith("SELECT COUNT(*) AS total")) return [[{ total: mismatch ? 1 : 2 }]];
      throw new Error("Requête inattendue");
    },
  };
  return { actions, db };
}

test("MyISAM autorise la simulation, la conversion précède la purge et ne supprime rien", async () => {
  const { db, actions } = purgeFixture({ legacy: true });
  await purgeBots(db);
  await assert.rejects(purgeBots(db, true), /InnoDB/);
  assert.deepEqual(actions, ["begin", "rollback"]);
  await prepareTables(db);
  await prepareTables(db);
  assert.deepEqual(actions, ["begin", "rollback", "convert"]);
});

test("la simulation de purge ne change rien, les dépendances sont supprimées avant les bots", async () => {
  const { db, actions } = purgeFixture();
  await purgeBots(db);
  assert.deepEqual(actions, ["begin", "rollback"]);
  actions.length = 0;
  await purgeBots(db, true);
  assert.deepEqual(actions, ["begin", "session_likes", "sessions", "users", "commit"]);
});

test("la purge refuse les comptes protégés et annule une suppression incohérente", async () => {
  const protectedUser = purgeFixture({ conflict: true });
  await assert.rejects(purgeBots(protectedUser.db, true), /administrateur ou lié à Strava/);
  assert.deepEqual(protectedUser.actions, ["begin", "rollback"]);
  const changed = purgeFixture({ mismatch: true });
  await assert.rejects(purgeBots(changed.db, true), /Vérification impossible/);
  assert.equal(changed.actions.at(-1), "rollback");
  assert(!changed.actions.includes("commit"));
});

test("la sauvegarde couvre le mois clos en heure de Paris, puis offre une fenêtre de reprise", () => {
  assert.equal(monthToSave(new Date("2026-12-31T23:09Z")), null);
  assert.equal(monthToSave(new Date("2026-12-31T23:10Z")), "2026-12");
  assert.equal(monthToSave(new Date("2027-01-01T01:40Z")), "2026-12");
  assert.equal(monthToSave(new Date("2027-01-01T02:00Z")), null);
  assert.equal(monthToSave(new Date("2027-06-30T22:10Z")), "2027-06");
  assert.equal(monthToSave(new Date("2028-02-29T23:10Z")), "2028-02");
  assert.equal(monthToSave(new Date("2027-07-02T00:10Z")), null);
});

test("une erreur laisse le mois disponible, une réussite conserve les archives précédentes sans doublon", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "natrack-month-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const month = path.join(root, "mensuelles", "2026-12");
  const now = new Date("2026-12-31T23:10Z");
  const fail = async () => { throw new Error("hors ligne"); };
  await fs.writeFile(path.join(root, "ancienne"), "conserver");
  await assert.rejects(monthlyBackup(now, root, fail), /hors ligne/);
  await assert.rejects(fs.stat(month), { code: "ENOENT" });
  await monthlyBackup(now, root, async (parent) => {
    const dir = await fs.mkdtemp(path.join(parent, "export-"));
    await fs.writeFile(path.join(dir, "natrack.sql.gz"), "complet");
    return dir;
  });
  await monthlyBackup(new Date("2026-12-31T23:40Z"), root, fail);
  assert.equal(await fs.readFile(path.join(month, "natrack.sql.gz"), "utf8"), "complet");
  assert.equal(await fs.readFile(path.join(root, "ancienne"), "utf8"), "conserver");
});

test("la sauvegarde refuse un lien vers un autre dossier", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "natrack-link-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.symlink(root, path.join(root, "mensuelles"));
  await assert.rejects(monthlyBackup(new Date("2026-12-31T23:10Z"), root, () => assert.fail()), /inattendu/);
});

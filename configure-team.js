"use strict";
const path = require("node:path");
const crypto = require("node:crypto");
const mysql = require("mysql2/promise");
const { backup } = require("./backup-db");
require("dotenv").config({ path: path.join(__dirname, ".env"), quiet: true });

// Contrôles de l'inventaire public du 28 décembre 2026. Aucune correspondance approximative.
const names = ["Alain", "Antoinette", "Baptiste", "Camille", "Jean", "Matthieu", "Miruna", "Theodor"];
const teamDigest = "152d7b16a21edfcf3e5419acae1144f17d27a0b0f3b1a2e34edf507d5bba1ab0";
const walksDigest = "b4f0d06ef8fd35b29a51a1ec5e0102e02c96364667928166f72f3df9749b524e";
const digest = (values) => crypto.createHash("sha256").update(values.sort().join(",")).digest("hex");

async function configureTeam(db, apply) {
  await db.beginTransaction();
  try {
    const [engines] = await db.query(
      "SELECT ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('users','sessions')"
    );
    if (engines.length !== 2 || engines.some((t) => t.ENGINE !== "InnoDB"))
      throw new Error("Tables transactionnelles InnoDB attendues.");
    const [users] = await db.query(
      "SELECT id, name, tracker_active, preferred_sport FROM users WHERE COALESCE(is_bot,0) = 0" +
        (apply ? " FOR UPDATE" : "")
    );
    const team = users.filter((u) => names.includes(u.name));
    if (team.length !== 8 || digest(team.map((u) => u.name + ":" + u.id)) !== teamDigest)
      throw new Error("Les huit comptes ne correspondent pas à l’inventaire. Aucun changement.");
    const id = (name) => team.find((u) => u.name === name).id;
    const [rows] = await db.query(
      "SELECT id, type FROM sessions WHERE user_id = ? AND strava_activity_id IS NULL " +
        "AND type IN ('run','walk') AND created_at < '2026-12-10 00:00:00'" +
        (apply ? " FOR UPDATE" : ""),
      [id("Antoinette")]
    );
    if (rows.length !== 127 || digest(rows.map((r) => r.id)) !== walksDigest)
      throw new Error(
        "Les 127 identifiants de séances manuelles d’Antoinette ne correspondent pas. Aucun changement."
      );
    const runs = rows.filter((r) => r.type === "run").map((r) => r.id);
    console.log(
      "Comptes de l’équipe",
      team.length,
      "· hors classement",
      users.length - team.length,
      "· courses à reclasser en marches",
      runs.length
    );
    if (!apply) {
      await db.rollback();
      console.log("Simulation terminée. Aucune modification.");
      return;
    }
    await db.query("UPDATE users SET tracker_active = (id IN (?)) WHERE COALESCE(is_bot,0) = 0", [
      team.map((u) => u.id),
    ]);
    await db.query("UPDATE users SET preferred_sport = 'walk' WHERE id = ?", [id("Antoinette")]);
    await db.query("UPDATE users SET preferred_sport = 'run' WHERE id = ?", [id("Camille")]);
    if (runs.length) {
      const [result] = await db.query(
        "UPDATE sessions SET type = 'walk' WHERE user_id = ? AND id IN (?) AND type = 'run' AND strava_activity_id IS NULL",
        [id("Antoinette"), runs]
      );
      if (result.changedRows !== runs.length) throw new Error("Reclassement incomplet. Annulation.");
    }
    const [[check]] = await db.query(
      "SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND id IN (?) AND type = 'walk'",
      [id("Antoinette"), rows.map((r) => r.id)]
    );
    if (Number(check.n) !== 127) throw new Error("Vérification des marches impossible. Annulation.");
    await db.commit();
    console.log("Équipe enregistrée, 127 marches vérifiées. Aucun compte supprimé.");
  } catch (error) {
    await db.rollback();
    throw error;
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== "--apply"))
    throw new Error("Utilisation : npm run team [-- --apply]");
  const apply = args[0] === "--apply";
  if (apply) await backup();
  const env = process.env;
  const db = await mysql.createConnection({
    host: env.DB_HOST || "localhost",
    port: Number(env.DB_PORT || 3306),
    socketPath: env.DB_SOCKET || undefined,
    user: env.DB_USER,
    password: env.DB_PASSWORD,
    database: env.DB_NAME,
  });
  try {
    await configureTeam(db, apply);
  } finally {
    await db.end();
  }
}
if (require.main === module)
  main().catch((error) => {
    console.error(error.code || error.message);
    process.exitCode = 1;
  });
module.exports = { configureTeam };

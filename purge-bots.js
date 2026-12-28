"use strict";
const { backup } = require("./backup-db");
const { connect, botCriteria, inventory, protectPeople } = require("./bot-data");

// ALTER TABLE effectue un commit implicite. Ne jamais le mélanger à la suppression.
async function prepareTables(db) {
  const tables = await inventory(db);
  const changes = [...botCriteria.keys()].filter((name) => tables.has(name) && tables.get(name) !== "InnoDB");
  if (changes.some((name) => tables.get(name) !== "MyISAM"))
    throw new Error("Un moteur inattendu nécessite une vérification manuelle.");
  await protectPeople(db);
  const count = async (name) => (await db.query(`SELECT COUNT(*) AS total FROM ${name}`))[0][0].total;
  for (const name of changes) {
    const before = await count(name);
    await db.query(`ALTER TABLE ${name} ENGINE=InnoDB`);
    if ((await inventory(db)).get(name) !== "InnoDB" || (await count(name)) !== before)
      throw new Error("Vérifier la conversion de " + name + " avant de poursuivre.");
    console.log(name, "· InnoDB · lignes vérifiées", before);
  }
  console.log("Préparation terminée. Aucun compte supprimé.");
}

async function purgeBots(db, apply = false) {
  const tables = await inventory(db);
  const targets = [...botCriteria].filter(([name]) => tables.has(name));
  const nonTransactional = targets.filter(([name]) => tables.get(name) !== "InnoDB").map(([name]) => name);
  if (nonTransactional.length) {
    const warning = "Conversion en InnoDB nécessaire avant suppression pour " + nonTransactional.join(", ");
    if (apply) throw new Error(warning);
    console.warn(warning);
  }
  await db.beginTransaction();
  try {
    // Verrouiller aussi les comptes humains afin que le statut de bot ne puisse pas changer.
    if (apply) await db.query("SELECT id FROM users FOR UPDATE");
    await protectPeople(db);
    const plan = [];
    for (const [table, condition] of targets) {
      const [[row]] = await db.query(
        `SELECT COUNT(*) AS total, COUNT(CASE WHEN ${condition} THEN 1 END) AS bots FROM ${table}`
      );
      plan.push({ table, condition, remove: Number(row.bots), keep: Number(row.total) - Number(row.bots) });
    }
    for (const { table, remove, keep } of plan) {
      console.log(table, "· à supprimer", remove, "· à conserver", keep);
    }
    if (!apply) {
      await db.rollback();
      console.log("Simulation terminée. Aucune modification.");
      return;
    }
    for (const { table, condition, remove } of plan) {
      if (!remove) continue;
      const [result] = await db.query(`DELETE FROM ${table} WHERE ${condition}`);
      if (result.affectedRows !== remove) throw new Error("Nombre de suppressions inattendu dans " + table);
    }
    for (const { table, keep } of plan) {
      const [[row]] = await db.query(`SELECT COUNT(*) AS total FROM ${table}`);
      if (Number(row.total) !== keep) throw new Error("Vérification impossible pour " + table);
    }
    await db.commit();
    console.log("Suppression terminée. Effectifs vérifiés.");
  } catch (error) {
    await db.rollback();
    throw error;
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || !["--prepare", "--apply"].includes(args[0])))
    throw new Error("Utilisation : npm run purge-bots [-- --prepare | --apply]");
  if (args.length) await backup();
  const db = await connect();
  try {
    if (args[0] === "--prepare") await prepareTables(db);
    else await purgeBots(db, args[0] === "--apply");
  } finally {
    await db.end();
  }
}

if (require.main === module)
  main().catch((error) => {
    console.error(error.code || error.message);
    process.exitCode = 1;
  });
module.exports = { prepareTables, purgeBots };

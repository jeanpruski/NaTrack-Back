"use strict";
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const { spawn, spawnSync } = require("node:child_process");
const { pipeline } = require("node:stream/promises");
const { createInterface } = require("node:readline");
const { escapeId } = require("mysql2");
const { connect, botCriteria, inventory, protectPeople } = require("./bot-data");
require("dotenv").config({ path: path.join(__dirname, ".env"), quiet: true });

function dumpClient() {
  const options = process.env.DB_DUMP_BIN ? [process.env.DB_DUMP_BIN] : ["mariadb-dump", "mysqldump"];
  for (const bin of options) {
    const { status, stdout } = spawnSync(bin, ["--version"], { encoding: "utf8" });
    if (status === 0)
      return { bin, maria: /mariadb/i.test(stdout), mysql8: /(?:Ver|Distrib)\s+(?:8|9)\./i.test(stdout) };
  }
  throw new Error("Installer mariadb-dump ou mysqldump, ou préciser DB_DUMP_BIN.");
}

function quote(value) {
  return (
    '"' +
    String(value)
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/\n/g, "\\n")
      .replace(/\r/g, "\\r")
      .replace(/\t/g, "\\t") +
    '"'
  );
}

async function verify(file, tables = []) {
  const required = new Set(["users", "sessions", "strava_accounts", ...tables]);
  const hash = crypto.createHash("sha256");
  const input = fs.createReadStream(file);
  input.on("data", (chunk) => hash.update(chunk));
  const gzip = zlib.createGunzip();
  const lines = createInterface({ input: gzip, crlfDelay: Infinity });
  const scan = (async () => {
    for await (const line of lines) {
      const match = /^CREATE TABLE \x60?([a-z0-9_]+)/i.exec(line);
      if (match) required.delete(match[1]);
    }
  })();
  await Promise.all([pipeline(input, gzip), scan]);
  if (required.size) throw new Error("Tables manquantes dans la sauvegarde : " + [...required].join(", "));
  return hash.digest("hex");
}

function dumpGroups(database, tables) {
  const groups = new Map();
  const ignore = [];
  for (const [table, condition] of botCriteria) {
    if (!tables.has(table)) continue;
    if (!groups.has(condition)) groups.set(condition, []);
    groups.get(condition).push(table);
    ignore.push("--ignore-table=" + database + "." + table);
  }
  // Les vues, les routines, les événements et les tables non filtrées viennent en dernier.
  const calls = [...groups].map(([condition, names]) => [
    "--where=COALESCE((" + condition + "), 0) = 0",
    database,
    ...names,
  ]);
  calls.push(["--routines", "--events", ...ignore, database]);
  return calls;
}

async function* dump(bin, flags, calls) {
  for (const args of calls) {
    const child = spawn(bin, [...flags, ...args], { stdio: ["ignore", "pipe", "inherit"] });
    const done = new Promise((resolve) => {
      child.once("error", () => resolve(false));
      child.once("close", (code) => resolve(code === 0));
    });
    try {
      yield* child.stdout;
      if (!(await done)) throw new Error("Échec du dump MySQL.");
      yield Buffer.from("\n");
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
  }
}

async function writeArchive(bin, flags, database, partial) {
  const db = await connect();
  try {
    const tables = await inventory(db);
    const [bots] = await db.query("SELECT id FROM users WHERE is_bot = 1 LIMIT 1");
    let calls = [["--routines", "--events", database]];
    if (bots.length || [...tables.values()].some((engine) => engine !== "InnoDB")) {
      // Un filtre différent par groupe de tables nécessite plusieurs lectures.
      // Le verrou partagé les maintient au même instant sans modifier la base.
      // Les tables MyISAM ne participent pas à la transaction de mariadb-dump.
      await db.query("SET SESSION lock_wait_timeout = 15");
      await db.query("LOCK TABLES " + [...tables.keys()].map((t) => escapeId(t, true) + " READ").join(", "));
      await protectPeople(db);
      if (bots.length) calls = dumpGroups(database, tables);
    }
    await pipeline(
      dump(bin, flags, calls),
      zlib.createGzip(),
      fs.createWriteStream(partial, { mode: 0o600, flags: "wx" })
    );
    return [...tables.keys()];
  } finally {
    // Fermer la connexion rend aussi les verrous, même en cas d’erreur du client dump.
    await db.end();
  }
}

function backupRoot() {
  return path.resolve(process.env.NATRACK_BACKUP_DIR || path.join(os.homedir(), "natrack-sauvegardes"));
}

async function createArchive(root) {
  process.umask(0o077);
  const env = process.env;
  if (!env.DB_NAME || !env.DB_USER || env.DB_NAME.startsWith("-"))
    throw new Error("Configuration MySQL incomplète.");
  const { bin, maria, mysql8 } = dumpClient();
  await fsp.mkdir(root, { recursive: true, mode: 0o700 });
  const dir = await fsp.mkdtemp(path.join(root, new Date().toISOString().replace(/[:.]/g, "-") + "-"));
  const file = path.join(dir, "natrack.sql.gz");
  const partial = file + ".part";
  const config = path.join(dir, "mysql.cnf");
  const connection = {
    user: env.DB_USER,
    password: env.DB_PASSWORD || "",
    ...(env.DB_SOCKET
      ? { socket: env.DB_SOCKET, protocol: "SOCKET" }
      : { host: env.DB_HOST || "localhost", port: env.DB_PORT || "3306", protocol: "TCP" }),
  };
  try {
    await fsp.writeFile(
      config,
      "[client]\n" +
        Object.entries(connection)
          .map(([k, v]) => k + "=" + quote(v))
          .join("\n") +
        "\n",
      { mode: 0o600, flag: "wx" }
    );
    const flags = [
      "--defaults-file=" + config,
      "--single-transaction",
      "--quick",
      "--skip-extended-insert",
      "--skip-lock-tables",
      "--hex-blob",
      "--triggers",
      "--no-tablespaces",
      "--default-character-set=utf8mb4",
    ];
    if (!maria && mysql8) flags.push("--column-statistics=0", "--set-gtid-purged=OFF");
    const tables = await writeArchive(bin, flags, env.DB_NAME, partial);
    const digest = await verify(partial, tables);
    await fsp.writeFile(path.join(dir, "SHA256SUMS"), digest + "  natrack.sql.gz\n", {
      mode: 0o600,
      flag: "wx",
    });
    await fsp.rename(partial, file);
    return dir;
  } finally {
    await fsp.rm(config, { force: true });
    await fsp.rm(partial, { force: true });
  }
}

async function backup() {
  const dir = await createArchive(backupRoot());
  console.log("Sauvegarde SQL vérifiée", path.join(dir, "natrack.sql.gz"));
}

function monthToSave(now) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(now);
  const { year, month, day, hour, minute } = Object.fromEntries(
    parts.map(({ type, value }) => [type, Number(value)])
  );
  if (day !== 1 || hour * 60 + minute < 10 || hour >= 3) return null;
  return new Date(Date.UTC(year, month - 2, 1)).toISOString().slice(0, 7);
}

async function monthlyBackup(now = new Date(), root = backupRoot(), create = createArchive) {
  const month = monthToSave(now);
  if (!month) return;
  const monthly = path.join(root, "mensuelles");
  const destination = path.join(monthly, month);
  for (const dir of [root, monthly]) {
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    if (!(await fsp.lstat(dir)).isDirectory()) throw new Error("Dossier de sauvegarde inattendu.");
  }
  if (fs.existsSync(destination)) return;
  // Le dossier du mois ne devient visible qu’après contrôle et retrait du fichier de connexion.
  const dir = await create(monthly);
  await fsp.rename(dir, destination);
  console.log("Sauvegarde mensuelle vérifiée", path.join(destination, "natrack.sql.gz"));
}

if (require.main === module) {
  const run = process.argv[2] === "--monthly" ? monthlyBackup : backup;
  run().catch((error) => {
    console.error(new Date().toISOString(), error.message);
    process.exitCode = 1;
  });
}
module.exports = { backup, verify, dumpGroups, monthToSave, monthlyBackup };

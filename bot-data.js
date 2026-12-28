"use strict";
const mysql = require("mysql2/promise");

function connect() {
  const env = process.env;
  if (!env.DB_NAME || !env.DB_USER) throw new Error("Configuration MySQL incomplète.");
  return mysql.createConnection({
    host: env.DB_HOST || "localhost",
    port: Number(env.DB_PORT || 3306),
    socketPath: env.DB_SOCKET || undefined,
    user: env.DB_USER,
    password: env.DB_PASSWORD,
    database: env.DB_NAME,
  });
}

// Une seule définition pour la sauvegarde et la purge. Les enfants passent avant
// les séances et comptes dont dépendent les sous-requêtes. NULL reste humain.
const bots = "(SELECT id FROM users WHERE is_bot = 1)";
const owner = "user_id IN " + bots;
const botSession = "(SELECT id FROM sessions WHERE " + owner + ")";
const botCriteria = new Map([
  ["session_likes", owner + " OR session_id IN " + botSession],
  ["notifications", owner + " OR JSON_UNQUOTE(JSON_EXTRACT(meta_json, '$.bot_id')) IN " + bots],
  ["user_challenges", owner + " OR bot_id IN " + bots + " OR completed_session_id IN " + botSession],
  ["user_card_results", owner + " OR bot_id IN " + bots + " OR session_id IN " + botSession],
  ["user_player_card_results", owner + " OR target_user_id IN " + bots],
  ["strava_events", owner],
  ["strava_accounts", owner],
  ["clone_sessions", owner],
  ["sessions", owner],
  ["users", "is_bot = 1"],
]);

async function inventory(db) {
  const [rows] = await db.query(
    "SELECT TABLE_NAME AS name, ENGINE AS engine FROM information_schema.TABLES " +
      "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'"
  );
  const tables = new Map(rows.map(({ name, engine }) => [name, engine]));
  for (const name of ["users", "sessions", "strava_accounts"]) {
    if (!tables.has(name)) throw new Error("Table absente : " + name);
  }
  return tables;
}

async function protectPeople(db) {
  const [conflicts] = await db.query(
    "SELECT users.id FROM users LEFT JOIN strava_accounts ON strava_accounts.user_id = users.id " +
      "LEFT JOIN sessions ON sessions.user_id = users.id WHERE users.is_bot = 1 AND " +
      "(users.role = 'admin' OR strava_accounts.user_id IS NOT NULL OR sessions.strava_activity_id IS NOT NULL) LIMIT 1"
  );
  if (conflicts.length) {
    throw new Error(
      "Un compte marqué bot est administrateur ou lié à Strava. Vérifier son profil avant de continuer."
    );
  }
}

module.exports = { connect, botCriteria, inventory, protectPeople };

// Commande indépendante de l’API. Aucun destinataire ni mois forcé en mode envoi.
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const { publicSessionWhere } = require("./sessions");

const sender = "noreply@natrack.prjski.com";
const stateDir = path.join(os.homedir(), "natrack-private", "monthly-report");
const pad = (n) => String(n).padStart(2, "0");

function dueMonth(now) {
  const local = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Paris",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const { year, month, day, hour, minute } = Object.fromEntries(
    local.map(({ type, value }) => [type, Number(value)]),
  );
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day === last && hour === 23 && minute === 59) return year + "-" + pad(month);
  // Rattrapage si l’hébergeur a sauté la dernière minute du mois, ou en cas d’échec explicite.
  if (day === 1 && hour < 3) return new Date(Date.UTC(year, month - 2, 1)).toISOString().slice(0, 7);
  return null;
}

function checkRecipient(user, pin, adminId) {
  const email = user?.email;
  if (
    !adminId ||
    String(user?.id) !== adminId ||
    pin.id !== adminId ||
    pin.email !== email ||
    typeof email !== "string" ||
    !/^[a-z0-9][a-z0-9._+-]*@[a-z0-9.-]+\.[a-z]{2,}$/i.test(email)
  ) {
    throw new Error("Destinataire non vérifié");
  }
  return email;
}

async function loadReport(db, month, pin, adminId) {
  const [[user]] = await db.execute(
    "SELECT id, email FROM users WHERE id = ? AND role = 'admin' AND tracker_active = 1 AND COALESCE(is_bot,0) = 0",
    [adminId],
  );
  const email = checkRecipient(user, pin, adminId);
  // Les deux branches sont disjointes. Un fichier partagé ne révèle jamais la séance privée liée.
  const [rows] = await db.execute(
    `SELECT s.user_id, u.name, DATE_FORMAT(s.date,'%Y-%m-%d') AS date, s.type, s.distance, s.duration_s
       FROM sessions s JOIN users u ON u.id=s.user_id
      WHERE ${publicSessionWhere} AND s.date >= ? AND s.date < DATE_ADD(?, INTERVAL 1 MONTH)
      UNION ALL
     SELECT s.user_id, u.name, JSON_VALUE(s.team_csv,'$.date'), JSON_VALUE(s.team_csv,'$.type'),
            JSON_VALUE(s.team_csv,'$.distance'), JSON_VALUE(s.team_csv,'$.duration_s')
       FROM sessions s JOIN users u ON u.id=s.user_id
      WHERE u.tracker_active=1 AND COALESCE(u.is_bot,0)=0 AND u.publish_synced_stats=0
        AND s.strava_activity_id IS NOT NULL AND s.team_csv IS NOT NULL
        AND JSON_VALUE(s.team_csv,'$.date') >= ? AND JSON_VALUE(s.team_csv,'$.date') < DATE_ADD(?, INTERVAL 1 MONTH)`,
    Array(4).fill(month + "-01"),
  );
  return { email, ...summarize(rows, adminId) };
}

const km = (meters) => (meters / 1000).toLocaleString("fr-FR", { maximumFractionDigits: 3 }) + " km";
function duration(s) {
  const hours = Math.floor(s / 3600),
    minutes = Math.floor(s / 60) % 60;
  return [hours && hours + " h", minutes && minutes + " min", s % 60 && (s % 60) + " s"]
    .filter(Boolean)
    .join(" ");
}
const sessions = (n) => n + " séance" + (n > 1 ? "s" : "");

function summarize(rows, adminId) {
  const members = new Map();
  for (const row of rows) {
    if (!["run", "walk", "swim", "strength"].includes(row.type)) continue;
    const id = String(row.user_id);
    if (!members.has(id))
      members.set(id, {
        name: String(row.name).replace(/[\r\n]/g, " "),
        me: id === adminId,
        days: new Set(),
        count: 0,
        timed: 0,
        seconds: 0,
        all: 0,
        land: 0,
        run: 0,
        walk: 0,
        swim: 0,
        strength: 0,
      });
    const m = members.get(id);
    m.count++;
    m.days.add(row.date);
    const seconds = Number(row.duration_s) || 0;
    if (seconds > 0) {
      m.seconds += seconds;
      m.timed++;
    }
    if (row.type === "strength") m.strength += seconds;
    else {
      const distance = Number(row.distance) || 0;
      m[row.type] += distance;
      m.all += distance;
      if (row.type !== "swim") m.land += distance;
    }
  }
  const people = [...members.values()];
  const byTime = people.length > 0 && people.every((m) => !m.all);
  const groups = [];
  for (const [key, title] of [
    [byTime ? "strength" : "all", byTime ? "Renforcement · durée" : "Général · distance"],
    ["land", "Terrestre · course et marche"],
    ["run", "Course"],
    ["walk", "Marche"],
    ["swim", "Natation"],
    ["strength", "Renforcement"],
  ]) {
    if (byTime && groups.length) break;
    const results = people
      // Une personne qui fait uniquement du renforcement figure au général sans rang en kilomètres.
      .filter((m) => key === "all" || m[key] > 0)
      .sort((a, b) => b[key] - a[key] || a.name.localeCompare(b.name, "fr"))
      .map((m, i) => ({
        name: m.name,
        me: m.me,
        rank: m[key] > 0 ? i + 1 : null,
        value: key === "strength" ? duration(m[key]) : km(m[key]),
        count: groups.length === 0 ? m.count : null,
      }));
    if (results.length) groups.push({ title, results });
  }
  const me = members.get(adminId);
  const summary = me
    ? [
        sessions(me.count),
        me.days.size + (me.days.size > 1 ? " jours actifs" : " jour actif"),
        me.all && km(me.all),
        me.timed && duration(me.seconds) + (me.timed < me.count ? " sur " + sessions(me.timed) : ""),
      ]
        .filter(Boolean)
        .join(" · ")
    : "Aucune séance partagée ce mois-ci.";
  return { summary, groups };
}

const escapeHtml = (text) => String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const base64 = (value) => Buffer.from(value, "utf8").toString("base64");
const encodedBody = (value) =>
  base64(value)
    .match(/.{1,76}/g)
    .join("\r\n");

function message(month, { email, summary, groups }, now) {
  const label = new Date(month + "-01T12:00:00Z").toLocaleDateString("fr-FR", {
    month: "long",
    year: "numeric",
    timeZone: "Europe/Paris",
  });
  const subject = "NaTrack · Classements · " + label;
  const footer = "Classements des séances partagées sur NaTrack au moment de l’envoi.";
  const text = [subject, "Ton mois · " + summary];
  let tables = "";
  for (const { title, results } of groups) {
    text.push(
      title +
        "\n" +
        results
          .map(
            (r) =>
              `${r.rank ? r.rank + "." : "—"} ${r.name} — ${r.value}${r.count ? " · " + sessions(r.count) : ""}`,
          )
          .join("\n"),
    );
    tables += `<h2 style="margin:24px 0 6px;font-size:18px">${title}</h2>
      <table cellspacing="0" cellpadding="0" width="100%" style="border-collapse:collapse;font-size:14px">
      ${results
        .map(
          (
            r,
          ) => `<tr style="border-top:1px solid #d4dfdf;${r.me ? "background:#ebf7ff;font-weight:700" : ""}">
      <td style="padding:10px 6px;width:24px;color:#007859">${r.rank || "—"}</td>
      <td style="overflow-wrap:anywhere">${escapeHtml(r.name)}${r.count ? `<br><small style="color:#4e6774">${sessions(r.count)}</small>` : ""}</td>
      <td align="right" style="padding:10px 6px;white-space:nowrap"><strong>${r.value}</strong></td></tr>`,
        )
        .join("")}</table>`;
  }
  const link = "https://natrack.prjski.com/classement?mode=all&range=" + month.slice(0, 4);
  const cta = "Voir le classement annuel " + month.slice(0, 4);
  text.push(footer, cta + " · " + link);
  const html = `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
  <body style="margin:0;background:#edf5f2;color:#071f2c;font:15px/1.5 Arial,sans-serif">
  <div style="max-width:560px;margin:auto;background:white">
    <div style="background:#031e2e;color:white;padding:22px;border-bottom:4px solid #18d5bf">
      <strong style="color:#bafb42;font-size:21px;font-style:italic">NaTrack</strong>
      <h1 style="font-size:23px;margin:6px 0 0">Classements · ${label}</h1>
    </div>
    <div style="padding:20px">
      <strong style="color:#007859">Ton mois</strong><br>${summary}
      ${tables}
      <p style="font-size:13px;color:#4e6774">${footer}</p>
      <a style="color:#007859;font-weight:bold" href="${escapeHtml(link)}">${cta}</a>
    </div>
  </div></body></html>`;
  const boundary = "natrack-" + month;
  return [
    "From: NaTrack <" + sender + ">",
    "To: " + email,
    "Date: " + now.toUTCString(),
    "Message-ID: <bilan-" + month + "@natrack.prjski.com>",
    "Subject: =?UTF-8?B?" + base64(subject) + "?=",
    "MIME-Version: 1.0",
    'Content-Type: multipart/alternative; boundary="' + boundary + '"',
    "",
    ...[
      ["plain", text.join("\n\n")],
      ["html", html],
    ].flatMap(([type, body]) => [
      "--" + boundary,
      "Content-Type: text/" + type + "; charset=UTF-8",
      "Content-Transfer-Encoding: base64",
      "",
      encodedBody(body),
    ]),
    "--" + boundary + "--",
    "",
  ].join("\r\n");
}

// Réservation atomique avant remise au serveur. Un arrêt après acceptation ne doit pas produire un second mail.
function deliverOnce(dir, month, report, now, send = spawnSync) {
  const input = message(month, report, now);
  const marker = path.join(dir, month + ".status");
  try {
    fs.writeFileSync(marker, "pending\n", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  }
  const result = send("/usr/sbin/sendmail", ["-oi", "-f", sender, report.email], {
    input,
    timeout: 30000,
    stdio: ["pipe", "ignore", "ignore"],
  });
  if (result.status !== 0 || result.error) {
    // Réessayer seulement en cas de refus certain. Si l’état est ambigu, conserver la réservation.
    if (result.status > 0 || ["EACCES", "ENOENT"].includes(result.error?.code)) fs.unlinkSync(marker);
    throw new Error("Échec de la remise du bilan");
  }
  fs.writeFileSync(marker, "accepted " + now.toISOString() + "\n");
  return true;
}

async function main(args) {
  const now = new Date();
  const preview =
    args.length === 2 && args[0] === "--preview" && /^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(args[1]);
  if (!preview && !(args.length === 1 && args[0] === "--send-due")) throw new Error("Arguments invalides");
  const month = preview ? args[1] : dueMonth(now);
  if (!month || (!preview && fs.existsSync(path.join(stateDir, month + ".status")))) return;
  require("dotenv").config({ path: path.join(__dirname, ".env"), quiet: true });
  const env = process.env;
  const pin = JSON.parse(fs.readFileSync(path.join(stateDir, "recipient.json"), "utf8"));
  const db = await require("mysql2/promise").createConnection({
    host: env.DB_HOST || "localhost",
    port: Number(env.DB_PORT || 3306),
    socketPath: env.DB_SOCKET || undefined,
    user: env.DB_USER,
    password: env.DB_PASSWORD,
    database: env.DB_NAME,
  });
  let report;
  try {
    report = await loadReport(db, month, pin, env.NATRACK_ACTIVITY_ADMIN_ID);
  } finally {
    await db.end();
  }
  if (preview) process.stdout.write(message(month, report, now));
  else if (deliverOnce(stateDir, month, report, now))
    console.log(month, "Bilan remis au serveur de messagerie.");
}
if (require.main === module)
  main(process.argv.slice(2)).catch((error) => {
    console.error(
      new Date().toISOString(),
      "Échec du bilan NaTrack",
      error.code || "Vérifier la configuration et le transport.",
    );
    process.exitCode = 1;
  });
module.exports = { dueMonth, checkRecipient, loadReport, summarize, message, deliverOnce };

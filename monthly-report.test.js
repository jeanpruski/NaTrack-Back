const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { dueMonth, loadReport, checkRecipient, summarize, message, deliverOnce } = require("./monthly-report");
const { publicSessionWhere } = require("./sessions");
const pin = { id: "42", email: "jean@example.org" };
const now = new Date("2026-12-31T22:59:03Z");
const rows = [
  { user_id: 42, name: "Jean", type: "run", date: "2026-12-10", distance: "3000", duration_s: null },
  { user_id: 42, name: "Jean", type: "walk", date: "2026-12-10", distance: "1000", duration_s: "550" },
  { user_id: 42, name: "Jean", type: "strength", date: "2026-12-12", distance: 0, duration_s: 1801 },
  { user_id: 2, name: "Anne", type: "swim", date: "2026-12-01", distance: 4000, duration_s: 5300 },
  { user_id: 5, name: "Zoé", type: "strength", date: "2026-12-03", distance: 0, duration_s: 3600 },
];
const report = { email: pin.email, ...summarize(rows, pin.id) };

test("dernière minute de Paris, hiver, été, année bissextile et rattrapage limité", () => {
  assert.equal(dueMonth(now), "2026-12");
  assert.equal(dueMonth(new Date("2026-12-30T22:59Z")), null);
  assert.equal(dueMonth(new Date("2026-12-31T22:58Z")), null);
  assert.equal(dueMonth(new Date("2027-01-01T01:59Z")), "2026-12");
  assert.equal(dueMonth(new Date("2027-01-01T02:00Z")), null);
  assert.equal(dueMonth(new Date("2027-06-30T21:59Z")), "2027-06");
  assert.equal(dueMonth(new Date("2027-06-30T22:09Z")), "2027-06");
  assert.equal(dueMonth(new Date("2027-02-28T22:59Z")), "2027-02");
  assert.equal(dueMonth(new Date("2028-02-28T22:59Z")), null);
  assert.equal(dueMonth(new Date("2028-02-29T22:59Z")), "2028-02");
});

test("l’adresse et le compte doivent tous deux rester ceux du destinataire désigné", () => {
  assert.equal(checkRecipient(pin, pin, pin.id), pin.email);
  assert.throws(() => checkRecipient(undefined, pin, pin.id));
  assert.throws(() => checkRecipient({ ...pin, email: "other@example.org" }, pin, pin.id));
  assert.throws(() => checkRecipient(pin, pin, "13"));
  assert.throws(() => checkRecipient(pin, { ...pin, id: "13" }, pin.id));
  for (const email of [
    "-option@example.org",
    "a@b.fr,other@example.org",
    "a@b.fr\r\nBcc: other@example.org",
  ]) {
    const bad = { ...pin, email };
    assert.throws(() => checkRecipient(bad, bad, bad.id));
  }
});

test("lire uniquement les séances du classement et les valeurs des fichiers partagés sans double compte", async () => {
  const db = {
    execute: async (sql, args) => {
      if (sql.includes("FROM users WHERE")) {
        assert.match(sql, /role = 'admin'.*tracker_active = 1.*is_bot/);
        assert.deepEqual(args, [pin.id]);
        return [[pin]];
      }
      assert(sql.includes(publicSessionWhere));
      assert.match(sql, /publish_synced_stats=0/);
      assert.match(sql, /JSON_VALUE\(s.team_csv,'\$.date'\)/);
      assert.doesNotMatch(sql, /heart|cardio|route|polyline|strava_name|password/i);
      assert.deepEqual(args, Array(4).fill("2026-12-01"));
      return [rows];
    },
  };
  assert.deepEqual(await loadReport(db, "2026-12", pin, pin.id), report);
});

test("mêmes critères que le site, durée absente, journée multiple, égalité et renforcement", () => {
  assert.equal(report.summary, "3 séances · 2 jours actifs · 4,00 km · 39 min 11 s sur 2 séances");
  const [all, land, run, walk, swim, strength] = report.groups;
  assert.deepEqual(
    all.results.map((r) => r.name),
    ["Anne", "Jean", "Zoé"],
  );
  assert.equal(all.results[2].rank, null);
  assert.equal(
    all.results.reduce((n, r) => n + r.count, 0),
    rows.length,
  );
  assert.equal(all.results[1].count, 3);
  assert.equal(land.results[0].value, "4,00 km");
  assert.equal(run.results[0].value, "3,00 km");
  assert.equal(walk.results[0].value, "1,00 km");
  assert.equal(swim.results[0].value, "4,00 km");
  assert.deepEqual(
    strength.results.map((r) => r.value),
    ["1 h", "30 min 1 s"],
  );
  assert.equal(summarize([rows[2]], pin.id).groups.length, 1);
  assert.equal(summarize([], pin.id).groups.length, 0);
});

test("un seul destinataire, texte et HTML, aucun contenu actif dans les noms", () => {
  const data = summarize([{ ...rows[0], name: "<img src=x>" }], pin.id);
  const mail = message("2026-12", { ...data, email: pin.email }, now, null);
  assert.deepEqual(mail.match(/^(?:To|Cc|Bcc):.*$/gim), ["To: " + pin.email]);
  const parts = mail
    .split("Content-Transfer-Encoding: base64\r\n\r\n")
    .slice(1)
    .map((p) => Buffer.from(p.split("\r\n--")[0], "base64").toString("utf8"));
  assert.equal(parts.length, 2);
  assert.match(parts[0], /décembre 2026/);
  assert.match(parts[1], /&lt;img src=x&gt;/);
  assert.equal(parts[1].match(/<img /g).length, 1);
  assert(parts[1].includes('src="https://natrack.prjski.com/big-logo.png"'));
  assert(!parts[1].includes("<img src=x>"));
});

test("l’image intégrée est liée au HTML et les distances ne sont arrondies qu’après addition", () => {
  const logo = Buffer.from("logo-test");
  const data = summarize(
    [rows[0], rows[0]].map((row) => ({ ...row, distance: 1504 })),
    pin.id,
  );
  assert.equal(data.groups[0].results[0].value, "3,01 km");
  assert(data.summary.includes("3,01 km"));
  assert.equal(summarize([{ ...rows[0], distance: 110815 }], pin.id).groups[0].results[0].value, "110,82 km");
  const mail = message("2026-12", { ...data, email: pin.email }, now, logo);
  assert(mail.includes('multipart/related; type="text/html"'));
  assert(mail.includes("Content-ID: <logo@natrack.prjski.com>"));
  const parts = mail
    .split("Content-Transfer-Encoding: base64\r\n\r\n")
    .slice(1)
    .map((p) => Buffer.from(p.split("\r\n--")[0], "base64"));
  assert.equal(parts.length, 3);
  assert.deepEqual(parts[2], logo);
  const html = parts[1].toString();
  assert(html.includes('src="cid:logo@natrack.prjski.com"'));
  assert(html.includes("linear-gradient(100deg,#1193ff 1%,#18d5bf 51%,#bef644 99%)"));
  assert(html.includes("3,01 km"));
});

test("réservation atomique, remise unique au serveur et reprise après refus explicite", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "natrack-report-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let calls = 0;
  const accept = (cmd, args, { input }) => {
    calls++;
    assert.equal(cmd, "/usr/sbin/sendmail");
    assert.deepEqual(args, ["-oi", "-f", "noreply@natrack.prjski.com", pin.email]);
    assert.match(input, /^To: jean@example\.org$/m);
    assert.equal(deliverOnce(dir, "2026-12", report, now, accept), false);
    return { status: 0 };
  };
  assert.throws(() => deliverOnce(dir, "2026-12", report, now, () => ({ status: 75 })));
  assert.equal(deliverOnce(dir, "2026-12", report, now, accept), true);
  assert.equal(deliverOnce(dir, "2026-12", report, now, accept), false);
  assert.equal(calls, 1);
  assert.throws(() =>
    deliverOnce(dir, "2027-01", report, now, () => ({ status: null, error: { code: "ETIMEDOUT" } })),
  );
  assert.equal(deliverOnce(dir, "2027-01", report, now, accept), false);
});

test("le vélo compte au général et dans son classement, sans modifier Terrestre", () => {
  const bike = { ...rows[0], type: "bike", distance: 30000 };
  const mixed = summarize([bike, { ...bike, type: "walk", distance: 500 }], pin.id);
  assert.equal(mixed.groups[0].results[0].value, "30,50 km");
  assert.equal(mixed.groups.find(g => g.title.startsWith("Terrestre")).results[0].value, "0,50 km");
  assert.equal(mixed.groups.find(g => g.title === "Vélo").results[0].value, "30,00 km");
});

const test = require("node:test");
const assert = require("node:assert/strict");
const { decision, matchingIndex, attach, queueReview, resolveReview } = require("./import-reviews");

const manual = {
  id: "local",
  type: "run",
  date: "2026-03-08",
  distance: 5000,
  duration_s: 7200,
  has_route: 0,
};
const row = { type: "run", date: manual.date, distance: 5100, duration_s: 1300, strava_activity_id: "11" };
const match = (local, values = {}, options = { athleteId: 1 }, others = [], reviews = []) => {
  const subject = { ...row, ...values };
  return decision(matchingIndex(local, reviews, [subject, ...others]), subject, options);
};

test("date et sport locaux, 5 % inclus dans la limite de 1 km, durées sans effet", () => {
  for (const duration_s of [null, 100, 7200, 36000]) {
    assert.equal(match([manual], { duration_s, distance: 4750 }), manual);
    assert.equal(match([manual], { duration_s, distance: 5250 }), manual);
    assert.equal(match([manual], { duration_s, distance: 5251 }), "review");
  }
  const long = { ...manual, distance: 35000 };
  assert.equal(match([long], { distance: 36000 }), long);
  assert.equal(match([long], { distance: 36001 }), "review");
  assert.equal(match([manual], { type: "walk" }), "create");
  assert.equal(match([manual], { date: "2026-03-09" }), "create");
  assert.equal(match([{ ...manual, external_id: "12" }]), "create");
});

test("décision requise pour un GPX, un renforcement, des candidats multiples ou deux imports concurrents", () => {
  assert.equal(match([{ ...manual, has_route: 1 }]), "review");
  const strength = { type: "strength", distance: 0, duration_s: 100 };
  assert.equal(match([{ ...manual, ...strength }], strength), "review");
  assert.equal(match([manual, { ...manual, id: "2", duration_s: row.duration_s }]), "review");
  assert.equal(match([manual, { ...manual, id: "2", distance: 15000 }]), manual);
  const other = { ...row, strava_activity_id: "12" };
  assert.equal(match([manual], {}, undefined, [other]), "review");
  assert.equal(
    match([manual], {}, undefined, [], [{ external_id: "12", payload: JSON.stringify(other) }]),
    "review",
  );
  assert.equal(match([manual], {}, undefined, [row]), manual);
  assert.equal(match([manual], {}, {}), "review");
  assert.equal(match([manual], {}, { linkManual: true }), manual);
  assert.equal(match([manual], {}, { shareArchive: true }), "review");
});

test("une décision en attente ou un refus survit à la disparition de la saisie et au rejeu", async () => {
  const prior = { id: "q", external_id: "11", athlete_id: "1", payload: JSON.stringify(row), team_csv: null };
  assert.equal(match([], {}, undefined, [], [prior]), "review");
  assert.equal(match([], {}, undefined, [], [{ ...prior, payload: null }]), "skipped");
  const index = matchingIndex([], [prior], [row]);
  const writes = [];
  const db = { query: async (...args) => writes.push(args) };
  await queueReview(db, "owner", row, { athleteId: 1 }, index);
  await queueReview(db, "owner", { ...row, distance: 12000 }, { linkManual: true }, index);
  assert.equal(writes.length, 0);
  await queueReview(db, "owner", { ...row, distance: 6200 }, { athleteId: 1 }, index);
  assert.equal(writes.length, 1);
  assert.notEqual(writes[0][1][0].id, prior.id);
  assert.equal(JSON.parse(writes[0][1][0].payload).distance, 6200);
});

test("le rapprochement conserve la ligne et son temps si la mesure manque, protège une cible modifiée", async () => {
  const db = {
    query: async (sql, params) => {
      assert.match(sql, /WHERE id = \? AND user_id = \? AND date = \? AND type = \?/);
      assert.match(sql, /strava_activity_id IS NULL/);
      assert.deepEqual(params.slice(1), ["local", "owner", row.date, "run", 5000, 0]);
      assert.equal(params[0].duration_s, undefined);
      assert.equal(params[0].strava_activity_id, "11");
      return [{ affectedRows: 0 }];
    },
  };
  assert.equal(await attach(db, "owner", { ...row, duration_s: null }, manual), false);
  assert.equal(await resolveReview(null, "owner", "q", { action: "update" }), 400);
  assert.equal(await resolveReview(null, "owner", "q", { action: "delete" }), 400);
});

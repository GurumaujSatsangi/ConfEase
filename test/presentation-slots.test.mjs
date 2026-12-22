// Paper-wise oral presentation slots: the chair imports a CSV per Track on
// the oral presentation page, and authors see "My Presentation Slot".

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import crypto from "node:crypto";

process.env.SKIP_AUTOLISTEN = "1"; // see api/index.js - avoids a second, unclosable app.listen(port)

const { default: app } = await import("../api/index.js");
const { default: pool } = await import("../config/db.js");

const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}`;

const secret = process.env.JWT_ACCESS_TOKEN_SECRET || process.env.JWT_SECRET;
const chairEmail = "slots-test-chair@example.com";
const authorEmail = "slots-test-author@example.com";
const chairToken = jwt.sign({ typ: "chair", email: chairEmail, name: "Chair", user_id: 1, role: "chair" }, secret, { expiresIn: "5m" });
const otherChairToken = jwt.sign({ typ: "chair", email: "slots-test-other@example.com", name: "Other", user_id: 2, role: "chair" }, secret, { expiresIn: "5m" });
const authorToken = jwt.sign({ typ: "access", email: authorEmail, name: "Slot Author", user_id: 3, role: "user", roles: {} }, secret, { expiresIn: "5m" });

let conferenceId, groupId, otherGroupId;
const ids = {};

const importCsv = async (csv, { token = chairToken, group = groupId, name = "slots.csv" } = {}) => {
  const form = new FormData();
  form.append("group_id", group);
  form.append("file", new Blob([csv]), name);
  const res = await fetch(`${base}/chair/dashboard/presentation-slots/${conferenceId}/import`, {
    method: "POST", redirect: "manual", headers: { Authorization: `Bearer ${token}` }, body: form,
  });
  assert.equal(res.status, 302);
  return decodeURIComponent(res.headers.get("location") || "");
};
const slots = async () => (await pool.query(
  "select s.paper_number, ps.slot_date, ps.start_time::text, ps.end_time::text, ps.mode from presentation_slots ps join submissions s using (submission_id) where s.conference_id = $1 order by s.paper_number",
  [conferenceId]
)).rows;

before(async () => {
  const conf = await pool.query(
    "insert into conferences (title, created_by) values ($1,$2) returning conference_id",
    ["SLOTS_TEST_" + crypto.randomBytes(3).toString("hex"), chairEmail]
  );
  conferenceId = conf.rows[0].conference_id;
  groupId = (await pool.query("insert into conference_groups (conference_id, group_name) values ($1,'Track A') returning group_id", [conferenceId])).rows[0].group_id;
  otherGroupId = (await pool.query("insert into conference_groups (conference_id, group_name) values ($1,'Track B') returning group_id", [conferenceId])).rows[0].group_id;
  const trackA = (await pool.query("insert into conference_tracks (conference_id, group_id, track_name, presentation_date) values ($1,$2,'Vision','2027-01-05') returning track_id", [conferenceId, groupId])).rows[0].track_id;
  const trackB = (await pool.query("insert into conference_tracks (conference_id, group_id, track_name) values ($1,$2,'Ethics') returning track_id", [conferenceId, otherGroupId])).rows[0].track_id;
  const paper = async (number, status, track) => (await pool.query(
    "insert into submissions (conference_id, primary_author, title, paper_code, paper_number, submission_status, track_id) values ($1,$2,$3,$4,$5,$6,$7) returning submission_id",
    [conferenceId, authorEmail, `Slot Paper ${number}`, "SL" + number, number, status, track]
  )).rows[0].submission_id;
  ids.oral = await paper(11, "Submitted Final Camera Ready Paper for Oral Presentation", trackA);
  ids.accepted = await paper(12, "Accepted for Oral Presentation", trackA);
  ids.poster = await paper(13, "Submitted Final Camera Ready Paper for Poster Presentation", trackA);
  ids.otherTrack = await paper(14, "Accepted for Oral Presentation", trackB);
  await pool.query("insert into registration (conference_id, submission_id, mode_of_presentation) values ($1,$2,'Offline')", [conferenceId, ids.accepted]);
});

after(async () => {
  if (conferenceId) {
    await pool.query("delete from registration where conference_id = $1", [conferenceId]);
    await pool.query("delete from submissions where conference_id = $1", [conferenceId]);
    await pool.query("delete from conference_tracks where conference_id = $1", [conferenceId]);
    await pool.query("delete from conference_groups where conference_id = $1", [conferenceId]);
    await pool.query("delete from conferences where conference_id = $1", [conferenceId]);
  }
  server.close();
  await pool.end();
  setImmediate(() => process.exit(0));
});

test("the template lists only the Track's oral papers", async () => {
  const res = await fetch(`${base}/chair/dashboard/presentation-slots/${conferenceId}/template?group=${groupId}`, { headers: { Authorization: `Bearer ${chairToken}` } });
  assert.equal(res.status, 200);
  const csv = (await res.text()).replace(/^\uFEFF/, "");
  const lines = csv.trim().split("\r\n");
  assert.equal(lines[0], "Paper ID,Paper Title,Subject Area,Date,Start Time,End Time,Mode");
  assert.deepEqual(lines.slice(1).map((l) => l.split(",")[0]), ["0011", "0012"]);
  assert.ok(lines[1].includes("2027-01-05"), "prefilled with the subject area's session date");
});

test("a bad file is refused as a whole and nothing is saved", async () => {
  assert.match(await importCsv("Paper ID,Start Time,End Time\n11,10:00,10:15\n", { token: otherChairToken }), /not authorized/);
  assert.match(await importCsv("Paper ID,Start Time,End Time\n11,10:00,10:15\n", { name: "slots.pdf" }), /upload a \.csv file/);
  assert.match(await importCsv("Paper ID,Start Time\n11,10:00\n"), /missing the column\(s\): End Time/);
  assert.match(await importCsv("Paper ID,Start Time,End Time\n11,10:00,10:15\n", { group: crypto.randomUUID() }), /Invalid Track/);
  const message = await importCsv([
    "Paper ID,Date,Start Time,End Time,Mode",
    "11,05-01-2027,10:00,10:15,Online",   // fine
    "13,05-01-2027,10:15,10:30,",          // poster paper
    "14,05-01-2027,10:30,10:45,",          // other Track
    "12,31-02-2027,10:45,11:00,",          // impossible date
    "12,05-01-2027,11:00,10:50,",          // end before start
    "11,05-01-2027,11:00,11:10,",          // duplicate
    "abc,,10:00,10:10,",
    "12,05-01-2027,25:00,26:00,",
    "12,05-01-2027,9:00,9:10,Hybrid",
  ].join("\n"));
  assert.match(message, /^.*Nothing was imported/);
  for (const part of ["Row 3: Paper 0013 is not an oral", "Row 4: Paper 0014 is not an oral", "Row 5: \"31-02-2027\" is not a valid date", "Row 6: End Time must be after", "Row 7: Paper 0011 appears more than once", "Row 8: \"abc\" is not a Paper ID", "Row 9: Start and End Time", "Row 10: Mode must be"]) {
    assert.ok(message.includes(part), `${part}\n---\n${message}`);
  }
  assert.deepEqual(await slots(), []);
});

test("a good file saves every slot, and importing again replaces it", async () => {
  const csv = '\uFEFFPaper ID,Paper Title,Date,Start Time,End Time,Mode\r\n0011,"A title, with a comma",2027-01-06,2:15 PM,2:30 pm,online\r\n12,Other,,10:00:00,10:15,\r\n';
  assert.match(await importCsv(csv), /Schedule imported: 2 papers now have a presentation slot/);
  assert.deepEqual(await slots(), [
    { paper_number: 11, slot_date: "2027-01-06", start_time: "14:15:00", end_time: "14:30:00", mode: "Online" },
    { paper_number: 12, slot_date: "2027-01-05", start_time: "10:00:00", end_time: "10:15:00", mode: null },
  ]);

  assert.match(await importCsv("Paper ID,Start Time,End Time,Mode\n11,09:00,09:20,Offline\n"), /Schedule imported: 1 paper now has/);
  assert.equal((await slots())[0].start_time, "09:00:00");
  assert.equal((await slots())[0].mode, "Offline");
  assert.equal((await slots()).length, 2, "papers not in the file keep their slot");

  const page = await (await fetch(`${base}/chair/dashboard/manage-sessions/${conferenceId}`, { headers: { Authorization: `Bearer ${chairToken}` } })).text();
  assert.ok(page.includes("Import Paper-wise Schedule"));
  assert.ok(page.includes("Slot Paper 12") && page.includes("05-01-2027") && page.includes("As registered"));
});

test("authors see My Presentation Slot with the date, time and mode", async () => {
  await importCsv("Paper ID,Start Time,End Time\n11,09:00,09:20\n");
  await pool.query("insert into presentation_slots (submission_id, slot_date, start_time, end_time) values ($1,'2027-01-05','11:00','11:10')", [ids.poster]);
  const html = await (await fetch(`${base}/conference/${conferenceId}`, { headers: { Authorization: `Bearer ${authorToken}` } })).text();
  const blocks = html.split("My Presentation Slot:").slice(1).map((b) => b.slice(0, 300).replace(/\s+/g, " "));
  assert.equal(blocks.length, 2, "the poster paper's stray slot is not shown");
  assert.ok(blocks.some((b) => b.includes("Date: 05-01-2027") && b.includes("Time: 09:00 to 09:20") && !b.includes("Mode:")), blocks.join("\n"));
  assert.ok(blocks.some((b) => b.includes("Time: 10:00 to 10:15") && b.includes("Mode: Offline")), "falls back to the registered mode\n" + blocks.join("\n"));
});

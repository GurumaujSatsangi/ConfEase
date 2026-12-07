// Regression tests for the read-only API the standalone "Conference
// Presentation Desk" Electron app calls (GET /presentation-desk/api/*):
// it has no portal login of its own, so it authenticates with a single
// shared x-api-key header instead of a JWT, and it must never expose an
// author's email address (the podium screen can face the whole room).
// These routes never write to the database.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

process.env.SKIP_AUTOLISTEN = "1"; // see api/index.js - avoids a second, unclosable app.listen(port)
process.env.PRESENTATION_DESK_API_KEY = process.env.PRESENTATION_DESK_API_KEY || "desk-test-key-" + crypto.randomBytes(8).toString("hex");

const { default: app } = await import("../api/index.js");
const { default: pool } = await import("../config/db.js");

const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}`;
const apiKey = process.env.PRESENTATION_DESK_API_KEY;

const get = (path, key) =>
  fetch(base + path, { headers: key !== undefined ? { "x-api-key": key } : {} });

let conferenceId;
let oralOfflineWithLinkId;

before(async () => {
  await pool.query("insert into users (name, email, password) values ($1,$2,'x') on conflict (email) do nothing", ["Desk Test Primary", "desk-test-primary@example.com"]);

  const conf = await pool.query(
    "insert into conferences (title, created_by) values ($1,$2) returning conference_id",
    ["DESK_API_TEST_" + crypto.randomBytes(3).toString("hex"), "desk-test-chair@example.com"]
  );
  conferenceId = conf.rows[0].conference_id;

  const track = await pool.query(
    "insert into conference_tracks (conference_id, track_name) values ($1,'Oral Session A') returning track_id",
    [conferenceId]
  );
  const trackId = track.rows[0].track_id;

  // The one row that should actually appear: FCRP-for-oral, offline, has a ppt_link.
  const oral = await pool.query(
    `insert into submissions (conference_id, primary_author, title, paper_code, paper_number, submission_status, track_id)
     values ($1,'desk-test-primary@example.com','Oral Offline With Link','DA1',601,'Submitted Final Camera Ready Paper for Oral Presentation',$2)
     returning submission_id`,
    [conferenceId, trackId]
  );
  oralOfflineWithLinkId = oral.rows[0].submission_id;
  await pool.query(
    "insert into registration (conference_id, submission_id, mode_of_presentation, link_to_video, attending_offline, ppt_link) values ($1,$2,'Offline','https://video.example/1',1,'https://drive.example/deck.pptx')",
    [conferenceId, oralOfflineWithLinkId]
  );

  // Should be excluded: online mode of presentation.
  const online = await pool.query(
    `insert into submissions (conference_id, primary_author, title, paper_code, paper_number, submission_status, track_id)
     values ($1,'desk-test-primary@example.com','Oral Online','DA2',602,'Submitted Final Camera Ready Paper for Oral Presentation',$2)
     returning submission_id`,
    [conferenceId, trackId]
  );
  await pool.query(
    "insert into registration (conference_id, submission_id, mode_of_presentation, link_to_video, attending_offline, ppt_link) values ($1,$2,'Online','https://video.example/2',1,'https://drive.example/online.pptx')",
    [conferenceId, online.rows[0].submission_id]
  );

  // Should be excluded: no ppt_link.
  const noLink = await pool.query(
    `insert into submissions (conference_id, primary_author, title, paper_code, paper_number, submission_status, track_id)
     values ($1,'desk-test-primary@example.com','Oral No Link','DA3',603,'Submitted Final Camera Ready Paper for Oral Presentation',$2)
     returning submission_id`,
    [conferenceId, trackId]
  );
  await pool.query(
    "insert into registration (conference_id, submission_id, mode_of_presentation, link_to_video, attending_offline) values ($1,$2,'Offline','https://video.example/3',1)",
    [conferenceId, noLink.rows[0].submission_id]
  );

  // Should be excluded: not yet at the FCRP-for-oral status.
  const notReady = await pool.query(
    `insert into submissions (conference_id, primary_author, title, paper_code, paper_number, submission_status, track_id)
     values ($1,'desk-test-primary@example.com','Oral Not Ready','DA4',604,'Accepted for Oral Presentation',$2)
     returning submission_id`,
    [conferenceId, trackId]
  );
  await pool.query(
    "insert into registration (conference_id, submission_id, mode_of_presentation, link_to_video, attending_offline, ppt_link) values ($1,$2,'Offline','https://video.example/4',1,'https://drive.example/notready.pptx')",
    [conferenceId, notReady.rows[0].submission_id]
  );
});

after(async () => {
  if (conferenceId) {
    await pool.query("delete from registration where conference_id = $1", [conferenceId]);
    await pool.query("delete from submissions where conference_id = $1", [conferenceId]);
    await pool.query("delete from conference_tracks where conference_id = $1", [conferenceId]);
    await pool.query("delete from conferences where conference_id = $1", [conferenceId]);
  }
  server.close();
  await pool.end();
  setImmediate(() => process.exit(0));
});

test("GET /presentation-desk/api/conferences rejects a missing or wrong API key", async () => {
  const resMissing = await get("/presentation-desk/api/conferences");
  assert.equal(resMissing.status, 403);
  const resWrong = await get("/presentation-desk/api/conferences", "wrong-key");
  assert.equal(resWrong.status, 403);
});

test("GET /presentation-desk/api/conferences lists conferences by title with the right key", async () => {
  const res = await get("/presentation-desk/api/conferences", apiKey);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(Array.isArray(body.conferences));
  assert.ok(body.conferences.some((c) => c.conference_id === conferenceId));
});

test("GET /presentation-desk/api/papers/:conferenceId rejects a missing or wrong API key", async () => {
  const res = await get(`/presentation-desk/api/papers/${conferenceId}`, "wrong-key");
  assert.equal(res.status, 403);
});

test("GET /presentation-desk/api/papers/:conferenceId 404s for an unknown conference", async () => {
  const res = await get(`/presentation-desk/api/papers/00000000-0000-0000-0000-000000000000`, apiKey);
  assert.equal(res.status, 404);
});

test("GET /presentation-desk/api/papers/:conferenceId returns only FCRP-oral + offline + has-a-link rows, with names but no emails", async () => {
  const res = await get(`/presentation-desk/api/papers/${conferenceId}`, apiKey);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.conference.conference_id, conferenceId);
  assert.equal(body.papers.length, 1, "online, no-link, and not-yet-FCRP rows must all be excluded");

  const paper = body.papers[0];
  assert.equal(paper.id, "0601");
  assert.equal(paper.title, "Oral Offline With Link");
  assert.equal(paper.primary, "Desk Test Primary", "must show the display name");
  assert.equal(paper.session, "Oral Session A");
  assert.equal(paper.pptLink, "https://drive.example/deck.pptx");

  const json = JSON.stringify(body);
  assert.doesNotMatch(json, /desk-test-primary@example\.com/, "the podium-facing API must never include an author's email");
});

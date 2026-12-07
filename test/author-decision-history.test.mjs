// Regression tests for two related author-facing changes:
// 1. A "Reviews" link (showing scores, like the chair already gets) is now
//    shown to the primary author/co-authors next to a Rejected submission
//    in My Submissions (conference.ejs), not just a DESK REJECT one - via
//    the new GET /submission/rejected-reviews/:id route, which reuses the
//    chair's own rejected-reviews.ejs template.
// 2. Both the author's Rejected-reviews page and their Submit Final Camera
//    Ready Paper page (submission4.ejs) now show every published round's
//    meta-reviewer recommendation and chair decision (submission_decision_
//    history, migration 040), not just the latest one - so a revised
//    submission's pre-revision decision stays visible.
// Uses the real routes and the real local Postgres database.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import crypto from "node:crypto";

process.env.SKIP_AUTOLISTEN = "1"; // see api/index.js - avoids a second, unclosable app.listen(port)

const { default: app } = await import("../api/index.js");
const { default: pool } = await import("../config/db.js");

const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}`;

const secret = process.env.JWT_ACCESS_TOKEN_SECRET || process.env.JWT_SECRET;
const authorEmail = "adh-test-author@example.com";
const otherAuthorEmail = "adh-test-other-author@example.com";
const reviewerEmail = "adh-test-reviewer@example.com";

const authorToken = jwt.sign({ typ: "access", email: authorEmail, name: "ADH Author", user_id: 1, role: "user", roles: {} }, secret, { expiresIn: "5m" });
const otherAuthorToken = jwt.sign({ typ: "access", email: otherAuthorEmail, name: "ADH Other Author", user_id: 2, role: "user", roles: {} }, secret, { expiresIn: "5m" });

const get = (path, token) => fetch(base + path, { headers: { Authorization: `Bearer ${token}` }, redirect: "manual" });

let conferenceId, trackId;
let rejectedSubmissionId;
let acceptedSubmissionId;

after(async () => {
  const ids = [rejectedSubmissionId, acceptedSubmissionId].filter(Boolean);
  if (ids.length) {
    await pool.query("delete from peer_review where submission_id = ANY($1)", [ids]);
    await pool.query("delete from revised_submissions where submission_id = ANY($1)", [ids]);
    await pool.query("delete from submission_decision_history where submission_id = ANY($1)", [ids]);
    await pool.query("delete from submissions where submission_id = ANY($1)", [ids]);
  }
  if (trackId) await pool.query("delete from conference_tracks where track_id = $1", [trackId]);
  if (conferenceId) await pool.query("delete from conferences where conference_id = $1", [conferenceId]);
  server.close();
  await pool.end();
  setImmediate(() => process.exit(0));
});

test("setup: a conference, track, a Rejected submission, and an Accepted (camera-ready-eligible) submission, both with two rounds of history", async () => {
  const conf = await pool.query(
    "insert into conferences (title, created_by, deadline_peer_review, camera_ready_paper_submission) values ($1,$2,$3,$4) returning conference_id",
    ["ADH_TEST_" + crypto.randomBytes(3).toString("hex"), "adh-test-chair@example.com", "2099-01-01", "2099-01-01"]
  );
  conferenceId = conf.rows[0].conference_id;

  const track = await pool.query(
    "insert into conference_tracks (conference_id, track_name) values ($1,'ADH Track') returning track_id",
    [conferenceId]
  );
  trackId = track.rows[0].track_id;

  // --- Rejected submission: round 1 "Revision Required", round 2 "Rejected" ---
  const rejected = await pool.query(
    "insert into submissions (conference_id, primary_author, title, paper_code, paper_number, submission_status, track_id, remarks, meta_reviewer_status, meta_reviewer_remarks) values ($1,$2,'ADH Rejected Paper','ADH01',801,'Rejected',$3,'Chair r2: still not acceptable.','Rejected','Meta r2: recommend rejection.') returning submission_id",
    [conferenceId, authorEmail, trackId]
  );
  rejectedSubmissionId = rejected.rows[0].submission_id;
  await pool.query(
    "insert into peer_review (conference_id, submission_id, reviewer, mean_score, remarks, acceptance_status) values ($1,$2,$3,2.4,'Needs major revision.','Revision Required')",
    [conferenceId, rejectedSubmissionId, reviewerEmail]
  );
  await pool.query(
    "insert into revised_submissions (submission_id, reviewer, mean_score, remarks, acceptance_status) values ($1,$2,1.6,'Still not good enough.','Rejected')",
    [rejectedSubmissionId, reviewerEmail]
  );
  await pool.query(
    "insert into submission_decision_history (submission_id, meta_reviewer_status, meta_reviewer_remarks, chair_status, chair_remarks) values ($1,$2,$3,$4,$5)",
    [rejectedSubmissionId, "Revision Required", "Meta r1: please revise.", "Revision Required", "Chair r1: revise and resubmit."]
  );
  await pool.query(
    "insert into submission_decision_history (submission_id, meta_reviewer_status, meta_reviewer_remarks, chair_status, chair_remarks) values ($1,$2,$3,$4,$5)",
    [rejectedSubmissionId, "Rejected", "Meta r2: recommend rejection.", "Rejected", "Chair r2: still not acceptable."]
  );

  // --- Accepted submission: round 1 "Revision Required", round 2 "Accepted for Poster Presentation" ---
  const accepted = await pool.query(
    "insert into submissions (conference_id, primary_author, title, paper_code, paper_number, submission_status, track_id, remarks, meta_reviewer_status, meta_reviewer_remarks) values ($1,$2,'ADH Accepted Paper','ADH02',802,'Accepted for Poster Presentation',$3,'Chair r2: ready for poster.','Accepted for Poster Presentation','Meta r2: revision addressed concerns.') returning submission_id",
    [conferenceId, authorEmail, trackId]
  );
  acceptedSubmissionId = accepted.rows[0].submission_id;
  await pool.query(
    "insert into submission_decision_history (submission_id, meta_reviewer_status, meta_reviewer_remarks, chair_status, chair_remarks) values ($1,$2,$3,$4,$5)",
    [acceptedSubmissionId, "Revision Required", "Meta r1: needs more data.", "Revision Required", "Chair r1: revise and resubmit."]
  );
  await pool.query(
    "insert into submission_decision_history (submission_id, meta_reviewer_status, meta_reviewer_remarks, chair_status, chair_remarks) values ($1,$2,$3,$4,$5)",
    [acceptedSubmissionId, "Accepted for Poster Presentation", "Meta r2: revision addressed concerns.", "Accepted for Poster Presentation", "Chair r2: ready for poster."]
  );
});

test("My Submissions shows a Reviews link for a Rejected submission, not just a DESK REJECT one", async () => {
  const html = await (await get(`/conference/${conferenceId}`, authorToken)).text();
  assert.match(html, new RegExp(`/submission/rejected-reviews/${rejectedSubmissionId}`), "the Reviews link must point at the new author-facing route");
});

test("GET /submission/rejected-reviews/:id shows reviewer scores and both rounds of meta-reviewer/chair decisions", async () => {
  const res = await get(`/submission/rejected-reviews/${rejectedSubmissionId}`, authorToken);
  assert.equal(res.status, 200);
  const html = await res.text();

  assert.match(html, /Score: 2\.40\/5/, "the first-round reviewer's score must be shown");
  assert.match(html, /Needs major revision\./);
  assert.match(html, /Score: 1\.60\/5/, "the re-reviewer's score must be shown");
  assert.match(html, /Still not good enough\./);

  assert.match(html, />Round 1</);
  assert.match(html, /Meta r1: please revise\./);
  assert.match(html, /Chair r1: revise and resubmit\./);
  assert.match(html, />Round 2</);
  assert.match(html, /Meta r2: recommend rejection\./);
  assert.match(html, /Chair r2: still not acceptable\./);
});

test("GET /submission/rejected-reviews/:id is blocked for someone who isn't the author", async () => {
  const res = await get(`/submission/rejected-reviews/${rejectedSubmissionId}`, otherAuthorToken);
  assert.equal(res.status, 302);
  assert.match(decodeURIComponent(res.headers.get("location") || ""), /not authorized/);
});

test("GET /submission/rejected-reviews/:id redirects away for a submission that isn't Rejected", async () => {
  const res = await get(`/submission/rejected-reviews/${acceptedSubmissionId}`, authorToken);
  assert.equal(res.status, 302);
  assert.match(decodeURIComponent(res.headers.get("location") || ""), /only available here for a rejected submission/);
});

test("GET /submission/final-camera-ready/primary-author/:id shows both rounds of meta-reviewer/chair decisions", async () => {
  const res = await get(`/submission/final-camera-ready/primary-author/${acceptedSubmissionId}`, authorToken);
  assert.equal(res.status, 200);
  const html = await res.text();

  assert.match(html, />Round 1</);
  assert.match(html, /Meta r1: needs more data\./);
  assert.match(html, /Chair r1: revise and resubmit\./);
  assert.match(html, />Round 2</);
  assert.match(html, /Meta r2: revision addressed concerns\./);
  assert.match(html, /Chair r2: ready for poster\./);
});

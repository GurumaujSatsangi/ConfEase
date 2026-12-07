// Regression tests for the chair's own final decision on a submission -
// distinct from (and kept alongside) a meta-reviewer's recommendation:
//
// - POST /chair/dashboard/submit-final-decision/:id stages the chair's
//   decision in its own table (chair_final_decision, migration 039 -
//   separate from meta_reviewer_decision, so a meta-reviewer's
//   recommendation is never silently overwritten), respecting the Track's
//   allowed-decisions setting.
// - Publishing (either POST /publish/review-results or the per-submission
//   POST /chair/dashboard/publish-submission-decision/:id) applies the
//   chair's decision to submission_status/remarks and snapshots whatever
//   meta-reviewer recommendation existed onto
//   meta_reviewer_status/meta_reviewer_remarks, so both remain visible
//   afterwards even though they can differ.
// - POST /chair/dashboard/publish-submission-decision/:id emails just that
//   one submission's staged decision, without requiring every other
//   submission in the conference to be decided first.
// - GET /chair/dashboard/rejected-reviews/:id is a read-only reviews page
//   available only once a submission is actually Rejected.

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
const chairEmail = "cfd-test-chair@example.com";
const otherChairEmail = "cfd-test-other-chair@example.com";
const authorEmail = "cfd-test-author@example.com";

const chairToken = jwt.sign({ typ: "chair", email: chairEmail, name: "Chair", user_id: 1, role: "chair" }, secret, { expiresIn: "5m" });
const otherChairToken = jwt.sign({ typ: "chair", email: otherChairEmail, name: "Other Chair", user_id: 2, role: "chair" }, secret, { expiresIn: "5m" });

const get = (path, token) => fetch(base + path, { headers: { Authorization: `Bearer ${token}` }, redirect: "manual" });
const post = (path, token, body = {}) =>
  fetch(base + path, {
    method: "POST",
    redirect: "manual",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body),
  });
const loc = (res) => decodeURIComponent(res.headers.get("location") || "");

let conferenceId, groupId, trackId;
let submissionId, overrideSubmissionId, rejectedSubmissionId;

before(async () => {
  await pool.query("insert into users (name, email, password) values ($1,$2,'x') on conflict (email) do nothing", ["CFD Author", authorEmail]);

  const conf = await pool.query(
    "insert into conferences (title, created_by, deadline_peer_review, acceptance_notification) values ($1,$2,$3,$4) returning conference_id",
    ["CFD_TEST_" + crypto.randomBytes(3).toString("hex"), chairEmail, "2099-01-01", "2099-01-01"]
  );
  conferenceId = conf.rows[0].conference_id;

  const group = await pool.query(
    "insert into conference_groups (conference_id, group_name, allow_oral_decision, allow_poster_decision) values ($1,'CFD Track', true, false) returning group_id",
    [conferenceId]
  );
  groupId = group.rows[0].group_id;

  const track = await pool.query(
    "insert into conference_tracks (conference_id, group_id, track_name) values ($1,$2,'CFD Subject Area') returning track_id",
    [conferenceId, groupId]
  );
  trackId = track.rows[0].track_id;

  const sub = await pool.query(
    "insert into submissions (conference_id, primary_author, title, paper_code, paper_number, submission_status, track_id) values ($1,$2,'CFD Paper','CFD01',701,'DESK ACCEPT',$3) returning submission_id",
    [conferenceId, authorEmail, trackId]
  );
  submissionId = sub.rows[0].submission_id;

  const overrideSub = await pool.query(
    "insert into submissions (conference_id, primary_author, title, paper_code, paper_number, submission_status, track_id) values ($1,$2,'CFD Override Paper','CFD03',703,'DESK ACCEPT',$3) returning submission_id",
    [conferenceId, authorEmail, trackId]
  );
  overrideSubmissionId = overrideSub.rows[0].submission_id;

  const rejectedSub = await pool.query(
    "insert into submissions (conference_id, primary_author, title, paper_code, paper_number, submission_status, track_id, remarks) values ($1,$2,'CFD Rejected Paper','CFD02',702,'Rejected',$3,'Not novel enough.') returning submission_id",
    [conferenceId, authorEmail, trackId]
  );
  rejectedSubmissionId = rejectedSub.rows[0].submission_id;
  await pool.query(
    "insert into peer_review (conference_id, submission_id, reviewer, mean_score, review_status, acceptance_status, remarks) values ($1,$2,$3,2,'Reviewed','Rejected','Too narrow in scope.')",
    [conferenceId, rejectedSubmissionId, "cfd-test-reviewer@example.com"]
  );
});

after(async () => {
  if (conferenceId) {
    await pool.query("delete from meta_reviewer_decision where submission_id in (select submission_id from submissions where conference_id = $1)", [conferenceId]);
    await pool.query("delete from chair_final_decision where submission_id in (select submission_id from submissions where conference_id = $1)", [conferenceId]);
    await pool.query("delete from submission_decision_history where submission_id in (select submission_id from submissions where conference_id = $1)", [conferenceId]);
    await pool.query("delete from peer_review where submission_id in (select submission_id from submissions where conference_id = $1)", [conferenceId]);
    await pool.query("delete from submissions where conference_id = $1", [conferenceId]);
    await pool.query("delete from conference_tracks where conference_id = $1", [conferenceId]);
    await pool.query("delete from conference_groups where conference_id = $1", [conferenceId]);
    await pool.query("delete from conferences where conference_id = $1", [conferenceId]);
  }
  server.close();
  await pool.end();
  setImmediate(() => process.exit(0));
});

test("POST /chair/dashboard/submit-final-decision/:id rejects a decision this Track disallows", async () => {
  const res = await post(`/chair/dashboard/submit-final-decision/${submissionId}`, chairToken, {
    status: "Accepted for Poster Presentation",
    remarks: "should never be saved",
  });
  assert.equal(res.status, 302);
  assert.match(loc(res), /That decision is not available for this submission's Track/);

  const row = await pool.query("select 1 from chair_final_decision where submission_id = $1", [submissionId]);
  assert.equal(row.rows.length, 0);
});

test("POST /chair/dashboard/submit-final-decision/:id stages an allowed decision in its own table, not yet applied to submission_status", async () => {
  const res = await post(`/chair/dashboard/submit-final-decision/${submissionId}`, chairToken, {
    status: "Accepted for Oral Presentation",
    remarks: "Strong paper, accepted for oral.",
  });
  assert.equal(res.status, 302);
  assert.match(loc(res), /Final decision saved/);

  const staged = await pool.query("select status, remarks from chair_final_decision where submission_id = $1", [submissionId]);
  assert.equal(staged.rows[0].status, "Accepted for Oral Presentation");

  const sub = await pool.query("select submission_status from submissions where submission_id = $1", [submissionId]);
  assert.equal(sub.rows[0].submission_status, "DESK ACCEPT", "submission_status must be untouched until actually published");
});

test("a chair who does not own the conference cannot submit a final decision for it", async () => {
  const res = await post(`/chair/dashboard/submit-final-decision/${submissionId}`, otherChairToken, {
    status: "Rejected",
    remarks: "should not apply",
  });
  assert.equal(res.status, 302);
  assert.match(loc(res), /not authorized/);
});

test("POST /chair/dashboard/publish-submission-decision/:id with nothing staged tells the chair there's no decision yet", async () => {
  const res = await post(`/chair/dashboard/publish-submission-decision/${rejectedSubmissionId}`, chairToken);
  assert.equal(res.status, 302);
  assert.match(loc(res), /doesn't have a final decision submitted yet/);
});

test("POST /chair/dashboard/publish-submission-decision/:id applies the chair's decision and clears it, independent of other submissions", async () => {
  const res = await post(`/chair/dashboard/publish-submission-decision/${submissionId}`, chairToken);
  assert.equal(res.status, 302);
  assert.match(loc(res), /Results published for this paper/);

  const sub = await pool.query("select submission_status, remarks from submissions where submission_id = $1", [submissionId]);
  assert.equal(sub.rows[0].submission_status, "Accepted for Oral Presentation");
  assert.equal(sub.rows[0].remarks, "Strong paper, accepted for oral.");

  const staged = await pool.query("select 1 from chair_final_decision where submission_id = $1", [submissionId]);
  assert.equal(staged.rows.length, 0, "the staged decision must be cleared once published");
});

test("publishing snapshots the meta-reviewer's recommendation separately from the chair's overriding decision", async () => {
  await pool.query(
    "insert into meta_reviewer_decision (submission_id, status, remarks) values ($1,$2,$3)",
    [overrideSubmissionId, "Accepted for Oral Presentation", "Meta-reviewer: looks ready for oral."]
  );
  await post(`/chair/dashboard/submit-final-decision/${overrideSubmissionId}`, chairToken, {
    status: "Revision Required",
    remarks: "Chair: needs another pass on methodology first.",
  });

  const res = await post(`/chair/dashboard/publish-submission-decision/${overrideSubmissionId}`, chairToken);
  assert.equal(res.status, 302);
  assert.match(loc(res), /Results published for this paper/);

  const sub = await pool.query(
    "select submission_status, remarks, meta_reviewer_status, meta_reviewer_remarks from submissions where submission_id = $1",
    [overrideSubmissionId]
  );
  assert.equal(sub.rows[0].submission_status, "Revision Required", "the chair's decision wins");
  assert.equal(sub.rows[0].remarks, "Chair: needs another pass on methodology first.");
  assert.equal(sub.rows[0].meta_reviewer_status, "Accepted for Oral Presentation", "the meta-reviewer's original recommendation must survive, unmodified");
  assert.equal(sub.rows[0].meta_reviewer_remarks, "Meta-reviewer: looks ready for oral.");

  const stagedMeta = await pool.query("select 1 from meta_reviewer_decision where submission_id = $1", [overrideSubmissionId]);
  const stagedChair = await pool.query("select 1 from chair_final_decision where submission_id = $1", [overrideSubmissionId]);
  assert.equal(stagedMeta.rows.length, 0);
  assert.equal(stagedChair.rows.length, 0);
});

test("a second published round for the same submission appends to its decision history instead of overwriting round 1", async () => {
  // submissionId was already published once above ("Accepted for Oral
  // Presentation" / "Strong paper, accepted for oral.", no meta-reviewer
  // decision that round). Simulate a revision cycle: a new meta-reviewer
  // recommendation plus a new chair decision, then publish again.
  await pool.query(
    "insert into meta_reviewer_decision (submission_id, status, remarks) values ($1,$2,$3)",
    [submissionId, "Accepted for Oral Presentation", "Meta round2: ready for oral."]
  );
  await post(`/chair/dashboard/submit-final-decision/${submissionId}`, chairToken, {
    status: "Accepted for Oral Presentation",
    remarks: "Chair round2: revision addressed concerns.",
  });
  const res = await post(`/chair/dashboard/publish-submission-decision/${submissionId}`, chairToken);
  assert.equal(res.status, 302);
  assert.match(loc(res), /Results published for this paper/);

  const history = await pool.query(
    "select meta_reviewer_status, meta_reviewer_remarks, chair_status, chair_remarks from submission_decision_history where submission_id = $1 order by decided_at asc",
    [submissionId]
  );
  assert.equal(history.rows.length, 2, "both rounds must be recorded, not just the latest");
  assert.equal(history.rows[0].chair_status, "Accepted for Oral Presentation");
  assert.equal(history.rows[0].chair_remarks, "Strong paper, accepted for oral.");
  assert.equal(history.rows[0].meta_reviewer_status, null, "round 1 had no meta-reviewer decision");
  assert.equal(history.rows[1].chair_remarks, "Chair round2: revision addressed concerns.");
  assert.equal(history.rows[1].meta_reviewer_remarks, "Meta round2: ready for oral.");

  const html = await (await get(`/chair/dashboard/view-submissions/${conferenceId}`, chairToken)).text();
  const startMarker = `id="reviewModal-${submissionId}"`;
  const start = html.indexOf(startMarker);
  const nextModalId = html.indexOf("Modal-", start + startMarker.length);
  const modalHtml = html.slice(start, html.lastIndexOf("<div", nextModalId));

  assert.match(modalHtml, />Round 1</, "round 1 must still be shown");
  assert.match(modalHtml, />Round 2</, "round 2 must be shown alongside it");
  assert.match(modalHtml, /Strong paper, accepted for oral\./, "round 1's chair remarks must still be visible");
  assert.match(modalHtml, /Chair round2: revision addressed concerns\./, "round 2's chair remarks must be visible");
  assert.match(modalHtml, /Meta round2: ready for oral\./, "round 2's meta-reviewer remarks must be visible");
});

test("GET /chair/dashboard/rejected-reviews/:id 404s (redirects) for a submission that isn't Rejected", async () => {
  const res = await get(`/chair/dashboard/rejected-reviews/${submissionId}`, chairToken);
  assert.equal(res.status, 302);
  assert.match(loc(res), /only available here for a rejected submission/);
});

test("GET /chair/dashboard/rejected-reviews/:id shows peer reviews and the final chair decision for a Rejected submission", async () => {
  const res = await get(`/chair/dashboard/rejected-reviews/${rejectedSubmissionId}`, chairToken);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /Too narrow in scope\./);
  assert.match(html, /Not novel enough\./);
  assert.match(html, /Rejected/);
});

test("view-submissions shows a Reviews link in the Status column only for Rejected submissions", async () => {
  const res = await get(`/chair/dashboard/view-submissions/${conferenceId}`, chairToken);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, new RegExp(`/chair/dashboard/rejected-reviews/${rejectedSubmissionId}`));
  assert.doesNotMatch(html, new RegExp(`/chair/dashboard/rejected-reviews/${submissionId}"`));
});

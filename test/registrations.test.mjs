// Regression tests for the chair-side Registrations dashboard:
// GET /chair/dashboard/registrations/:id and its Excel export at
// GET /chair/dashboard/registrations/:id/export.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import crypto from "node:crypto";
import ExcelJS from "exceljs";

process.env.SKIP_AUTOLISTEN = "1"; // see api/index.js - avoids a second, unclosable app.listen(port)

const { default: app } = await import("../api/index.js");
const { default: pool } = await import("../config/db.js");
const { testSentEmails, testForcedFailures } = await import("../mailer.js");

const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}`;

const secret = process.env.JWT_ACCESS_TOKEN_SECRET || process.env.JWT_SECRET;
const chairEmail = "registrations-test-chair@example.com";
const authorAEmail = "registrations-test-author-a@example.com";
const authorBEmail = "registrations-test-author-b@example.com";

const chairToken = jwt.sign({ typ: "chair", email: chairEmail, name: "Registrations Test Chair", user_id: 1, role: "chair" }, secret, { expiresIn: "5m" });

const get = (path, token) => fetch(base + path, { redirect: "manual", headers: { Authorization: `Bearer ${token}` } });

let conferenceId;
let otherChairConferenceId;
let registeredSubmissionId;
let unregisteredSubmissionId;

before(async () => {
  const conf = await pool.query(
    "insert into conferences (title, created_by) values ($1,$2) returning conference_id",
    ["REGISTRATIONS_TEST_" + crypto.randomBytes(3).toString("hex"), chairEmail]
  );
  conferenceId = conf.rows[0].conference_id;

  await pool.query("insert into users (name, email, password) values ($1,$2,'x') on conflict (email) do nothing", ["Author A", authorAEmail]);
  await pool.query("insert into users (name, email, password) values ($1,$2,'x') on conflict (email) do nothing", ["Author B", authorBEmail]);

  const registered = await pool.query(
    "insert into submissions (conference_id, primary_author, title, paper_code, paper_number, submission_status) values ($1,$2,'Registered Oral Paper','RGA1',101,'Submitted Final Camera Ready Paper for Oral Presentation') returning submission_id",
    [conferenceId, authorAEmail]
  );
  registeredSubmissionId = registered.rows[0].submission_id;

  const unregistered = await pool.query(
    "insert into submissions (conference_id, primary_author, title, paper_code, paper_number, submission_status) values ($1,$2,'Unregistered Poster Paper','RGA2',102,'Submitted Final Camera Ready Paper for Poster Presentation') returning submission_id",
    [conferenceId, authorBEmail]
  );
  unregisteredSubmissionId = unregistered.rows[0].submission_id;

  // Accepted but not yet at the final-camera-ready stage - should count
  // toward "accepted" but not toward "final camera ready submitted", and
  // must not appear in the row list.
  await pool.query(
    "insert into submissions (conference_id, primary_author, title, paper_code, paper_number, submission_status) values ($1,$2,'Accepted Not Yet FCRP','RGA3',103,'Accepted for Oral Presentation')",
    [conferenceId, authorAEmail]
  );

  // Already scored - should still count as "accepted" and "final camera
  // ready submitted" (lineage), but must not appear in the row list (the
  // list is scoped strictly to the two FCRP statuses).
  await pool.query(
    "insert into submissions (conference_id, primary_author, title, paper_code, paper_number, submission_status) values ($1,$2,'Already Scored','RGA4',104,'Poster Scored')",
    [conferenceId, authorBEmail]
  );

  await pool.query(
    "insert into registration (conference_id, submission_id, mode_of_presentation, link_to_video, attending_offline) values ($1,$2,'Online','https://video.example.com/registered',2)",
    [conferenceId, registeredSubmissionId]
  );
});

after(async () => {
  for (const id of [conferenceId, otherChairConferenceId].filter(Boolean)) {
    await pool.query("delete from registration where conference_id = $1", [id]);
    await pool.query("delete from submissions where conference_id = $1", [id]);
    await pool.query("delete from conferences where conference_id = $1", [id]);
  }
  await pool.query("delete from users where email = ANY($1)", [[authorAEmail, authorBEmail]]);
  server.close();
  await pool.end();
  setImmediate(() => process.exit(0));
});

test("a non-owning chair is redirected away from another conference's registrations page", async () => {
  const otherChairToken = jwt.sign({ typ: "chair", email: "registrations-other-chair@example.com", name: "Other Chair", user_id: 2, role: "chair" }, secret, { expiresIn: "5m" });
  const conf = await pool.query(
    "insert into conferences (title, created_by) values ($1,$2) returning conference_id",
    ["REGISTRATIONS_TEST_OTHER_" + crypto.randomBytes(3).toString("hex"), chairEmail]
  );
  otherChairConferenceId = conf.rows[0].conference_id;

  const res = await get(`/chair/dashboard/registrations/${otherChairConferenceId}`, otherChairToken);
  assert.equal(res.status, 302);
  assert.match(decodeURIComponent(res.headers.get("location") || ""), /not authorized/);
});

test("the dashboard lists the full final-camera-ready lineage, and reports correct counters", async () => {
  const res = await get(`/chair/dashboard/registrations/${conferenceId}`, chairToken);
  assert.equal(res.status, 200);
  const html = await res.text();

  // Row scoping: both FCRP submissions appear, and so does the one that's
  // since been scored (still registered, just further along) - only the
  // one that was merely accepted and never reached FCRP is excluded.
  assert.match(html, /Registered Oral Paper/);
  assert.match(html, /Unregistered Poster Paper/);
  assert.match(html, /Already Scored/);
  assert.doesNotMatch(html, /Accepted Not Yet FCRP/);

  // Counters: accepted = 4 (both FCRP + the Accepted-only one + the
  // Poster Scored one), fcrpSubmitted = 3 (both FCRP + Poster Scored),
  // registered = 1, online = 1, offline = 0.
  assert.match(html, /4\s*\/\s*3/);
  assert.match(html, /1\s*\/\s*3/);
  assert.match(html, /1\s*\/\s*0/);

  assert.match(html, /Registered</);
  assert.match(html, /Not Registered</);
});

test("the Excel export returns an .xlsx file with one row per final-camera-ready-lineage submission", async () => {
  const res = await get(`/chair/dashboard/registrations/${conferenceId}/export`, chairToken);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  assert.match(res.headers.get("content-disposition") || "", /attachment/);

  const buffer = Buffer.from(await res.arrayBuffer());
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);
  const sheet = workbook.getWorksheet("Registrations");

  const rows = [];
  sheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    rows.push(row.values);
  });

  // The two FCRP submissions plus the already-scored one (still in the
  // lineage); the merely-accepted one is excluded.
  assert.equal(rows.length, 3);
  const registeredRow = rows.find((r) => r[1] === "0101");
  const unregisteredRow = rows.find((r) => r[1] === "0102");
  const scoredRow = rows.find((r) => r[1] === "0104");
  assert.ok(registeredRow, "registered submission's row must be present");
  assert.ok(unregisteredRow, "unregistered submission's row must be present");
  assert.ok(scoredRow, "already-scored submission's row must still be present");
  assert.equal(registeredRow[6], "Registered");
  assert.equal(unregisteredRow[6], "Not Registered");
  assert.equal(scoredRow[6], "Not Registered");
});

test("the registration reminder emails only the authors of papers that can still be registered", async () => {
  const remind = async (token) => {
    const res = await fetch(`${base}/chair/dashboard/registration-reminder/${conferenceId}`, { method: "POST", redirect: "manual", headers: { Authorization: `Bearer ${token}` } });
    return decodeURIComponent(res.headers.get("location") || "");
  };
  const original = (await pool.query("select title from conferences where conference_id = $1", [conferenceId])).rows[0].title;
  const setConference = (title, deadline) => pool.query("update conferences set title = $2, registration_deadline = $3 where conference_id = $1", [conferenceId, title, deadline]);
  await pool.query("update submissions set title = 'In Case of <b> & C', co_authors = $2 where submission_id = $1", [unregisteredSubmissionId, [authorAEmail]]);
  testSentEmails.length = 0;
  try {
    const html = await (await get(`/chair/dashboard/registrations/${conferenceId}`, chairToken)).text();
    assert.match(html, /Send Registration Reminder/);
    assert.match(html, /registration-reminder\/[^>]*data-count="1"/, "neither the registered nor the scored paper counts");

    const otherChair = jwt.sign({ typ: "chair", email: "registrations-other-chair@example.com", name: "Other Chair", user_id: 2, role: "chair" }, secret, { expiresIn: "5m" });
    assert.match(await remind(otherChair), /not authorized/);
    await setConference("R&D Conference", "2000-01-01");
    assert.match(await remind(chairToken), /deadline has passed.*No reminders were sent/);
    assert.equal(testSentEmails.length, 0);

    await setConference("R&D Conference", "2099-12-22");
    assert.match(await remind(chairToken), /reminder sent for 1 paper\.$/);
    assert.equal(testSentEmails.length, 1);
    const [mail] = testSentEmails;
    assert.equal(mail.to, authorBEmail);
    assert.deepEqual(mail.cc, [authorAEmail]);
    assert.equal(mail.subject, "REMINDER: Conference Registration Pending | Paper ID: 0102 | R&D Conference");
    for (const part of ["Dear Author B,", "Conference: R&D Conference", "Paper Title: In Case of <b> & C", "by 22 December 2099 (11:59 PM IST).", "please ignore this email."]) {
      assert.ok(mail.text.includes(part), `${part}\n---\n${mail.text}`);
    }
    assert.doesNotMatch(mail.text, /Presentation Type|keep the following ready/);

    await setConference("R&D Conference", null);
    await remind(chairToken);
    assert.ok(testSentEmails[1].text.includes("complete your registration at the earliest."));

    testForcedFailures.add(authorBEmail);
    assert.match(await remind(chairToken), /sent for 0 papers\. The email could not be sent for: 0102\./);
    testForcedFailures.clear();

    await pool.query("insert into registration (conference_id, submission_id, mode_of_presentation) values ($1,$2,'Offline')", [conferenceId, unregisteredSubmissionId]);
    testSentEmails.length = 0;
    assert.match(await remind(chairToken), /already registered\. No reminders were sent/);
    assert.equal(testSentEmails.length, 0);
  } finally {
    testForcedFailures.clear();
    await pool.query("delete from registration where submission_id = $1", [unregisteredSubmissionId]);
    await setConference(original, null);
  }
});

test("the FCRP reminder emails only the authors of accepted papers without a camera ready submission", async () => {
  const remind = async (token) => {
    const res = await fetch(`${base}/chair/dashboard/fcrp-reminder/${conferenceId}`, { method: "POST", redirect: "manual", headers: { Authorization: `Bearer ${token}` } });
    return decodeURIComponent(res.headers.get("location") || "");
  };
  const setDeadline = (date) => pool.query("update conferences set camera_ready_paper_submission = $2 where conference_id = $1", [conferenceId, date]);
  const setStatus = (status) => pool.query("update submissions set submission_status = $2 where conference_id = $1 and paper_code = 'RGA3'", [conferenceId, status]);
  await pool.query("update submissions set co_authors = $2 where conference_id = $1 and paper_code = 'RGA3'", [conferenceId, [authorBEmail]]);
  testSentEmails.length = 0;
  try {
    const html = await (await get(`/chair/dashboard/registrations/${conferenceId}`, chairToken)).text();
    assert.match(html, /Send FCRP Reminder/);
    assert.match(html, /fcrp-reminder\/[^>]*data-count="1"/);

    const otherChair = jwt.sign({ typ: "chair", email: "registrations-other-chair@example.com", name: "Other Chair", user_id: 2, role: "chair" }, secret, { expiresIn: "5m" });
    await setDeadline("2099-12-22");
    assert.match(await remind(otherChair), /not authorized/);
    await setDeadline(null);
    assert.match(await remind(chairToken), /deadline is not set.*No reminders were sent/);
    await setDeadline("2000-01-01");
    assert.match(await remind(chairToken), /deadline has passed.*No reminders were sent/);
    assert.equal(testSentEmails.length, 0);

    await setDeadline("2099-12-22");
    assert.match(await remind(chairToken), /FCRP reminder sent for 1 paper\.$/);
    await setStatus("Accepted for Poster Presentation");
    assert.match(await remind(chairToken), /FCRP reminder sent for 1 paper\.$/);
    assert.equal(testSentEmails.length, 2);
    for (const mail of testSentEmails) {
      assert.equal(mail.to, authorAEmail);
      assert.deepEqual(mail.cc, [authorBEmail]);
      assert.match(mail.subject, /^REMINDER: Final Camera Ready Paper Submission Pending \| Paper ID: 0103 \| /);
      for (const part of ["Dear Author A,", "Paper Title: Accepted Not Yet FCRP", "by 22 December 2099 (11:59 PM IST).", "Submit Final Camera Ready Paper", "please ignore this email."]) {
        assert.ok(mail.text.includes(part), `${part}\n---\n${mail.text}`);
      }
    }

    testForcedFailures.add(authorAEmail);
    assert.match(await remind(chairToken), /sent for 0 papers\. The email could not be sent for: 0103\./);
    testForcedFailures.clear();

    testSentEmails.length = 0;
    await setStatus("Rejected");
    assert.match(await remind(chairToken), /already has a final camera ready submission\. No reminders were sent/);
    assert.equal(testSentEmails.length, 0);
  } finally {
    testForcedFailures.clear();
    await setStatus("Accepted for Oral Presentation");
    await setDeadline(null);
  }
});

// Runs last: it clears the registration the tests above rely on.
test("resetting a registration clears only what the author submitted, and emails the remarks", async () => {
  const id = registeredSubmissionId;
  const remarks = "The video has no sound.\r\nIn case of doubt, use <MP4> & test it.";
  const reset = async (token, text = remarks) => {
    const res = await fetch(`${base}/chair/dashboard/reset-registration/${id}`, { method: "POST", redirect: "manual", headers: { Authorization: `Bearer ${token}` }, body: new URLSearchParams({ remarks: text }) });
    return decodeURIComponent(res.headers.get("location") || "");
  };
  const count = async (table) => (await pool.query(`select count(*)::int as n from ${table} where submission_id = $1`, [id])).rows[0].n;
  const paper = async () => (await pool.query("select * from submissions where submission_id = $1", [id])).rows[0];
  await pool.query("insert into registration_co_authors (submission_id, email, bio, photo_url) values ($1,$2,'Bio','https://photo.example/a.png')", [id, authorAEmail]);
  await pool.query("insert into registration_prefill (submission_id, mode_of_presentation, attending_offline) values ($1,'Online',2)", [id]);
  await pool.query("update submissions set co_authors = $2 where submission_id = $1", [id, [authorBEmail]]);
  const title = "R&D Conference";
  await pool.query("update conferences set title = $2, registration_deadline = '2099-12-22' where conference_id = $1", [conferenceId, title]);
  const original = await paper();
  testSentEmails.length = 0;

  const html = await (await get(`/chair/dashboard/registrations/${conferenceId}`, chairToken)).text();
  assert.equal(html.split("/chair/dashboard/reset-registration/").length - 1, 1, "only the registered paper can be reset");

  const otherChair = jwt.sign({ typ: "chair", email: "registrations-other-chair@example.com", name: "Other Chair", user_id: 2, role: "chair" }, secret, { expiresIn: "5m" });
  assert.match(await reset(otherChair), /not authorized/);

  await pool.query("update submissions set submission_status = 'Presentation Completed' where submission_id = $1", [id]);
  assert.match(await reset(chairToken), /already been scored or presented/);
  await pool.query("update submissions set submission_status = $2 where submission_id = $1", [id, original.submission_status]);
  assert.match(await reset(chairToken, "  "), /enter the remarks/);
  assert.match(await reset(chairToken, "x".repeat(2001)), /must not exceed/);
  await pool.query("update conferences set registration_deadline = '2000-01-01' where conference_id = $1", [conferenceId]);
  assert.match(await reset(chairToken), /extend the deadline/);
  await pool.query("update conferences set registration_deadline = '2099-12-22' where conference_id = $1", [conferenceId]);
  assert.equal(await count("registration"), 1, "every refusal leaves the registration alone");
  assert.equal(await count("registration_co_authors"), 1);
  assert.equal(testSentEmails.length, 0);

  assert.match(await reset(chairToken), /Registration reset\. The author has been emailed/);
  assert.equal(testSentEmails.length, 1);
  const [mail] = testSentEmails;
  assert.equal(mail.to, authorAEmail);
  assert.deepEqual(mail.cc, [authorBEmail]);
  assert.equal(mail.subject, `URGENT: Re-Registration Required | Paper ID: 0101 | ${title}`);
  for (const part of ["Dear Author A,", `Conference: ${title}`, "Paper Title: Registered Oral Paper", "The video has no sound.\nIn case of doubt, use <MP4> & test it.", "by 22 December 2099", "not affected by this reset."]) {
    assert.ok(mail.text.includes(part), `${part}\n---\n${mail.text}`);
  }
  assert.equal(await count("registration"), 0);
  assert.equal(await count("registration_co_authors"), 0);
  assert.equal(await count("registration_prefill"), 1, "the Google Form answers stay");
  assert.deepEqual(await paper(), original);
  assert.match(await reset(chairToken), /no registration to reset/);

  const authorToken = jwt.sign({ typ: "access", email: authorAEmail, name: "Author A", user_id: 3, role: "user", roles: {} }, secret, { expiresIn: "5m" });
  assert.equal((await get(`/submission/register/${id}`, authorToken)).status, 200, "the author can register again");
  assert.equal(testSentEmails.length, 1, "nothing is emailed when there was nothing to reset");

  await pool.query("insert into registration (conference_id, submission_id, mode_of_presentation) values ($1,$2,'Online')", [conferenceId, id]);
  testForcedFailures.add(authorAEmail);
  assert.match(await reset(chairToken), /Registration reset, but the email to the author could not be sent/);
  testForcedFailures.clear();
  assert.equal(await count("registration"), 0);
});

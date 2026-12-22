// The chair's "Update Submission" action on View Submissions: title,
// abstract and/or a new PDF at any status, with an email to the authors
// that lists what changed.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import crypto from "node:crypto";

process.env.SKIP_AUTOLISTEN = "1"; // see api/index.js - avoids a second, unclosable app.listen(port)

const { default: app } = await import("../api/index.js");
const { default: pool } = await import("../config/db.js");
const { testSentEmails, testForcedFailures } = await import("../mailer.js");

const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}`;

const secret = process.env.JWT_ACCESS_TOKEN_SECRET || process.env.JWT_SECRET;
const chairEmail = "cus-test-chair@example.com";
const authorEmail = "cus-test-author@example.com";
const coAuthorEmail = "cus-test-coauthor@example.com";
const chairToken = jwt.sign({ typ: "chair", email: chairEmail, name: "Chair", user_id: 1, role: "chair" }, secret, { expiresIn: "5m" });
const otherChairToken = jwt.sign({ typ: "chair", email: "cus-test-other-chair@example.com", name: "Other", user_id: 2, role: "chair" }, secret, { expiresIn: "5m" });

let conferenceId, submissionId, conferenceTitle;

const update = async (token, fields, file) => {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  if (file) form.append("file", new Blob([file.bytes]), file.name);
  const res = await fetch(`${base}/chair/dashboard/update-submission/${submissionId}`, {
    method: "POST",
    redirect: "manual",
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  assert.equal(res.status, 302);
  return decodeURIComponent(res.headers.get("location") || "");
};
const paper = async () => (await pool.query("select title, abstract, file_url from submissions where submission_id = $1", [submissionId])).rows[0];

before(async () => {
  conferenceTitle = "CUS_TEST_" + crypto.randomBytes(3).toString("hex");
  const conf = await pool.query(
    "insert into conferences (title, created_by, acceptance_notification) values ($1,$2,'01-01-2099') returning conference_id",
    [conferenceTitle, chairEmail]
  );
  conferenceId = conf.rows[0].conference_id;
  await pool.query("insert into users (name, email, password) values ('CUS Author', $1, 'x') on conflict (email) do nothing", [authorEmail]);
  const sub = await pool.query(
    `insert into submissions (conference_id, primary_author, co_authors, title, abstract, paper_code, paper_number, submission_status, file_url)
     values ($1,$2,$3,'Old Title','Old abstract.','CUS01',74,'Accepted for Oral Presentation','https://files.example/old.pdf') returning submission_id`,
    [conferenceId, authorEmail, [coAuthorEmail]]
  );
  submissionId = sub.rows[0].submission_id;
});

after(async () => {
  if (conferenceId) {
    await pool.query("delete from submissions where conference_id = $1", [conferenceId]);
    await pool.query("delete from conferences where conference_id = $1", [conferenceId]);
  }
  await pool.query("delete from users where email = $1", [authorEmail]);
  server.close();
  await pool.end();
  setImmediate(() => process.exit(0));
});

test("the View Submissions page shows an Update Submission button with the current title and abstract", async () => {
  const res = await fetch(`${base}/chair/dashboard/view-submissions/${conferenceId}`, { headers: { Authorization: `Bearer ${chairToken}` } });
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes(`#updateSubmissionModal-${submissionId}`));
  assert.ok(html.includes(`/chair/dashboard/update-submission/${submissionId}`));
  assert.ok(html.includes('value="Old Title"'));
});

test("refusals leave the submission alone and send nothing", async () => {
  testSentEmails.length = 0;
  const original = await paper();
  assert.match(await update(otherChairToken, { title: "Hacked", abstract: "x" }), /not authorized/);
  assert.match(await update(chairToken, { title: " ", abstract: "x" }), /Title and Abstract are required/);
  assert.match(await update(chairToken, { title: "T", abstract: "A", remarks: "x".repeat(2001) }), /must not exceed 2000/);
  assert.match(await update(chairToken, { title: "T", abstract: "A" }, { bytes: "not a pdf", name: "paper.txt" }), /Only PDF files are allowed/);
  assert.match(await update(chairToken, { title: "T", abstract: "A" }, { bytes: "not a pdf", name: "paper.pdf" }), /Only PDF files are allowed/);
  assert.match(await update(chairToken, { title: "Old Title", abstract: "Old abstract." }), /No changes were made/);
  assert.deepEqual(await paper(), original);
  assert.equal(testSentEmails.length, 0);
});

test("a chair updates the title and abstract at any status, and the authors are emailed what changed", async () => {
  testSentEmails.length = 0;
  const remarks = "Corrected the title as requested.\r\nUse <this> & that.";
  assert.match(await update(chairToken, { title: "New Title", abstract: "Old abstract.", remarks }), /Submission updated\. The authors have been informed by email/);
  const row = await paper();
  assert.equal(row.title, "New Title");
  assert.equal(row.file_url, "https://files.example/old.pdf");

  assert.equal(testSentEmails.length, 1);
  const [mail] = testSentEmails;
  assert.equal(mail.to, authorEmail);
  assert.deepEqual(mail.cc, [coAuthorEmail]);
  assert.equal(mail.subject, `Submission Updated by Conference Admin – Paper ID: 0074 | ${conferenceTitle}`);
  for (const part of ["Dear CUS Author,", "Paper Title: New Title", "Paper ID: 0074", "Paper Code: CUS01", "Changes Made: Paper Title", "Use <this> & that.", "If you believe any of these changes are incorrect"]) {
    assert.ok(mail.text.includes(part), `${part}\n---\n${mail.text}`);
  }
  assert.ok(!mail.text.includes("Abstract"), "the abstract did not change");

  testSentEmails.length = 0;
  assert.match(await update(chairToken, { title: "Newer Title", abstract: "New abstract." }), /Submission updated/);
  assert.ok(testSentEmails[0].text.includes("Changes Made: Paper Title, Abstract"));
  assert.ok(!testSentEmails[0].text.includes("Remarks"), "empty remarks are left out");
});

test("the update is kept even if the email cannot be sent", async () => {
  testForcedFailures.add(authorEmail);
  try {
    assert.match(await update(chairToken, { title: "Final Title", abstract: "New abstract." }), /Submission updated\. But the email to the authors could not be sent/);
    assert.equal((await paper()).title, "Final Title");
  } finally {
    testForcedFailures.delete(authorEmail);
  }
});

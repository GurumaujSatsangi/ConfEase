// Regression tests for POST /add-invitee-manual (views/chair/invited-talks.ejs's
// "Manually Add Invited Speaker" modal): a chair can record a speaker's full
// invited-talk entry (name, email, photo, title, abstract, about me)
// directly, for a speaker who already agreed offline and won't use the
// portal. Unlike /add-invitee, this must never send any email and must
// never create a `users` account. These tests stop short of a real
// Cloudinary upload (same convention as
// submit-invited-talk-profile-photo.test.mjs) - a rejected/invalid request
// never reaches that call. The manually_added badge and About Me rendering
// are verified by inserting a row directly, the same way the view would
// see one after a real successful submission.

import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import crypto from "node:crypto";

process.env.SKIP_AUTOLISTEN = "1"; // see api/index.js - avoids a second, unclosable app.listen(port)

const { default: app } = await import("../api/index.js");
const { default: pool } = await import("../config/db.js");
const { testSentEmails, resetTestSentEmails } = await import("../mailer.js");

const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}`;

const secret = process.env.JWT_ACCESS_TOKEN_SECRET || process.env.JWT_SECRET;
const chairEmail = "manual-invitee-test-chair@example.com";
const otherChairEmail = "manual-invitee-test-other-chair@example.com";
const chairToken = jwt.sign({ typ: "chair", email: chairEmail, name: "Chair", user_id: 1, role: "chair" }, secret, { expiresIn: "5m" });
const otherChairToken = jwt.sign({ typ: "chair", email: otherChairEmail, name: "Other Chair", user_id: 2, role: "chair" }, secret, { expiresIn: "5m" });

let conferenceId;

before(async () => {
  const conf = await pool.query(
    "insert into conferences (title, created_by) values ($1,$2) returning conference_id",
    ["MANUAL_INVITEE_TEST_" + crypto.randomBytes(3).toString("hex"), chairEmail]
  );
  conferenceId = conf.rows[0].conference_id;
});

beforeEach(() => {
  resetTestSentEmails();
});

after(async () => {
  if (conferenceId) {
    await pool.query("delete from invited_talk_submissions where conference_id = $1", [conferenceId]);
    await pool.query("delete from invitees where conference_id = $1", [conferenceId]);
    await pool.query("delete from conferences where conference_id = $1", [conferenceId]);
  }
  server.close();
  await pool.end();
  setImmediate(() => process.exit(0));
});

function buildForm({ name = "Manual Speaker", email = "manual-speaker@example.com", title = "A Talk", abstract = "An abstract.", about_me, profilePhoto } = {}) {
  const form = new FormData();
  form.append("conference_id", String(conferenceId));
  if (name !== null) form.append("name", name);
  if (email !== null) form.append("email", email);
  if (title !== null) form.append("title", title);
  if (abstract !== null) form.append("abstract", abstract);
  if (about_me !== undefined) form.append("about_me", about_me);
  if (profilePhoto) form.append("profile_photo", new Blob([profilePhoto.bytes]), profilePhoto.filename);
  return form;
}

const post = (form, token) =>
  fetch(base + "/add-invitee-manual", {
    method: "POST",
    redirect: "manual",
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: form,
  });

test("a non-owning chair cannot manually add an invitee to another conference", async () => {
  const res = await post(
    buildForm({ profilePhoto: { bytes: Buffer.from("irrelevant"), filename: "photo.png" } }),
    otherChairToken
  );
  assert.equal(res.status, 302);
  assert.match(decodeURIComponent(res.headers.get("location") || ""), /not authorized/);

  const invitee = await pool.query("select 1 from invitees where conference_id = $1 and email = 'manual-speaker@example.com'", [conferenceId]);
  assert.equal(invitee.rows.length, 0, "no invitee row should have been written");
  assert.equal(testSentEmails.length, 0);
});

test("missing name/email/title/abstract is rejected even with a photo attached", async () => {
  const res = await post(
    buildForm({ name: null, profilePhoto: { bytes: Buffer.from("irrelevant"), filename: "photo.png" } }),
    chairToken
  );
  assert.equal(res.status, 302);
  assert.match(decodeURIComponent(res.headers.get("location") || ""), /Name, email, title and abstract are required/);
  assert.equal(testSentEmails.length, 0);
});

test("no photo at all is rejected", async () => {
  const res = await post(buildForm(), chairToken);
  assert.equal(res.status, 302);
  assert.match(decodeURIComponent(res.headers.get("location") || ""), /A photograph is required/);
  assert.equal(testSentEmails.length, 0);
});

test("a photo with a disallowed extension is rejected by multer's fileFilter", async () => {
  const res = await post(
    buildForm({ profilePhoto: { bytes: Buffer.from("not an image"), filename: "photo.txt" } }),
    chairToken
  );
  assert.equal(res.status, 302);
  assert.match(decodeURIComponent(res.headers.get("location") || ""), /Only JPG, JPEG, PNG, and WEBP images are allowed/);
  assert.equal(testSentEmails.length, 0);
});

test("a photo with the right extension but wrong content is rejected at the image-content check, and still sends no email", async () => {
  const res = await post(
    buildForm({ profilePhoto: { bytes: Buffer.from("deliberately wrong content for a .png"), filename: "photo.png" } }),
    chairToken
  );
  assert.equal(res.status, 302);
  assert.match(decodeURIComponent(res.headers.get("location") || ""), /Only JPG, JPEG, PNG, and WEBP images are allowed for the photograph/);
  assert.equal(testSentEmails.length, 0, "a manually added invited speaker must never be emailed");
});

test("GET /chair/dashboard/invited-talks/:id badges a manually added submission and shows its About Me", async () => {
  await pool.query("insert into invitees (conference_id, name, email) values ($1,$2,$3)", [conferenceId, "Badge Speaker", "badge-speaker@example.com"]);
  await pool.query(
    `insert into invited_talk_submissions (conference_id, invitee_email, title, abstract, about_me, profile_photo, manually_added, paper_id)
     values ($1,$2,'Badged Talk','Badged abstract.','Badged about me.','https://example.com/photo.png', true, gen_random_uuid())`,
    [conferenceId, "badge-speaker@example.com"]
  );

  const res = await fetch(base + `/chair/dashboard/invited-talks/${conferenceId}`, { headers: { Authorization: `Bearer ${chairToken}` } });
  const html = await res.text();
  assert.equal(res.status, 200);
  assert.match(html, /Manually Added/);
  assert.match(html, /Badged about me\./);
  assert.equal(testSentEmails.length, 0);
});

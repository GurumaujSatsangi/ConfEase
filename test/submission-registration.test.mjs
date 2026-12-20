// Integration tests for the conference registration feature:
// GET/POST /submission/register/:id, and the resulting state on the
// conference page's My Submissions table (disabled "Registered" button +
// accordion once a submission is registered). Uses the real routes and the
// real local Postgres database.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import crypto from "node:crypto";
import { Writable } from "node:stream";

process.env.SKIP_AUTOLISTEN = "1"; // see api/index.js - avoids a second, unclosable app.listen(port)

// Author photos are faked: nothing leaves this machine.
const { v2: cloudinary } = await import("cloudinary");
cloudinary.uploader.upload_stream = (options, callback) => new Writable({
  write(chunk, _encoding, done) { done(); },
  final(done) {
    done();
    const publicId = `${options.folder}/${options.public_id}`;
    callback(null, { public_id: publicId, resource_type: "image", secure_url: `https://res.cloudinary.com/test/${publicId}` });
  },
});

const { default: app } = await import("../api/index.js");
const { default: pool } = await import("../config/db.js");

const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}`;

const secret = process.env.JWT_ACCESS_TOKEN_SECRET || process.env.JWT_SECRET;
const authorEmail = "registration-test-author@example.com";
const token = jwt.sign({ typ: "access", email: authorEmail, name: "Author", user_id: 1, role: "user", roles: {} }, secret, { expiresIn: "5m" });
const headers = { Authorization: `Bearer ${token}` };

const get = (path) => fetch(base + path, { headers, redirect: "manual" });

// The smallest MP4 the length check accepts: ftyp + moov/mvhd.
function mp4(seconds) {
  const box = (type, body) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(8 + body.length, 0);
    head.write(type, 4, "latin1");
    return Buffer.concat([head, body]);
  };
  const mvhd = Buffer.alloc(100);
  mvhd.writeUInt32BE(1000, 12); // timescale
  mvhd.writeUInt32BE(seconds * 1000, 16);
  return Buffer.concat([box("ftyp", Buffer.from("isom0000")), box("moov", box("mvhd", mvhd))]);
}
const pptx = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]);

// Sends the multipart form. `video` is its length in seconds, or null for none.
const post = (path, fields, { video = 90, ppt = false } = {}) => {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  if (video !== null) form.append("video", new Blob([mp4(video)]), "talk.mp4");
  if (ppt) form.append("ppt", new Blob([pptx]), "slides.pptx");
  if (!("presenting_author" in fields)) form.append("presenting_author", authorEmail);
  form.append("bio_0", "Primary author biography");
  form.append("photo_0", new Blob([Buffer.from([0x89, 0x50, 0x4e, 0x47])]), "me.png");
  return fetch(base + path, { method: "POST", redirect: "manual", headers, body: form });
};
const loc = (res) => decodeURIComponent(res.headers.get("location") || "");

const createdConferences = [];
async function createConferenceWithSubmission(status) {
  const conf = await pool.query(
    "insert into conferences (title, created_by) values ($1,$2) returning conference_id",
    ["REGISTRATION_TEST_" + crypto.randomBytes(3).toString("hex"), "chair@example.com"]
  );
  const conferenceId = conf.rows[0].conference_id;
  createdConferences.push(conferenceId);
  const sub = await pool.query(
    "insert into submissions (conference_id, primary_author, title, paper_code, submission_status, paper_number) values ($1,$2,'Registration Test Paper',$3,$4,3) returning submission_id",
    [conferenceId, authorEmail, "REG" + crypto.randomBytes(3).toString("hex"), status]
  );
  return { conferenceId, submissionId: sub.rows[0].submission_id };
}

after(async () => {
  for (const id of createdConferences) {
    await pool.query("delete from registration where conference_id = $1", [id]);
    await pool.query("delete from submissions where conference_id = $1", [id]);
    await pool.query("delete from conferences where conference_id = $1", [id]);
  }
  server.close();
  await pool.end();
  setImmediate(() => process.exit(0));
});

test("GET /submission/register/:id rejects a submission that isn't at a final-camera-ready status", async () => {
  const { submissionId } = await createConferenceWithSubmission("DESK ACCEPT");
  const res = await get(`/submission/register/${submissionId}`);
  assert.equal(res.status, 302);
  assert.match(loc(res), /Registration is not open for this submission yet/);
});

test("full registration flow: form renders, submits, saves, and then disables itself", async () => {
  const { conferenceId, submissionId } = await createConferenceWithSubmission("Submitted Final Camera Ready Paper for Oral Presentation");

  const formRes = await get(`/submission/register/${submissionId}`);
  assert.equal(formRes.status, 200);
  const formHtml = await formRes.text();
  assert.ok(formHtml.includes("Conference Registration"), "page title");
  assert.ok(formHtml.includes("0003"), "paper id shown, zero-padded");
  assert.ok(formHtml.includes('name="mode_of_presentation"'));
  assert.ok(formHtml.includes(`name="presenting_author" id="presentingAuthor0" value="${authorEmail}"`), "the primary author is a presenting-author choice");
  assert.ok(formHtml.includes('name="attending_offline"'));
  assert.ok(formHtml.includes('name="video"'));
  assert.ok(formHtml.includes('name="ppt"'));
  assert.ok(formHtml.includes("Mandatory for Oral Presentation"));
  assert.ok(formHtml.includes("cannot be edited"), "the no-editing notice");

  const submitRes = await post(`/submission/register/${submissionId}`, {
    mode_of_presentation: "Offline",
    attending_offline: "2",
  }, { ppt: true });
  assert.equal(submitRes.status, 302);
  assert.equal(loc(submitRes), `/conference/${conferenceId}?message=Registration submitted successfully!`);

  const row = (await pool.query("select * from registration where submission_id = $1", [submissionId])).rows[0];
  assert.equal(row.mode_of_presentation, "Offline");
  assert.equal(row.attending_offline, 2);
  assert.equal(row.presenting_author, authorEmail);
  assert.match(row.link_to_video, /test-video-/);
  assert.match(row.ppt_link, /test-ppt-/);

  // The route is now disabled for this submission - both GET and POST.
  const getAfter = await get(`/submission/register/${submissionId}`);
  assert.match(loc(getAfter), /already been registered/);

  const postAfter = await post(`/submission/register/${submissionId}`, {
    mode_of_presentation: "Online",
    attending_offline: "0",
  }, { ppt: true });
  assert.match(loc(postAfter), /already been registered/);

  const rowCount = (await pool.query("select count(*) from registration where submission_id = $1", [submissionId])).rows[0].count;
  assert.equal(Number(rowCount), 1, "the duplicate attempt must not create a second row");

  // The conference page reflects the registered state: disabled button + accordion.
  const confHtml = await (await get(`/conference/${conferenceId}`)).text();
  assert.ok(confHtml.includes(">Registered<"), "button should read Registered, not Register");
  assert.ok(confHtml.includes("Mode of Presentation:</strong> Offline"));
  assert.ok(confHtml.includes("Number of Authors attending Offline:</strong> 2"));
  assert.ok(confHtml.includes(`Presenting Author:</strong> ${authorEmail}`));
  assert.ok(confHtml.includes(row.link_to_video));
  assert.ok(confHtml.includes(row.ppt_link), "the PPT link should also be shown");
});

test("the requirements pop-up opens with the form, but not over an error message", async () => {
  const { submissionId } = await createConferenceWithSubmission("Submitted Final Camera Ready Paper for Poster Presentation");
  const image = "/registration-requirements.webp";
  assert.ok((await (await get(`/submission/register/${submissionId}`)).text()).includes(image));
  assert.ok(!(await (await get(`/submission/register/${submissionId}?message=Please+fix`)).text()).includes(image));
  const res = await get(image);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/webp");
});

test("imported answers prefill the form without registering the paper", async () => {
  const { submissionId } = await createConferenceWithSubmission("Submitted Final Camera Ready Paper for Poster Presentation");
  const formHtml = async () => (await (await get(`/submission/register/${submissionId}`)).text());

  const empty = await formHtml();
  assert.ok(!/value="(Online|Offline)" checked/.test(empty));
  assert.ok(!empty.includes("filled in from the form"));

  await pool.query("insert into registration_prefill (submission_id, mode_of_presentation, attending_offline) values ($1,'Online',0)", [submissionId]);
  const filled = await formHtml();
  assert.match(filled, /value="Online" checked disabled/);
  assert.doesNotMatch(filled, /value="Offline" checked/);
  assert.match(filled, /value="Offline"\s+disabled/);
  assert.match(filled, /id="attendingOffline" value="0" disabled/);
  assert.ok(filled.includes("filled in from the form"));
  assert.doesNotMatch(empty, /(value="(Online|Offline)"|id="attendingOffline" value="")\s+disabled/, "without imported answers the fields stay editable");
});

test("imported answers are saved whether the browser leaves them out or sends something else", async () => {
  for (const fields of [{}, { mode_of_presentation: "Offline", attending_offline: "9" }]) {
    const { submissionId } = await createConferenceWithSubmission("Submitted Final Camera Ready Paper for Poster Presentation");
    await pool.query("insert into registration_prefill (submission_id, mode_of_presentation, attending_offline) values ($1,'Online',0)", [submissionId]);
    assert.match(loc(await post(`/submission/register/${submissionId}`, fields, { ppt: true })), /Registration submitted successfully/);
    const row = (await pool.query("select * from registration where submission_id = $1", [submissionId])).rows[0];
    assert.deepEqual([row.mode_of_presentation, row.attending_offline], ["Online", 0]);
  }
});

test("POST rejects registering an Oral Presentation submission with no PPT, without writing a row", async () => {
  const { submissionId } = await createConferenceWithSubmission("Submitted Final Camera Ready Paper for Oral Presentation");

  const res = await post(`/submission/register/${submissionId}`, {
    mode_of_presentation: "Online",
    attending_offline: "0",
  });
  assert.match(loc(res), /PPT.*mandatory for Oral Presentation/);

  const row = await pool.query("select 1 from registration where submission_id = $1", [submissionId]);
  assert.equal(row.rows.length, 0);
});

test("the PPT is required for offline oral papers and online posters, but not for offline posters", async () => {
  const offline = { mode_of_presentation: "Offline", attending_offline: "1" };
  const oral = await createConferenceWithSubmission("Submitted Final Camera Ready Paper for Oral Presentation");
  assert.match(loc(await post(`/submission/register/${oral.submissionId}`, offline)), /upload your PPT/);

  const { submissionId } = await createConferenceWithSubmission("Submitted Final Camera Ready Paper for Poster Presentation");
  const online = { mode_of_presentation: "Online", attending_offline: "0" };
  assert.match(loc(await post(`/submission/register/${submissionId}`, online)), /upload your PPT/);

  const res = await post(`/submission/register/${submissionId}`, offline);
  assert.doesNotMatch(loc(res), /PPT/);

  const row = await pool.query("select ppt_link from registration where submission_id = $1", [submissionId]);
  assert.equal(row.rows[0].ppt_link, null);
});

test("My Submissions shows the Link for Online Attendees for online poster/oral registrations (from poster_session/conference_tracks respectively), not for offline ones", async () => {
  const onlinePoster = await createConferenceWithSubmission("Submitted Final Camera Ready Paper for Poster Presentation");
  await pool.query(
    "insert into poster_session (conference_id, vc_link) values ($1,$2)",
    [onlinePoster.conferenceId, "https://meet.example.com/online-poster-room"]
  );
  await post(`/submission/register/${onlinePoster.submissionId}`, {
    mode_of_presentation: "Online",
    attending_offline: "0",
  }, { ppt: true });

  const onlineHtml = await (await get(`/conference/${onlinePoster.conferenceId}`)).text();
  assert.ok(onlineHtml.includes("Link for Online Attendees"));
  assert.ok(onlineHtml.includes("https://meet.example.com/online-poster-room"));

  const offlinePoster = await createConferenceWithSubmission("Submitted Final Camera Ready Paper for Poster Presentation");
  await pool.query(
    "insert into poster_session (conference_id, vc_link) values ($1,$2)",
    [offlinePoster.conferenceId, "https://meet.example.com/offline-poster-room"]
  );
  await post(`/submission/register/${offlinePoster.submissionId}`, {
    mode_of_presentation: "Offline",
    attending_offline: "1",
  });
  const offlineHtml = await (await get(`/conference/${offlinePoster.conferenceId}`)).text();
  assert.ok(!offlineHtml.includes("Link for Online Attendees"), "an offline registration must not show the vc_link");

  // An oral submission's "Link for Online Attendees" comes from its own
  // subject area's vc_link (conference_tracks), not poster_session's - the
  // poster_session.vc_link inserted above for this conference must not
  // leak into an oral submission's display.
  const onlineOral = await createConferenceWithSubmission("Submitted Final Camera Ready Paper for Oral Presentation");
  await pool.query(
    "insert into poster_session (conference_id, vc_link) values ($1,$2)",
    [onlineOral.conferenceId, "https://meet.example.com/should-not-appear"]
  );
  const oralTrack = await pool.query(
    "insert into conference_tracks (conference_id, track_name, vc_link) values ($1,'Oral VC Link Track','https://meet.example.com/online-oral-room') returning track_id",
    [onlineOral.conferenceId]
  );
  await pool.query("update submissions set track_id = $1 where submission_id = $2", [oralTrack.rows[0].track_id, onlineOral.submissionId]);
  await post(`/submission/register/${onlineOral.submissionId}`, {
    mode_of_presentation: "Online",
    attending_offline: "0",
  }, { ppt: true });
  const oralHtml = await (await get(`/conference/${onlineOral.conferenceId}`)).text();
  assert.ok(oralHtml.includes("Link for Online Attendees"), "an online oral registration must show its subject area's vc_link");
  assert.ok(oralHtml.includes("https://meet.example.com/online-oral-room"));
  assert.ok(!oralHtml.includes("https://meet.example.com/should-not-appear"), "the poster session's vc_link must not leak into the oral submission's link");

  const offlineOral = await createConferenceWithSubmission("Submitted Final Camera Ready Paper for Oral Presentation");
  const offlineOralTrack = await pool.query(
    "insert into conference_tracks (conference_id, track_name, vc_link) values ($1,'Offline Oral Track','https://meet.example.com/not-shown-offline') returning track_id",
    [offlineOral.conferenceId]
  );
  await pool.query("update submissions set track_id = $1 where submission_id = $2", [offlineOralTrack.rows[0].track_id, offlineOral.submissionId]);
  await post(`/submission/register/${offlineOral.submissionId}`, {
    mode_of_presentation: "Offline",
    attending_offline: "2",
  }, { ppt: true });
  const offlineOralHtml = await (await get(`/conference/${offlineOral.conferenceId}`)).text();
  assert.ok(!offlineOralHtml.includes("Link for Online Attendees"), "an offline oral registration must not show the vc_link even though the track has one");
});

test("POST rejects an invalid mode of presentation, and a missing video, without writing a row", async () => {
  const { submissionId } = await createConferenceWithSubmission("Submitted Final Camera Ready Paper for Poster Presentation");

  const badMode = await post(`/submission/register/${submissionId}`, {
    mode_of_presentation: "Hybrid",
    attending_offline: "1",
  });
  assert.match(loc(badMode), /valid mode of presentation/);

  const fields = { mode_of_presentation: "Online", attending_offline: "1" };
  const missingVideo = await post(`/submission/register/${submissionId}`, fields, { video: null });
  assert.match(loc(missingVideo), /upload your presentation video/);

  const rowCount = (await pool.query("select count(*) from registration where submission_id = $1", [submissionId])).rows[0].count;
  assert.equal(Number(rowCount), 0);
});

// registration_deadline (conferences table) - a chair-configured, optional
// cutoff. Null (the default for any conference that predates this column,
// or where a chair just hasn't set one) must never block registration.
async function setRegistrationDeadline(conferenceId, deadline) {
  await pool.query("update conferences set registration_deadline = $1 where conference_id = $2", [deadline, conferenceId]);
}

test("GET and POST /submission/register/:id are blocked once the conference's registration deadline has passed", async () => {
  const { conferenceId, submissionId } = await createConferenceWithSubmission("Submitted Final Camera Ready Paper for Oral Presentation");
  await setRegistrationDeadline(conferenceId, "2000-01-01");

  const getRes = await get(`/submission/register/${submissionId}`);
  assert.equal(getRes.status, 302);
  assert.match(loc(getRes), /registration deadline for this conference has passed/);

  const postRes = await post(`/submission/register/${submissionId}`, {
    mode_of_presentation: "Online",
    attending_offline: "0",
  });
  assert.match(loc(postRes), /registration deadline for this conference has passed/);

  const row = await pool.query("select 1 from registration where submission_id = $1", [submissionId]);
  assert.equal(row.rows.length, 0, "a past-deadline attempt must not create a registration row");
});

test("registration still works when the deadline is in the future", async () => {
  const { conferenceId, submissionId } = await createConferenceWithSubmission("Submitted Final Camera Ready Paper for Oral Presentation");
  await setRegistrationDeadline(conferenceId, "2099-01-01");

  const res = await get(`/submission/register/${submissionId}`);
  assert.equal(res.status, 200);
});

test("registration still works when no deadline has been configured at all (null, the pre-existing default)", async () => {
  const { submissionId } = await createConferenceWithSubmission("Submitted Final Camera Ready Paper for Oral Presentation");
  // createConferenceWithSubmission never sets registration_deadline - confirms it stays null and isn't treated as "already passed".
  const res = await get(`/submission/register/${submissionId}`);
  assert.equal(res.status, 200);
});

// The public online-poster page, its video, and the chair's poster PDF.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import crypto from "node:crypto";
import { PDFParse } from "pdf-parse";

process.env.SKIP_AUTOLISTEN = "1";
process.env.APP_URL = "https://poster-test.example.com";

const { default: app } = await import("../api/index.js");
const { default: pool } = await import("../config/db.js");
const { driveFileIdFromLink } = await import("../drive.js");

const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}`;
const secret = process.env.JWT_ACCESS_TOKEN_SECRET || process.env.JWT_SECRET;
const chairEmail = "online-poster-chair@example.com";
const authorEmail = "online-poster-author@example.com";
const coAuthorEmail = "online-poster-coauthor@example.com";
const tokenFor = (email) => jwt.sign({ typ: "chair", email, name: "Chair", user_id: 1, role: "chair" }, secret, { expiresIn: "5m" });
const get = (path, { token, range } = {}) => fetch(base + path, {
  redirect: "manual",
  headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(range ? { Range: range } : {}) },
});

let conferenceId, groupId, trackId, registeredId, otherLinkId, unregisteredId;

before(async () => {
  conferenceId = (await pool.query("insert into conferences (title, created_by) values ($1,$2) returning conference_id", ["ONLINE_POSTER_TEST_" + crypto.randomBytes(3).toString("hex"), chairEmail])).rows[0].conference_id;
  groupId = (await pool.query("insert into conference_groups (conference_id, group_name) values ($1,'Computing') returning group_id", [conferenceId])).rows[0].group_id;
  trackId = (await pool.query("insert into conference_tracks (conference_id, track_name, group_id) values ($1,'Vision',$2) returning track_id", [conferenceId, groupId])).rows[0].track_id;
  const paper = async (number, title) => (await pool.query(
    `insert into submissions (conference_id, primary_author, co_authors, title, paper_code, paper_number, submission_status, track_id)
     values ($1,$2,$3,$4,$5,$6,'Submitted Final Camera Ready Paper for Poster Presentation',$7) returning submission_id`,
    [conferenceId, authorEmail, [coAuthorEmail], title, "OP" + crypto.randomBytes(4).toString("hex"), number, trackId]
  )).rows[0].submission_id;
  registeredId = await paper(7, "Seeing <b>Things</b> with α-Networks");
  otherLinkId = await paper(8, "Video Hosted Elsewhere");
  unregisteredId = await paper(9, "Secret Unregistered Title");
  for (const [id, link] of [[registeredId, "https://drive.google.com/file/d/drive-file_1/view?usp=drivesdk"], [otherLinkId, "https://video.example.com/talk"]]) {
    await pool.query("insert into registration (conference_id, submission_id, mode_of_presentation, link_to_video, attending_offline, presenting_author) values ($1,$2,'Online',$3,0,$4)", [conferenceId, id, link, coAuthorEmail]);
  }
  for (const [email, name] of [[authorEmail, "Asha Poster"], [coAuthorEmail, "Ravi Poster"]]) {
    await pool.query("insert into registration_co_authors (submission_id, email, name, bio, photo_url) values ($1,$2,$3,$4,$5)", [registeredId, email, name, `Bio of ${name}`, `https://res.cloudinary.com/demo/${name[0]}.jpg`]);
  }
});

after(async () => {
  await pool.query("delete from submissions where conference_id = $1", [conferenceId]);
  await pool.query("delete from conference_tracks where conference_id = $1", [conferenceId]);
  await pool.query("delete from conference_groups where conference_id = $1", [conferenceId]);
  await pool.query("delete from conferences where conference_id = $1", [conferenceId]);
  server.close();
  await pool.end();
  setImmediate(() => process.exit(0));
});

test("anyone can open the page of a registered paper, with authors, photos, bios and the player, but no email addresses", async () => {
  const res = await get(`/online-poster/${registeredId}`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes("Seeing &lt;b&gt;Things&lt;/b&gt; with α-Networks"), "the title must be shown, escaped");
  for (const text of ["Asha Poster", "Ravi Poster", "Bio of Asha Poster", "Bio of Ravi Poster", "https://res.cloudinary.com/demo/A.jpg", "Computing: Vision", "Co-Author · Presenting Author"]) {
    assert.ok(html.includes(text), `missing: ${text}`);
  }
  assert.ok(html.includes(`<source src="/online-poster/${registeredId}/video"`));
  assert.ok(html.includes("videojs('posterVideo'"));
  assert.ok(!html.includes(authorEmail) && !html.includes(coAuthorEmail), "email addresses must not be public");
});

test("a paper that is not registered, or a made-up id, is a 404 that reveals nothing", async () => {
  for (const id of [unregisteredId, crypto.randomUUID(), "not-an-id"]) {
    for (const path of [`/online-poster/${id}`, `/online-poster/${id}/video`]) {
      const res = await get(path);
      assert.equal(res.status, 404, path);
      assert.ok(!(await res.text()).includes("Secret Unregistered Title"));
    }
  }
});

test("the video is streamed from Drive, whole or by range so that seeking works", async () => {
  const whole = await get(`/online-poster/${registeredId}/video`);
  assert.equal(whole.status, 200);
  assert.equal(whole.headers.get("content-type"), "video/mp4");
  assert.equal(whole.headers.get("accept-ranges"), "bytes");
  assert.equal(await whole.text(), "video:drive-file_1");

  const part = await get(`/online-poster/${registeredId}/video`, { range: "bytes=0-4" });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get("content-range"), "bytes 0-4/18");
  assert.equal(await part.text(), "video");
});

test("a video that is not on Drive is linked to, not streamed through the server", async () => {
  const html = await (await get(`/online-poster/${otherLinkId}`)).text();
  assert.ok(html.includes('href="https://video.example.com/talk"'));
  assert.ok(!html.includes("<video"));
  assert.equal((await get(`/online-poster/${otherLinkId}/video`)).status, 404);
});

test("driveFileIdFromLink reads Drive links only", () => {
  assert.equal(driveFileIdFromLink("https://drive.google.com/file/d/Abc_1-2/view?usp=sharing"), "Abc_1-2");
  assert.equal(driveFileIdFromLink("https://drive.google.com/open?id=Abc"), "Abc");
  for (const link of ["https://evil.example.com/file/d/Abc/view", "https://drive.google.com/drive/my-drive", "nonsense", "", null]) {
    assert.equal(driveFileIdFromLink(link), null);
  }
});

test("the chair downloads a one-page 2 ft x 3 ft poster with the paper's details", async () => {
  const res = await get(`/chair/dashboard/poster/${registeredId}`, { token: tokenFor(chairEmail) });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/pdf");
  assert.match(res.headers.get("content-disposition"), /poster-0007\.pdf/);
  const bytes = Buffer.from(await res.arrayBuffer());
  assert.match(bytes.toString("latin1"), /\/MediaBox \[0 0 1728 2592\]/, "24 x 36 inches at 72 points per inch");
  const parsed = await new PDFParse({ data: bytes }).getText();
  assert.equal(parsed.total, 1);
  const text = parsed.text.replace(/\s+/g, " ");
  for (const part of ["ONLINE_POSTER_TEST_", "Paper ID: 0007", "Asha Poster", "Ravi Poster", "Track: Computing: Vision", `https://poster-test.example.com/online-poster/${registeredId}`]) {
    assert.ok(text.includes(part), `missing on the poster: ${part}`);
  }
});

test("another chair cannot download the poster, and an unregistered paper has none", async () => {
  const other = await get(`/chair/dashboard/poster/${registeredId}`, { token: tokenFor("online-poster-other@example.com") });
  assert.match(decodeURIComponent(other.headers.get("location")), /not authorized/);
  const unregistered = await get(`/chair/dashboard/poster/${unregisteredId}`, { token: tokenFor(chairEmail) });
  assert.match(decodeURIComponent(unregistered.headers.get("location")), /not registered/);
  const page = await (await get(`/chair/dashboard/registrations/${conferenceId}`, { token: tokenFor(chairEmail) })).text();
  assert.ok(page.includes(`/chair/dashboard/poster/${registeredId}`));
  assert.ok(!page.includes(`/chair/dashboard/poster/${unregisteredId}`));
});

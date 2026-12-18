// Camera-ready status gate, bulk DrillBit report upload, and co-author
// bio/photo registration. Cloudinary and Google Drive are faked: nothing
// leaves this machine.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import crypto from "node:crypto";
import { Writable } from "node:stream";
import ExcelJS from "exceljs";
import { ZipArchive } from "archiver";

process.env.SKIP_AUTOLISTEN = "1";

const { v2: cloudinary } = await import("cloudinary");
const uploads = [];
const destroyed = [];
let failUploadsInFolder = null;
cloudinary.uploader.upload_stream = (options, callback) => {
  const chunks = [];
  return new Writable({
    write(chunk, _encoding, done) { chunks.push(chunk); done(); },
    final(done) {
      done();
      if (options.folder === failUploadsInFolder) return callback(new Error("simulated upload failure"));
      const publicId = `${options.folder}/${options.public_id}`;
      uploads.push({ ...options, publicId, bytes: Buffer.concat(chunks).length });
      callback(null, { public_id: publicId, resource_type: "image", format: "pdf", secure_url: `https://res.cloudinary.com/test/${publicId}` });
    },
  });
};
cloudinary.uploader.destroy = async (publicId) => { destroyed.push(publicId); return { result: "ok" }; };

const { default: app } = await import("../api/index.js");
const { default: pool } = await import("../config/db.js");
const { testDriveUploads, testDriveDeletes } = await import("../drive.js");

const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}`;
const secret = process.env.JWT_ACCESS_TOKEN_SECRET || process.env.JWT_SECRET;

const chairEmail = "newfeat-chair@example.com";
const authorEmail = "newfeat-author@example.com";
const coAuthors = ["newfeat-co-one@example.com", "newfeat-co-two@example.com"];
const chairToken = jwt.sign({ typ: "chair", email: chairEmail, name: "Chair", user_id: 1, role: "chair" }, secret, { expiresIn: "5m" });
const otherChairToken = jwt.sign({ typ: "chair", email: "newfeat-other@example.com", name: "Other", user_id: 3, role: "chair" }, secret, { expiresIn: "5m" });
const authorToken = jwt.sign({ typ: "access", email: authorEmail, name: "Author", user_id: 2, role: "user", roles: {} }, secret, { expiresIn: "5m" });

const request = (path, token, options = {}) =>
  fetch(base + path, { redirect: "manual", ...options, headers: { Authorization: `Bearer ${token}`, ...options.headers } });
const loc = (res) => decodeURIComponent(res.headers.get("location") || "");

const pdf = Buffer.from("%PDF-1.4\n%%EOF\n");
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
const pptx = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]);
function mp4(seconds) {
  const box = (type, body) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(8 + body.length, 0);
    head.write(type, 4, "latin1");
    return Buffer.concat([head, body]);
  };
  const mvhd = Buffer.alloc(100);
  mvhd.writeUInt32BE(1000, 12);
  mvhd.writeUInt32BE(seconds * 1000, 16);
  return Buffer.concat([box("ftyp", Buffer.from("isom0000")), box("moov", box("mvhd", mvhd))]);
}

let conferenceId, groupId, trackId, otherTrackId;

async function makeSubmission(paperNumber, status, { track = trackId, co = null, report = null } = {}) {
  const result = await pool.query(
    `insert into submissions (conference_id, primary_author, co_authors, title, paper_code, paper_number, submission_status, track_id, plagiarism_report_public_id, plagiarism_report_resource_type)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning submission_id`,
    [conferenceId, authorEmail, co, `New Feature Paper ${paperNumber}`, "NF" + crypto.randomBytes(4).toString("hex"), paperNumber, status, track, report, report ? "image" : null]
  );
  return result.rows[0].submission_id;
}
const submissionRow = async (id) => (await pool.query("select * from submissions where submission_id = $1", [id])).rows[0];

before(async () => {
  const conf = await pool.query(
    "insert into conferences (title, created_by, camera_ready_paper_submission) values ($1,$2,'2099-01-01') returning conference_id",
    ["NEWFEAT_" + crypto.randomBytes(3).toString("hex"), chairEmail]
  );
  conferenceId = conf.rows[0].conference_id;
  const addGroup = async (name) => (await pool.query("insert into conference_groups (conference_id, group_name) values ($1,$2) returning group_id", [conferenceId, name])).rows[0].group_id;
  const addTrack = async (name, group) => (await pool.query("insert into conference_tracks (conference_id, track_name, group_id) values ($1,$2,$3) returning track_id", [conferenceId, name, group])).rows[0].track_id;
  groupId = await addGroup("Track One");
  trackId = await addTrack("Area One", groupId);
  otherTrackId = await addTrack("Area Two", await addGroup("Track Two"));
  await pool.query("insert into users (name, email, password) values ('Co One',$1,'x') on conflict (email) do nothing", [coAuthors[0]]);
});

after(async () => {
  for (const table of ["final_camera_ready_submissions", "registration", "submissions", "conference_tracks", "conference_groups", "conferences"]) {
    await pool.query(`delete from ${table} where conference_id = $1`, [conferenceId]);
  }
  await pool.query("delete from users where email = $1", [coAuthors[0]]);
  server.close();
  await pool.end();
  setImmediate(() => process.exit(0));
});

// ---- Camera-ready status gate ----

function sendCameraReady(submissionId) {
  const form = new FormData();
  for (const [key, value] of Object.entries({ confid: conferenceId, id: submissionId, title: "Final", abstract: "Abstract", areas: trackId })) form.append(key, value);
  form.append("file", new Blob([pdf], { type: "application/pdf" }), "final.pdf");
  return request("/final-camera-ready-submission", authorToken, { method: "POST", body: form });
}

test("camera-ready: every status other than the two accepted ones is blocked, on the page and on upload", async () => {
  let number = 200;
  for (const status of ["DESK ACCEPT", "DESK REJECT", "Revision Required", "Submitted for Review", "Rejected", "Submitted Revised Paper"]) {
    const id = await makeSubmission(number++, status);
    const before = uploads.length;

    const page = await request(`/submission/final-camera-ready/primary-author/${id}`, authorToken);
    assert.equal(page.status, 302, `${status}: the page must redirect`);

    const res = await sendCameraReady(id);
    assert.match(loc(res), /cannot be submitted at the current submission status/, status);
    assert.equal(uploads.length, before, `${status}: nothing may be uploaded`);
    assert.equal((await submissionRow(id)).submission_status, status, `${status}: must not change`);
  }
});

test("camera-ready: accepted oral and poster papers can still submit", async () => {
  let number = 220;
  for (const type of ["Oral", "Poster"]) {
    const id = await makeSubmission(number++, `Accepted for ${type} Presentation`);
    const page = await request(`/submission/final-camera-ready/primary-author/${id}`, authorToken);
    assert.equal(page.status, 200, `${type}: the page must open`);

    const res = await sendCameraReady(id);
    assert.equal((await submissionRow(id)).submission_status, `Submitted Final Camera Ready Paper for ${type} Presentation`, loc(res));
  }
});

// ---- Bulk DrillBit reports ----

async function zipOf(files) {
  const zip = new ZipArchive();
  const chunks = [];
  const done = new Promise((resolve, reject) => { zip.on("end", resolve); zip.on("error", reject); });
  zip.on("data", (c) => chunks.push(c));
  for (const [name, data] of files) zip.append(data, { name });
  await zip.finalize();
  await done;
  return Buffer.concat(chunks);
}

async function sendZip(files, { token = chairToken, group = groupId } = {}) {
  const form = new FormData();
  form.append("group_id", String(group));
  form.append("reports", new Blob([await zipOf(files)]), "reports.zip");
  return request(`/chair/dashboard/bulk-reports/${conferenceId}`, token, { method: "POST", body: form });
}

const confirmImport = (importId, token = chairToken) =>
  request(`/chair/dashboard/bulk-reports/${conferenceId}/confirm`, token, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ import_id: importId }),
  });

test("bulk reports: preview changes nothing, confirm stores only the matched files", async () => {
  const fresh = await makeSubmission(120, "Submitted for Review");
  const replaced = await makeSubmission(121, "Submitted for Review", { report: "plagiarism-reports/old-121" });
  const duplicated = await makeSubmission(122, "Submitted for Review");
  const tooBig = await makeSubmission(123, "Submitted for Review");
  const otherTrack = await makeSubmission(124, "Submitted for Review", { track: otherTrackId });
  const before = uploads.length;

  const preview = await sendZip([
    ["DB_AI_Report_0120 - Study of Antimicrobial properties of Amaranthus viridis.pdf", pdf],
    ["folder/DB_AI_Report_0121 - Second paper.pdf", pdf],
    ["DB_AI_Report_0122 - a.pdf", pdf],
    ["DB_AI_Report_0122 - b.pdf", pdf],
    ["DB_AI_Report_0123 - huge.pdf", Buffer.concat([pdf, Buffer.alloc(10 * 1024 * 1024)])],
    ["DB_AI_Report_0124 - other track.pdf", pdf],
    ["DB_AI_Report_0999 - unknown.pdf", pdf],
    ["notes.txt", Buffer.from("hello")],
  ]);
  assert.equal(preview.status, 200, loc(preview));
  const html = await preview.text();
  assert.ok(html.includes("2 ready to upload"), "only 0120 and 0121 are ready");
  assert.ok(html.includes("6 with problems"));
  assert.ok(html.includes("Will replace the existing report"));
  assert.ok(html.includes("More than one file for this paper"));
  assert.ok(html.includes("Larger than 10 MB."));
  assert.ok(html.includes("No paper with this ID in the selected Track."));
  assert.ok(html.includes("Not a PDF file."));
  assert.equal(uploads.length, before, "preview must not upload");
  assert.equal((await submissionRow(fresh)).plagiarism_report_public_id, null);

  const importId = html.match(/name="import_id" value="([^"]+)"/)[1];
  const stranger = await confirmImport(importId, otherChairToken);
  assert.match(loc(stranger), /not authorized/);

  const done = await confirmImport(importId);
  assert.match(loc(done), /2 report\(s\) uploaded\./);
  assert.equal(uploads.length, before + 2);
  assert.ok(uploads.slice(before).every((u) => u.type === "private" && u.folder === "plagiarism-reports"));
  assert.match((await submissionRow(fresh)).plagiarism_report_public_id, /0120-DrillBit/);
  assert.match((await submissionRow(replaced)).plagiarism_report_public_id, /0121-DrillBit/);
  assert.ok(destroyed.includes("plagiarism-reports/old-121"), "the replaced report is deleted");
  for (const id of [duplicated, tooBig, otherTrack]) assert.equal((await submissionRow(id)).plagiarism_report_public_id, null);

  const again = await confirmImport(importId);
  assert.match(loc(again), /preview has expired/);
  assert.equal(uploads.length, before + 2, "a second click must not upload again");
});

test("bulk reports: a file that only claims to be a PDF is not stored", async () => {
  const id = await makeSubmission(130, "Submitted for Review");
  const html = await (await sendZip([["DB_AI_Report_0130.pdf", Buffer.from("not really")]])).text();
  const done = await confirmImport(html.match(/name="import_id" value="([^"]+)"/)[1]);
  assert.match(loc(done), /0 report\(s\) uploaded.*0130 \(not a valid PDF\)/);
  assert.equal((await submissionRow(id)).plagiarism_report_public_id, null);
});

test("bulk reports: another chair cannot upload, and a broken ZIP is reported", async () => {
  const stranger = await sendZip([["DB_AI_Report_0120.pdf", pdf]], { token: otherChairToken });
  assert.match(loc(stranger), /not authorized/);

  const form = new FormData();
  form.append("group_id", String(groupId));
  form.append("reports", new Blob([Buffer.from("garbage")]), "reports.zip");
  const broken = await request(`/chair/dashboard/bulk-reports/${conferenceId}`, chairToken, { method: "POST", body: form });
  assert.match(loc(broken), /could not be read/);
});

// ---- Co-author bios and photos ----

// Sends a complete registration; `change` edits the form to break one thing.
function register(submissionId, change = () => {}) {
  const form = new FormData();
  form.set("mode_of_presentation", "Online");
  form.set("attending_offline", "0");
  form.set("presenting_author", coAuthors[0]);
  form.set("video", new Blob([mp4(90)]), "talk.mp4");
  form.set("ppt", new Blob([pptx]), "slides.pptx");
  form.set("bio_0", "Primary author biography");
  form.set("photo_0", new Blob([png]), "primary.png");
  form.set("bio_1", "First co-author biography");
  form.set("photo_1", new Blob([png]), "one.png");
  form.set("bio_2", "Second co-author biography");
  form.set("photo_2", new Blob([jpg]), "two.jpeg");
  change(form);
  return request(`/submission/register/${submissionId}`, authorToken, { method: "POST", body: form });
}
const registrationCount = async (id) => Number((await pool.query("select count(*) from registration where submission_id = $1", [id])).rows[0].count);
const oralReady = "Submitted Final Camera Ready Paper for Oral Presentation";

test("co-authors: the form lists them, and bad bios or photos are rejected before anything is uploaded", async () => {
  const id = await makeSubmission(140, oralReady, { co: coAuthors });
  const page = await (await request(`/submission/register/${id}`, authorToken)).text();
  for (const expected of ["Primary Author", authorEmail, "Co One", coAuthors[1], 'name="bio_2"', 'name="photo_2"']) assert.ok(page.includes(expected), expected);

  const cases = [
    [(f) => f.delete("presenting_author"), /select the presenting author/],
    [(f) => f.set("presenting_author", "someone-else@example.com"), /select the presenting author/],
    [(f) => f.delete("bio_1"), /enter a short bio/],
    [(f) => f.set("bio_0", "word ".repeat(101)), /must not exceed 100 words/],
    [(f) => f.delete("photo_0"), /upload a photograph/],
    [(f) => f.set("photo_0", new Blob([Buffer.concat([png, Buffer.alloc(1.5 * 1024 * 1024)])]), "big.png"), /must not exceed 1.5 MB/],
    [(f) => f.set("photo_0", new Blob([png]), "one.gif"), /PNG, JPG or JPEG/],
    [(f) => f.set("photo_0", new Blob([Buffer.from("text")]), "fake.png"), /PNG, JPG or JPEG/],
    [(f) => f.set("ppt", new Blob([Buffer.concat([pptx, Buffer.alloc(25 * 1024 * 1024)])]), "big.pptx"), /PPT must not exceed 25 MB/],
  ];
  const before = [uploads.length, testDriveUploads.length];
  for (const [change, message] of cases) assert.match(loc(await register(id, change)), message);
  assert.deepEqual([uploads.length, testDriveUploads.length], before);
  assert.equal(await registrationCount(id), 0);
});

test("co-authors: a failed photo upload saves nothing and removes the files already uploaded", async () => {
  const id = await makeSubmission(141, oralReady, { co: coAuthors });
  const deletesBefore = testDriveDeletes.length;
  failUploadsInFolder = "co-author-photos";
  try {
    assert.match(loc(await register(id)), /unexpected error/);
  } finally {
    failUploadsInFolder = null;
  }
  assert.equal(testDriveDeletes.length, deletesBefore + 2, "video and PPT are removed from Drive");
  assert.equal(await registrationCount(id), 0);
});

test("co-authors: a valid registration stores them and shows them to the author, the chair and the Excel export", async () => {
  const id = await makeSubmission(142, oralReady, { co: coAuthors });
  const before = uploads.length;
  assert.match(loc(await register(id)), /Registration submitted successfully/);

  const rows = (await pool.query("select * from registration_co_authors where submission_id = $1 order by email", [id])).rows;
  assert.deepEqual(rows.map((r) => [r.email, r.name, r.bio]), [
    [authorEmail, null, "Primary author biography"],
    [coAuthors[0], "Co One", "First co-author biography"],
    [coAuthors[1], null, "Second co-author biography"],
  ]);
  assert.equal(uploads.length, before + 3);
  assert.ok(rows.every((r) => r.photo_url.includes("co-author-photos/")));
  const saved = (await pool.query("select presenting_author from registration where submission_id = $1", [id])).rows[0];
  assert.equal(saved.presenting_author, coAuthors[0], "a co-author can be the presenting author");

  const authorPage = await (await request(`/conference/${conferenceId}`, authorToken)).text();
  const chairPage = await (await request(`/chair/dashboard/registrations/${conferenceId}`, chairToken)).text();
  for (const html of [authorPage, chairPage]) {
    assert.ok(html.includes("First co-author biography"));
    assert.ok(html.includes(rows[2].photo_url));
    assert.ok(html.includes("Presenting Author:</strong> " + (html === chairPage ? `Co One (${coAuthors[0]})` : coAuthors[0])));
  }

  const exported = await request(`/chair/dashboard/registrations/${conferenceId}/export`, chairToken);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(Buffer.from(await exported.arrayBuffer()));
  const sheetRows = [];
  workbook.getWorksheet("Author Details").eachRow((row) => sheetRows.push(row.values.slice(1)));
  const mine = sheetRows.filter((r) => r[0] === "0142");
  assert.equal(mine.length, 3);
  assert.equal(mine[0][3], authorEmail, "the primary author is listed first");
  assert.equal(mine[0][4], "Primary author biography");
  assert.equal(mine[0][5], rows.find((r) => r.email === authorEmail).photo_url);
});

// ---- Import Reviews: Chair rows ----

test("a Chair row in Import Reviews saves a pending chair decision only", async () => {
  const id = await makeSubmission(901, "Submitted for Review");
  const csv = [
    "Paper ID,Round,Review Type,Mean Score,Reviewer Name,Decision,Remarks",
    "901,,chair,,,Rejected,Out of scope",
  ].join("\n");
  const form = new FormData();
  form.append("file", new Blob([csv], { type: "text/csv" }), "decisions.csv");
  const preview = await request(`/chair/dashboard/import-reviews/${conferenceId}`, chairToken, { method: "POST", body: form });
  assert.equal(preview.status, 200);
  const cookie = preview.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const html = await preview.text();
  assert.match(html, /1 valid row/);
  const importId = html.match(/name="import_id" value="([0-9a-f]+)"/)[1];

  const confirm = await request(`/chair/dashboard/import-reviews/${conferenceId}/confirm`, chairToken, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookie },
    body: `import_id=${importId}`,
  });
  assert.match(loc(confirm), /Imported 1 review/);

  const chair = await pool.query("select status, remarks from chair_final_decision where submission_id = $1", [id]);
  assert.deepEqual(chair.rows, [{ status: "Rejected", remarks: "Out of scope" }]);
  const meta = await pool.query("select 1 from meta_reviewer_decision where submission_id = $1", [id]);
  assert.equal(meta.rowCount, 0);
  const reviews = await pool.query("select 1 from peer_review where submission_id = $1", [id]);
  assert.equal(reviews.rowCount, 0);
  assert.equal((await submissionRow(id)).submission_status, "Submitted for Review");
  await pool.query("delete from chair_final_decision where submission_id = $1", [id]);
});

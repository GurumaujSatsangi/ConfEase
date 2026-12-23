// The chair's Book of Abstracts, as PDF and Word.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import crypto from "node:crypto";
import { PNG } from "pngjs";
import JSZip from "jszip";
import { PDFParse } from "pdf-parse";
import { cleanAbstract, createAbstractBookPdf, createAbstractBookDocx } from "../abstractBook.js";

process.env.SKIP_AUTOLISTEN = "1";

// Cloudinary is not called: one photo is served, any other is missing.
const photo = PNG.sync.write(new PNG({ width: 4, height: 5 }));
const realFetch = globalThis.fetch;
const requested = [];
globalThis.fetch = async (url, options) => {
  if (!String(url).startsWith("https://res.cloudinary.com/")) return realFetch(url, options);
  requested.push(String(url));
  return String(url).endsWith("/ok.jpg") ? new Response(photo) : new Response("", { status: 404 });
};

const { default: app } = await import("../api/index.js");
const { default: pool } = await import("../config/db.js");
const server = app.listen(0);
const secret = process.env.JWT_ACCESS_TOKEN_SECRET || process.env.JWT_SECRET;
const chair = "abstract-book-chair@example.com";
const [first, second, unnamed] = ["first", "second", "unnamed"].map((n) => `abstract-book-${n}@example.com`);
const get = (path, email = chair) => fetch(`http://127.0.0.1:${server.address().port}${path}`, {
  redirect: "manual",
  headers: { Authorization: `Bearer ${jwt.sign({ typ: "chair", email, name: "Chair", user_id: 1, role: "chair" }, secret, { expiresIn: "5m" })}` },
});
let conferenceId, emptyId;

before(async () => {
  const conference = async () => (await pool.query(
    "insert into conferences (title, created_by, conference_start_date, conference_end_date, acceptance_notification) values ('Abstract Book Test 2027',$1,'2027-01-05','2027-01-07','2026-12-01') returning conference_id", [chair]
  )).rows[0].conference_id;
  conferenceId = await conference();
  emptyId = await conference();
  await pool.query("insert into users (name, email, affiliation) values ('Asha First',$1,'Sample University, Agra'), ('Ravi Second',$2,'Example Institute, Delhi')", [first, second]);
  const track = async (name) => {
    const group = (await pool.query("insert into conference_groups (conference_id, group_name) values ($1,$2) returning group_id", [conferenceId, name])).rows[0].group_id;
    return (await pool.query("insert into conference_tracks (conference_id, track_name, group_id) values ($1,$2,$3) returning track_id", [conferenceId, `Hidden Area of ${name}`, group])).rows[0].track_id;
  };
  const [t2, t10] = [await track("Track 2: Arts"), await track("Track 10: Science")];
  const paper = async (number, status, trackId, { title = `Title ${number}`, abstract = `abstract number ${number}. it is short.`, coAuthors = [] } = {}) => (await pool.query(
    "insert into submissions (conference_id, primary_author, co_authors, title, abstract, paper_code, paper_number, submission_status, track_id) values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning submission_id",
    [conferenceId, first, coAuthors, title, abstract, "AB" + crypto.randomBytes(4).toString("hex"), number, status, trackId]
  )).rows[0].submission_id;
  const [oral, poster] = ["Oral", "Poster"].map((kind) => `Submitted Final Camera Ready Paper for ${kind} Presentation`);
  await paper(1, oral, t10, { abstract: "THIS ABSTRACT WAS TYPED IN CAPITALS BY AN AUTHOR IN INDIA. PLEASE FIX IT.\nKEYWORDS: DNA; CAPITAL LETTERS" });
  const withPhotos = await paper(2, poster, t2, { title: "Seeing <b>α-Waves</b> & more", coAuthors: [second, unnamed] });
  await paper(3, "Presentation Completed", t2);
  await paper(4, "Poster Scored", null);
  for (const [i, status] of ["Accepted for Oral Presentation", "Accepted for Poster Presentation", "Rejected", "Submitted for Review"].entries()) await paper(50 + i, status, t2);
  for (const [email, file] of [[first, "ok.jpg"], [second, "missing.jpg"]]) {
    await pool.query("insert into registration_co_authors (submission_id, email, bio, photo_url) values ($1,$2,'Bio',$3)", [withPhotos, email, `https://res.cloudinary.com/demo/image/upload/v1/${file}`]);
  }
});

after(async () => {
  for (const table of ["submissions", "conference_tracks", "conference_groups", "conferences"]) await pool.query(`delete from ${table} where conference_id = ANY($1)`, [[conferenceId, emptyId]]);
  await pool.query("delete from users where email = ANY($1)", [[first, second]]);
  server.close();
  await pool.end();
  setImmediate(() => process.exit(0));
});

const flat = (text) => text.replace(/\s+/g, " ");
function checkContent(text, contents) {
  assert.match(text, /BOOK OF ABSTRACTS Abstract Book Test 2027 5–7 January 2027/);
  assert.match(contents, /Track 2: Arts.*0002.*0003.*Track 10: Science.*0001.*0004/, "tracks in order, papers by ID, no track last");
  assert.ok(!text.includes("Hidden Area"), "subject areas are left out");
  assert.ok(!/00(50|51|52|53)/.test(text), "only papers with a final camera ready paper");
  for (const part of ["SEEING <B>α-WAVES</B> & MORE", "RAVI", "Sample University, Agra", "Example Institute, Delhi", "Abstract number 2. It is short.",
    "This abstract was typed in capitals by an author in India. Please fix it.", "Keywords: DNA, Capital letters"]) assert.ok(text.includes(part), `missing: ${part}`);
  assert.ok(!text.includes("@example.com"), "email addresses are not printed");
}

test("the PDF has the right papers, one per page, with tracks only", async () => {
  const res = await get(`/chair/dashboard/abstract-book/${conferenceId}?format=pdf`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/pdf");
  assert.match(res.headers.get("content-disposition"), /Book of Abstracts\.pdf/);
  assert.deepEqual(JSON.parse(decodeURIComponent(res.headers.get("x-abstract-book-check"))), { casing: ["0001"], names: ["0002"], photos: ["0002"] });
  assert.ok(requested.some((url) => url.endsWith("/image/upload/c_fill,g_face,w_400,h_488,q_85,f_jpg/v1/ok.jpg")), "photos are cropped to one size");
  const parsed = await new PDFParse({ data: Buffer.from(await res.arrayBuffer()) }).getText();
  assert.equal(parsed.total, 6, "cover, contents and four papers");
  const pages = parsed.pages.map((page) => flat(page.text));
  checkContent(pages.join(" "), pages[1]);
  assert.deepEqual(pages.slice(2).map((page) => page.match(/Paper ID: (\d+)/)[1]), ["0002", "0003", "0001", "0004"]);
});

test("the Word file has the same content, well formed", async () => {
  const res = await get(`/chair/dashboard/abstract-book/${conferenceId}?format=docx`);
  assert.match(res.headers.get("content-type"), /wordprocessingml/);
  assert.match(res.headers.get("content-disposition"), /Book of Abstracts\.docx/);
  const zip = await JSZip.loadAsync(Buffer.from(await res.arrayBuffer()));
  assert.equal(Object.keys(zip.files).filter((name) => /^word\/media\/.+/.test(name)).length, 1, "only the photo that could be fetched");
  const xml = await zip.file("word/document.xml").async("string");
  const read = (part) => flat(part.replace(/<w:instrText.*?<\/w:instrText>/g, "").replace(/<\/w:p>|<w:tab\/>/g, " ").replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"));
  checkContent(read(xml), read(xml.slice(0, xml.indexOf("<w:pageBreakBefore/>"))));
  assert.equal(xml.split("<w:pageBreakBefore/>").length - 1, 4);
});

test("problems are explained, and only the conference's chair gets the book", async () => {
  const message = async (path, email) => decodeURIComponent((await get(path, email)).headers.get("location"));
  assert.match(await message(`/chair/dashboard/abstract-book/${conferenceId}?format=exe`), /choose Word or PDF/);
  assert.match(await message(`/chair/dashboard/abstract-book/${emptyId}?format=pdf`), /no submissions with a final camera ready paper/);
  assert.match(await message(`/chair/dashboard/abstract-book/${conferenceId}?format=pdf`, "abstract-book-other@example.com"), /not authorized/);
  const page = await (await get(`/chair/dashboard/view-submissions/${conferenceId}`)).text();
  for (const format of ["docx", "pdf"]) assert.ok(page.includes(`/chair/dashboard/abstract-book/${conferenceId}?format=${format}`));
});

test("abstracts are tidied without changing ordinary text", () => {
  const paragraphs = (text) => cleanAbstract(text).paragraphs;
  const plain = "Abstract concepts are hard. We use pH and mRNA, e.g. from Fig. 2 and Smith et al. who agree. iPhone users differ.";
  assert.deepEqual(cleanAbstract(plain), { paragraphs: [plain], keywords: [], recased: false });
  assert.deepEqual(paragraphs("Abstract: first part.\nsecond part."), ["First part.", "Second part."]);
  assert.deepEqual(paragraphs("Copied from\na PDF with\nbreaks in\neach line."), ["Copied from a PDF with breaks in each line."]);
  assert.deepEqual(cleanAbstract("Text here. Index Terms—LLM, retrieval.").keywords, ["LLM", "Retrieval"]);
  assert.deepEqual(cleanAbstract("Keywords: yoga, health\n\nThe study.").paragraphs, ["The study."]);
  assert.deepEqual(cleanAbstract("The keywords used by students were studied.").keywords, []);
  assert.deepEqual(paragraphs("THE COVID-19 PANDEMIC AFFECTED DR. SHARMA'S CLASS. IT WAS LARGE AND I SAW IT."), ["The COVID-19 pandemic affected Dr. Sharma's class. It was large and I saw it."]);
  for (const empty of ["", null, undefined]) assert.deepEqual(paragraphs(empty), []);
});

test("long abstracts, long words and odd characters do not break either format", async () => {
  const book = { conferenceTitle: "C ".repeat(80), dates: "", papers: [
    { paperId: "0001", title: "Long " + "x".repeat(200), track: null, abstract: "word ".repeat(1500) + "https://example.com/" + "y".repeat(300), authors: Array.from({ length: 14 }, (_, i) => ({ name: `Author ${i}`, affiliation: `Place ${i}`, photo })) },
    { paperId: "0002", title: "Bad \u0000\u000b\ud800 ≤ ∑ ā हिन्दी", track: null, abstract: null, authors: [{ name: "A", affiliation: null, photo: Buffer.from("not a photo") }] },
  ] };
  const parsed = await new PDFParse({ data: await createAbstractBookPdf(book) }).getText();
  const text = flat(parsed.text);
  assert.equal(text.match(/\bword\b/gi).length, 1500, "nothing is cut off");
  assert.ok(text.includes("Abstract not available."));
  const xml = await (await JSZip.loadAsync(await createAbstractBookDocx(book))).file("word/document.xml").async("string");
  // eslint-disable-next-line no-control-regex
  assert.ok(!/[\u0000-\u0008\u000b]|\\ud800/.test(xml) && xml.isWellFormed());
});

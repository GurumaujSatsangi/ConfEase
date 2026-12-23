import express from "express";
import bodyParser from "body-parser";
import cookieParser from "cookie-parser";
import { createClient } from 'redis';
import passport from "passport";
import { RedisStore } from "connect-redis";
import bcrypt from "bcrypt";
import pool from "../config/db.js";
import { sleep } from "../retry.js";
import passwordValidator from 'password-validator';
import generator from 'generate-password';
import jwt from "jsonwebtoken";
import session from "express-session";
import dotenv from "dotenv";
import { v2 as cloudinary } from "cloudinary";
import { fileURLToPath } from "url";
import path from "path";
import multer from "multer";
import { Readable } from "stream";
import { name } from "ejs";
import crypto from "crypto";
import sanitizeHtml from "sanitize-html";
import { sendMail } from "../mailer.js"
import * as canva from "../canva.js"
import { attachCsrfToken, injectCsrfIntoForms, verifyCsrfToken, csrfRejectUnlessSkipped } from "../csrf.js"
import helmet from "helmet"
import ExcelJS from "exceljs";
import { ZipArchive } from "archiver";
import fs from "fs";
import os from "os";
import { pipeline } from "stream/promises";
import { uploadToDrive, deleteDriveFile, isDriveConfigured, driveFileIdFromLink, openDriveFile } from "../drive.js";
import { buffer as streamToBuffer } from "node:stream/consumers";
import { createPosterPdf, createTrackSheetPdf } from "../posterPdf.js";
import { cleanAbstract, createAbstractBookPdf, createAbstractBookDocx, fetchAuthorPhoto } from "../abstractBook.js";
import { readZip, paperNumberFromReportName } from "../fileChecks.js";

// Conference descriptions are rich text from the chair editor. Only safe formatting is kept.
const DESCRIPTION_OPTIONS = {
  allowedTags: ["p","br","h1","h2","h3","h4","strong","b","em","i","u","s","ul","ol","li","blockquote","a","table","thead","tbody","tfoot","tr","th","td","caption","span","div","hr"],
  allowedAttributes: {
    a: ["href", "name", "target", "rel"],
    td: ["colspan", "rowspan"],
    th: ["colspan", "rowspan", "scope"],
    "*": ["style"]
  },
  allowedStyles: { "*": { "text-align": [/^(left|right|center|justify)$/], "font-weight": [/^(bold|normal|[1-9]00)$/] } },
  allowedSchemes: ["http", "https", "mailto"],
  allowProtocolRelative: false,
  transformTags: { a: (tagName, attribs) => ({ tagName, attribs: { ...attribs, rel: "noopener noreferrer", target: "_blank" } }) }
};
function sanitizeDescription(html) {
  return sanitizeHtml(String(html || ""), DESCRIPTION_OPTIONS);
}
import events from 'events';
// import { send } from "process";
// Increase EventEmitter default listener limit to avoid MaxListenersExceededWarning in long-running dev flow
events.defaultMaxListeners = 20;

const app = express();

app.set('trust proxy', 1);
app.locals.sanitizeDescription = sanitizeDescription;




dotenv.config();

// REL-07 (security-audit/COMPLETE_FINDINGS_REGISTER.md): previously nothing
// validated that required configuration was actually present at startup -
// a misconfigured deployment (e.g. both JWT_ACCESS_TOKEN_SECRET and
// JWT_SECRET unset) would start successfully and only fail later, per
// request, with a confusing runtime error the first time a token was
// signed/verified, rather than failing fast and clearly at boot.
// Skipped entirely under the test harness (SKIP_AUTOLISTEN=1), since test
// files deliberately set only the specific env vars each one needs, not
// the full production set, and skipped (logged, not fatal) outside
// NODE_ENV=production so local/dev setups with a partial .env still start
// - only a production boot is actually blocked, and never by printing the
// missing values themselves, only their names.
function validateRequiredEnv() {
  if (process.env.SKIP_AUTOLISTEN === "1") return;
  const required = ["DB_USER", "DB_HOST", "DB_NAME", "DB_PASSWORD", "DB_PORT"];
  const missing = required.filter((name) => !process.env[name]);
  if (!process.env.JWT_ACCESS_TOKEN_SECRET && !process.env.JWT_SECRET) missing.push("JWT_ACCESS_TOKEN_SECRET (or JWT_SECRET)");
  if (!process.env.JWT_REFRESH_TOKEN_SECRET && !process.env.JWT_SECRET) missing.push("JWT_REFRESH_TOKEN_SECRET (or JWT_SECRET)");
  if (missing.length === 0) return;

  console.error(`FATAL: missing required environment variable(s): ${missing.join(", ")}. See .env.example for the full list.`);
  if (process.env.NODE_ENV === "production") {
    process.exit(1);
  }
}
validateRequiredEnv();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");
// FILE-01 (security-audit/COMPLETE_FINDINGS_REGISTER.md): previously any
// mimetype/extension was buffered into memory up to the 4MB cap before the
// app's own magic-byte check (isAllowedDocument) ran. This extension-level
// fileFilter rejects obviously-wrong uploads before they're buffered at
// all, as defense-in-depth alongside that existing content check (which
// still runs afterward and remains the authoritative check). Raised as a
// genuine multer.MulterError (with its message overridden) rather than a
// plain Error so it flows through the existing `err instanceof
// multer.MulterError` handling already present at every upload.single("file")
// call site, instead of silently leaving req.file undefined - which at
// least one call site (edit-submission) would otherwise misinterpret as
// "no new file was attached" rather than "a disallowed file was rejected".
const DOCUMENT_EXTENSIONS = [".pdf"];
const IMAGE_EXTENSIONS = [".jpg", ".jpeg", ".png", ".webp"];

// Field-aware: every upload in this app is a "file" (document) except
// /submit-invited-talk's "profile_photo", which is a required image. Both
// go through this one shared multer instance, so the allow-list has to
// branch on file.fieldname rather than assuming every upload is a document.
function rejectDisallowedFileExtension(req, file, cb) {
  const ext = path.extname(file.originalname || "").toLowerCase();
  const isProfilePhoto = file.fieldname === "profile_photo";
  const allowed = isProfilePhoto ? IMAGE_EXTENSIONS : DOCUMENT_EXTENSIONS;
  if (!allowed.includes(ext)) {
    const err = new multer.MulterError("LIMIT_UNEXPECTED_FILE", file.fieldname);
    err.message = isProfilePhoto
      ? "Only JPG, JPEG, PNG, and WEBP images are allowed."
      : "Only PDF files are allowed.";
    return cb(err);
  }
  return cb(null, true);
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 4 * 1024 * 1024 }, // 4MB limit to match UI hint and handling
  fileFilter: rejectDisallowedFileExtension,
});

// Separate multer instance, scoped only to the chair's "Import Reviews"
// upload (view-submissions page) - kept apart from `upload` above instead of
// extending rejectDisallowedFileExtension's fieldname branching, so nothing
// about the existing PDF/image upload paths changes.
const SPREADSHEET_EXTENSIONS = [".xlsx", ".csv"];
function rejectDisallowedSpreadsheetExtension(req, file, cb) {
  const ext = path.extname(file.originalname || "").toLowerCase();
  if (!SPREADSHEET_EXTENSIONS.includes(ext)) {
    const err = new multer.MulterError("LIMIT_UNEXPECTED_FILE", file.fieldname);
    err.message = "Only .xlsx or .csv files are allowed.";
    return cb(err);
  }
  return cb(null, true);
}
const uploadReviewImport = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 4 * 1024 * 1024 },
  fileFilter: rejectDisallowedSpreadsheetExtension,
});

// Small deliberate pause between one bulk certificate generation and the
// next (see the enable-pdf-download route below) - each one is ~4+ Canva
// API calls, and Canva's published usage policy enforces a per-minute rate
// limit per user. This spreads a large batch's call volume out over time
// so it's less likely to approach that limit at all; canvaApiRequest's own
// retry-with-backoff (canva.js) is what actually guarantees recovery on
// the rare occasion it's hit anyway.
const CERTIFICATE_BATCH_PACING_MS = 400;

// STAB-004 (SERVER_STABILITY_AUDIT_REPORT.md): /chair/dashboard/
// enable-pdf-download/:id used to attempt every eligible recipient
// (authors + reviewers + session chairs + invited speakers) in one HTTP
// request, with no bound - for a large conference this could run for many
// minutes, far past a typical browser/reverse-proxy timeout, with the
// chair unable to tell "still working" from "stuck." Capping how many
// recipients one request attempts, and letting the chair re-click to
// continue, is a deliberately small, incremental fix rather than a
// background-job rewrite: it's safe specifically because every recipient
// was already covered by its own atomic reservation (see
// generateAndEmailRoleCertificate/generateAndEmailAuthorCertificate's own
// "insert ... on conflict ... where status is distinct from 'GENERATED'"
// pattern) - re-running this same route only ever (re)attempts whatever
// isn't already GENERATED, so a second click naturally resumes instead of
// duplicating anything, and conferenceOperationCooldown (30s, already on
// this route) already prevents two overlapping clicks for the same
// conference from racing each other.
const CERTIFICATE_BATCH_REQUEST_LIMIT = 20;

function uploadBufferToCloudinary(buffer, options) {
  return new Promise((resolve, reject) => {
    const uploadStream = cloudinary.uploader.upload_stream(options, (error, result) => {
      if (error) {
        reject(error);
        return;
      }

      resolve(result);
    });

    Readable.from([buffer]).pipe(uploadStream);
  });
}

// Cleans up the file an upload just superseded (edit-submission, a revised
// paper, or a final camera-ready paper all overwrite submissions.file_url/
// file_public_id with a new asset - the old one was never deleted, so it
// just sat on Cloudinary forever, unreachable from the app). Called only
// after the DB row has already been updated to point at the new file, so
// a failure here can never leave a submission referencing a deleted asset
// - it only means one old file doesn't get cleaned up this time, logged
// rather than surfaced to the user, same as this app treats every other
// best-effort cleanup (see e.g. desk_review cleanup in deleteSubmissionCascade).
async function deleteSupersededCloudinaryAsset({ publicId, resourceType, type }) {
  if (!publicId) return;
  try {
    await cloudinary.uploader.destroy(publicId, { resource_type: resourceType || "image", type: type || "upload" });
  } catch (err) {
    console.error(`Could not delete superseded Cloudinary asset ${publicId}:`, err);
  }
}

// FILE-04 (security-audit/COMPLETE_FINDINGS_REGISTER.md): the paper itself
// (submissions.file_url / final_camera_ready_submissions.file_url) is
// uploaded with `type: "private"` (see the upload call sites below).
// A plain, un-signed URL to a private asset is correctly rejected - but
// verified directly against Cloudinary that the upload response's own
// `secure_url` is NOT such a plain URL: Cloudinary embeds a (non-expiring)
// signature in it automatically, so that stored value is itself a
// permanently-working link and must NEVER be sent to a browser or API
// response. The only value safe to expose is this function's own output:
// a signed, time-limited download link via Cloudinary's download API
// action (verified: a tampered or expired one is rejected with 401) -
// signed locally with the account's api_secret, no network call and no
// special account feature required - which the caller must only ever
// call AFTER its own role/ownership check has already authorized this
// specific viewer, the same as every other gated resource in this file.
// Returns null (not the row's stored, never-to-be-rendered file_url) when
// there's nothing to sign, so templates' existing `if (x.file_url)`
// guards keep working unchanged.
// Was private_download_url() - that generates a link to Cloudinary's
// api.cloudinary.com *download* endpoint (its name is literal: it's built
// for downloading, not viewing). Verified directly against this app's own
// Cloudinary account: for anything stored as resource_type "raw" (e.g. a
// .doc/.docx submission), that endpoint sends back
// Content-Disposition: attachment regardless of this call's own
// attachment:false - a known limitation of that specific endpoint for raw
// resources - forcing a download on every click instead of opening the
// paper in the browser's own viewer. The reviewer page's <iframe
// src="..."> hit the same URL and got refused by the browser for a
// second, independent reason: it's a cross-origin frame with no
// `frameSrc` allowance in this app's own CSP (see CSP_DIRECTIVES below),
// which defaults a missing frame-src back to default-src 'self' - fixed
// there too.
//
// cloudinary.url(..., { sign_url: true }) instead generates a normal,
// signed CDN delivery URL (res.cloudinary.com, not the admin-API download
// host) - confirmed by test to send no Content-Disposition header at all
// for any resource type, so the browser just displays it (a PDF opens in
// its native viewer; embeddable in an iframe once CSP allows the host).
// Trade-off worth knowing: unlike private_download_url's expires_at, this
// signed delivery URL has no built-in expiry - it's valid for as long as
// the public_id/format/type stay the same, not just expiresInSeconds.
// Genuinely time-limited links would need Cloudinary's separate "Auth
// Token" feature, which requires an extra signing key configured on the
// Cloudinary account itself - not something available from here.
function getSignedPaperUrl(row) {
  if (!row || !row.file_public_id) return null;
  return cloudinary.url(row.file_public_id, {
    resource_type: row.file_resource_type || "image",
    type: "private",
    format: row.file_format || undefined,
    sign_url: true,
    secure: true,
  });
}

// Applied to every submissions/final_camera_ready_submissions row handed
// to a view, right before rendering - overwrites file_url with a fresh
// signed link (or null) rather than the permanent one still stored on the
// row itself.
function withSignedPaperUrl(row) {
  if (!row) return row;
  return { ...row, file_url: getSignedPaperUrl(row) };
}

// Same signing pattern as getSignedPaperUrl, for the chair-uploaded
// DrillBit AI & Plagiarism Report (submissions.plagiarism_report_*) -
// a separate, optional PDF a chair attaches from the Desk Review page,
// shown to the primary author and co-authors once the submission has
// been desk-accepted or desk-rejected (see GET /conference/:id).
function getSignedPlagiarismReportUrl(row) {
  if (!row || !row.plagiarism_report_public_id) return null;
  return cloudinary.url(row.plagiarism_report_public_id, {
    resource_type: row.plagiarism_report_resource_type || "image",
    type: "private",
    format: row.plagiarism_report_format || undefined,
    sign_url: true,
    secure: true,
  });
}

// Certificates use a different Canva Brand Template per submission status /
// role (see /chair/dashboard/enable-pdf-download/:id and GET
// /admin/canva/dataset). Some of these are deliberately empty until their
// template is created in Canva - callers must check for that and skip,
// not assume every role is configured.
const CANVA_TEMPLATE_IDS = {
  poster: process.env.BRAND_TEMPLATE_ID_POSTER,
  paper: process.env.BRAND_TEMPLATE_ID_PAPER,
  reviewer: process.env.BRAND_TEMPLATE_ID_REVIEWER,
  session_chair: process.env.BRAND_TEMPLATE_ID_SESSION_CHAIR,
  invited_speaker: process.env.BRAND_TEMPLATE_ID_INVITED_SPEAKER,
};

// Field names in each connected Canva Brand Template's own dataset (see GET
// /admin/canva/dataset) - whatever the templates' placeholders are actually
// named. A field below that doesn't match a real dataset key is simply
// ignored by Canva's Autofill API, not an error, so these must be kept in
// sync with the templates by hand. Assumed to be the same field names
// across all five templates for now (confirmed for poster/paper; TBD for
// the other three once those templates exist).
const CANVA_CERTIFICATE_FIELDS = {
  name: "Name",
  conferenceTitle: "Conference Title",
  paperTitle: "Paper Title",
};

async function getJsonCacheValue(key) {
  if (!redisClient) {
    return null;
  }

  try {
    const cachedValue = await redisClient.get(key);
    return cachedValue ? JSON.parse(cachedValue) : null;
  } catch (error) {
    if (!String(error?.message || "").includes("WRONGTYPE")) {
      throw error;
    }

    try {
      const keyType = await redisClient.type(key);

      if (keyType === "list") {
        const listValues = await redisClient.lRange(key, 0, -1);
        const normalizedValues = listValues.flatMap((item) => {
          try {
            const parsedItem = JSON.parse(item);
            return Array.isArray(parsedItem) ? parsedItem : [parsedItem];
          } catch {
            return [];
          }
        });

        await redisClient.set(key, JSON.stringify(normalizedValues));
        return normalizedValues;
      }

      await redisClient.del(key);
      return null;
    } catch (repairError) {
      console.warn(`Unable to repair Redis cache key ${key}:`, repairError.message);
      return null;
    }
  }
}

async function loadConferenceRoles(email) {
  const userRoles = await pool.query(
    "select conference_id, role from conference_roles where lower(email_id) = lower($1)",
    [email]
  );

  return userRoles.rows.reduce((acc, row) => {
    // 1. If the conference_id key doesn't exist yet, create it with an empty array
    if (!acc[row.conference_id]) {
      acc[row.conference_id] = [];
    }
    
    // 2. Push the current role into the array
    acc[row.conference_id].push(row.role);
    
    return acc;
  }, {});
}

// conference_roles has no notion of WHICH subject area granted a role - it's
// just (conference_id, email, role). So when a chair edits a subject area's
// reviewer/session-chair list, a plain "replace the array" update (which is
// all conference_tracks.track_reviewers/panelists ever did) left this table
// completely out of sync: a newly added reviewer never got a role row (so
// their JWT never grants them "reviewer" and /reviewer/dashboard rejects
// them), and a removed reviewer kept their stale role row forever. These two
// helpers keep conference_roles in sync whenever a subject area's
// reviewer/session-chair list (or the subject area itself) changes.
//
// Grants `role` to `email` for `conferenceId` if they don't already have it.
// Returns true if this call is what granted it (so the caller knows whether
// to send a "Role Assigned" notification).
async function ensureConferenceRole(conferenceId, email, role) {
  const existing = await pool.query(
    "select 1 from conference_roles where conference_id = $1 and lower(email_id) = lower($2) and role = $3 limit 1",
    [conferenceId, email, role]
  );
  if (existing.rows.length > 0) return false;
  await pool.query("insert into conference_roles values($1,$2,$3)", [conferenceId, email, role]);
  return true;
}

// Revokes `role` from `email` for `conferenceId`, UNLESS some other subject
// area in the same conference (any track_id other than `excludeTrackId`)
// still lists them in `arrayColumn` (track_reviewers or panelists) - since
// that would mean they still legitimately hold this role via that other
// assignment. `arrayColumn` is always one of those two fixed, hardcoded
// strings (never request input), so building it into the query text is safe.
async function pruneConferenceRoleIfUnassigned(conferenceId, excludeTrackId, email, role, arrayColumn) {
  const stillAssignedElsewhere = await pool.query(
    `select 1 from conference_tracks
     where conference_id = $1 and track_id <> $2
       and exists (select 1 from unnest(${arrayColumn}) x where lower(x) = lower($3))
     limit 1`,
    [conferenceId, excludeTrackId, email]
  );
  if (stillAssignedElsewhere.rows.length > 0) return;
  await pool.query(
    "delete from conference_roles where conference_id = $1 and lower(email_id) = lower($2) and role = $3",
    [conferenceId, email, role]
  );
}

// Same idea as pruneConferenceRoleIfUnassigned, but for meta_reviewer -
// conference_tracks.meta_reviewer is a single scalar column, not an array
// like track_reviewers/panelists, so it needs its own plain-equality check
// rather than unnest().
async function pruneMetaReviewerRoleIfUnassigned(conferenceId, excludeTrackId, email) {
  const stillAssignedElsewhere = await pool.query(
    `select 1 from conference_tracks
     where conference_id = $1 and track_id <> $2 and lower(meta_reviewer) = lower($3)
     limit 1`,
    [conferenceId, excludeTrackId, email]
  );
  if (stillAssignedElsewhere.rows.length > 0) return;
  await pool.query(
    "delete from conference_roles where conference_id = $1 and lower(email_id) = lower($2) and role = $3",
    [conferenceId, email, "meta_reviewer"]
  );
}

// Diffs an old vs new list of emails (case-insensitively) into what was
// added and what was removed.
function diffEmailLists(oldList, newList) {
  const oldLower = (oldList || []).map((e) => String(e).toLowerCase());
  const newLower = (newList || []).map((e) => String(e).toLowerCase());
  return {
    added: (newList || []).filter((e) => !oldLower.includes(String(e).toLowerCase())),
    removed: (oldList || []).filter((e) => !newLower.includes(String(e).toLowerCase())),
  };
}

// JWT-only role checks (no DB lookup): used to gate dashboards/pages whose
// authorization is coarse ("does this user hold this role anywhere / for this
// conference"). The roles claim is only as fresh as the access token - a role
// granted after the token was issued won't show up until the user logs out
// and back in (or the token naturally expires and refreshes). This is
// intentional: it keeps these checks off the database. Per-record decisions
// (which conference a chair owns, which track a reviewer is assigned to,
// etc.) still query the database, since the JWT has no room to safely encode
// that without becoming stale in the other, more dangerous direction.
function hasConferenceRole(user, conferenceId, role) {
  const roles = (user && user.roles && user.roles[conferenceId]) || [];
  return roles.includes(role);
}

function hasAnyConferenceRole(user, role) {
  const roles = (user && user.roles) || {};
  return Object.values(roles).some((list) => Array.isArray(list) && list.includes(role));
}

// Sequential, per-conference, human-facing paper number. Independent of the
// unique paper_code used for co-author linking. Allocation is atomic via an
// upsert on conference_paper_counters, so concurrent submissions to the same
// conference never collide.
async function nextPaperNumber(conferenceId) {
  const result = await pool.query(
    `INSERT INTO conference_paper_counters (conference_id, last_number)
     VALUES ($1, 1)
     ON CONFLICT (conference_id) DO UPDATE SET last_number = conference_paper_counters.last_number + 1
     RETURNING last_number`,
    [conferenceId]
  );
  return result.rows[0].last_number;
}

// Zero-padded to at least 4 digits (0001, 0002, ...); grows past 9999 instead
// of truncating once a conference passes that many submissions.
function formatPaperId(paperNumber) {
  return paperNumber == null ? null : String(paperNumber).padStart(4, "0");
}

// " | Paper ID: 0001", or "" when the submission has none (e.g. legacy rows
// from before this column existed, before the backfill migration runs).
function paperIdSubjectSuffix(paperNumber) {
  const paperId = formatPaperId(paperNumber);
  return paperId ? ` | Paper ID: ${paperId}` : "";
}

// Submission actions (submit, edit, register, delete, ...) used to redirect
// back to the generic /dashboard regardless of which conference the user
// was just working in - inconvenient, since /dashboard only lists every
// conference, not that submission's own page. Every one of those routes
// already knows (or can cheaply look up) the submission's conference_id,
// so they redirect here instead; falls back to /dashboard only when the
// conference id genuinely isn't known yet (e.g. the request was malformed
// before it could be resolved at all).
function postActionRedirect(conferenceId) {
  return conferenceId ? `/conference/${conferenceId}` : "/dashboard";
}

// The six parcel-tracker-style milestones shown on the chair's "Review
// Details" modal (view-submissions.ejs). A submission always has exactly
// one of these as its current stage; everything before it is "done",
// everything after is "pending". DESK REJECT is a dead end (handled
// separately below, not part of this linear order) since a desk-rejected
// paper never reaches peer review at all.
const SUBMISSION_JOURNEY_STAGES = [
  "Submitted",
  "Desk Review",
  "Peer Review",
  "Meta-Reviewer Review",
  "Decision Published",
  "Submitted Final Paper",
];

const SUBMISSION_FINAL_PAPER_STATUSES = [
  "Submitted Final Camera Ready Paper",
  "Submitted Final Camera Ready Paper for Oral Presentation",
  "Submitted Final Camera Ready Paper for Poster Presentation",
  "Poster Scored",
  "Presentation Completed",
];

const SUBMISSION_DECIDED_STATUSES = [
  "Accepted for Oral Presentation",
  "Accepted for Poster Presentation",
  "Rejected",
  "Revision Required",
];

// Builds the ordered { label, state } list for the journey timeline.
// `state` is one of "done" | "current" | "pending" | "rejected" | "skipped".
// hasPendingMetaDecision = a meta_reviewer_decision row exists for this
// submission (a recommendation has been made but not yet published) - only
// used to light up "Meta-Reviewer Review" as reached; the recommendation's
// actual content stays hidden until publish, same as everywhere else.
function buildSubmissionJourney(submissionStatus, hasPendingMetaDecision) {
  if (submissionStatus === "DESK REJECT") {
    return SUBMISSION_JOURNEY_STAGES.map((label, i) => ({
      label,
      state: i === 0 ? "done" : i === 1 ? "rejected" : "skipped",
    }));
  }

  let stageIndex;
  if (submissionStatus === "Submitted for Review") {
    stageIndex = 0;
  } else if (submissionStatus === "DESK ACCEPT") {
    stageIndex = 2; // desk review passed, now awaiting/undergoing peer review
  } else if (submissionStatus === "Submitted Revised Paper") {
    stageIndex = 2; // re-review round - desk review isn't repeated, so this reuses the "Peer Review" slot
  } else if (SUBMISSION_DECIDED_STATUSES.includes(submissionStatus)) {
    stageIndex = 4;
  } else if (SUBMISSION_FINAL_PAPER_STATUSES.includes(submissionStatus)) {
    stageIndex = 5;
  } else {
    stageIndex = 1; // unrecognized/legacy status - safest default is "past Submitted, not yet decided"
  }

  if (hasPendingMetaDecision && stageIndex < 3) stageIndex = 3;

  // The final stage has nothing after it to still be waiting on - once
  // reached, it's complete, not "in progress" (a blue hourglass there read
  // as "still pending" even though the final paper had, in fact, already
  // been submitted).
  const lastStageIndex = SUBMISSION_JOURNEY_STAGES.length - 1;

  return SUBMISSION_JOURNEY_STAGES.map((label, i) => ({
    label,
    state: i < stageIndex ? "done" : i === stageIndex ? (i === lastStageIndex ? "done" : "current") : "pending",
  }));
}

// The "Meta-Reviewer Decision" table on the Review Details modal shows what
// the meta-reviewer actually decided (Accept/Reject/Revision Required) -
// not the submission's current status, which keeps moving on past that
// decision (camera-ready paper submitted, poster scored, presentation
// completed, ...). submission_status IS the decision only for as long as
// the submission sits at that exact decided status; every status further
// downstream has to be mapped back to the decision that put it on that
// path. submission.remarks (the meta-reviewer's remarks) stays correct on
// its own - only this status update route (/final-camera-ready-submission)
// and the panelist/poster-scoring ones ever touch submission_status after
// a decision is published, and none of them touch remarks.
function decisionLabelForStatus(submissionStatus) {
  if (SUBMISSION_DECIDED_STATUSES.includes(submissionStatus)) return submissionStatus;
  if (submissionStatus === "Submitted Revised Paper") return "Revision Required";
  if (submissionStatus === "Submitted Final Camera Ready Paper for Oral Presentation" || submissionStatus === "Presentation Completed") {
    return "Accepted for Oral Presentation";
  }
  if (submissionStatus === "Submitted Final Camera Ready Paper for Poster Presentation" || submissionStatus === "Poster Scored") {
    return "Accepted for Poster Presentation";
  }
  if (submissionStatus === "Submitted Final Camera Ready Paper") return "Accepted";
  return submissionStatus;
}

// Turns submission_decision_history rows (migration 040) into the
// {round, metaLabel, metaRemarks, chairLabel, chairRemarks} shape every
// decision-history view (the chair's Review Details modal, the author's
// camera-ready page, the Rejected reviews pages) renders as "Round N"
// sections. A submission whose only decision was published before
// migration 040 existed has no history rows at all - rather than showing
// nothing, synthesize a single round from the snapshot columns still on
// submissions (meta_reviewer_status/remarks, submission_status/remarks)
// so that decision isn't lost until a future round gets published for it.
function buildDecisionHistoryForDisplay(historyRows, submission) {
  const rounds = (historyRows || []).map((h, i) => ({
    round: i + 1,
    metaLabel: h.meta_reviewer_status ? decisionLabelForStatus(h.meta_reviewer_status) : null,
    metaRemarks: h.meta_reviewer_remarks,
    chairLabel: h.chair_status ? decisionLabelForStatus(h.chair_status) : null,
    chairRemarks: h.chair_remarks,
  }));
  if (rounds.length === 0 && (submission.meta_reviewer_status || submission.remarks)) {
    rounds.push({
      round: 1,
      metaLabel: submission.meta_reviewer_status ? decisionLabelForStatus(submission.meta_reviewer_status) : null,
      metaRemarks: submission.meta_reviewer_remarks,
      chairLabel: decisionLabelForStatus(submission.submission_status),
      chairRemarks: submission.remarks,
    });
  }
  return rounds;
}

// Email salutation: always "Dear <name>," - never "Hi"/"Hello"/"Dear <name>!".
// Many role-assignment emails only have the recipient's email (entered by a
// chair), not their name, so this looks the account up when needed and falls
// back to "Dear User," only when no account/name exists yet.
async function getUserDisplayName(email) {
  if (!email) return null;
  const result = await pool.query(
    "select name from users where lower(email) = lower($1) limit 1",
    [email]
  );
  return result.rows[0]?.name || null;
}

function greeting(name) {
  return `Dear ${escapeHtml(name || "User")},`;
}

const ROLE_INVITATION_EMAILS = {
  reviewer: (name) => ({
    subject: `Invitation to Serve as a Reviewer – ${name}`,
    body:
      `Dear Sir/Ma'am,<br><br>` +
      `Greetings from the <b>${name}</b> Organizing Committee.<br><br>` +
      `We are pleased to inform you that you have been invited to serve as a <b>Reviewer</b> for ${name}.<br><br>` +
      `We highly value your academic expertise and experience, and we believe that your contribution to the review process will be instrumental in maintaining the quality and academic standards of the conference.<br><br>` +
      `We kindly request you to visit the DEI CMT portal at <a href='https://cmt.dei.ac.in'>https://cmt.dei.ac.in</a> to create your account using this email address and access the reviewer facilities.<br><br>` +
      `We look forward to your valuable contribution to the conference and appreciate your willingness to support the academic review process.`,
  }),
  session_chair: (name) => ({
    subject: `Appointment as Session Chair – ${name}`,
    body:
      `Dear Sir/Ma'am,<br><br>` +
      `Greetings from the ${name} Organizing Committee.<br><br>` +
      `We are pleased to inform you that you have been appointed as a <b>Session Chair</b> for ${name}.<br><br>` +
      `Your role will be important in ensuring the smooth and effective conduct of the assigned session, facilitating academic discussions, managing the presentation schedule, and encouraging meaningful interaction between presenters and participants.<br><br>` +
      `We kindly request you to visit the DEI CMT portal at <a href='https://cmt.dei.ac.in'>https://cmt.dei.ac.in</a> to create your account using this email address and access the reviewer facilities.<br><br>` +
      `Further information regarding the session schedule, assigned presentations, and other responsibilities will be communicated to you through the conference portal or by the organizing team.<br><br>` +
      `We look forward to your valuable contribution to the successful conduct of the conference.`,
  }),
  poster_presentation_coordinator: (name) => ({
    subject: `Appointment as Poster Presentation Coordinator – ${name}`,
    body:
      `Dear Sir/Ma'am,<br><br>` +
      `Greetings from the ${name} Organizing Committee.<br><br>` +
      `We are pleased to inform you that you have been appointed as the <b>Poster Presentation Coordinator</b> for ${name}.<br><br>` +
      `In this role, you will help coordinate the poster presentation sessions and facilitate the smooth conduct of poster presentations. Your responsibilities include communicating relevant instructions, managing presentation schedules and scoring the posters.<br><br>` +
      `We kindly request you to visit the DEI CMT portal at <a href='https://cmt.dei.ac.in'>https://cmt.dei.ac.in</a> to create your account using this email address and access the reviewer facilities.<br><br>` +
      `Further details regarding the assigned sessions, schedules, and coordination responsibilities will be shared through the conference portal or by the organizing team.<br><br>` +
      `We look forward to your support and valuable contribution to the successful organization of the conference.`,
  }),
  meta_reviewer: (name) => ({
    subject: `Invitation to Serve as a Meta-Reviewer – ${name}`,
    body:
      `Dear Sir/Ma'am,<br><br>` +
      `Greetings from the ${name} Organizing Committee.<br><br>` +
      `We are pleased to inform you that you have been invited to serve as a <b>Meta-Reviewer</b> for ${name}.<br><br>` +
      `We highly value your academic expertise and experience, and we believe that your contribution will be valuable in ensuring a fair, consistent, and high-quality paper evaluation process.<br><br>` +
      `As a Meta-Reviewer, you will be expected to review the feedback provided by the assigned reviewers, assess their recommendations, and provide an overall evaluation to assist the conference committee in making informed decisions regarding paper acceptance.<br><br>` +
      `We kindly request you to visit the DEI CMT portal at <a href='https://cmt.dei.ac.in'>https://cmt.dei.ac.in</a> to create your account using this email address and access the reviewer facilities.<br><br>` +
      `We look forward to your valuable contribution to maintaining the academic quality and integrity of the conference.`,
  }),
};

async function sendRoleInvitationEmail(email, role, conferenceId) {
  const conferenceRow = (await pool.query("select title from conferences where conference_id=$1", [conferenceId])).rows[0];
  const conferenceName = escapeHtml(conferenceRow?.title || "the conference");
  const { subject, body } = ROLE_INVITATION_EMAILS[role](conferenceName);
  return sendMail(email, subject, null, body);
}

function submissionDetailsBlock(label, items) {
  const rows = items
    .filter(([, value]) => value !== null && value !== undefined && value !== "")
    .map(([key, value]) => `<li><b>${key}:</b> ${value}</li>`)
    .join("");
  return `<b>${label}</b><ul>${rows}</ul>`;
}

const SUBMISSION_LIFECYCLE_EMAILS = {
  submission_created: ({ conferenceName, authorName, title, paperId, paperCode }) => ({
    subject: `Submission Confirmation – ${paperId} | ${conferenceName}`,
    body:
      `${greeting(authorName)}<br><br>` +
      `Greetings from the ${conferenceName} Organizing Committee.<br><br>` +
      `This email is to confirm that your paper has been successfully submitted to ${conferenceName}. The details of your submission are provided below:<br><br>` +
      submissionDetailsBlock("Submission Details", [["Paper Title", title], ["Paper ID", paperId], ["Paper Code", paperCode]]) +
      `<br><br>Please retain these details for future reference. The Paper ID can be used to identify your submission, while the Paper Code can be shared with your co-authors to enable them to join the paper through the DEI CMT portal.<br><br>` +
      `You may log in to the DEI CMT portal at <a href='https://cmt.dei.ac.in'>https://cmt.dei.ac.in</a> to view your submission details and track its progress.<br><br>` +
      `Please ensure that all the information provided in your submission is accurate and complete.<br><br>` +
      `We appreciate your interest in ${conferenceName} and look forward to your participation.`,
  }),
  submission_added_by_admin: ({ conferenceName, authorName, title, paperId, paperCode }) => ({
    subject: `Submission Confirmation – ${paperId} | ${conferenceName}`,
    body:
      `${greeting(authorName)}<br><br>` +
      `Greetings from the ${conferenceName} Organizing Committee.<br><br>` +
      `This email is to confirm that your paper has been submitted to ${conferenceName} on your behalf by the conference admin. The details of your submission are provided below:<br><br>` +
      submissionDetailsBlock("Submission Details", [["Paper Title", title], ["Paper ID", paperId], ["Paper Code", paperCode]]) +
      `<br><br>Please retain these details for future reference. The Paper ID can be used to identify your submission, while the Paper Code can be shared with your co-authors to enable them to join the paper through the DEI CMT portal.<br><br>` +
      `Please log in to the DEI CMT portal at <a href='https://cmt.dei.ac.in'>https://cmt.dei.ac.in</a> using this email address to view your submission status. If you do not already have an account, please create one using this same email address.<br><br>` +
      `Please ensure that all the information in your submission is accurate and complete. If any details need correction, please contact the conference organizing committee.<br><br>` +
      `We appreciate your interest in ${conferenceName} and look forward to your participation.`,
  }),
  submission_edited: ({ conferenceName, authorName, title, paperId, paperCode, updatedAt }) => ({
    subject: `Submission Updated Successfully – ${paperId} | ${conferenceName}`,
    body:
      `${greeting(authorName)}<br><br>` +
      `Greetings from the ${conferenceName} Organizing Committee.<br><br>` +
      `This email is to inform you that your submission has been successfully updated on the DEI CMT portal.<br><br>` +
      submissionDetailsBlock("Submission Details", [["Paper Title", title], ["Paper ID", paperId], ["Paper Code", paperCode], ["Last Updated On", updatedAt]]) +
      `<br><br>The latest changes have been saved successfully. You may log in to the DEI CMT portal at <a href='https://cmt.dei.ac.in'>https://cmt.dei.ac.in</a> to review the updated submission details.<br><br>` +
      `Thank you for your continued engagement with ${conferenceName}.`,
  }),
  submission_updated_by_admin: ({ conferenceName, authorName, title, paperId, paperCode, changes, remarks, updatedAt }) => ({
    subject: `Submission Updated by Conference Admin – Paper ID: ${paperId} | ${conferenceName}`,
    body:
      `${greeting(authorName)}<br><br>` +
      `Greetings from the ${conferenceName} Organizing Committee.<br><br>` +
      `This email is to inform you that your submission has been updated on the DEI CMT portal by the conference admin. The updated details of your submission are provided below:<br><br>` +
      submissionDetailsBlock("Submission Details", [
        ["Paper Title", title],
        ["Paper ID", paperId],
        ["Paper Code", paperCode],
        ["Changes Made", changes],
        ["Remarks", remarks ? remarks.replace(/\r?\n/g, "<br>") : remarks],
        ["Last Updated On", updatedAt],
      ]) +
      `<br><br>You may log in to the DEI CMT portal at <a href='https://cmt.dei.ac.in'>https://cmt.dei.ac.in</a> to review the updated submission details.<br><br>` +
      `If you believe any of these changes are incorrect, please contact the conference organizing committee.<br><br>` +
      `Thank you for your continued engagement with ${conferenceName}.`,
  }),
  desk_review_decision: ({ conferenceName, authorName, title, paperId, decision, remarks }) => ({
    subject: `Desk Review Decision – ${paperId} | ${conferenceName}`,
    body:
      `${greeting(authorName)}<br><br>` +
      `Greetings from the ${conferenceName} Organizing Committee.<br><br>` +
      `We would like to inform you that the desk review of your submission has been completed. The decision and relevant details are provided below.<br><br>` +
      submissionDetailsBlock("Submission Details", [["Paper Title", title], ["Paper ID", paperId], ["Desk Review Decision", decision], ["Remarks", remarks]]) +
      `<br><br>Please note, DESK ACCEPT means that your submission will be sent to the reviewers for Peer Review Process and DESK REJECT means that your paper will not be sent to the reviewers for Peer Review Process. The AI & Plagiariam report for your report may be available on your dashboard under the 'My Submissions' section.<br><br>`,
  }),
  peer_review_decision: ({ conferenceName, authorName, title, paperId, decision, reviewerComments }) => ({
    subject: `Paper Decision – ${paperId} | ${conferenceName}`,
    body:
      `${greeting(authorName)}<br><br>` +
      `Greetings from the ${conferenceName} Organizing Committee.<br><br>` +
      `We are writing to inform you that the peer review process for your submission to ${conferenceName} has been completed. The decision regarding your paper is provided below.<br><br>` +
      submissionDetailsBlock("Submission Details", [["Paper Title", title], ["Paper ID", paperId], ["Peer Review Decision", decision], ["Reviewer Comments", reviewerComments]]) +
      `<br><br>Please log in to the DEI CMT portal at <a href='https://cmt.dei.ac.in'>https://cmt.dei.ac.in</a> to view the complete decision, reviewer feedback, and any further instructions.<br><br>` +
      `If your paper has been accepted subject to revisions, please carefully review the comments and submit the revised manuscript within the specified deadline. If your paper has been accepted, further instructions regarding presentation and other conference requirements will be communicated through the portal, as applicable.<br><br>` +
      `We appreciate your contribution to ${conferenceName} and thank you for your interest in the conference.`,
  }),
  certificate_available: ({ conferenceName, authorName, title, paperId, certificateType, fileUrl }) => ({
    subject: `Certificate for ${paperId} – ${conferenceName}`,
    body:
      `${greeting(authorName)}<br><br>` +
      `Greetings from the ${conferenceName} Organizing Committee.<br><br>` +
      `We are pleased to inform you that your certificate for ${conferenceName} is now available for download through the DEI CMT portal.<br><br>` +
      submissionDetailsBlock("Certificate Details", [["Paper Title", title], ["Paper ID", paperId], ["Certificate Type", certificateType]]) +
      `<br><br><a href="${fileUrl}">Download Certificate</a><br><br>` +
      `You may also log in to the DEI CMT portal at <a href='https://cmt.dei.ac.in'>https://cmt.dei.ac.in</a> and navigate to the relevant section to view and download your certificate.<br><br>` +
      `We appreciate your participation in ${conferenceName} and hope the conference has been a valuable academic experience for you.`,
  }),
};

// event-specific raw params are escaped here (except authorName, which
// greeting() already escapes) so every call site can pass plain DB values.
async function sendSubmissionLifecycleEmail(email, event, rawParams, cc) {
  const params = { authorName: rawParams.authorName };
  for (const [key, value] of Object.entries(rawParams)) {
    if (key === "authorName") continue;
    params[key] = typeof value === "string" ? escapeHtml(value) : value;
  }
  const { subject, body } = SUBMISSION_LIFECYCLE_EMAILS[event](params);
  return sendMail(email, subject, null, body, cc);
}


const schema = new passwordValidator();

// Multer error handler middleware
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    const referer = req.get('referer') || '';

    if (err.code === 'LIMIT_FILE_SIZE') {
      if (referer.includes('/invitee')) {
        return res.redirect('/invitee/dashboard?message=Error: File size exceeds 4MB limit. Please upload a smaller file.');
      } else {
        return res.redirect('/dashboard?message=Error: File size exceeds 4MB limit. Please upload a smaller file.');
      }
    } else if (err.code === 'LIMIT_PART_COUNT') {
      if (referer.includes('/invitee')) {
        return res.redirect('/invitee/dashboard?message=Error: Too many file parts. Please try again.');
      } else {
        return res.redirect('/dashboard?message=Error: Too many file parts. Please try again.');
      }
    }

    if (referer.includes('/invitee')) {
      return res.redirect(`/invitee/dashboard?message=Error: ${encodeURIComponent(err.message)}`);
    } else {
      return res.redirect(`/dashboard?message=Error: ${encodeURIComponent(err.message)}`);
    }
  }

  next(err);
});

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});


app.get("/login",async(req,res)=>{
  return res.redirect("/login/user")
})

const port = process.env.PORT || 3000;
app.use(bodyParser.urlencoded({ extended: true }));
app.use(bodyParser.json());
app.use(cookieParser());

// SEC-006 (security-audit/*): replaces the 3 manually-set headers below
// with Helmet, keeping the same values (X-Content-Type-Options,
// Referrer-Policy, X-Frame-Options) plus adding a real CSP and HSTS, which
// didn't exist before at all.
//
// The CSP's script-src/style-src allow 'unsafe-inline': this app's views
// use inline <script> blocks, inline style="" attributes, and inline
// onclick handlers extensively (dozens of files), and the FontAwesome kit
// script (kit.fontawesome.com) injects its own <style> tag at runtime with
// no nonce support - retrofitting nonces/hashes across all of that in one
// pass would be the "blindly enable a restrictive policy that breaks the
// application" outcome this fix is specifically meant to avoid. This is a
// deliberate, documented trade-off, not an oversight: even with
// 'unsafe-inline' for script/style, the CSP still meaningfully restricts
// which *external* origins can be loaded as scripts, styles, fonts, or
// images (blocking an XSS payload from pulling in a malicious third-party
// script), and object-src/frame-ancestors/base-uri are fully enforced
// regardless. Every origin below was found by scanning the actual <script
// src>/<link href> tags in views/ and public/ - nothing was added
// speculatively.
const CSP_DIRECTIVES = {
  defaultSrc: ["'self'"],
  scriptSrc: ["'self'", "'unsafe-inline'", "https://cdn.jsdelivr.net", "https://cdn.startbootstrap.com", "https://kit.fontawesome.com"],
  // Helmet's own built-in default (script-src-attr 'none') still applies to
  // any directive not explicitly listed here, even though scriptSrc above
  // already allows 'unsafe-inline' - confirmed by rendering the actual
  // header this config produces, not assumed. Without this, that default
  // silently overrides the 'unsafe-inline' above specifically for inline
  // event handler attributes (onclick=, onsubmit=, ...), which this app
  // uses extensively (dozens of files) and which the comment above already
  // says is an accepted trade-off - so it must be stated here too.
  scriptSrcAttr: ["'unsafe-inline'"],
  styleSrc: ["'self'", "'unsafe-inline'", "https://cdn.jsdelivr.net", "https://fonts.googleapis.com", "https://kit.fontawesome.com"],
  fontSrc: ["'self'", "https://cdn.jsdelivr.net", "https://fonts.gstatic.com", "https://kit.fontawesome.com", "data:"],
  imgSrc: ["'self'", "data:", "https://res.cloudinary.com"],
  connectSrc: ["'self'", "https://kit.fontawesome.com"],
  objectSrc: ["'none'"],
  baseUri: ["'self'"],
  frameAncestors: ["'self'"],
  // Without frameSrc, CSP falls back to childSrc, then to defaultSrc
  // ('self') - which silently blocked the reviewer page's own
  // <iframe src="..."> from ever loading a submission's paper from
  // Cloudinary, regardless of which Cloudinary URL style was used
  // (confirmed directly - see getSignedPaperUrl's comment).
  frameSrc: ["'self'", "https://res.cloudinary.com"],
};

app.use(helmet({
  contentSecurityPolicy: { directives: CSP_DIRECTIVES },
  referrerPolicy: { policy: "strict-origin-when-cross-origin" },
  frameguard: { action: "sameorigin" },
  // Only ever sent over an actual HTTPS connection in production - an HTTP
  // deployment (e.g. plain local dev) must never tell browsers to force
  // HTTPS it doesn't have. No includeSubDomains/preload: those commit every
  // subdomain to HTTPS forever, which hasn't been verified here.
  hsts: process.env.NODE_ENV === "production" ? { maxAge: 15552000 } : false,
  // crossOriginEmbedderPolicy (COEP) defaults to requiring every
  // cross-origin resource to opt in via CORS/CORP - aimed at
  // cross-origin-isolated apps (SharedArrayBuffer etc.) this one has no use
  // for, and risks silently blocking one of the CDN script/style loads
  // above if that CDN response doesn't send the exact header COEP expects.
  // Left off rather than risk that for a protection this app doesn't need.
  // crossOriginResourcePolicy (governs who can embed *this app's own*
  // responses) is left at Helmet's default - it doesn't affect this app's
  // own outbound CDN requests either way.
  crossOriginEmbedderPolicy: false,
}));
app.use(express.static(path.join(rootDir, "public")));
app.set("view engine", "ejs");
app.use("/static", express.static(path.join(rootDir, "public")));

app.set("views", path.join(rootDir, "views"));
let redisClient = null;

// NOTE: this app now deploys as a single persistent server process (no
// longer Vercel serverless - see Procfile), so this connects exactly once,
// for the life of that one process. The VERCEL env var name is legacy; it
// now just means "lightweight/test mode" (see test/authz.test.mjs and
// test/security-smoke.test.mjs, which set it to skip Redis and run without
// a database) and is never set in normal/dev/production operation.
if (process.env.VERCEL !== "1" && process.env.REDIS_HOST && process.env.REDIS_PORT) {
  const client = createClient({
    username: process.env.REDIS_USERNAME,
    password: process.env.REDIS_PASSWORD,
    socket: {
      host: process.env.REDIS_HOST,
      port: process.env.REDIS_PORT,
      // REL-04 (security-audit/PRODUCTION_RELIABILITY.md, "R4"): bounded,
      // explicit reconnection instead of relying on the client library's
      // own default - capped exponential backoff (max 30s between
      // attempts). Every call site already guards with `if (redisClient)`
      // and its own try/catch (rate limiting, caching, cooldowns all fall
      // back to safe defaults), so retrying forever costs nothing while
      // disconnected - at most one connection attempt every 30s.
      //
      // This used to give up for good after 10 attempts (~17s total) -
      // found in production after a transient DNS failure
      // (getaddrinfo EAI_AGAIN for the Redis hostname, likely a brief
      // network blip, not the instance actually being down) outlasted
      // that window and left the app in degraded mode permanently, long
      // after Redis itself had recovered, until a manual restart. A dead
      // Redis doesn't need to be protected from retries that are this
      // cheap and this infrequent - what actually needs protecting
      // against is a transient outage becoming a permanent one.
      reconnectStrategy: (retries) => Math.min(retries * 300, 30000),
      // STAB-003 (SERVER_STABILITY_AUDIT_REPORT.md): the initial
      // `await client.connect()` below runs before app.listen() - with no
      // bound here, a host that accepts the TCP connection but never
      // completes the handshake (a silently-dropping firewall, a stale/
      // misrouted DNS entry) could hang that await forever, meaning the
      // server never starts serving ANY request at all. This is a
      // library-native option (not a manual Promise.race, which wouldn't
      // actually cancel the underlying connection attempt) - connect()
      // rejects once this elapses, which the existing try/catch below
      // already turns into the normal degraded-mode fallback.
      connectTimeout: 5000,
    },
    // STAB-006 (SERVER_STABILITY_AUDIT_REPORT.md): applies to every
    // command issued through this client (rate limiting, login lockout,
    // dashboard caching, cooldowns) without touching each of their call
    // sites individually. A connected-but-wedged Redis (not disconnected -
    // still holding the TCP connection open, just unresponsive) previously
    // had no bound at all here, so a command could hang indefinitely
    // instead of hitting the in-memory fallback those call sites already
    // have ready for the rejection case. This is the client library's own
    // command-timeout mechanism (CommandOptions.timeout), which cancels
    // the pending command cleanly - not a Promise.race that would leave
    // the original command dangling in the queue.
    commandOptions: { timeout: 3000 },
  });

  client.on("error", (err) => console.log("Redis Client Error", err));

  try {
    await client.connect();
    redisClient = client;
  } catch (err) {
    console.warn("Redis unavailable; falling back to session/rate-limit bypass.", err.message);
  }
}

// Session middleware must be registered before passport.session()
const sessionSecret = process.env.SESSION_SECRET || process.env.JWT_SECRET;
const sessionOptions = {
  secret: sessionSecret,
  resave: false,
  saveUninitialized: false,
  cookie: {
    secure: process.env.NODE_ENV === "production", // Must be true if you are using HTTPS via Nginx
    httpOnly: true,
    maxAge: 1000 * 60 * 60 * 24 // 1 day expiration
  }
};

if (redisClient) {
  sessionOptions.store = new RedisStore({ client: redisClient });
}

app.use(session(sessionOptions));

// SEC-005 (security-audit/*): CSRF defense-in-depth on top of the existing
// SameSite=Strict cookies. attachCsrfToken/injectCsrfIntoForms run on every
// request (cheap, and needed so every rendered page's forms carry a token);
// verifyCsrfToken only rejects state-changing requests, and only once the
// test harness's non-browser callers have had a chance to opt out (see its
// own SKIP_AUTOLISTEN guard below).
app.use(attachCsrfToken);
app.use(injectCsrfIntoForms);
if (process.env.SKIP_AUTOLISTEN !== "1") {
  app.use(verifyCsrfToken);
}

app.use(passport.initialize());
app.use(passport.session());

function getAccessTokenFromRequest(req) {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    return authHeader.split(" ")[1];
  }

  return req.cookies.access_token || req.cookies.token || null;
}

// Additional hardening alongside SEC-001/002/003: every jwt.verify() call
// below now explicitly restricts to HS256 (the only algorithm this app
// ever signs with - a plain string secret, never an RSA key pair). The
// jsonwebtoken library already refuses an unsigned ("none") token and
// wouldn't accidentally treat this app's HMAC secret as an RSA public key
// on its own, so this wasn't an active bypass - it's defense-in-depth
// against the library's own defaults ever changing.
const JWT_ALGORITHMS = ["HS256"];

function verifyAccessToken(token) {
  return assertTokenType(jwt.verify(
    token,
    process.env.JWT_ACCESS_TOKEN_SECRET || process.env.JWT_SECRET,
    { algorithms: JWT_ALGORITHMS }
  ), "access");
}

function setAccessTokenCookies(res, accessToken) {
  const cookieOptions = {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    maxAge: 15 * 60 * 1000,
  };

  res.cookie("access_token", accessToken, cookieOptions);
 
}

function getChairAccessTokenFromRequest(req) {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    return authHeader.split(" ")[1];
  }

  return req.cookies.chair_access_token || req.cookies.ChairToken || null;
}

function verifyChairAccessToken(token) {
  // Prefer the dedicated access token secret, fall back to legacy JWT_SECRET for compatibility
  const secret = process.env.JWT_ACCESS_TOKEN_SECRET || process.env.JWT_SECRET;
  return assertTokenType(jwt.verify(token, secret, { algorithms: JWT_ALGORITHMS }), "chair");
}

function setChairTokenCookies(res, accessToken, refreshToken) {
  const accessCookieOptions = {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    maxAge: 15 * 60 * 1000,
  };

  const refreshCookieOptions = {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    maxAge: 7 * 24 * 60 * 60 * 1000,
  };

  res.cookie("chair_access_token", accessToken, accessCookieOptions);
  res.cookie("chair_refresh_token", refreshToken, refreshCookieOptions);
}

async function refreshUserSessionFromCookie(req, res) {
  const refreshToken = req.cookies.refresh_token;

  if (!refreshToken) {
    return null;
  }

  try {
    jwt.verify(
      refreshToken,
      process.env.JWT_REFRESH_TOKEN_SECRET || process.env.JWT_SECRET,
      { algorithms: JWT_ALGORITHMS }
    );
    assertTokenType(jwt.decode(refreshToken), "refresh");

    const refreshTokenHash = crypto
      .createHash("sha256")
      .update(refreshToken)
      .digest("hex");

    const sessionResult = await pool.query(
      `
      SELECT * FROM sessions
      WHERE refresh_token_hash = $1
      AND is_revoked = FALSE
      AND expires_at > NOW()
      `,
      [refreshTokenHash]
    );

    const session = sessionResult.rows[0];

    if (!session) {
      return null;
    }

    const userResult = await pool.query(
      `SELECT email, name, id, role FROM users WHERE id = $1 LIMIT 1`,
      [session.user_id]
    );

    const user = userResult.rows[0];

    if (!user) {
      return null;
    }

    const conferenceRolesDict = await loadConferenceRoles(user.email);

// 5. Sign the JWT with the nested dictionary
const accessToken = jwt.sign(
  {
    typ: "access", email: user.email,
    name: user.name,
    user_id: user.id,
    role: user.role,
    roles: conferenceRolesDict, // <-- Attached as a dictionary object
  },

      process.env.JWT_ACCESS_TOKEN_SECRET || process.env.JWT_SECRET,
      {
        expiresIn: "15m",
      }
    
    );

    setAccessTokenCookies(res, accessToken);

    return {
      email: user.email,
      name: user.name,
      user_id: user.id,
      role: user.role,
      roles: conferenceRolesDict,
    };
  } catch (err) {
    return null;
  }
}

async function refreshChairSessionFromCookie(req, res) {
  const refreshToken = req.cookies.chair_refresh_token;

  if (!refreshToken) {
    return null;
  }

  try {
    jwt.verify(
      refreshToken,
      process.env.JWT_REFRESH_TOKEN_SECRET || process.env.JWT_SECRET,
      { algorithms: JWT_ALGORITHMS }
    );
    assertTokenType(jwt.decode(refreshToken), "refresh");

    const refreshTokenHash = crypto
      .createHash("sha256")
      .update(refreshToken)
      .digest("hex");

    const sessionResult = await pool.query(
      `
      SELECT * FROM chair_sessions
      WHERE refresh_token_hash = $1
      AND is_revoked = FALSE
      AND expires_at > NOW()
      `,
      [refreshTokenHash]
    );

    const session = sessionResult.rows[0];

    if (!session) {
      return null;
    }

    const chairResult = await pool.query(
      `SELECT user_id, email, name FROM chairs WHERE user_id = $1 LIMIT 1`,
      [session.chair_id]
    );

    const chair = chairResult.rows[0];

    if (!chair) {
      return null;
    }

    const accessToken = jwt.sign(
      {
        typ: "chair", email: chair.email,
        name: chair.name,
        user_id: chair.user_id,
        role: "chair",
      },
      process.env.JWT_ACCESS_TOKEN_SECRET || process.env.JWT_SECRET,
      {
        expiresIn: "15m",
      }
    );

    setChairTokenCookies(res, accessToken, refreshToken);

    return {
      email: chair.email,
      name: chair.name,
      user_id: chair.user_id,
      role: "chair",
    };
  } catch (err) {
    return null;
  }
}

// Middleware functions for authentication
async function checkAuth(req, res, next) {
  const token = getAccessTokenFromRequest(req);

  if (token) {
    try {
      const decoded = verifyAccessToken(token);
      req.user = decoded;
      res.locals.user = decoded;
      return next();
    } catch (err) {
      // Fall through to refresh-token recovery below.
    }
  }

  const refreshedUser = await refreshUserSessionFromCookie(req, res);

  if (refreshedUser) {
    req.user = refreshedUser;
    res.locals.user = refreshedUser;
    return next();
  }

  return res.redirect("/login/user");
}

async function checkChairAuth(req, res, next) {
  try {
    const chairToken = getChairAccessTokenFromRequest(req);

    if (chairToken) {
      try {
        const decoded = verifyChairAccessToken(chairToken);
        req.user = decoded;
        res.locals.user = decoded;
        return next();
      } catch (err) {
        // Fall through to refresh-token recovery below.
      }
    }

    const refreshedChair = await refreshChairSessionFromCookie(req, res);

    if (refreshedChair) {
      req.user = refreshedChair;
      res.locals.user = refreshedChair;
      return next();
    }

    return res.redirect("/login/user");
  } catch (err) {
    console.error("checkChairAuth error:", err);
    return res.redirect("/login/user");
  }
}

async function checkAuthOrChair(req, res, next) {
  try {
    const chairToken = getChairAccessTokenFromRequest(req);
    const token = getAccessTokenFromRequest(req);
    
    if (chairToken) {
      try {
        req.user = verifyChairAccessToken(chairToken);
        res.locals.user = req.user;
        return next();
      } catch (err) {
        const refreshedChair = await refreshChairSessionFromCookie(req, res);

        if (refreshedChair) {
          req.user = refreshedChair;
          res.locals.user = refreshedChair;
          return next();
        }
      }
    }

    if (token) {
      try {
        req.user = verifyAccessToken(token);
        res.locals.user = req.user;
        return next();
      } catch (err) {
        const refreshedUser = await refreshUserSessionFromCookie(req, res);

        if (refreshedUser) {
          req.user = refreshedUser;
          res.locals.user = refreshedUser;
          return next();
        }
      }
    }

    if (!token && !chairToken) {
      return res.redirect("/login/user");
    }

    return res.redirect("/login/user");
  } catch (err) {
    console.error("checkAuthOrChair error:", err);
    return res.redirect("/login/user");
  }
}
app.use((req, res, next) => {
  const token = getAccessTokenFromRequest(req);

    if (!token) {
        req.user = null;
    res.locals.user = null;
        return next();
    }

    try {
    const decoded = verifyAccessToken(token);

        req.user = decoded; // attach user to request
        res.locals.user = decoded; // optional for EJS partials

    } catch (err) {
        req.user = null;
    res.locals.user = null;
    }

    next();
});


// Missing deadline = closed (fail closed); otherwise closed once the IST date is past the deadline
function deadlineClosed(deadlineValue) {
  const deadline = formatDateISO(deadlineValue);
  return !deadline || getCurrentDateIST() > deadline;
}

// Bounded in-memory limiter for authentication-sensitive POSTs. Used only when Redis is unavailable.
const authAttempts = new Map();
const AUTH_WINDOW_MS = 15 * 60 * 1000;
// TEMPORARY (2026-12-22): was 10. The proxy in front of the production server
// hides the visitors' addresses, so all of them share this one count (and
// MAX_ALLOWED_REQ below). Restore both once the real addresses arrive.
const AUTH_MAX_ATTEMPTS = 100;
const AUTH_MAX_KEYS = 10000;
async function authRateLimitMemory(req, res, next) {
  // Same test-only reasoning as the global rate limiter above - see its
  // comment. This one is keyed by path+IP too, so concurrently-running
  // test files sharing 127.0.0.1 and the same real Redis can trip it just
  // as easily.
  if (process.env.SKIP_AUTOLISTEN === "1") {
    return next();
  }
  if (redisClient) {
    try {
      const key = "authrl:" + req.path + ":" + req.ip;
      const attempts = await redisClient.incr(key);
      if (attempts === 1) await redisClient.expire(key, Math.ceil(AUTH_WINDOW_MS / 1000));
      if (attempts > AUTH_MAX_ATTEMPTS) {
        return res.status(429).send("Too Many Requests!");
      }
      return next();
    } catch (err) {
      console.warn("Auth rate limit: Redis unavailable, using in-memory fallback.", err.message);
    }
  }
  const now = Date.now();
  if (authAttempts.size >= AUTH_MAX_KEYS) {
    for (const [key, entry] of authAttempts) {
      if (entry.resetAt <= now) authAttempts.delete(key);
    }
    if (authAttempts.size >= AUTH_MAX_KEYS) authAttempts.clear();
  }
  const key = req.path + "|" + req.ip;
  let entry = authAttempts.get(key);
  if (!entry || entry.resetAt <= now) {
    entry = { count: 0, resetAt: now + AUTH_WINDOW_MS };
    authAttempts.set(key, entry);
  }
  entry.count += 1;
  if (entry.count > AUTH_MAX_ATTEMPTS) {
    return res.status(429).send("Too Many Requests!");
  }
  return next();
}

// SEC-003 (security-audit/*): authRateLimitMemory above is keyed only by
// source IP - an attacker spreading requests across many IP addresses (a
// botnet, a rotating-proxy service) is not slowed down at all, since no
// single IP ever crosses that limit. This adds a second, account-keyed
// limiter alongside it (not instead of it - the IP-keyed one still stops a
// single source from targeting many accounts) for routes where the
// request itself names a target account: normalizes the email the same
// way login/cache lookups already do (trim + lowercase, so "Foo@x.com" and
// "foo@x.com " can't be used to dodge the count), uses Redis's INCR (atomic
// - two concurrent requests can never both observe the same post-increment
// count) plus EXPIRE ... NX (only sets the window's expiry the first time,
// so a retried/crashed request can't keep extending it), and is bounded -
// it auto-clears after the window, never a standing lockout an attacker
// could use to deny a real user access to their own account. `identity` is
// looked up fresh per request (not just req.body.email) so it still works
// for routes like /update-password where the account is only known after
// resolving a token.
const ACCOUNT_RATE_WINDOW_SECONDS = 15 * 60;
const ACCOUNT_RATE_MAX_ATTEMPTS = 5;
const accountRateAttemptsMemory = new Map();
const ACCOUNT_RATE_MAX_KEYS = 10000;
function normalizeAccountIdentity(value) {
  return String(value || "").trim().toLowerCase();
}
function accountRateLimit(getIdentity) {
  return async function (req, res, next) {
    if (process.env.SKIP_AUTOLISTEN === "1") return next();

    const identity = normalizeAccountIdentity(await getIdentity(req));
    if (!identity) return next(); // nothing to key on - the IP-keyed limiter still applies

    const key = `acctrl:${req.path}:${identity}`;

    if (redisClient) {
      try {
        const attempts = await redisClient.incr(key);
        if (attempts === 1) {
          await redisClient.expire(key, ACCOUNT_RATE_WINDOW_SECONDS, "NX");
        }
        if (attempts > ACCOUNT_RATE_MAX_ATTEMPTS) {
          // Same generic message as the IP-keyed limiter - this must never
          // reveal whether the identity (e.g. an email address) is a real,
          // registered account.
          return res.status(429).send("Too Many Requests!");
        }
        return next();
      } catch (err) {
        console.warn("Account rate limit: Redis unavailable, using in-memory fallback.", err.message);
      }
    }

    const now = Date.now();
    if (accountRateAttemptsMemory.size >= ACCOUNT_RATE_MAX_KEYS) {
      for (const [k, entry] of accountRateAttemptsMemory) {
        if (entry.resetAt <= now) accountRateAttemptsMemory.delete(k);
      }
      if (accountRateAttemptsMemory.size >= ACCOUNT_RATE_MAX_KEYS) accountRateAttemptsMemory.clear();
    }
    let entry = accountRateAttemptsMemory.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + ACCOUNT_RATE_WINDOW_SECONDS * 1000 };
      accountRateAttemptsMemory.set(key, entry);
    }
    entry.count += 1;
    if (entry.count > ACCOUNT_RATE_MAX_ATTEMPTS) {
      return res.status(429).send("Too Many Requests!");
    }
    return next();
  };
}

// BL-04 (security-audit/COMPLETE_FINDINGS_REGISTER.md): the bulk
// certificate-generation route, the three Excel-export routes, and the
// bulk email-alert route had no rate limiting beyond the blunt global
// per-IP limiter (which does nothing to stop one authenticated chair from
// repeatedly triggering an expensive operation on their own conference).
// This is deliberately per (operation, conference, account) rather than
// per-IP - the global limiter already covers the IP dimension, and keying
// on the account too means rotating source IPs doesn't help bypass it.
// Same bounded in-memory/Redis-fallback architecture as
// authRateLimitMemory above, reused rather than introducing a new
// mechanism.
const conferenceOpAttempts = new Map();
const CONFERENCE_OP_MAX_KEYS = 10000;
function conferenceOperationCooldown(operationName, cooldownSeconds) {
  return async function (req, res, next) {
    if (process.env.SKIP_AUTOLISTEN === "1") return next();

    const conferenceId = req.params.id || "unknown";
    const account = (req.user && req.user.email) || req.ip;
    const key = `conferenceop:${operationName}:${conferenceId}:${account}`;

    if (redisClient) {
      try {
        const setResult = await redisClient.set(key, "1", { NX: true, EX: cooldownSeconds });
        if (setResult === null) {
          return res.status(429).send("This operation was just run for this conference - please wait a few seconds and try again.");
        }
        return next();
      } catch (err) {
        console.warn("Conference operation cooldown: Redis unavailable, using in-memory fallback.", err.message);
      }
    }

    const now = Date.now();
    if (conferenceOpAttempts.size >= CONFERENCE_OP_MAX_KEYS) {
      for (const [k, resetAt] of conferenceOpAttempts) {
        if (resetAt <= now) conferenceOpAttempts.delete(k);
      }
      if (conferenceOpAttempts.size >= CONFERENCE_OP_MAX_KEYS) conferenceOpAttempts.clear();
    }
    const resetAt = conferenceOpAttempts.get(key);
    if (resetAt && resetAt > now) {
      return res.status(429).send("This operation was just run for this conference - please wait a few seconds and try again.");
    }
    conferenceOpAttempts.set(key, now + cooldownSeconds * 1000);
    return next();
  };
}

// Account lockout: 3 failed login attempts locks that account (not just that
// IP) out of logging in for 5 minutes. Separate from authRateLimitMemory
// above, which throttles total login *requests* per IP+route; this tracks
// *failures* per account, since the concern here is credential-stuffing /
// brute-forcing one specific account, which can come from many different
// IPs. Keyed by "scope" (user vs chair) + lowercased email, so the two
// separate credential stores never collide on the same email string.
const LOGIN_LOCKOUT_MAX_ATTEMPTS = 3;
const LOGIN_LOCKOUT_SECONDS = 5 * 60;
const loginAttemptsMemory = new Map(); // fallback when Redis is unavailable
const loginLockoutsMemory = new Map();

function loginLockoutKeys(scope, email) {
  const id = scope + ":" + String(email || "").trim().toLowerCase();
  return { failKey: "loginfail:" + id, lockKey: "loginlock:" + id };
}

// Returns the number of seconds left on this account's lockout (0 if it
// isn't locked), so the login page can show an accurate countdown rather
// than always assuming the full 5 minutes - the account may already be
// partway through its lockout when this is checked.
async function getLoginLockRemainingSeconds(scope, email) {
  const { lockKey } = loginLockoutKeys(scope, email);
  if (redisClient) {
    try {
      const ttl = await redisClient.ttl(lockKey);
      return ttl > 0 ? ttl : 0;
    } catch (err) {
      console.warn("Login lockout check: Redis unavailable, using in-memory fallback.", err.message);
    }
  }
  const entry = loginLockoutsMemory.get(lockKey);
  if (entry && entry.until > Date.now()) return Math.ceil((entry.until - Date.now()) / 1000);
  if (entry) loginLockoutsMemory.delete(lockKey);
  return 0;
}

// Call after a failed password check. Locks the account once the attempt
// count reaches LOGIN_LOCKOUT_MAX_ATTEMPTS. Returns the lockout's remaining
// seconds if this failure just triggered it, 0 otherwise.
async function recordFailedLogin(scope, email) {
  const { failKey, lockKey } = loginLockoutKeys(scope, email);
  if (redisClient) {
    try {
      const attempts = await redisClient.incr(failKey);
      if (attempts === 1) await redisClient.expire(failKey, LOGIN_LOCKOUT_SECONDS);
      if (attempts >= LOGIN_LOCKOUT_MAX_ATTEMPTS) {
        await redisClient.set(lockKey, "1", { EX: LOGIN_LOCKOUT_SECONDS });
        await redisClient.del(failKey);
        return LOGIN_LOCKOUT_SECONDS; // just got locked out
      }
      return 0;
    } catch (err) {
      console.warn("Login lockout record: Redis unavailable, using in-memory fallback.", err.message);
    }
  }
  const now = Date.now();
  let entry = loginAttemptsMemory.get(failKey);
  if (!entry || entry.resetAt <= now) {
    entry = { count: 0, resetAt: now + LOGIN_LOCKOUT_SECONDS * 1000 };
    loginAttemptsMemory.set(failKey, entry);
  }
  entry.count += 1;
  if (entry.count >= LOGIN_LOCKOUT_MAX_ATTEMPTS) {
    loginLockoutsMemory.set(lockKey, { until: now + LOGIN_LOCKOUT_SECONDS * 1000 });
    loginAttemptsMemory.delete(failKey);
    return LOGIN_LOCKOUT_SECONDS;
  }
  return 0;
}

// Redirect target for a locked-out login attempt. Carries the exact
// remaining seconds (not just a static message) so the login page can run a
// live, non-dismissable countdown - see partials/header copy.ejs.
function loginLockedRedirect(seconds) {
  return "/login/user?locked=1&seconds=" + encodeURIComponent(seconds);
}

// Call after a successful login, so a later unrelated failure doesn't
// inherit a stale attempt count.
async function clearLoginAttempts(scope, email) {
  const { failKey, lockKey } = loginLockoutKeys(scope, email);
  if (redisClient) {
    try {
      await redisClient.del(failKey);
      await redisClient.del(lockKey);
      return;
    } catch (err) {
      console.warn("Login lockout clear: Redis unavailable, using in-memory fallback.", err.message);
    }
  }
  loginAttemptsMemory.delete(failKey);
  loginLockoutsMemory.delete(lockKey);
}

// Global per-IP request limit (abuse/scraping backstop, not a precise
// per-user budget). Previously 50 req/60s - fine behind Vercel's
// per-invocation isolation, but this app is now a single persistent server
// serving everyone from one process, and the key is just the raw IP: anyone
// behind a shared IP (campus/office NAT, a mobile carrier, a VPN exit node)
// shares one budget across every one of their users. 50/min was easily
// exhausted by one active user, let alone several sharing an IP. Raised to
// a much more generous ceiling that still meaningfully blocks scripted
// abuse from a single address.
const MAX_ALLOWED_REQ = 3000; // TEMPORARY: was 300, see AUTH_MAX_ATTEMPTS
const MAX_TIME = 60;

// How long the "conferences" list and a user's "My Submissions" list stay
// cached before they expire on their own. Every mutation that changes this
// data already invalidates the relevant key immediately (see
// invalidateConferenceSubmissionCache and the "conferences" cache dels), so
// this TTL is a safety net, not the primary freshness mechanism - it just
// bounds how stale a read could ever be if some future code path forgets to
// invalidate. Kept short for that reason rather than the hour it used to be.
const DATA_CACHE_TTL_SECONDS = 300;





// Vercel is a single trusted proxy hop: only trust the last X-Forwarded-For entry it appends
app.set('trust proxy', 1);

app.use(async (req, res, next) => {
  // SKIP_AUTOLISTEN (test-only - see the module-level app.listen below) also
  // means this request is coming from one of many concurrently-running
  // test files, all of which appear as the same client IP (127.0.0.1) and
  // share the same real Redis instance. Without this, their combined
  // request volume routinely trips this limiter and fails unrelated tests
  // with a 429 - never a real concern in production, where SKIP_AUTOLISTEN
  // is never set.
  if (!redisClient || process.env.SKIP_AUTOLISTEN === "1") {
    return next();
  }

  try {
    const key = "reqrl:" + req.ip; // namespaced so it can't collide with any other key

    const request = await redisClient.incr(key);

    if (request === 1) {
      await redisClient.expire(key, MAX_TIME);
    }

    if (request > MAX_ALLOWED_REQ) {
      return res.status(429).send("Too Many Requests!");
    }

    next();
  } catch (err) {
    console.warn("Rate limit unavailable; continuing without Redis.", err.message);
    next();
  }
});


app.get("/", async (req, res) => {
  const message = req.query.message || null;

  try {
    const result = await pool.query("SELECT * FROM conferences");
    const data = result.rows;
    
    // Format dates to dd-mm-yyyy
    const formattedData = data.map(conference => {
      const formatDate = (dateString) => {
        if (!dateString) return dateString;
        const date = new Date(dateString);
        const day = String(date.getUTCDate()).padStart(2, '0');
        const month = String(date.getUTCMonth() + 1).padStart(2, '0');
        const year = date.getUTCFullYear();
        return `${day}-${month}-${year}`;
      };

      return {
        ...conference,
        conference_start_date: formatDate(conference.conference_start_date),
        conference_end_date: formatDate(conference.conference_end_date),
        full_paper_submission: formatDate(conference.full_paper_submission),
        acceptance_notification: formatDate(conference.acceptance_notification),
        camera_ready_paper_submission: formatDate(conference.camera_ready_paper_submission)
      };
    });
    
    return res.render("home.ejs", { conferences: formattedData, message: message, user: req.user });
  } catch (err) {
    console.error("Home page load failed:", err);
    return res.status(200).render("home.ejs", { conferences: [], message: message, user: req.user });
  }
});









// REL-06 (security-audit/COMPLETE_FINDINGS_REGISTER.md): "/" is a
// deliberate liveness-only check (it catches its own DB errors and still
// returns 200 with an empty conference list, so the process stays "alive"
// even when the database is unreachable - that's its intended, unchanged
// behavior as documented in the Dockerfile). This is a separate readiness
// check: a lightweight `SELECT 1` that returns 503 if Postgres isn't
// reachable, so an orchestrator can tell "process is up" apart from
// "process can actually serve real requests" instead of routing traffic to
// a container that's alive but failing nearly everything. Redis is
// reported but never fails readiness - the app is designed to run without
// it (degraded, not down). No schema/query details are ever included in
// the response, only up/down booleans.
app.get("/healthz/ready", async (req, res) => {
  let dbReady = false;
  try {
    await pool.query("SELECT 1");
    dbReady = true;
  } catch (err) {
    console.error("Readiness check: database unreachable:", err.message);
  }

  let redisReady = false;
  if (redisClient) {
    try {
      await redisClient.ping();
      redisReady = true;
    } catch (err) {
      console.error("Readiness check: Redis unreachable:", err.message);
    }
  }

  const status = dbReady ? 200 : 503;
  return res.status(status).json({
    status: dbReady ? "ready" : "not ready",
    database: dbReady,
    redis: redisClient ? redisReady : "not configured",
  });
});

app.get("/reviewer/dashboard", checkAuth, async (req, res) => {
  if (!hasAnyConferenceRole(req.user, "reviewer")) {
    return res.redirect("/dashboard?message=Reviewer role not found in your current session. If a chair has just assigned you as a reviewer, please log out and log back in. If you think this is an error, please reach out to the conference chair.");
  }

  try {
    // Helper function to format dates
    const formatDate = (dateString) => {
      if (!dateString) return dateString;
      const date = new Date(dateString);
      const day = String(date.getUTCDate()).padStart(2, '0');
      const month = String(date.getUTCMonth() + 1).padStart(2, '0');
      const year = date.getUTCFullYear();
      return `${day}-${month}-${year}`;
    };

    // Fetch all tracks
    const trackResult = await pool.query(`SELECT t.*, g.group_name AS track_group_name FROM conference_tracks t LEFT JOIN conference_groups g ON g.group_id = t.group_id`);
    const tracks = trackResult.rows;

    // Filter reviewer tracks
    const reviewerTracks = tracks.filter(
      (track) =>
        Array.isArray(track.track_reviewers) &&
        track.track_reviewers.some((e) => String(e).toLowerCase() === String(req.user.email).toLowerCase())
    ).map(track => ({
      ...track,
      presentation_date: formatDate(track.presentation_date)
    }));

    if (reviewerTracks.length === 0) {
      return res.redirect(
        "/?message=You are not authorized as a reviewer for any subject area."
      );
    }

    // Fetch submissions for assigned tracks
    const trackIds = reviewerTracks.map((t) => t.track_id);

    let submissiondata = [];
    if (trackIds.length > 0) {
      // DBA-013 (security-audit): hand-built IN ($1,$2,...) placeholders
      // instead of = ANY($1), the pattern used everywhere else in this
      // file for an array parameter - not a bug (parameters already line
      // up correctly here), just a more error-prone pattern to maintain.
      const submissionResult = await pool.query(
        "SELECT * FROM submissions WHERE track_id = ANY($1)",
        [trackIds]
      );
      submissiondata = submissionResult.rows;
    }

    // Per-paper reviewer assignment (reviewers_assigned_papers, set by the
    // chair's /chair/dashboard/assign-papers/:id page): once a track has
    // ANY assignment rows, only this reviewer's own assigned papers on
    // that track are visible to them - everyone else on the track no
    // longer sees it. A track with no assignment rows at all (the chair
    // has never used that page for it) keeps the old "every reviewer sees
    // every submission on the track" behavior, so this is purely additive
    // for conferences that don't use the feature.
    let filterSubmissionsByAssignment = (rows) => rows;
    if (trackIds.length > 0) {
      const assignmentResult = await pool.query(
        "select track, submission_id, reviewer from reviewers_assigned_papers where track = ANY($1)",
        [trackIds]
      );
      const tracksWithAnyAssignment = new Set(assignmentResult.rows.map((r) => r.track));
      const submissionsAssignedToThisReviewer = new Set(
        assignmentResult.rows
          .filter((r) => String(r.reviewer).toLowerCase() === String(req.user.email).toLowerCase())
          .map((r) => r.submission_id)
      );
      filterSubmissionsByAssignment = (rows) =>
        rows.filter((s) => !tracksWithAnyAssignment.has(s.track_id) || submissionsAssignedToThisReviewer.has(s.submission_id));
      submissiondata = filterSubmissionsByAssignment(submissiondata);
    }

    // Submissions this specific reviewer has already reviewed, so the
    // "Start Review" button can be hidden for them specifically (the status
    // column is shared across all reviewers of a track and must not be used
    // for this - see the submission_status fix in /mark-as-reviewed).
    const reviewedResult = await pool.query(
      "select submission_id from peer_review where lower(reviewer) = lower($1)",
      [req.user.email]
    );
    const reviewedSubmissionIds = new Set(reviewedResult.rows.map((r) => r.submission_id));

    // Fetch revised submissions for these tracks
    let revisedSubmissions = [];
    if (trackIds.length > 0) {
      const revisedResult = await pool.query(
        "SELECT * FROM submissions WHERE track_id = ANY($1) AND submission_status = $2",
        [trackIds, "Submitted Revised Paper"]
      );
      revisedSubmissions = filterSubmissionsByAssignment(revisedResult.rows);
    }

    // Same per-reviewer "already done" tracking for re-reviews.
    const reReviewedResult = await pool.query(
      "select submission_id from revised_submissions where lower(reviewer) = lower($1)",
      [req.user.email]
    );
    const reReviewedSubmissionIds = new Set(reReviewedResult.rows.map((r) => r.submission_id));

    // Fetch conference information for tracks
    const conferenceIds = [...new Set(reviewerTracks.map(track => track.conference_id))];
    let conferences = [];
    if (conferenceIds.length > 0) {
      const confResult = await pool.query(
        "SELECT * FROM conferences WHERE conference_id = ANY($1)",
        [conferenceIds]
      );
      conferences = confResult.rows.map(conference => ({
        ...conference,
        conference_start_date: formatDate(conference.conference_start_date),
        conference_end_date: formatDate(conference.conference_end_date),
        full_paper_submission: formatDate(conference.full_paper_submission),
        acceptance_notification: formatDate(conference.acceptance_notification),
        camera_ready_paper_submission: formatDate(conference.camera_ready_paper_submission)
      }));
    }

    // Create conference map for easy lookup
    const conferenceMap = {};
    conferences.forEach(conf => {
      conferenceMap[conf.conference_id] = conf;
    });

    // Add conference info to tracks
    const tracksWithConferences = reviewerTracks.map(track => ({
      ...track,
      conference: conferenceMap[track.conference_id] || {}
    }));

    tracksWithConferences.sort((a, b) =>
      String(a.conference_id).localeCompare(String(b.conference_id)) ||
      String(a.track_group_name || "").localeCompare(String(b.track_group_name || "")) ||
      String(a.track_name).localeCompare(String(b.track_name)));

    return res.render("reviewer/dashboard", {
      user: req.user,
      tracks: tracksWithConferences,
      userSubmissions: submissiondata,
      revisedSubmissions: revisedSubmissions,
      reviewedSubmissionIds,
      reReviewedSubmissionIds,
    });
  } catch (err) {
    console.error("Error loading reviewer dashboard:", err);
    return res.redirect(
      "/?message=We are facing some issues. Please try again later."
    );
  }
});




app.get("/error", (req, res) => {
  res.render("error.ejs", { message: req.query.message || null });
});

app.get("/panelist/dashboard", checkAuth, (req, res) => {
  res.render("panelist/dashboard.ejs", { message: req.query.message || null });
});

app.get("/invitee/dashboard", checkAuth, async (req, res) => {
  if (!hasAnyConferenceRole(req.user, "invitee")) {
    return res.redirect("/dashboard?message=Invitee role not found in your current session. If a chair has just invited you, please log out and log back in. If you think this is an error, please reach out to the conference chair.");
  }


  try {
    // Helper function to format dates
    const formatDate = (dateString) => {
      if (!dateString) return dateString;
      const date = new Date(dateString);
      const day = String(date.getUTCDate()).padStart(2, '0');
      const month = String(date.getUTCMonth() + 1).padStart(2, '0');
      const year = date.getUTCFullYear();
      return `${day}-${month}-${year}`;
    };

    //
    // 0. Look up conference_id from the invitees table
    //
    const inviteeResult = await pool.query(
      `SELECT conference_id FROM invitees WHERE email = $1 LIMIT 1`,
      [req.user.email]
    );
    const conferenceId = inviteeResult.rows[0]?.conference_id || null;

    //
    // 1. Fetch conference details
    //
    let conference = null;
    if (conferenceId) {
      const conferenceResult = await pool.query(
        `SELECT * FROM conferences WHERE conference_id = $1 LIMIT 1`,
        [conferenceId]
      );
      conference = conferenceResult.rows[0] || null;
    }

    if (conference) {
      // Format conference dates
      conference.conference_start_date = formatDate(conference.conference_start_date);
      conference.conference_end_date = formatDate(conference.conference_end_date);
      conference.full_paper_submission = formatDate(conference.full_paper_submission);
      conference.acceptance_notification = formatDate(conference.acceptance_notification);
      conference.camera_ready_paper_submission = formatDate(conference.camera_ready_paper_submission);
    }

    //
    // 2. Fetch invitee's submissions
    //
    let submissionsWithTrackNames = [];
    if (conferenceId) {
      const submissionsResult = await pool.query(
        `SELECT * FROM invited_talk_submissions 
         WHERE conference_id = $1 AND invitee_email = $2`,
        [conferenceId, req.user.email]
      );
      const submissions = submissionsResult.rows;

      //
      // 3. Fetch tracks for this conference
      //
      const tracksResult = await pool.query(
        `SELECT track_id, track_name
         FROM conference_tracks
         WHERE conference_id = $1`,
        [conferenceId]
      );
      const tracks = tracksResult.rows;

      // Create a map of track_id → track_name
      const trackMap = {};
      tracks.forEach(track => {
        trackMap[track.track_id] = track.track_name;
      });

      // Enrich submissions with track names
      submissionsWithTrackNames = submissions.map(submission => ({
        ...submission,
        track_name: trackMap[submission.track_id] || submission.track_id || "N/A",
      }));
    }

    //
    // 4. Render dashboard
    //
    res.render("invitee/dashboard.ejs", {
      user: req.user,
      conference,
      submissions: submissionsWithTrackNames,
      message: req.query.message || null,
    });

  } catch (err) {
    console.error("Error loading invitee dashboard:", err);
    return res.redirect("/dashboard?message=" + encodeURIComponent("Server error loading dashboard."));
  }
});





// =====================
// Utilities
// =====================
function formatConferenceDateRange(startDate, endDate) {
  const fmt = (d) => {
    if (!d) return null;
    const date = new Date(d);
    if (Number.isNaN(date.getTime())) return null;
    return date.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  };
  const start = fmt(startDate);
  const end = fmt(endDate);
  if (start && end) return start === end ? start : `${start} - ${end}`;
  return start || end || "the scheduled dates";
}

function formatDateISO(dateString) {
  if (!dateString) return dateString;
  // DB dates are already 'YYYY-MM-DD' strings thanks to pg type parser
  if (typeof dateString === 'string' && /^\d{4}-\d{2}-\d{2}/.test(dateString)) {
    return dateString.slice(0, 10);
  }
  // Fallback for Date objects (e.g. new Date())
  const date = new Date(dateString);
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function getCurrentDateIST() {
  const now = new Date();
  const istTime = new Date(now.getTime() + (5.5 * 60 * 60 * 1000));
  const year = istTime.getUTCFullYear();
  const month = String(istTime.getUTCMonth() + 1).padStart(2, "0");
  const day = String(istTime.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function getCurrentDateTimeIST() {
  const now = new Date();
  const istTime = new Date(now.getTime() + (5.5 * 60 * 60 * 1000));
  const year = istTime.getUTCFullYear();
  const month = String(istTime.getUTCMonth() + 1).padStart(2, "0");
  const day = String(istTime.getUTCDate()).padStart(2, "0");
  const hours = String(istTime.getUTCHours()).padStart(2, "0");
  const minutes = String(istTime.getUTCMinutes()).padStart(2, "0");
  return `${year}-${month}-${day} ${hours}:${minutes} IST`;
}

// =====================
// Data Fetch Functions
// =====================




async function isReviewer(email){
const data = await pool.query("select * from conference_tracks where $1=ANY(track_reviewers)",[email]);
let result;
if(data.rows.length>0){
  result = true;
}
else{
  result = false;
}
return result;
}


async function isInvitee(email){
const data = await pool.query("select * from invitees where email=$1",[email]);
let result;
if(data.rows.length>0){
  result = true;
}
else{
  result = false;
}
return result;
}


async function isSessionChair(email, conference_id){
const data = await pool.query("select * from conference_tracks where $1=any(panelists)and conference_id = $2",[email,conference_id]);
let result;
if(data.rows.length>0){
  result = true;
}
else{
  result = false;
}
return result;
}

// Shared helpers (token hashing, HTML escaping, token type checks, upload checks, cache invalidation)
function hashToken(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}

function escapeHtml(value) {
  return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

// FILE-03 (security-audit/COMPLETE_FINDINGS_REGISTER.md): Cloudinary
// treats "/" as a folder separator in public_id, so building one from
// unsanitized user-controlled text (e.g. a free-text display name entered
// at registration) could land an upload in an unintended folder within the
// account's asset tree. Strips anything that isn't alphanumeric/_/- before
// it's used in a public_id - the folder itself is still set separately via
// the `folder` option, this only sanitizes the filename-like segment.
function sanitizeCloudinaryIdSegment(value) {
  return String(value ?? "").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 100) || "user";
}

// Every token is minted with an explicit "typ". Untyped (legacy) tokens are rejected.
function assertTokenType(decoded, expectedType) {
  if (!decoded || decoded.typ !== expectedType) {
    throw new Error("Invalid token type");
  }
  return decoded;
}

// Public base URL for security-sensitive links. Must be HTTPS in production; null when unusable.
function getAppUrl() {
  const url = (process.env.APP_URL || "").trim().replace(/\/+$/, "");
  if (!url) return null;
  if (process.env.NODE_ENV === "production" && !url.startsWith("https://")) return null;
  return url;
}

// Submissions are now PDF-only (DOC/DOCX no longer accepted). Still
// checked by magic bytes, not just the extension - a renamed non-PDF file
// must not pass.
function isAllowedDocument(file) {
  const ext = path.extname(file.originalname || "").toLowerCase();
  const head = file.buffer.subarray(0, 8);
  if (ext === ".pdf") return head.subarray(0, 4).toString("latin1") === "%PDF";
  return false;
}

// Same magic-byte-over-extension-trust pattern as isAllowedDocument, for
// the invited-talk submission's required profile_photo upload.
function isAllowedImage(file) {
  const ext = path.extname(file.originalname || "").toLowerCase();
  const head = file.buffer.subarray(0, 12);
  if (ext === ".jpg" || ext === ".jpeg") return head.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]));
  if (ext === ".png") return head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (ext === ".webp") {
    return head.subarray(0, 4).toString("latin1") === "RIFF" && head.subarray(8, 12).toString("latin1") === "WEBP";
  }
  return false;
}

// Case-normalized so a submission's primary_author/co_authors (typed by a
// chair, possibly with different casing than the account's own login email)
// always maps to the same cache key as the viewer's own req.user.email -
// otherwise invalidation can silently miss the key the viewer actually reads
// from, leaving their "My Submissions" view stale.
function submissionsCacheKey(email, conferenceId) {
  return `${String(email || "").trim().toLowerCase()}_submissions_conference_${conferenceId}`;
}

async function invalidateConferenceSubmissionCache(emails, conferenceId) {
  if (!redisClient) return;
  const uniqueKeys = [...new Set(emails.filter(Boolean).map((email) => submissionsCacheKey(email, conferenceId)))];
  await Promise.all(uniqueKeys.map((key) => redisClient.del(key)));
}

// Ownership helpers (use existing data: conferences.created_by, track_reviewers, panelists)
async function chairOwnsConference(email, conferenceId) {
  // DBA-025 (security-audit): compared case-sensitively, unlike nearly
  // every other email comparison in this file (isTrackReviewer, role
  // checks, etc.), which all use lower()=lower() for exactly this reason.
  // No live bug was confirmed - both sides read from the same JWT claim
  // today - but this closes the inconsistency before it could become one.
  const result = await pool.query(
    "select 1 from conferences where conference_id = $1 and lower(created_by) = lower($2)",
    [conferenceId, email]
  );
  return result.rows.length > 0;
}

async function isTrackReviewer(email, trackId) {
  const result = await pool.query(
    "select 1 from conference_tracks where track_id = $1 and exists (select 1 from unnest(track_reviewers) r where lower(r) = lower($2))",
    [trackId, email]
  );
  return result.rows.length > 0;
}

// The real access-control check for opening/submitting a review or
// re-review of one specific submission - isTrackReviewer alone only
// confirms track membership, which GET/POST /reviewer/dashboard/review,
// /reviewer/dashboard/re-review, /mark-as-reviewed, and
// /mark-as-re-reviewed used to rely on exclusively. That left a gap: once
// a chair starts using per-paper assignment (reviewers_assigned_papers,
// see /chair/dashboard/assign-papers/:id), GET /reviewer/dashboard
// correctly stops *listing* a paper to a reviewer it isn't assigned to,
// but any reviewer still on the track could open or submit a review for
// it directly by paper_code - not secret, shared with authors - since
// none of those four routes ever checked the assignment itself. Same
// "track has any assignment rows at all -> per-paper assignment is now
// required; otherwise track membership is enough" rule as the dashboard
// listing filter, so a conference that's never used that page is
// unaffected.
async function isAuthorizedReviewerForSubmission(email, trackId, submissionId) {
  if (!(await isTrackReviewer(email, trackId))) return false;

  const result = await pool.query(
    `select
       exists(select 1 from reviewers_assigned_papers where track = $1) as track_has_assignments,
       exists(select 1 from reviewers_assigned_papers where track = $1 and submission_id = $2 and lower(reviewer) = lower($3)) as is_assigned_to_this_reviewer`,
    [trackId, submissionId, email]
  );
  const { track_has_assignments, is_assigned_to_this_reviewer } = result.rows[0];
  return !track_has_assignments || is_assigned_to_this_reviewer;
}

// Which final decisions a reviewer/meta-reviewer may choose for a
// submission under this Subject Area, set per-Track by the chair (see
// POST /chair/dashboard/update-group-decisions/:groupId). A subject area
// with no Track ("directly under the conference") has nothing to
// restrict it, so both stay allowed - only an actual Track's own row can
// turn one off, and conference_groups_at_least_one_decision_check
// guarantees at least one is always true for a Track that has one.
async function getAllowedDecisionsForTrack(trackId) {
  const result = await pool.query(
    `select
       coalesce(g.allow_oral_decision, true) as allow_oral,
       coalesce(g.allow_poster_decision, true) as allow_poster
     from conference_tracks t
     left join conference_groups g on g.group_id = t.group_id
     where t.track_id = $1`,
    [trackId]
  );
  return result.rows[0] || { allow_oral: true, allow_poster: true };
}

// Revision Required and Rejected are never restricted - only the two
// acceptance outcomes are gated by the Track's settings. Shared by
// POST /mark-as-reviewed, POST /mark-as-re-reviewed, and
// POST /submit-meta-reviewer-decision/:id so a disallowed option can't be
// chosen by posting directly, not just hidden from the dropdown.
function isDecisionAllowed(status, allowedDecisions) {
  if (status === "Accepted for Oral Presentation") return allowedDecisions.allow_oral;
  if (status === "Accepted for Poster Presentation") return allowedDecisions.allow_poster;
  return true;
}

// Chair "Import Reviews" (view-submissions page) - lets a chair bulk-load
// offline reviews from an .xlsx/.csv sheet instead of each reviewer
// submitting through the portal. Two-step flow: this parses + validates
// every row (never writing anything), the route renders a preview, and only
// a second, explicit "Confirm Import" POST actually inserts the valid rows
// (see POST /chair/dashboard/import-reviews/:id and its /confirm sibling).
const REVIEW_IMPORT_DECISIONS = [
  "Accepted for Oral Presentation",
  "Accepted for Poster Presentation",
  "Rejected",
  "Revision Required",
];

// Accepts a few header spellings per column so a chair's own sheet doesn't
// have to match one exact string, but still requires a recognizable header
// row - anything that doesn't match is simply absent from columnMap below
// and caught by the "missing required column" check.
const REVIEW_IMPORT_HEADER_ALIASES = {
  "paper id": "paperId",
  "paperid": "paperId",
  "round": "round",
  "review type": "reviewType",
  "reviewer type": "reviewType",
  "reviewer name": "reviewerName",
  "reviewer name/label": "reviewerName",
  "reviewer": "reviewerName",
  "reviewer label": "reviewerName",
  "originality score": "originality",
  "originality": "originality",
  "relevance score": "relevance",
  "relevance": "relevance",
  "technical quality score": "technicalQuality",
  "technical quality": "technicalQuality",
  "clarity score": "clarity",
  "clarity": "clarity",
  "impact score": "impact",
  "impact": "impact",
  "mean score": "meanScore",
  "mean": "meanScore",
  "decision": "decision",
  "remarks": "remarks",
};

function normalizeReviewImportHeaderCell(v) {
  return String(v ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

async function loadReviewImportWorksheet(buffer, filename) {
  const workbook = new ExcelJS.Workbook();
  if (/\.csv$/i.test(filename || "")) {
    await workbook.csv.read(Readable.from(buffer));
  } else {
    await workbook.xlsx.load(buffer);
  }
  return workbook.worksheets[0];
}

// Returns { headerError } when the file can't be used at all (bad/missing
// header row), otherwise { rows }: every data row, each with its own
// `errors` array and `valid` flag - invalid rows are kept (for the preview
// to show why) but are never part of what gets imported.
async function parseReviewImportFile(buffer, filename, conferenceId) {
  let worksheet;
  try {
    worksheet = await loadReviewImportWorksheet(buffer, filename);
  } catch (err) {
    return { headerError: "Could not read this file. Please upload a valid .xlsx or .csv file.", rows: [] };
  }
  if (!worksheet || worksheet.rowCount < 2) {
    return { headerError: "The file has no data rows.", rows: [] };
  }

  const columnMap = {};
  worksheet.getRow(1).eachCell({ includeEmpty: false }, (cell, colNumber) => {
    const key = REVIEW_IMPORT_HEADER_ALIASES[normalizeReviewImportHeaderCell(cell.value)];
    if (key) columnMap[key] = colNumber;
  });
  const requiredHeaders = ["paperId", "round", "reviewType", "meanScore", "decision"];
  const missingHeaders = requiredHeaders.filter((h) => !columnMap[h]);
  if (missingHeaders.length > 0) {
    return {
      headerError: "The file is missing required column(s): " + missingHeaders.join(", ") + ".",
      rows: [],
    };
  }

  // Pulled once for the whole conference instead of per-row, same N+1
  // avoidance already used elsewhere in this file (see view-submissions).
  const submissionsResult = await pool.query(
    `SELECT s.submission_id, s.paper_number,
            coalesce(g.allow_oral_decision, true) as allow_oral,
            coalesce(g.allow_poster_decision, true) as allow_poster
     FROM submissions s
     LEFT JOIN conference_tracks t ON t.track_id = s.track_id
     LEFT JOIN conference_groups g ON g.group_id = t.group_id
     WHERE s.conference_id = $1;`,
    [conferenceId]
  );
  const submissionsByPaperId = {};
  submissionsResult.rows.forEach((s) => {
    if (s.paper_number != null) submissionsByPaperId[String(s.paper_number)] = s;
  });

  const cellText = (row, key) => {
    const col = columnMap[key];
    if (!col) return "";
    const v = row.getCell(col).value;
    if (v == null) return "";
    if (typeof v === "object" && v.text != null) return String(v.text).trim();
    if (typeof v === "object" && v.result != null) return String(v.result).trim();
    return String(v).trim();
  };

  const scoreKeys = ["originality", "relevance", "technicalQuality", "clarity", "impact"];
  const rows = [];

  worksheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    const isBlank = (row.values || []).every((v) => v == null || String(v).trim() === "");
    if (isBlank) return;

    const errors = [];

    const paperIdRaw = cellText(row, "paperId");
    const paperIdDigits = paperIdRaw.replace(/\D/g, "");
    const submission = paperIdDigits ? submissionsByPaperId[String(parseInt(paperIdDigits, 10))] : null;
    if (!paperIdRaw) errors.push("Missing Paper ID.");
    else if (!submission) errors.push(`No submission with Paper ID "${paperIdRaw}" in this conference.`);

    const reviewTypeRaw = cellText(row, "reviewType").toLowerCase();
    const reviewType =
      reviewTypeRaw === "ai" ? "AI" :
      reviewTypeRaw === "human" ? "Human" :
      reviewTypeRaw === "meta" ? "Meta" :
      reviewTypeRaw === "chair" ? "Chair" : null;
    if (!reviewType) errors.push('Review Type must be "AI", "Human", "Meta", or "Chair".');
    // Meta and Chair rows carry only a decision and remarks.
    const isDecisionRow = reviewType === "Meta" || reviewType === "Chair";

    // Round only matters for AI/Human rows (picks peer_review vs
    // revised_submissions) - Meta/Chair rows always write the single current
    // meta_reviewer_decision / chair_final_decision row for the submission,
    // so round is ignored there.
    const roundRaw = cellText(row, "round");
    let round = null;
    if (!isDecisionRow) {
      round = roundRaw === "1" || roundRaw === "2" ? roundRaw : null;
      if (!round) errors.push('Round must be "1" or "2" for AI/Human rows.');
    }

    const reviewerName = cellText(row, "reviewerName");
    if (reviewType && !isDecisionRow && !reviewerName) {
      errors.push("Reviewer Name is required for AI/Human rows.");
    }

    const decisionRaw = cellText(row, "decision");
    const decision = REVIEW_IMPORT_DECISIONS.find((d) => d.toLowerCase() === decisionRaw.toLowerCase()) || null;
    if (!decisionRaw) errors.push("Missing Decision.");
    else if (!decision) errors.push(`Decision "${decisionRaw}" is not a recognized value.`);
    else if (submission) {
      if (decision === "Accepted for Oral Presentation" && !submission.allow_oral) {
        errors.push("This submission's Track does not allow an Oral decision.");
      }
      if (decision === "Accepted for Poster Presentation" && !submission.allow_poster) {
        errors.push("This submission's Track does not allow a Poster decision.");
      }
    }

    // Component scores are optional for imported AI/Human reviews; the mean
    // score is required and supplied by the chair. Meta/Chair rows have no scores.
    const scores = {};
    let hasInvalidScore = false;
    if (!isDecisionRow) {
      scoreKeys.forEach((k) => {
        const raw = cellText(row, k);
        if (raw === "") { scores[k] = null; return; }
        const n = parseFloat(raw);
        if (!Number.isFinite(n)) { hasInvalidScore = true; scores[k] = null; }
        else scores[k] = n;
      });
      if (hasInvalidScore) errors.push("One or more scores is not a valid number (leave the cell blank instead of invalid text).");
    }
    const meanScoreRaw = cellText(row, "meanScore");
    const parsedMeanScore = meanScoreRaw === "" ? NaN : Number(meanScoreRaw);
    const meanScore = isDecisionRow ? null : parsedMeanScore;
    if (reviewType && !isDecisionRow && meanScoreRaw === "") {
      errors.push("Missing Mean Score.");
    } else if (reviewType && !isDecisionRow && !Number.isFinite(parsedMeanScore)) {
      errors.push("Mean Score must be a valid number.");
    }

    const remarks = cellText(row, "remarks") || null;

    rows.push({
      rowNumber,
      paperId: paperIdRaw,
      submissionId: submission ? submission.submission_id : null,
      round,
      reviewType,
      reviewerName: reviewerName || null,
      scores,
      meanScore,
      decision,
      remarks,
      errors,
      valid: errors.length === 0,
    });
  });

  return { headerError: null, rows };
}

// True once every reviewer assigned to a submission's Subject Area has
// submitted a review (peer_review) or re-review (revised_submissions) for
// it - not as soon as the first one has. Used to gate the Meta-Reviewer's
// recommendation page/submission so a recommendation is never made on an
// incomplete set of reviews.
async function allReviewersSubmitted(submissionId, { revised }) {
  const table = revised ? "revised_submissions" : "peer_review";
  const result = await pool.query(
    `select not exists (
       select 1 from unnest(t.track_reviewers) as required(email)
       where not exists (select 1 from ${table} r where r.submission_id = s.submission_id and lower(r.reviewer) = lower(required.email))
     ) as complete
     from submissions s
     join conference_tracks t on t.track_id = s.track_id
     where s.submission_id = $1`,
    [submissionId]
  );
  return result.rows.length > 0 && result.rows[0].complete === true;
}

async function checkPosterCoordinatorAccess(conferenceId, email) {
  const posterAccess = await pool.query(
    "select 1 from poster_session p where p.conference_id = $1 and $2 = any(p.coodinators) union all select 1 from conference_tracks tr where tr.conference_id = $1 and $2 = any(tr.panelists) limit 1",
    [conferenceId, email]
  );
  return posterAccess.rows.length > 0;
}

// Checks whether "now" (IST) falls inside [start_time - 5min buffer, end_time]
// on `date`. Returns { blocked: 'not_started' | 'ended' | null, sessionEndIso }.
// Lenient by design: if date/startTime/endTime aren't all set yet (chair
// hasn't scheduled this session), returns { blocked: null }, imposing no
// restriction - same behavior /panelist/active-session already relied on.
function checkSessionTimeWindow(date, startTime, endTime) {
  if (!date || !startTime || !endTime) return { blocked: null, sessionEndIso: null };
  try {
    const istOffset = 5.5 * 60 * 60 * 1000;
    const dateStr = date instanceof Date ? date.toISOString().slice(0, 10) : String(date);
    const [y, mo, d] = dateStr.split("-").map(Number);
    const [sh, sm] = String(startTime).split(":").map(Number);
    const [eh, em] = String(endTime).split(":").map(Number);

    const startUtcMs = Date.UTC(y, mo - 1, d, sh, sm) - istOffset;
    const endUtcMs = Date.UTC(y, mo - 1, d, eh, em) - istOffset;
    const nowUtcMs = Date.now();
    const bufferMs = 5 * 60 * 1000;

    if (nowUtcMs < (startUtcMs - bufferMs)) return { blocked: "not_started", sessionEndIso: null };
    if (nowUtcMs > endUtcMs) return { blocked: "ended", sessionEndIso: null };
    return { blocked: null, sessionEndIso: new Date(endUtcMs).toISOString() };
  } catch (timeErr) {
    console.error("Session window parse error:", timeErr);
    return { blocked: null, sessionEndIso: null };
  }
}

// Keeps only submissions that have a row in `registration` - an accepted
// paper whose author never completed registration isn't actually
// presenting, so it shouldn't appear wherever this is used.
async function filterToRegisteredSubmissions(submissions) {
  const submissionIds = submissions.map((s) => s.submission_id);
  if (submissionIds.length === 0) return [];
  const registered = await pool.query(
    "select submission_id from registration where submission_id = ANY($1)",
    [submissionIds]
  );
  const registeredIds = new Set(registered.rows.map((r) => r.submission_id));
  return submissions.filter((s) => registeredIds.has(s.submission_id));
}

app.get("/score-posters/:id",checkAuth,async(req,res)=>{

if (!(await checkPosterCoordinatorAccess(req.params.id, req.user.email))) {
  return res.redirect("/dashboard?message=You are not authorized to view this page.");
}

const data = await loadPosterSessionsDashboardData(req.params.id);
if (!data) {
  return res.redirect("/dashboard?message=Conference not found.");
}

// Same session-time enforcement as /panelist/active-session: a poster
// coordinator shouldn't be able to score outside the scheduled poster
// session window. Lenient if no window has been scheduled yet (see
// checkSessionTimeWindow).
const posterWindow = checkSessionTimeWindow(
  data.posterSession?.date,
  data.posterSession?.start_time,
  data.posterSession?.end_time
);
if (posterWindow.blocked === "not_started") {
  return res.redirect("/dashboard?message=Session not started yet.");
}
if (posterWindow.blocked === "ended") {
  return res.redirect("/dashboard?message=Session has ended.");
}

// An accepted poster whose author never completed registration isn't
// actually presenting, so it shouldn't be offered for scoring here - unlike
// the chair's manage-poster-sessions view (same shared loader), which still
// needs to show every accepted submission to follow up on registration.
const registeredSubmissions = await filterToRegisteredSubmissions(data.submissions);

res.render("score-posters.ejs",{
  result: registeredSubmissions,
  conference: data.conference,
  posterSession: data.posterSession,
  leaderboard: data.leaderboard,
  user: req.user,
  message: req.query.message || null,
  session_end_iso: posterWindow.sessionEndIso,
})

})

// Lets the poster coordinator set/update the instructions shown to a
// registered author once their submission has "Submitted Final Camera
// Ready Paper for Poster Presentation" status - see the "Instructions
// regarding Poster Presentation" accordion in conference.ejs.
app.post("/score-posters/:id/set-instructions", checkAuth, async (req, res) => {
  if (!(await checkPosterCoordinatorAccess(req.params.id, req.user.email))) {
    return res.redirect("/dashboard?message=You are not authorized to manage this conference.");
  }
  const instructions = String(req.body.instructions || "").trim() || null;
  // poster_session has no unique constraint on conference_id (ON CONFLICT
  // isn't available) - a row normally already exists by the time a
  // coordinator can reach this page (checkPosterCoordinatorAccess usually
  // matches via poster_session.coodinators), but access can also come via
  // conference_tracks.panelists, where no poster_session row exists yet.
  const updated = await pool.query(
    "update poster_session set instructions = $1 where conference_id = $2",
    [instructions, req.params.id]
  );
  if (updated.rowCount === 0) {
    await pool.query(
      "insert into poster_session (conference_id, instructions) values ($1, $2)",
      [req.params.id, instructions]
    );
  }
  return res.redirect(`/score-posters/${req.params.id}?message=${encodeURIComponent("Instructions saved.")}`);
});

// One-time, irreversible allotment of poster display board numbers:
// every registered submission with "Submitted Final Camera Ready Paper
// for Poster Presentation" status gets a board number, assigned in
// ascending paper_number order (paper 0001 -> board 1, and so on). Blocks
// re-running once any board number exists for this conference's poster
// submissions, matching the SweetAlert confirmation's "can't be undone".
app.post("/score-posters/:id/allot-booth-numbers", checkAuth, async (req, res) => {
  const conferenceId = req.params.id;
  if (!(await checkPosterCoordinatorAccess(conferenceId, req.user.email))) {
    return res.redirect("/dashboard?message=You are not authorized to manage this conference.");
  }

  try {
    const eligible = await pool.query(
      `select s.submission_id
       from submissions s
       join registration r on r.submission_id = s.submission_id
       where s.conference_id = $1
         and s.submission_status = 'Submitted Final Camera Ready Paper for Poster Presentation'
       order by s.paper_number asc nulls last`,
      [conferenceId]
    );

    if (eligible.rows.length === 0) {
      return res.redirect(`/score-posters/${conferenceId}?message=${encodeURIComponent("No registered poster submissions to allot board numbers for.")}`);
    }

    const alreadyAllotted = await pool.query(
      `select 1 from poster_session_booth_details where submission_id = ANY($1) limit 1`,
      [eligible.rows.map((r) => r.submission_id)]
    );
    if (alreadyAllotted.rows.length > 0) {
      return res.redirect(`/score-posters/${conferenceId}?message=${encodeURIComponent("Poster display board numbers have already been allotted for this conference.")}`);
    }

    const allotClient = await pool.connect();
    try {
      await allotClient.query("BEGIN");
      let booth = 1;
      for (const row of eligible.rows) {
        await allotClient.query(
          "insert into poster_session_booth_details (submission_id, booth) values ($1, $2)",
          [row.submission_id, booth]
        );
        booth++;
      }
      await allotClient.query("COMMIT");
    } catch (txErr) {
      await allotClient.query("ROLLBACK");
      throw txErr;
    } finally {
      allotClient.release();
    }

    return res.redirect(`/score-posters/${conferenceId}?message=${encodeURIComponent(`Poster display board numbers allotted to ${eligible.rows.length} participant(s).`)}`);
  } catch (err) {
    console.error("Error allotting poster display board numbers:", err);
    return res.redirect(`/score-posters/${conferenceId}?message=${encodeURIComponent("Error allotting poster display board numbers.")}`);
  }
});

app.get("/score-posters/:id/export", checkAuth, conferenceOperationCooldown("score-posters-export", 10), async (req, res) => {
  if (!(await checkPosterCoordinatorAccess(req.params.id, req.user.email))) {
    return res.redirect("/dashboard?message=You are not authorized to view this page.");
  }
  try {
    const data = await loadPosterSessionsDashboardData(req.params.id);
    if (!data) {
      return res.redirect("/dashboard?message=Conference not found.");
    }

    const registeredSubmissions = await filterToRegisteredSubmissions(data.submissions);

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Final Camera Ready Papers");
    sheet.columns = [
      { header: "Paper ID", key: "paperId", width: 12 },
      { header: "Paper Title", key: "title", width: 40 },
      { header: "Primary Author", key: "primaryAuthor", width: 30 },
      { header: "Co-Authors", key: "coAuthors", width: 30 },
    ];
    sheet.getRow(1).font = { bold: true };
    for (const sub of registeredSubmissions) {
      sheet.addRow({
        paperId: sub.paperId,
        title: sub.title,
        primaryAuthor: sub.primary_author_formatted,
        coAuthors: sub.co_authors_formatted,
      });
    }

    const fileName = `score-posters-${req.params.id}.xlsx`;
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    await workbook.xlsx.write(res);
    return res.end();
  } catch (err) {
    console.error("Error exporting score-posters data:", err);
    return res.redirect("/dashboard?message=Error exporting data.");
  }
});

app.post("/submit-poster-score/:conference_id/:submission_id",checkAuth, async(req,res)=>{

  const score = Number.parseInt(req.body.score, 10);
  const conference_id = req.params.conference_id;
  const submission_id = req.params.submission_id;

  // Authorization: only panelists of this submission's track or poster coordinators of its conference may score it
  const scorerCheck = await pool.query(
    "select 1 from submissions s left join conference_tracks t on t.track_id = s.track_id left join poster_session p on p.conference_id = s.conference_id where s.submission_id = $1 and s.conference_id::text = $2::text and ($3 = any(t.panelists) or $3 = any(p.coodinators)) limit 1",
    [submission_id, conference_id, req.user.email]
  );
  if (scorerCheck.rows.length === 0) {
    return res.redirect("/score-posters/" + conference_id + "?message=You are not authorized to score this poster.");
  }



  if (!Number.isInteger(score)) {
    return res.redirect("/score-posters/" + conference_id + "?message=Invalid score value.");
  }

  // DBA-004/DBA-026 (security-audit): these two updates used to run as two
  // independent pool.query() calls with no transaction and no try/catch -
  // a failure between them (or any thrown error at all) left the
  // submission marked "Poster Scored" with no actual score recorded, and
  // crashed the request instead of redirecting cleanly. Also, the cache
  // was invalidated between the two writes, before the second one had
  // even committed - a failure there would invalidate the cache for a
  // change that was never fully applied. Now wrapped in one transaction,
  // matching this file's own established pattern, with the cache
  // invalidated only after a successful COMMIT.
  const scoreClient = await pool.connect();
  try {
    await scoreClient.query("BEGIN");
    await scoreClient.query(
      "update submissions set submission_status=$1 where conference_id=$2 and submission_id=$3",
      ["Poster Scored", conference_id, submission_id]
    );
    await scoreClient.query(
      "update final_camera_ready_submissions set panelist_score = $2 where submission_id=$1",
      [submission_id, score]
    );
    const scoredPaper = await scoreClient.query("select primary_author, co_authors from submissions where submission_id=$1", [submission_id]);
    await scoreClient.query("COMMIT");

    await invalidateConferenceSubmissionCache([scoredPaper.rows[0]?.primary_author, ...(scoredPaper.rows[0]?.co_authors || [])], conference_id);

    return res.redirect("/score-posters/"+conference_id+"?message=Poster has been scored succesfully!");
  } catch (err) {
    await scoreClient.query("ROLLBACK");
    console.error("Error submitting poster score:", err);
    return res.redirect("/score-posters/" + conference_id + "?message=An unexpected error occurred while scoring this poster.");
  } finally {
    scoreClient.release();
  }
});



async function fetchConference(id){
  const data = await pool.query("select * from conferences where conference_id =  $1",[id]);
  return data;
}

app.get("/submission/view-co-author-requests/:id",checkAuth, async(req,res)=>{

  const submissions = await pool.query("select * from submissions where submission_id=$1",[req.params.id]);
  if (!submissions.rows[0] || submissions.rows[0].primary_author !== req.user.email) {
    return res.redirect("/dashboard?message=You are not authorized to view these co-author requests.");
  }

  const results = await pool.query("select * from co_author_requests where submission_id=$1 and primary_author=$2",[req.params.id,req.user.email]);

  if(submissions.rows[0].submission_status!="Submitted for Review"){

    return res.redirect("/dashboard?message=Co-Author Requests cannot be viewed now. Current Submission Status: "+submissions.rows[0].submission_status);

  }

  return res.render("co-author-requests",{
    result:results.rows,
  submission: submissions.rows[0],
  message: req.query.message || null
});

})

// The "Reviews" link shown next to a DESK REJECT submission in My
// Submissions (conference.ejs) - the chair's own desk-rejection remarks,
// read-only, for the primary author and co-authors.
app.get("/submission/desk-reject-reviews/:id", checkAuth, async (req, res) => {
  const submissionId = req.params.id;

  const submissionResult = await pool.query(
    "select submission_id, title, paper_number, primary_author, co_authors, submission_status from submissions where submission_id = $1",
    [submissionId]
  );
  const submission = submissionResult.rows[0];
  if (!submission) {
    return res.redirect("/dashboard?message=Submission not found.");
  }

  const isAuthorized = submission.primary_author === req.user.email ||
    (Array.isArray(submission.co_authors) && submission.co_authors.includes(req.user.email));
  if (!isAuthorized) {
    return res.redirect("/dashboard?message=You are not authorized to view these reviews.");
  }
  if (submission.submission_status !== "DESK REJECT") {
    return res.redirect("/dashboard?message=" + encodeURIComponent("Reviews are only available for a desk-rejected submission."));
  }

  // No unique constraint guarantees exactly one desk_review row per
  // paper_id - order by recency defensively, same as the Manage
  // Submissions page's own batched lookup (GET
  // /chair/dashboard/view-submissions/:id) does implicitly.
  const deskReviewResult = await pool.query(
    "select remarks from desk_review where paper_id = $1 order by created_at desc limit 1",
    [submissionId]
  );

  return res.render("desk-reject-reviews.ejs", {
    submission,
    remarks: deskReviewResult.rows[0]?.remarks || null,
  });
});

// Read-only consolidated review page for a Rejected submission, linked from
// the chair's Manage Submissions Status column. Shows the same reviews the
// "Review Details" modal on that page already does, but as its own page
// (so it can be opened in a new tab) scoped to Rejected papers only.
// Modeled on GET /submission/final-camera-ready/primary-author/:id's
// reviewer-feedback section, minus the camera-ready file upload form.
app.get("/chair/dashboard/rejected-reviews/:id", checkChairAuth, async (req, res) => {
  const submission_id = req.params.id;
  try {
    const submissionResult = await pool.query(
      "select submission_id, conference_id, title, paper_number, submission_status, remarks, meta_reviewer_status, meta_reviewer_remarks from submissions where submission_id = $1",
      [submission_id]
    );
    const submission = submissionResult.rows[0];
    if (!submission) {
      return res.redirect("/chair/dashboard?message=Submission not found.");
    }
    if (!(await chairOwnsConference(req.user.email, submission.conference_id))) {
      return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
    }
    if (submission.submission_status !== "Rejected") {
      return res.redirect(`/chair/dashboard/view-submissions/${submission.conference_id}?message=` + encodeURIComponent("Reviews are only available here for a rejected submission."));
    }

    const [reviewerResult, revisedResult, historyResult] = await Promise.all([
      pool.query("select * from peer_review where submission_id = $1", [submission_id]),
      pool.query("select * from revised_submissions where submission_id = $1", [submission_id]),
      pool.query("select meta_reviewer_status, meta_reviewer_remarks, chair_status, chair_remarks, decided_at from submission_decision_history where submission_id = $1 order by decided_at asc", [submission_id]),
    ]);

    return res.render("rejected-reviews.ejs", {
      submission,
      reviewerRemarks: reviewerResult.rows,
      revisedSubmissionData: revisedResult.rows,
      decisionHistory: buildDecisionHistoryForDisplay(historyResult.rows, submission),
    });
  } catch (err) {
    console.error("Error loading rejected-submission reviews:", err);
    return res.redirect("/chair/dashboard?message=" + encodeURIComponent("An unexpected error occurred while loading these reviews."));
  }
});

// The "Reviews" link shown next to a Rejected submission in My Submissions
// (conference.ejs) - the author-facing twin of GET
// /chair/dashboard/rejected-reviews/:id above, same template, scoped to the
// primary author/co-authors instead of the chair.
app.get("/submission/rejected-reviews/:id", checkAuth, async (req, res) => {
  const submission_id = req.params.id;
  try {
    const submissionResult = await pool.query(
      "select submission_id, conference_id, title, paper_number, primary_author, co_authors, submission_status, remarks, meta_reviewer_status, meta_reviewer_remarks from submissions where submission_id = $1",
      [submission_id]
    );
    const submission = submissionResult.rows[0];
    if (!submission) {
      return res.redirect("/dashboard?message=Submission not found.");
    }
    const isAuthorized = submission.primary_author === req.user.email ||
      (Array.isArray(submission.co_authors) && submission.co_authors.includes(req.user.email));
    if (!isAuthorized) {
      return res.redirect("/dashboard?message=You are not authorized to view these reviews.");
    }
    if (submission.submission_status !== "Rejected") {
      return res.redirect("/dashboard?message=" + encodeURIComponent("Reviews are only available here for a rejected submission."));
    }

    const [reviewerResult, revisedResult, historyResult] = await Promise.all([
      pool.query("select * from peer_review where submission_id = $1", [submission_id]),
      pool.query("select * from revised_submissions where submission_id = $1", [submission_id]),
      pool.query("select meta_reviewer_status, meta_reviewer_remarks, chair_status, chair_remarks, decided_at from submission_decision_history where submission_id = $1 order by decided_at asc", [submission_id]),
    ]);

    return res.render("rejected-reviews.ejs", {
      submission,
      reviewerRemarks: reviewerResult.rows,
      revisedSubmissionData: revisedResult.rows,
      decisionHistory: buildDecisionHistoryForDisplay(historyResult.rows, submission),
    });
  } catch (err) {
    console.error("Error loading rejected-submission reviews:", err);
    return res.redirect("/dashboard?message=" + encodeURIComponent("An unexpected error occurred while loading these reviews."));
  }
});

app.get("/reviewer/:id", checkAuth, async(req,res)=>{
  if (!hasConferenceRole(req.user, req.params.id, "reviewer")) {
    return res.redirect("/dashboard?message=Reviewer role not found in your current session for this conference. If a chair has just assigned you as a reviewer, please log out and log back in. If you think this is an error, please reach out to the conference chair.");
  }

  try {
    const reviewerEmail = req.user.email;

    // 1. Get tracks where this reviewer is assigned for this conference
    const tracksResult = await pool.query(
      // Cast conference_id to text to prevent param mismatch
      `SELECT t.*, g.group_name AS track_group_name FROM conference_tracks t LEFT JOIN conference_groups g ON g.group_id = t.group_id
       WHERE t.conference_id::text = $1
       AND t.track_reviewers @> ARRAY[$2]
       ORDER BY g.group_name NULLS LAST, t.track_name;`,
      [req.params.id, reviewerEmail]
    );

    const tracks = tracksResult.rows.map(track => ({
      ...track,
      presentation_date: formatDateISO(track.presentation_date)
    }));

    // 2. Fetch the conference
    const conferenceResult = await pool.query(
      `SELECT * FROM conferences WHERE conference_id::text = $1;`,
      [req.params.id]
    );
    const conference = conferenceResult.rows[0];

    // Attach conference info to each track
    const tracksWithConferences = tracks.map(track => ({
      ...track,
      conference: conference || {}
    }));

    // 3. Fetch submissions for these tracks
    const trackIds = tracks.map(t => t.track_id);
    let userSubmissions = [];
    if (trackIds.length > 0) {
     const subResult = await pool.query(
  `SELECT * FROM submissions s
   WHERE track_id::text = ANY($1)
   AND NOT EXISTS (
     SELECT 1 FROM peer_review p
     WHERE s.submission_id::text = p.submission_id::text
     AND p.reviewer = $2::text
   );`,
  [trackIds, req.user.email]
);
      userSubmissions = subResult.rows;
    }

    // 4. Fetch revised submissions for these tracks
    let revisedSubmissions = [];
    if (trackIds.length > 0) {
      const revisedResult = await pool.query(
        `SELECT * FROM submissions s
         WHERE track_id::text = ANY($1)
         AND submission_status = 'Submitted Revised Paper' AND NOT EXISTS(SELECT 1 FROM revised_submissions r where s.submission_id::text = r.submission_id::text and r.reviewer=$2::text);`,
        [trackIds,req.user.email]
      );
      revisedSubmissions = revisedResult.rows;
    }

    // Per-paper reviewer assignment (reviewers_assigned_papers, set by the
    // chair's /chair/dashboard/assign-papers/:id page) - same rule as GET
    // /reviewer/dashboard: once a track has ANY assignment rows, only this
    // reviewer's own assigned papers on that track stay listed with "Start
    // Review" active; a track with no assignment rows at all keeps the old
    // "every reviewer sees every submission on the track" behavior. This
    // route used to skip this filter entirely, so a reviewer landing here
    // (e.g. after submitting a re-review) would see every unreviewed
    // submission on their tracks as available, including papers assigned
    // to someone else.
    if (trackIds.length > 0) {
      const assignmentResult = await pool.query(
        "select track, submission_id, reviewer from reviewers_assigned_papers where track = ANY($1)",
        [trackIds]
      );
      const tracksWithAnyAssignment = new Set(assignmentResult.rows.map((r) => r.track));
      const submissionsAssignedToThisReviewer = new Set(
        assignmentResult.rows
          .filter((r) => String(r.reviewer).toLowerCase() === String(req.user.email).toLowerCase())
          .map((r) => r.submission_id)
      );
      const filterByAssignment = (rows) =>
        rows.filter((s) => !tracksWithAnyAssignment.has(s.track_id) || submissionsAssignedToThisReviewer.has(s.submission_id));
      userSubmissions = filterByAssignment(userSubmissions);
      revisedSubmissions = filterByAssignment(revisedSubmissions);
    }

    return res.render("reviewer_dashboard", {
      user: req.user,
      userSubmissions,
      revisedSubmissions,
      tracks: tracksWithConferences,
    });

  } catch (err) {
    console.error("Reviewer Dashboard Error:", err);
    return res.redirect("/dashboard?message=" + encodeURIComponent("Error loading reviewer dashboard."));
  }
});

app.post("/update-profile", checkAuth, async(req,res)=>{
  try {
    const name = String(req.body.name || "").trim();
    const affiliation = String(req.body.affiliation || "").trim();

    if (!name) {
      return res.redirect("/my-profile?message=" + encodeURIComponent("Name cannot be empty."));
    }

    await pool.query("update users set name=$1, affiliation=$2 where email=$3", [name, affiliation || null, req.user.email]);

    return res.redirect("/my-profile?message=" + encodeURIComponent("Profile updated successfully!"));
  } catch (err) {
    console.error("Error updating profile:", err);
    return res.redirect("/my-profile?message=" + encodeURIComponent("Error updating profile."));
  }
})

app.get("/my-profile",checkAuth,async(req,res)=>{
  const user_data = await pool.query("select id, name, email, contact_number, affiliation from users where email=$1",[req.user.email]);
  // STAB-008 (SERVER_STABILITY_AUDIT_REPORT.md): user_data.rows[0].id was
  // read without checking a row existed - a still-valid access token for
  // an account deleted since it was issued would throw here instead of
  // redirecting cleanly.
  if (!user_data.rows[0]) {
    return res.redirect("/login/user?message=" + encodeURIComponent("Your account could not be found. Please log in again."));
  }
  const session_history = await pool.query("select created_at, ip_address, user_agent from sessions where user_id=$1",[user_data.rows[0].id]);
  return res.render("my-profile.ejs",{user_data: user_data.rows[0],session_history: session_history.rows, message: req.query.message || null});
})

app.get("/chair/dashboard/desk/:id",checkChairAuth,async(req,res)=>{
  if (!(await chairOwnsConference(req.user.email, req.params.id))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
  }


  const conference_id = req.params.id;

  const conference = await pool.query("select * from conferences where conference_id=$1",[conference_id]);
  const submissions = await pool.query("select * from submissions where conference_id=$1 and submission_status=$2",[conference_id,"Submitted for Review"]);

  return res.render("chair/desk.ejs",{
    conference: conference.rows[0],
    submissions: submissions.rows.map((s) => ({ ...withSignedPaperUrl(s), plagiarismReportUrl: getSignedPlagiarismReportUrl(s) })),
    message: req.query.message || null,
  });

})

// A chair's manual alternative to the never-finished automated Drillbit
// API integration (see db/migrations/027_drillbit_integration.sql, still
// unused anywhere in this app) - the chair runs the check themselves in
// DrillBit's own tool and attaches the resulting PDF report here. Shown to
// the primary author and co-authors (GET /conference/:id) once the
// submission has been desk-accepted or desk-rejected. Can be uploaded (or
// re-uploaded, replacing the previous file) from the Desk Review page at
// any point while the submission is still awaiting a decision.
app.post("/chair/dashboard/desk/upload-plagiarism-report/:id", checkChairAuth, upload.single("plagiarism_report"), async (req, res) => {
  const submissionId = req.params.id;

  const ownerCheck = await pool.query(
    "select conference_id, primary_author, co_authors, plagiarism_report_public_id, plagiarism_report_resource_type from submissions where submission_id = $1",
    [submissionId]
  );
  const submission = ownerCheck.rows[0];
  if (!submission) {
    return res.redirect("/chair/dashboard?message=Submission not found.");
  }
  if (!(await chairOwnsConference(req.user.email, submission.conference_id))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to manage this submission.");
  }

  // Allows this same upload form to be submitted from either the Desk
  // Review page (only ever shows submissions still awaiting a decision)
  // or Manage Submissions (shows every submission, including ones
  // already DESK ACCEPT/DESK REJECT - the only place a chair can attach
  // or replace a report once the decision has already been made) and
  // land back wherever the chair actually was.
  const redirectTo = req.body?.return_to === "view-submissions"
    ? `/chair/dashboard/view-submissions/${submission.conference_id}`
    : `/chair/dashboard/desk/${submission.conference_id}`;

  if (!req.file) {
    return res.redirect(`${redirectTo}?message=` + encodeURIComponent("Please choose a PDF file to upload."));
  }
  if (!isAllowedDocument(req.file)) {
    return res.redirect(`${redirectTo}?message=` + encodeURIComponent("Only PDF files are allowed."));
  }

  try {
    const uploadResult = await uploadBufferToCloudinary(req.file.buffer, {
      resource_type: "auto",
      type: "private",
      folder: "plagiarism-reports",
      public_id: `${sanitizeCloudinaryIdSegment(req.user.user_id)}-${Date.now()}-DrillBit`,
    });

    await pool.query(
      "update submissions set plagiarism_report_public_id = $1, plagiarism_report_resource_type = $2, plagiarism_report_format = $3 where submission_id = $4",
      [uploadResult.public_id, uploadResult.resource_type, uploadResult.format, submissionId]
    );

    await deleteSupersededCloudinaryAsset({
      publicId: submission.plagiarism_report_public_id,
      resourceType: submission.plagiarism_report_resource_type,
      type: "private",
    });

    // Without this, the primary author/co-authors' "My Submissions" view
    // (GET /conference/:id) keeps serving whatever was cached before this
    // upload - which never had a report link at all - until that cache
    // entry's own TTL expires on its own.
    await invalidateConferenceSubmissionCache(
      [submission.primary_author, ...(submission.co_authors || [])],
      submission.conference_id
    );

    return res.redirect(`${redirectTo}?message=` + encodeURIComponent("DrillBit AI & Plagiarism Report uploaded."));
  } catch (err) {
    console.error("Error uploading plagiarism report:", err);
    return res.redirect(`${redirectTo}?message=` + encodeURIComponent("An unexpected error occurred while uploading the report."));
  }
});

// Bulk DrillBit report upload: the chair uploads one ZIP per Track, checks
// the preview, then confirms.
const MAX_REPORT_ZIP_BYTES = 100 * 1024 * 1024;
const MAX_REPORT_BYTES = 10 * 1024 * 1024;
const REPORT_IMPORT_TTL_MS = 30 * 60 * 1000;
// Previewed ZIPs waiting for confirmation, held by this server process.
const pendingReportImports = new Map();

function discardReportImport(importId) {
  const pending = pendingReportImports.get(importId);
  if (!pending) return;
  pendingReportImports.delete(importId);
  clearTimeout(pending.timer);
  fs.promises.unlink(pending.zipPath).catch(() => {});
}

const reportZipUpload = multer({
  storage: multer.diskStorage({ destination: os.tmpdir() }),
  limits: { fileSize: MAX_REPORT_ZIP_BYTES, files: 1 },
});

// Matches each file in the ZIP to a paper of this Track by its Paper ID.
function matchReports(entries, submissions) {
  const byNumber = new Map(submissions.filter((s) => s.paper_number != null).map((s) => [Number(s.paper_number), s]));
  const rows = entries.map((entry) => {
    const paperNumber = paperNumberFromReportName(entry.baseName);
    const submission = paperNumber === null ? null : byNumber.get(paperNumber);
    let error = null;
    if (!entry.baseName.toLowerCase().endsWith(".pdf")) error = "Not a PDF file.";
    else if (entry.size > MAX_REPORT_BYTES) error = "Larger than 10 MB.";
    else if (paperNumber === null) error = "No Paper ID found in the file name.";
    else if (!submission) error = "No paper with this ID in the selected Track.";
    return {
      fileName: entry.fileName,
      baseName: entry.baseName,
      paperId: formatPaperId(paperNumber) || "—",
      submissionId: submission?.submission_id || null,
      title: submission?.title || "",
      replaces: Boolean(submission?.plagiarism_report_public_id),
      error,
    };
  });
  const counts = {};
  rows.filter((r) => !r.error).forEach((r) => (counts[r.submissionId] = (counts[r.submissionId] || 0) + 1));
  rows.forEach((r) => {
    if (!r.error && counts[r.submissionId] > 1) r.error = "More than one file for this paper. Keep only one.";
  });
  return rows;
}

app.post("/chair/dashboard/bulk-reports/:id", checkChairAuth, async (req, res) => {
  const conferenceId = req.params.id;
  const listUrl = `/chair/dashboard/view-submissions/${conferenceId}`;
  const back = (message) => res.redirect(`${listUrl}?message=${encodeURIComponent(message)}`);
  try {
    if (!(await chairOwnsConference(req.user.email, conferenceId))) {
      return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
    }
    reportZipUpload.single("reports")(req, res, async (uploadErr) => {
      let keepFile = false;
      try {
        if (uploadErr) return back(uploadErr.code === "LIMIT_FILE_SIZE" ? "The ZIP must not exceed 100 MB." : "The ZIP could not be uploaded.");
        if (csrfRejectUnlessSkipped(req, res, listUrl)) return;
        if (!req.file || path.extname(req.file.originalname).toLowerCase() !== ".zip") return back("Please choose a .zip file.");

        const group = (await pool.query(
          "select group_id, group_name from conference_groups where group_id::text = $1 and conference_id = $2",
          [String(req.body.group_id || ""), conferenceId]
        )).rows[0];
        if (!group) return back("Please select a Track.");

        let entries;
        try {
          entries = await readZip(req.file.path);
        } catch (zipErr) {
          console.error("Unreadable report ZIP:", zipErr.message);
          return back("That ZIP file could not be read.");
        }
        if (entries.length === 0) return back("The ZIP is empty.");

        const submissions = (await pool.query(
          `select s.submission_id, s.paper_number, s.title, s.plagiarism_report_public_id
           from submissions s join conference_tracks t on t.track_id = s.track_id
           where s.conference_id = $1 and t.group_id = $2`,
          [conferenceId, group.group_id]
        )).rows;
        const rows = matchReports(entries, submissions);

        // One pending import per chair and conference.
        for (const [id, pending] of pendingReportImports) {
          if (pending.chair === req.user.email && pending.conferenceId === conferenceId) discardReportImport(id);
        }
        const importId = crypto.randomUUID();
        const timer = setTimeout(() => discardReportImport(importId), REPORT_IMPORT_TTL_MS);
        timer.unref();
        pendingReportImports.set(importId, { chair: req.user.email, conferenceId, zipPath: req.file.path, rows, timer });
        keepFile = true;

        const conference = (await pool.query("select conference_id, title from conferences where conference_id = $1", [conferenceId])).rows[0];
        return res.render("chair/bulk-reports-preview.ejs", {
          user: req.user,
          confdata: conference,
          groupName: group.group_name,
          rows,
          validCount: rows.filter((r) => !r.error).length,
          importId,
        });
      } catch (err) {
        console.error("Error previewing bulk reports:", err);
        return back("An unexpected error occurred while reading the ZIP.");
      } finally {
        if (!keepFile && req.file) await fs.promises.unlink(req.file.path).catch(() => {});
      }
    });
  } catch (err) {
    console.error("Error previewing bulk reports:", err);
    return back("An unexpected error occurred while reading the ZIP.");
  }
});

app.post("/chair/dashboard/bulk-reports/:id/confirm", checkChairAuth, async (req, res) => {
  const conferenceId = req.params.id;
  const listUrl = `/chair/dashboard/view-submissions/${conferenceId}`;
  const back = (message) => res.redirect(`${listUrl}?message=${encodeURIComponent(message)}`);
  try {
    if (!(await chairOwnsConference(req.user.email, conferenceId))) {
      return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
    }
    const importId = String(req.body.import_id || "");
    const pending = pendingReportImports.get(importId);
    if (!pending || pending.chair !== req.user.email || pending.conferenceId !== conferenceId) {
      return back("This preview has expired. Please upload the ZIP again.");
    }
    // Taken off the list first, so a double click cannot upload twice.
    pendingReportImports.delete(importId);
    clearTimeout(pending.timer);

    const valid = pending.rows.filter((r) => !r.error);
    let uploaded = 0;
    const failed = [];
    try {
      // One file at a time, so only one report is held in memory.
      for (const row of valid) {
        try {
          const entries = await readZip(pending.zipPath, { wanted: new Set([row.fileName]), maxEntryBytes: MAX_REPORT_BYTES });
          const entry = entries.find((e) => e.fileName === row.fileName);
          if (!entry?.data || entry.data.subarray(0, 4).toString("latin1") !== "%PDF") {
            failed.push(`${row.paperId} (not a valid PDF)`);
            continue;
          }
          const submission = (await pool.query(
            "select primary_author, co_authors, plagiarism_report_public_id, plagiarism_report_resource_type from submissions where submission_id = $1 and conference_id = $2",
            [row.submissionId, conferenceId]
          )).rows[0];
          if (!submission) {
            failed.push(`${row.paperId} (paper no longer exists)`);
            continue;
          }
          const result = await uploadBufferToCloudinary(entry.data, {
            resource_type: "auto",
            type: "private",
            folder: "plagiarism-reports",
            public_id: `${sanitizeCloudinaryIdSegment(req.user.user_id)}-${Date.now()}-${row.paperId}-DrillBit`,
          });
          await pool.query(
            "update submissions set plagiarism_report_public_id = $1, plagiarism_report_resource_type = $2, plagiarism_report_format = $3 where submission_id = $4",
            [result.public_id, result.resource_type, result.format, row.submissionId]
          );
          uploaded++;
          await deleteSupersededCloudinaryAsset({
            publicId: submission.plagiarism_report_public_id,
            resourceType: submission.plagiarism_report_resource_type,
            type: "private",
          });
          await invalidateConferenceSubmissionCache([submission.primary_author, ...(submission.co_authors || [])], conferenceId);
        } catch (fileErr) {
          console.error(`Error uploading report for paper ${row.paperId}:`, fileErr);
          failed.push(`${row.paperId} (upload failed)`);
        }
      }
    } finally {
      await fs.promises.unlink(pending.zipPath).catch(() => {});
    }
    return back(`${uploaded} report(s) uploaded.${failed.length ? ` Failed: ${failed.join(", ")}.` : ""}`);
  } catch (err) {
    console.error("Error uploading bulk reports:", err);
    return back("An unexpected error occurred while uploading the reports.");
  }
});

// Streams every submission currently awaiting desk review (same query as
// the page itself) into a single .zip, fetched one at a time from
// Cloudinary via a short-lived signed URL (the stored file is private) and
// appended straight into the archive - never buffered as a whole set in
// memory. archive.pipe(res) means headers go out before every file has
// been fetched, so a failure partway through can only end the response,
// never redirect (res.redirect would be a no-op/crash once streaming has
// started).
app.get("/chair/dashboard/desk/download-all/:id", checkChairAuth, async (req, res) => {
  const conference_id = req.params.id;
  if (!(await chairOwnsConference(req.user.email, conference_id))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
  }

  try {
    const submissionsResult = await pool.query(
      "select * from submissions where conference_id=$1 and submission_status=$2 order by paper_number nulls last, created_at",
      [conference_id, "Submitted for Review"]
    );
    const submissions = submissionsResult.rows;

    if (submissions.length === 0) {
      return res.redirect(`/chair/dashboard/desk/${conference_id}?message=` + encodeURIComponent("No submissions awaiting desk review to download."));
    }

    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="desk-review-submissions-${conference_id}.zip"`);

    const archive = new ZipArchive({ zlib: { level: 9 } });
    archive.on("error", (archiveErr) => {
      console.error("Error building desk review zip:", archiveErr);
      res.end();
    });
    archive.pipe(res);

    // Guards against two papers producing the same sanitized entry name
    // (e.g. identical titles) silently overwriting each other in the zip.
    const usedEntryNames = new Set();

    for (const submission of submissions) {
      const signedUrl = getSignedPaperUrl(submission);
      if (!signedUrl) continue;

      let fileResponse;
      try {
        // fetch() has no default timeout, and this loop runs in the
        // chair's request path - one unresponsive Cloudinary fetch would
        // otherwise hang the whole zip download indefinitely instead of
        // just skipping that one file.
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15_000);
        try {
          fileResponse = await fetch(signedUrl, { signal: controller.signal });
        } finally {
          clearTimeout(timer);
        }
      } catch (fetchErr) {
        console.error(`Error fetching file for submission ${submission.submission_id}:`, fetchErr);
        continue;
      }
      if (!fileResponse.ok) {
        console.error(`Non-OK response (${fileResponse.status}) fetching file for submission ${submission.submission_id}`);
        continue;
      }

      const fileBuffer = Buffer.from(await fileResponse.arrayBuffer());
      const paperId = formatPaperId(submission.paper_number) || submission.submission_id;
      const extension = submission.file_format ? `.${submission.file_format}` : "";
      const safeTitle = String(submission.title || "Untitled").replace(/[\\/:*?"<>|]/g, "_").trim().slice(0, 80);

      let entryName = `${paperId} - ${safeTitle}${extension}`;
      let dedupeSuffix = 2;
      while (usedEntryNames.has(entryName)) {
        entryName = `${paperId} - ${safeTitle} (${dedupeSuffix})${extension}`;
        dedupeSuffix++;
      }
      usedEntryNames.add(entryName);

      archive.append(fileBuffer, { name: entryName });
    }

    await archive.finalize();
  } catch (err) {
    console.error("Error building desk review download:", err);
    if (!res.headersSent) {
      return res.redirect(`/chair/dashboard/desk/${conference_id}?message=Error downloading submissions.`);
    }
    res.end();
  }
});

app.post("/submit-desk-decision/:id",checkChairAuth,async(req,res)=>{

  const submission_id = req.params.id;
  const {decision} = req.body;

  


  if (!["DESK ACCEPT", "DESK REJECT"].includes(decision)) {
    return res.redirect("/chair/dashboard?message=Invalid desk decision.");
  }

  const ownerCheck = await pool.query("select conference_id from submissions where submission_id = $1", [submission_id]);
  if (!ownerCheck.rows[0]) {
    return res.redirect("/chair/dashboard?message=Submission not found.");
  }
  if (!(await chairOwnsConference(req.user.email, ownerCheck.rows[0].conference_id))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
  }

  const deskClient = await pool.connect();
  let data;
  try {
    await deskClient.query("BEGIN");
    data = await deskClient.query("update submissions set submission_status=$1 where submission_id=$2 returning *",[decision,submission_id]);
    if (!data.rows[0]) {
      await deskClient.query("ROLLBACK");
      return res.redirect("/chair/dashboard?message=Submission not found.");
    }
    await deskClient.query("insert into desk_review(paper_id,decision,user_email)values($1,$2,$3)",[data.rows[0].submission_id,decision,req.user.email]);
    await deskClient.query("COMMIT");
  } catch (txErr) {
    await deskClient.query("ROLLBACK");
    throw txErr;
  } finally {
    deskClient.release();
  }

  await invalidateConferenceSubmissionCache(
    [data.rows[0].primary_author, ...(data.rows[0].co_authors || [])],
    data.rows[0].conference_id
  );

  if(decision=='DESK REJECT'){
    return res.redirect("/chair/dashboard/desk/remarks-for-rejection/"+submission_id);
  }
  return res.redirect("/chair/dashboard/desk/"+data.rows[0].conference_id+"?message=Submission Status Updated ("+decision+")");
})

app.get("/chair/dashboard/desk/remarks-for-rejection/:id",checkChairAuth,async(req,res)=>{

  const submission_id = req.params.id;

  return res.render("chair/desk-rejection-remarks.ejs",{submission_id});

})

app.post("/submit-desk-rejection-remarks/:id",checkChairAuth,async(req,res)=>{

  const submission_id = req.params.id;
  const {remarks} = req.body;

  const conference = await pool.query("select conference_id from submissions where submission_id = $1",[submission_id]);
  if (!conference.rows[0]) {
    return res.redirect("/chair/dashboard?message=Submission not found.");
  }
  if (!(await chairOwnsConference(req.user.email, conference.rows[0].conference_id))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
  }

  const data = await pool.query("select title, primary_author, co_authors, paper_number, conference_id from submissions where submission_id=$1",[submission_id]);

  await pool.query("update desk_review set remarks=$1 where paper_id = $2",[remarks,submission_id]);
      const authorName = await getUserDisplayName(data.rows[0].primary_author);
      const deskRejectConference = await pool.query("select title from conferences where conference_id = $1", [data.rows[0].conference_id]);
      await sendSubmissionLifecycleEmail(
        data.rows[0].primary_author,
        "desk_review_decision",
        {
          authorName,
          conferenceName: deskRejectConference.rows[0]?.title || "the conference",
          title: data.rows[0].title,
          paperId: formatPaperId(data.rows[0].paper_number),
          decision: "REJECTED",
          remarks,
        },
        data.rows[0].co_authors
      );

  return res.redirect("/chair/dashboard/desk/"+conference.rows[0].conference_id+"?message=Remarks Saved and Status Updated!");
})





app.get("/dashboard", checkAuth, async (req, res) => {
  try {
    const userEmail = req.user.email;
    const userRole = req.user.role; // Kept in case your EJS template needs it

    // ==========================================
    // 1. FETCH GLOBAL CONFERENCES (WITH CACHE)
    // ==========================================
    let conferences = [];
    const cache_conference = redisClient ? await redisClient.get("conferences") : null;

    if (cache_conference) {
      conferences = JSON.parse(cache_conference);
    } else {
      const dbresult = await pool.query("SELECT * FROM conferences");
      conferences = dbresult.rows;
      // Cached briefly; invalidated immediately on create/update/delete (see DATA_CACHE_TTL_SECONDS)
      if (redisClient) await redisClient.set("conferences", JSON.stringify(conferences), { EX: DATA_CACHE_TTL_SECONDS });
    }

  

    // ==========================================
    // 3. RENDER DASHBOARD
    // ==========================================
    res.render("dashboard.ejs", {
      user: req.user,
      userRole,       // Sent to template
      conferences,   // Sent to template
      message: req.query.message || null,
    });

  } catch (err) {
    console.error("Dashboard Route Error:", err);
    res.redirect(
      "/?message=We are facing issues connecting to the dashboard. Please try again later."
    );
  }
});


app.get("/conference/:id",checkAuth,async(req,res)=>{
  const conference = await pool.query("select * from conferences where conference_id = $1",[req.params.id]);
  // A stale/bookmarked link, or a conference that's since been deleted,
  // left this route rendering conference.ejs with conference.rows[0]
  // undefined - the template then crashed immediately on
  // `<%= conference.title %>` instead of this just being a clean "not
  // found" redirect.
  if (conference.rows.length === 0) {
    return res.redirect("/dashboard?message=" + encodeURIComponent("That conference could not be found."));
  }
  const conference_tracks = await pool.query(
    `select t.*, g.group_name,
       coalesce(g.allow_oral_decision, true) as allow_oral_decision,
       coalesce(g.allow_poster_decision, true) as allow_poster_decision
     from conference_tracks t
     left join conference_groups g on g.group_id = t.group_id
     where t.conference_id=$1
     order by g.group_name nulls last, t.track_name`,
    [req.params.id]
  );
  let submissions = [];
  const conferenceSubmissionsCacheKey = submissionsCacheKey(req.user.email, req.params.id);

  const cachedConferenceSubmissions = await getJsonCacheValue(conferenceSubmissionsCacheKey);
  if (cachedConferenceSubmissions) {
    submissions = cachedConferenceSubmissions;
  } else {

      // Co-authors see the submission too (read-only: no edit/delete/final
      // camera-ready/registration - those stay primary-author-only), not
      // just the primary author.
      const dbresult = await pool.query(
        "select * from submissions where conference_id = $1 and (primary_author = $2 or $2 = any(co_authors))",
        [req.params.id, req.user.email]
      );
      submissions = dbresult.rows;


    if (redisClient) {
      await redisClient.set(conferenceSubmissionsCacheKey, JSON.stringify(submissions), { EX: DATA_CACHE_TTL_SECONDS });
    }
  }

  // Computed fresh every request, never cached: a pre-existing cache entry
  // written before this field existed (or written for a different viewer,
  // if the cache key itself were ever reused) would otherwise serve it as
  // undefined - which silently hid Edit/Delete/Co-Author Requests from the
  // real primary author, since those checks read isPrimaryAuthor straight
  // off the submission object.
  submissions = submissions.map((s) => ({ ...s, isPrimaryAuthor: s.primary_author === req.user.email }));


  // Presentation schedule, shown under the status once a final camera-ready
  // paper has been submitted. Looked up live on every request (not stored
  // in the submissions cache above) since a chair can set/change this
  // schedule (poster_session, or a subject area's presentation_date/time)
  // independently of the submission row itself - caching it inside that
  // JSON would just be a second, harder-to-invalidate staleness source.
  const formatScheduleDate = (d) => {
    if (!d) return null;
    const date = new Date(d);
    const day = String(date.getUTCDate()).padStart(2, "0");
    const month = String(date.getUTCMonth() + 1).padStart(2, "0");
    return `${day}-${month}-${date.getUTCFullYear()}`;
  };
  const formatScheduleTime = (t) => (t ? String(t).slice(0, 5) : null);
  const buildScheduleText = (label, date, startTime, endTime) => {
    const d = formatScheduleDate(date);
    const st = formatScheduleTime(startTime);
    const et = formatScheduleTime(endTime);
    return d && st && et ? `${label} Presentation Schedule: ${d} from ${st} to ${et}` : "(Schedule Not Released Yet)";
  };

  let posterSchedule = null;
  if (submissions.some((s) => s.submission_status === "Submitted Final Camera Ready Paper for Poster Presentation")) {
    const posterResult = await pool.query(
      "select date, start_time, end_time, vc_link, instructions from poster_session where conference_id = $1",
      [req.params.id]
    );
    posterSchedule = posterResult.rows[0] || null;
  }

  const oralTrackIds = [...new Set(
    submissions
      .filter((s) => s.submission_status === "Submitted Final Camera Ready Paper for Oral Presentation" && s.track_id)
      .map((s) => s.track_id)
  )];
  const oralScheduleByTrack = {};
  if (oralTrackIds.length > 0) {
    const trackScheduleResult = await pool.query(
      "select track_id, presentation_date, presentation_start_time, presentation_end_time, vc_link from conference_tracks where track_id = ANY($1)",
      [oralTrackIds]
    );
    trackScheduleResult.rows.forEach((t) => { oralScheduleByTrack[t.track_id] = t; });
  }

  // Registration status, shown (as a disabled button + an accordion of what
  // was filled in) once a submission has been registered. Also looked up
  // live rather than cached, same reasoning as the schedule above.
  const registeredSubmissionIds = submissions
    .filter((s) => s.submission_status === "Submitted Final Camera Ready Paper for Oral Presentation" || s.submission_status === "Submitted Final Camera Ready Paper for Poster Presentation")
    .map((s) => s.submission_id);
  const registrationBySubmission = {};
  if (registeredSubmissionIds.length > 0) {
    const registrationResult = await pool.query(
      "select * from registration where submission_id = ANY($1)",
      [registeredSubmissionIds]
    );
    registrationResult.rows.forEach((r) => { registrationBySubmission[r.submission_id] = r; });
    const coAuthorDetails = await pool.query(
      "select c.* from registration_co_authors c join submissions s on s.submission_id = c.submission_id where c.submission_id = ANY($1) order by (lower(c.email) = lower(s.primary_author)) desc, c.email",
      [registeredSubmissionIds]
    );
    coAuthorDetails.rows.forEach((c) => {
      const registration = registrationBySubmission[c.submission_id];
      if (registration) (registration.coAuthorDetails ||= []).push(c);
    });
  }

  // Certificate availability, shown (as a Download Certificate button, or
  // "Not Yet Generated") once a submission has been scored/presented. Live
  // lookup, same reasoning as schedule/registration above: certificate
  // generation happens independently of the submission row.
  const certificateEligibleSubmissionIds = submissions
    .filter((s) => s.submission_status === "Poster Scored" || s.submission_status === "Presentation Completed")
    .map((s) => s.submission_id);
  const generatedCertificateSubmissionIds = new Set();
  if (certificateEligibleSubmissionIds.length > 0) {
    const certificatesResult = await pool.query(
      "select submission_id from certificates where submission_id = ANY($1) and status = 'GENERATED' and author_email in (lower($2), '')",
      [certificateEligibleSubmissionIds, req.user.email]
    );
    certificatesResult.rows.forEach((c) => generatedCertificateSubmissionIds.add(c.submission_id));
  }

  // Poster display board number, shown once the poster coordinator has run
  // the (one-time) board-number allotment. Live lookup, same reasoning as
  // schedule/registration/certificate above.
  const posterSubmissionIds = submissions
    .filter((s) => s.submission_status === "Submitted Final Camera Ready Paper for Poster Presentation")
    .map((s) => s.submission_id);
  const boothBySubmission = {};
  if (posterSubmissionIds.length > 0) {
    const boothResult = await pool.query(
      "select submission_id, booth from poster_session_booth_details where submission_id = ANY($1)",
      [posterSubmissionIds]
    );
    boothResult.rows.forEach((b) => { boothBySubmission[b.submission_id] = b.booth; });
  }

  // Paper-wise oral slot imported by the chair ("My Presentation Slot").
  // The mode falls back to the author's registered mode when the CSV gave none.
  const slotBySubmission = {};
  if (submissions.length > 0) {
    const slotResult = await pool.query(
      "select ps.*, r.mode_of_presentation from presentation_slots ps left join registration r on r.submission_id = ps.submission_id where ps.submission_id = ANY($1)",
      [submissions.map((s) => s.submission_id)]
    );
    slotResult.rows.forEach((p) => {
      slotBySubmission[p.submission_id] = {
        date: formatScheduleDate(p.slot_date),
        start: formatScheduleTime(p.start_time),
        end: formatScheduleTime(p.end_time),
        mode: p.mode || p.mode_of_presentation || null,
      };
    });
  }

  // "Track Name: Subject Area Name" for the My Submissions modal - same
  // label format as the submission-form dropdown (GET
  // /submission/primary-author/:id), built from the conference_tracks
  // query already run above rather than a second lookup. Falls back to
  // just the subject area name for one with no Track ("directly under
  // the conference"), and to null for a submission with no track_id at
  // all (e.g. an invited talk submitted with no subject area chosen).
  const trackLabelById = Object.fromEntries(
    conference_tracks.rows.map((t) => [t.track_id, t.group_name ? `${t.group_name}: ${t.track_name}` : t.track_name])
  );

  submissions = submissions.map((s) => {
    let scheduleText = null;
    let onlineVcLink = null;
    if (s.submission_status === "Submitted Final Camera Ready Paper for Poster Presentation") {
      scheduleText = buildScheduleText("Poster", posterSchedule?.date, posterSchedule?.start_time, posterSchedule?.end_time);
      onlineVcLink = posterSchedule?.vc_link || null;
    } else if (s.submission_status === "Submitted Final Camera Ready Paper for Oral Presentation") {
      const t = oralScheduleByTrack[s.track_id];
      scheduleText = buildScheduleText("Oral", t?.presentation_date, t?.presentation_start_time, t?.presentation_end_time);
      onlineVcLink = t?.vc_link || null;
    }
    return {
      ...withSignedPaperUrl(s),
      scheduleText,
      onlineVcLink,
      registration: registrationBySubmission[s.submission_id] || null,
      certificateGenerated: generatedCertificateSubmissionIds.has(s.submission_id),
      posterInstructions: s.submission_status === "Submitted Final Camera Ready Paper for Poster Presentation" ? (posterSchedule?.instructions || null) : null,
      posterBoothNumber: boothBySubmission[s.submission_id] ?? null,
      presentationSlot: ORAL_SLOT_STATUSES.includes(s.submission_status) ? (slotBySubmission[s.submission_id] || null) : null,
      subjectAreaLabel: trackLabelById[s.track_id] || null,
      plagiarismReportUrl: getSignedPlagiarismReportUrl(s),
    };
  });

  const invited_talk_submissions = await pool.query("select * from invited_talk_submissions where invitee_email=$1 and conference_id = $2",[req.user.email,req.params.id]);

  // The "Submit Invited Talk Paper" section used to be shown based only on
  // the "invitee" role baked into the user's JWT at login/token-refresh
  // time - a stale credential, not a live check: if that role no longer
  // matches a real row in invitees (the role claim predates the invitee
  // being removed, or the two ever fell out of sync), the button kept
  // showing with nothing real behind it. invitees is the authoritative
  // source for this conference, so check it directly instead of trusting
  // the token's cached role.
  const isInvitee = (await pool.query(
    "select 1 from invitees where conference_id = $1 and lower(email) = lower($2) limit 1",
    [req.params.id, req.user.email]
  )).rows.length > 0;

  // The other role buttons (reviewer/session-chair/poster-coordinator/
  // meta-reviewer) and the "no role -> show default author UI" fallback
  // used to be driven by the roles baked into the JWT at login time - the
  // same staleness problem isInvitee above was fixed for. Reading
  // conference_roles fresh here means a revoked role (or one cleaned up by
  // a grant/prune helper since this token was issued) can never leave the
  // user stuck with neither their old role's buttons nor the author default.
  const liveRoles = (await pool.query(
    "select distinct role from conference_roles where conference_id = $1 and lower(email_id) = lower($2)",
    [req.params.id, req.user.email]
  )).rows.map((r) => r.role);

  return res.render("conference.ejs",{conference: conference.rows[0], conference_tracks: conference_tracks.rows, submissions, invited_talk_submissions:invited_talk_submissions.rows, user:req.user, isInvitee, liveRoles, posterSchedule, message: req.query.message || null})
})

app.get("/create-new-announcement", checkChairAuth, async(req,res)=>{
  res.render("chair/new-announcement.ejs")
})

app.post("/publish-announcement",checkChairAuth,async(req,res)=>{
  const {title, body} = req.body;
  const user=req.user;

  const result = await pool.query("insert into announcements values($1,$2,$3)",[title,body,user.email]);
  if(result.rowCount){
    return res.redirect("/chair/dashboard?message=Announcement Posted Succesfully!");
  }
  // STAB-009 (SERVER_STABILITY_AUDIT_REPORT.md): this INSERT has no
  // ON CONFLICT clause, so rowCount === 0 without a thrown error isn't
  // reachable today - but with no else branch, a future change that made
  // it possible (e.g. an ON CONFLICT DO NOTHING added later) would leave
  // the request hanging with no response ever sent.
  return res.redirect("/chair/dashboard?message=" + encodeURIComponent("The announcement could not be posted. Please try again."));
})


app.get("/announcements", checkAuthOrChair, async(req,res)=>{
  const data = await pool.query("select * from announcements");


  res.render("announcements.ejs",{announcements:data.rows})
})

app.post("/publish/review-results", checkChairAuth, async (req, res) => {

  const pending_acceptance_notifications = [];
  const pending_acceptance_notifications_titles = [];
  // Same "keep going" pattern as /chair/dashboard/enable-pdf-download/:id's
  // certificate batch: one author's notification failing to send (a
  // permanent SMTP rejection, Gmail's daily cap, ...) must not abort
  // notifying everyone else newly decided in this same publish - every
  // submission's status/remarks update already committed before any email
  // is sent (see the cache-invalidation comment below), so a failed email
  // here is a delivery gap to surface to the chair, not a reason to leave
  // the rest of the batch un-notified.
  const notificationFailures = [];

  const {conference_id} = req.body;

try {
  const conference_data = await pool.query("select * from conferences where conference_id = $1",[conference_id]);

  const authors = await pool.query("select submission_id, title, submission_status, primary_author, co_authors, paper_number, remarks from submissions where conference_id = $1",[conference_id]);

  // Apply any outstanding meta-reviewer decisions now, at publish time - and
  // only now. The chair must not be aware of a meta-reviewer's recommendation
  // before choosing to publish (privacy): it sits in meta_reviewer_decision,
  // untouched, until this point. Fetch it, copy it onto the submission, then
  // clear the row so a later publish doesn't reapply (and potentially
  // overwrite a chair decision made since) the same recommendation.
  //
  // DB-06 (security-audit/COMPLETE_FINDINGS_REGISTER.md): this used to be
  // a loop of individual pool.query() UPDATEs followed by a separate bulk
  // DELETE, with no transaction - a crash or error partway through left
  // some submissions updated with their meta-reviewer decision applied
  // while the corresponding meta_reviewer_decision rows were never
  // deleted, so the same decision could be silently reapplied (or
  // double-counted) on a later publish. Now all-or-nothing in one
  // transaction, matching the pattern already used elsewhere in this file
  // (desk review, poster-session save, conference delete).
  // Tracks which submissions have a decision becoming newly visible in
  // *this* publish - i.e. a meta-reviewer recommendation applied just
  // above. Only these get the decision email below. Without this, the
  // email loop had no way to tell "just decided" apart from "decided at
  // some earlier publish and already notified" - any submission sitting
  // in any non-pending status (including ones several stages further
  // along, like Poster Scored or Presentation Completed) got the same
  // "peer_review_decision" email resent every single time the chair
  // published anything else in the conference, authors with no revision
  // and no new decision included.
  const newlyDecidedSubmissionIds = new Set();

  const submissionIds = authors.rows.map((a) => a.submission_id);
  if (submissionIds.length > 0) {
    // The chair's own decision (chair_final_decision, migration 039) wins
    // over a meta-reviewer's recommendation (meta_reviewer_decision) when
    // both exist for the same submission - falling back to the
    // meta-reviewer's recommendation directly only covers a submission the
    // chair hasn't explicitly decided yet. Either way, a meta-reviewer
    // recommendation that exists is snapshotted onto
    // meta_reviewer_status/meta_reviewer_remarks so it stays visible
    // alongside the chair's actual decision even after this publish clears
    // both staging tables.
    const [chairDecisionsResult, metaDecisionsResult] = await Promise.all([
      pool.query("select submission_id, status, remarks from chair_final_decision where submission_id = ANY($1)", [submissionIds]),
      pool.query("select submission_id, status, remarks from meta_reviewer_decision where submission_id = ANY($1)", [submissionIds]),
    ]);
    const chairDecisionsBySubmission = Object.fromEntries(chairDecisionsResult.rows.map((d) => [d.submission_id, d]));
    const metaDecisionsBySubmission = Object.fromEntries(metaDecisionsResult.rows.map((d) => [d.submission_id, d]));
    const decidedSubmissionIds = [...new Set([...Object.keys(chairDecisionsBySubmission), ...Object.keys(metaDecisionsBySubmission)])];

    const resolvedDecisions = decidedSubmissionIds.map((submissionId) => {
      const chairDecision = chairDecisionsBySubmission[submissionId];
      const metaDecision = metaDecisionsBySubmission[submissionId];
      const decision = chairDecision || metaDecision;
      return { submissionId, status: decision.status, remarks: decision.remarks, metaStatus: metaDecision?.status || null, metaRemarks: metaDecision?.remarks || null };
    });

    if (resolvedDecisions.length > 0) {
      const metaClient = await pool.connect();
      try {
        await metaClient.query("BEGIN");
        for (const decision of resolvedDecisions) {
          await metaClient.query(
            "update submissions set submission_status = $1, remarks = $2, meta_reviewer_status = $3, meta_reviewer_remarks = $4 where submission_id = $5",
            [decision.status, decision.remarks, decision.metaStatus, decision.metaRemarks, decision.submissionId]
          );
          // Appends this round to the submission's permanent decision
          // history (migration 040) - unlike the columns just updated
          // above, this is never overwritten, so an earlier round's
          // decision (e.g. "Revision Required") stays visible on the
          // Review Details modal even after a later round decides
          // something else.
          await metaClient.query(
            "insert into submission_decision_history (submission_id, meta_reviewer_status, meta_reviewer_remarks, chair_status, chair_remarks) values ($1,$2,$3,$4,$5)",
            [decision.submissionId, decision.metaStatus, decision.metaRemarks, decision.status, decision.remarks]
          );
        }
        await metaClient.query("delete from meta_reviewer_decision where submission_id = ANY($1)", [decidedSubmissionIds]);
        await metaClient.query("delete from chair_final_decision where submission_id = ANY($1)", [decidedSubmissionIds]);
        await metaClient.query("COMMIT");
      } catch (txErr) {
        await metaClient.query("ROLLBACK");
        throw txErr;
      } finally {
        metaClient.release();
      }
      for (const decision of resolvedDecisions) {
        const author = authors.rows.find((a) => a.submission_id === decision.submissionId);
        if (author) {
          author.submission_status = decision.status;
          author.remarks = decision.remarks;
        }
        newlyDecidedSubmissionIds.add(decision.submissionId);
      }
    }
  }

  // Invalidate right after the only database writes in this route, and
  // before any email is sent. The mutation (if any) has already committed at
  // this point; a later sendMail failure (e.g. SMTP unavailable) must not
  // leave an already-changed status stuck in a stale cache - that failure
  // would otherwise abort the request before reaching an invalidation call
  // placed after the email loop below.
  await invalidateConferenceSubmissionCache(authors.rows.flatMap((a) => [a.primary_author, ...(a.co_authors || [])]), conference_id);

  for(let i=0;i<authors.rows.length;i++){

    if(authors.rows[i].submission_status=="Submitted Revised Paper" || authors.rows[i].submission_status=="Submitted for Review" || authors.rows[i].submission_status=="DESK ACCEPT"){

      pending_acceptance_notifications[i] = authors.rows[i].submission_id;
      pending_acceptance_notifications_titles[i] = authors.rows[i].title;

    }
    else if (newlyDecidedSubmissionIds.has(authors.rows[i].submission_id)) {
      // Only email submissions whose decision is newly published right now -
      // anything else sitting in a non-pending status was already decided
      // (and already emailed) at an earlier publish.
      try {
        const authorName = await getUserDisplayName(authors.rows[i].primary_author);
        await sendSubmissionLifecycleEmail(
          authors.rows[i].primary_author,
          "peer_review_decision",
          {
            authorName,
            conferenceName: conference_data.rows[0].title,
            title: authors.rows[i].title,
            paperId: formatPaperId(authors.rows[i].paper_number),
            decision: authors.rows[i].submission_status,
            reviewerComments: authors.rows[i].remarks,
          },
          authors.rows[i].co_authors
        );
      } catch (mailErr) {
        console.error(`Error notifying ${authors.rows[i].primary_author} of their decision (submission ${authors.rows[i].submission_id}):`, mailErr);
        notificationFailures.push(authors.rows[i].primary_author);
      }
    }
  }

  if(pending_acceptance_notifications.length>0){

    console.log(pending_acceptance_notifications);

    return res.render("chair/pending-acceptance.ejs",{pending_acceptance_notifications_titles, pending_acceptance_notifications});

  }

  const failureNote = notificationFailures.length
    ? ` (${notificationFailures.length} notification(s) failed to send - check logs)`
    : "";
  return res.redirect("/chair/dashboard/view-submissions/"+conference_id+"?message=" + encodeURIComponent(`Acceptance Notification Published!${failureNote}`));
} catch (err) {
  console.error("Error publishing review results:", err);
  // DBA-014 (security-audit): this used to append the raw err.message
  // (which can include internal DB error text - constraint names, query
  // fragments) into a user-facing redirect URL. Full detail is already
  // logged server-side above; the chair only needs a generic message.
  return res.redirect("/chair/dashboard/view-submissions/"+conference_id+"?message=" + encodeURIComponent("An unexpected error occurred while publishing review results. Please try again or contact support."));
}
});

// The chair's own final decision for one submission - distinct from a
// meta-reviewer's recommendation (POST /submit-meta-reviewer-decision/:id):
// the meta-reviewer's call is advisory only, and the chair may agree with
// it, override it, or decide a submission that never had one at all. Saved
// to its own staging table (chair_final_decision, migration 039) rather
// than meta_reviewer_decision, so the meta-reviewer's original
// recommendation survives even once the chair overrides it - both get
// copied onto the submission at publish time (see POST
// /publish/review-results and POST
// /chair/dashboard/publish-submission-decision/:id below), the chair's
// decision into submission_status/remarks, the meta-reviewer's into
// meta_reviewer_status/meta_reviewer_remarks, so both can be shown
// side by side afterwards.
app.post("/chair/dashboard/submit-final-decision/:id", checkChairAuth, async (req, res) => {
  const submission_id = req.params.id;
  try {
    const submissionResult = await pool.query(
      "select conference_id, track_id from submissions where submission_id = $1",
      [submission_id]
    );
    const submission = submissionResult.rows[0];
    if (!submission) {
      return res.redirect("/chair/dashboard?message=Submission not found.");
    }
    if (!(await chairOwnsConference(req.user.email, submission.conference_id))) {
      return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
    }

    const { status, remarks } = req.body;
    if (!SUBMISSION_DECIDED_STATUSES.includes(status)) {
      return res.redirect(`/chair/dashboard/view-submissions/${submission.conference_id}?message=` + encodeURIComponent("Not a valid final decision."));
    }
    // Same enforcement as POST /submit-meta-reviewer-decision/:id - the
    // dropdown already hides whichever acceptance option this Track
    // doesn't allow, this is what actually stops it being chosen by
    // posting directly.
    if (!isDecisionAllowed(status, await getAllowedDecisionsForTrack(submission.track_id))) {
      return res.redirect(`/chair/dashboard/view-submissions/${submission.conference_id}?message=` + encodeURIComponent("That decision is not available for this submission's Track."));
    }

    await pool.query(
      "insert into chair_final_decision (submission_id, status, remarks) values($1,$2,$3) on conflict (submission_id) do update set status = excluded.status, remarks = excluded.remarks",
      [submission_id, status, remarks]
    );

    return res.redirect(`/chair/dashboard/view-submissions/${submission.conference_id}?message=` + encodeURIComponent("Final decision saved. Use \"Publish Results for This Submission\" (or Publish Review Results) to notify the author."));
  } catch (err) {
    console.error("Error submitting final decision:", err);
    return res.redirect("/chair/dashboard?message=" + encodeURIComponent("An unexpected error occurred while saving the final decision."));
  }
});

// Same apply-and-email behavior as POST /publish/review-results, but for a
// single submission - so the chair can notify an author as soon as that
// paper's decision is ready, instead of only being able to publish every
// decided submission in the conference at once.
app.post("/chair/dashboard/publish-submission-decision/:id", checkChairAuth, async (req, res) => {
  const submission_id = req.params.id;
  try {
    const submissionResult = await pool.query(
      "select submission_id, conference_id, title, primary_author, co_authors, paper_number from submissions where submission_id = $1",
      [submission_id]
    );
    const submission = submissionResult.rows[0];
    if (!submission) {
      return res.redirect("/chair/dashboard?message=Submission not found.");
    }
    if (!(await chairOwnsConference(req.user.email, submission.conference_id))) {
      return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
    }

    const [chairDecisionResult, metaDecisionResult] = await Promise.all([
      pool.query("select status, remarks from chair_final_decision where submission_id = $1", [submission_id]),
      pool.query("select status, remarks from meta_reviewer_decision where submission_id = $1", [submission_id]),
    ]);
    // The chair's own decision wins if one was submitted; falling back to
    // the meta-reviewer's recommendation directly only covers a submission
    // the chair hasn't explicitly decided yet (older conferences that
    // predate the chair-decision step, or one simply not gotten to yet).
    const chairDecision = chairDecisionResult.rows[0];
    const metaDecision = metaDecisionResult.rows[0];
    const decision = chairDecision || metaDecision;
    if (!decision) {
      return res.redirect(`/chair/dashboard/view-submissions/${submission.conference_id}?message=` + encodeURIComponent("This paper doesn't have a final decision submitted yet."));
    }

    // Same all-or-nothing transaction as /publish/review-results (DB-06,
    // security-audit/COMPLETE_FINDINGS_REGISTER.md) - applying the decision
    // and clearing the staging rows must not be allowed to split apart.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "update submissions set submission_status = $1, remarks = $2, meta_reviewer_status = $3, meta_reviewer_remarks = $4 where submission_id = $5",
        [decision.status, decision.remarks, metaDecision?.status || null, metaDecision?.remarks || null, submission_id]
      );
      // Appends this round to the submission's permanent decision history
      // (migration 040) - see the matching comment in POST
      // /publish/review-results.
      await client.query(
        "insert into submission_decision_history (submission_id, meta_reviewer_status, meta_reviewer_remarks, chair_status, chair_remarks) values ($1,$2,$3,$4,$5)",
        [submission_id, metaDecision?.status || null, metaDecision?.remarks || null, decision.status, decision.remarks]
      );
      await client.query("delete from meta_reviewer_decision where submission_id = $1", [submission_id]);
      await client.query("delete from chair_final_decision where submission_id = $1", [submission_id]);
      await client.query("COMMIT");
    } catch (txErr) {
      await client.query("ROLLBACK");
      throw txErr;
    } finally {
      client.release();
    }

    await invalidateConferenceSubmissionCache([submission.primary_author, ...(submission.co_authors || [])], submission.conference_id);

    const conferenceResult = await pool.query("select title from conferences where conference_id = $1", [submission.conference_id]);
    let failureNote = "";
    try {
      const authorName = await getUserDisplayName(submission.primary_author);
      await sendSubmissionLifecycleEmail(
        submission.primary_author,
        "peer_review_decision",
        {
          authorName,
          conferenceName: conferenceResult.rows[0]?.title,
          title: submission.title,
          paperId: formatPaperId(submission.paper_number),
          decision: decision.status,
          reviewerComments: decision.remarks,
        },
        submission.co_authors
      );
    } catch (mailErr) {
      console.error(`Error notifying ${submission.primary_author} of their decision (submission ${submission_id}):`, mailErr);
      failureNote = " (the notification email failed to send - check logs)";
    }

    return res.redirect(`/chair/dashboard/view-submissions/${submission.conference_id}?message=` + encodeURIComponent(`Results published for this paper!${failureNote}`));
  } catch (err) {
    console.error("Error publishing submission decision:", err);
    return res.redirect("/chair/dashboard?message=" + encodeURIComponent("An unexpected error occurred while publishing this paper's results."));
  }
});

app.get("/chair/dashboard/edit-sessions/:id", checkChairAuth, async (req, res) => {
  const sessionTrack = await pool.query("select conference_id from conference_tracks where track_id = $1", [req.params.id]);
  if (!sessionTrack.rows[0] || !(await chairOwnsConference(req.user.email, sessionTrack.rows[0].conference_id))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to manage this subject area.");
  }
  try {
    // Helper function to format dates for HTML date inputs (yyyy-mm-dd)
    const formatDateForInput = (dateString) => {
      if (!dateString) return '';
      const date = new Date(dateString);
      const year = date.getUTCFullYear();
      const month = String(date.getUTCMonth() + 1).padStart(2, '0');
      const day = String(date.getUTCDate()).padStart(2, '0');
      return `${year}-${month}-${day}`;
    };

    // Fetch track by track_id
    const trackResult = await pool.query(
      `SELECT * FROM conference_tracks WHERE track_id = $1 LIMIT 1;`,
      [req.params.id]
    );
    const trackRaw = trackResult.rows[0];

    if (!trackRaw) {
      return res.redirect("/chair/dashboard?message=" + encodeURIComponent("Subject area not found."));
    }

    const track = {
      ...trackRaw,
      presentation_date: formatDateForInput(trackRaw.presentation_date)
    };

    res.render("chair/edit-sessions.ejs", {
      user: req.user,
      trackid: req.params.id,
      track,
      message: req.query.message || null,
    });

  } catch (err) {
    console.error("Error fetching track:", err);
    return res.redirect("/chair/dashboard?message=" + encodeURIComponent("Error fetching sessions."));
  }
});

// Shared by the chair's manage-sessions (oral presentation) page and its
// Excel export - same per-track leaderboard / Final Camera Ready Papers
// data the page already builds.
async function loadOralSessionsDashboardData(conferenceId) {
  // ---------- helper ----------
  const formatDate = (dateString) => {
    if (!dateString) return dateString;
    const d = new Date(dateString);
    return `${String(d.getUTCDate()).padStart(2, "0")}-${String(
      d.getUTCMonth() + 1
    ).padStart(2, "0")}-${d.getUTCFullYear()}`;
  };

  // ---------- conference ----------
  const confResult = await pool.query(
    `SELECT * FROM conferences WHERE conference_id = $1 LIMIT 1`,
    [conferenceId]
  );
  const conferenceRaw = confResult.rows[0];
  if (!conferenceRaw) return null;

  const conference = {
    ...conferenceRaw,
    conference_start_date: formatDate(conferenceRaw.conference_start_date),
    conference_end_date: formatDate(conferenceRaw.conference_end_date),
    full_paper_submission: formatDate(conferenceRaw.full_paper_submission),
    acceptance_notification: formatDate(
      conferenceRaw.acceptance_notification
    ),
    camera_ready_paper_submission: formatDate(
      conferenceRaw.camera_ready_paper_submission
    ),
  };

  // ---------- tracks (subject areas) ----------
  // A Track whose chair-set Allowed Decisions (conference_groups) only
  // permits "Accepted for Poster Presentation" - i.e. allow_oral_decision
  // is false - can never have a submission reach an oral decision at all,
  // so none of its subject areas belong on this page. An ungrouped subject
  // area (no Track) has nothing to restrict it and always stays, same
  // reasoning as getAllowedDecisionsForTrack elsewhere in this file.
  const tracksResult = await pool.query(
    `SELECT t.*, g.group_name
     FROM conference_tracks t
     LEFT JOIN conference_groups g ON g.group_id = t.group_id
     WHERE t.conference_id = $1
       AND COALESCE(g.allow_oral_decision, true)
     ORDER BY g.group_name NULLS LAST, t.track_name`,
    [conferenceId]
  );

  const tracks = tracksResult.rows.map((t) => ({
    ...t,
    presentation_date: formatDate(t.presentation_date),
  }));

  // ---------- leaderboard submissions (ONLY presentation completed) ----------
  const leaderboardSubsResult = await pool.query(
    `SELECT * FROM submissions
     WHERE conference_id = $1
     AND submission_status = $2`,
    [conferenceId, "Presentation Completed"]
  );
  const leaderboardSubs = leaderboardSubsResult.rows;

  // ---------- count per track ----------
  const trackCounts = {};
  leaderboardSubs.forEach((s) => {
    trackCounts[s.track_id] = (trackCounts[s.track_id] || 0) + 1;
  });

  const count = tracks.map((t) => ({
    track_id: t.track_id,
    track_name: t.track_name,
    count: trackCounts[t.track_id] || 0,
  }));

  // ---------- FCRP submissions for every track in this conference, in one query ----------
  const fcrpResult = await pool.query(
    `SELECT * FROM submissions
     WHERE conference_id = $1
     AND submission_status = $2`,
    [conferenceId, "Submitted Final Camera Ready Paper for Oral Presentation"]
  );

  const data = await buildLeaderboardAndFcrpByTrack(tracks, leaderboardSubs, fcrpResult.rows);

  // Imported paper-wise slots, listed under each subject area.
  const slotRows = (await pool.query(
    `select s.track_id, s.paper_number, s.title, ps.slot_date, ps.start_time, ps.end_time, ps.mode
       from presentation_slots ps join submissions s on s.submission_id = ps.submission_id
      where s.conference_id = $1
      order by ps.slot_date, ps.start_time, s.paper_number`,
    [conferenceId]
  )).rows;
  const slotsByTrack = {};
  for (const r of slotRows) {
    (slotsByTrack[r.track_id] ||= []).push({
      paperId: formatPaperId(r.paper_number),
      title: r.title,
      date: formatDate(r.slot_date),
      start: String(r.start_time).slice(0, 5),
      end: String(r.end_time).slice(0, 5),
      mode: r.mode,
    });
  }

  const tracksWithData = tracks.map((track) => ({
    ...track,
    leaderboard: data.leaderboardByTrack[track.track_id] || [],
    finalCameraReadyPapers: data.fcrpByTrack[track.track_id] || [],
    presentationSlots: slotsByTrack[track.track_id] || [],
  }));

  // Group subject areas by their Track for the page's Track-accordion-
  // of-Subject-Area-accordions layout. An ungrouped subject area (no
  // Track - "directly under the conference") gets its own synthetic
  // group so it's never silently dropped. Order matches the tracks
  // query's own ORDER BY (group_name, then track_name within it).
  const groupsById = new Map();
  for (const track of tracksWithData) {
    const key = track.group_id || "__ungrouped__";
    if (!groupsById.has(key)) {
      groupsById.set(key, {
        groupId: track.group_id || null,
        groupName: track.group_name || null,
        subjectAreas: [],
      });
    }
    groupsById.get(key).subjectAreas.push(track);
  }
  const groups = [...groupsById.values()];

  return { conference, tracks: tracksWithData, groups, count };
}

// DB-08 (security-audit/COMPLETE_FINDINGS_REGISTER.md): shared by the oral
// and poster session dashboards. Previously each leaderboard submission ran
// 3 separate queries (review scores, panelist score, author names) inside a
// per-submission loop - for N submissions that's up to 3N+ queries per page
// load, and since peer_review.submission_id had no index at the time this
// was written, each one was a full table scan (fixed separately in
// migration 013/DB-07). This version runs exactly 3 queries total
// (review scores, panelist scores, author names), batched across every
// leaderboard submission via = ANY($1), then groups the results in JS -
// same displayed data, same sorting/ranking semantics, far fewer queries.
async function buildLeaderboardAndFcrpByTrack(tracks, leaderboardSubs, fcrpSubs, groupKeyFn = (s) => s.track_id) {
  const formatAuthor = (email, emailToNameMap = {}) =>
    emailToNameMap[email] ? `${emailToNameMap[email]} (${email})` : email;

  const leaderboardIds = leaderboardSubs.map((s) => s.submission_id);

  const reviewRows = leaderboardIds.length
    ? (await pool.query(
        `SELECT
           pr.submission_id,
           pr.reviewer,
           COALESCE(rs.mean_score, pr.mean_score) AS final_score,
           (rs.mean_score IS NOT NULL) AS is_revised
         FROM peer_review pr
         LEFT JOIN revised_submissions rs
           ON pr.submission_id = rs.submission_id
           AND pr.reviewer = rs.reviewer
         WHERE pr.submission_id = ANY($1)`,
        [leaderboardIds]
      )).rows
    : [];
  const reviewsBySubmission = {};
  for (const r of reviewRows) {
    (reviewsBySubmission[r.submission_id] ||= []).push(r);
  }

  const panelistRows = leaderboardIds.length
    ? (await pool.query(
        `SELECT submission_id, panelist_score
         FROM final_camera_ready_submissions
         WHERE submission_id = ANY($1)`,
        [leaderboardIds]
      )).rows
    : [];
  const panelistScoreBySubmission = Object.fromEntries(
    panelistRows.map((p) => [p.submission_id, p.panelist_score])
  );

  const allEmails = [...new Set([
    ...leaderboardSubs.flatMap((s) => [s.primary_author, ...(s.co_authors || [])]),
    ...fcrpSubs.flatMap((s) => [s.primary_author, ...(s.co_authors || [])]),
  ].filter(Boolean))];
  const userRows = allEmails.length
    ? (await pool.query(`SELECT email, name FROM users WHERE email = ANY($1)`, [allEmails])).rows
    : [];
  const userMap = Object.fromEntries(userRows.map((u) => [u.email, u.name]));

  const leaderboardByTrack = {};
  for (const sub of leaderboardSubs) {
    const reviews = reviewsBySubmission[sub.submission_id] || [];
    let reviewerScore = null;
    let usedRevisedScore = false;
    if (reviews.length > 0) {
      reviewerScore =
        reviews.reduce((sum, r) => {
          if (r.is_revised) usedRevisedScore = true;
          return sum + (r.final_score || 0);
        }, 0) / reviews.length;
    }

    const panelistScore = panelistScoreBySubmission[sub.submission_id] ?? null;

    let averageScore = null;
    if (reviewerScore !== null && panelistScore !== null) averageScore = (reviewerScore + panelistScore) / 2;
    else averageScore = reviewerScore ?? panelistScore;

    const entry = {
      ...sub,
      paperId: formatPaperId(sub.paper_number) || "—",
      reviewerScore: reviewerScore !== null ? +reviewerScore.toFixed(2) : null,
      scoreLabel: usedRevisedScore ? "Revised" : "Original",
      panelistScore: panelistScore !== null ? +panelistScore.toFixed(2) : null,
      averageScore: averageScore !== null ? +averageScore.toFixed(2) : null,
      primary_author_formatted: formatAuthor(sub.primary_author, userMap),
      co_authors_formatted: (sub.co_authors || []).map((email) => formatAuthor(email, userMap)).join(", "),
    };
    (leaderboardByTrack[groupKeyFn(sub)] ||= []).push(entry);
  }
  for (const trackId of Object.keys(leaderboardByTrack)) {
    const entries = leaderboardByTrack[trackId];
    const ranked = entries
      .filter((l) => l.averageScore !== null)
      .sort((a, b) => b.averageScore - a.averageScore)
      .map((l, i) => ({ ...l, rank: i + 1 }));
    const unranked = entries.filter((l) => l.averageScore === null).map((l) => ({ ...l, rank: null }));
    leaderboardByTrack[trackId] = [...ranked, ...unranked];
  }
  // Groups with no leaderboard rows at all still need an entry so callers
  // can safely index by the group key without an extra existence check.
  for (const track of tracks) {
    if (!leaderboardByTrack[groupKeyFn(track)]) leaderboardByTrack[groupKeyFn(track)] = [];
  }

  const fcrpByTrack = {};
  for (const paper of fcrpSubs) {
    const entry = {
      ...withSignedPaperUrl(paper),
      paperId: formatPaperId(paper.paper_number) || "—",
      primary_author_formatted: formatAuthor(paper.primary_author, userMap),
      co_authors_formatted: (paper.co_authors || []).map((email) => formatAuthor(email, userMap)).join(", "),
    };
    (fcrpByTrack[groupKeyFn(paper)] ||= []).push(entry);
  }
  for (const track of tracks) {
    if (!fcrpByTrack[groupKeyFn(track)]) fcrpByTrack[groupKeyFn(track)] = [];
  }

  return { leaderboardByTrack, fcrpByTrack };
}

app.get(
  "/chair/dashboard/manage-sessions/:id",
  checkChairAuth,
  async (req, res) => {
  if (!(await chairOwnsConference(req.user.email, req.params.id))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
  }
    try {
      const data = await loadOralSessionsDashboardData(req.params.id);
      if (!data) {
        return res.redirect("/chair/dashboard?message=" + encodeURIComponent("Conference not found."));
      }
      res.render("chair/manage-sessions.ejs", {
        user: req.user,
        tracks: data.tracks,
        groups: data.groups,
        conference: data.conference,
        count: data.count,
        message: req.query.message || null,
      });
    } catch (err) {
      console.error("manage-sessions error:", err);
      res.redirect("/chair/dashboard?message=" + encodeURIComponent("Error fetching data"));
    }
  }
);

app.get(
  "/chair/dashboard/manage-sessions/:id/export",
  checkChairAuth,
  conferenceOperationCooldown("oral-sessions-export", 10),
  async (req, res) => {
    if (!(await chairOwnsConference(req.user.email, req.params.id))) {
      return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
    }
    try {
      const data = await loadOralSessionsDashboardData(req.params.id);
      if (!data) {
        return res.redirect("/chair/dashboard?message=" + encodeURIComponent("Conference not found."));
      }

      const workbook = new ExcelJS.Workbook();

      const leaderboardSheet = workbook.addWorksheet("Leaderboard");
      leaderboardSheet.columns = [
        { header: "Subject Area", key: "trackName", width: 25 },
        { header: "Rank", key: "rank", width: 8 },
        { header: "Paper ID", key: "paperId", width: 12 },
        { header: "Paper Title", key: "title", width: 40 },
        { header: "Primary Author", key: "primaryAuthor", width: 30 },
        { header: "Co-Authors", key: "coAuthors", width: 30 },
        { header: "Reviewer Score", key: "reviewerScore", width: 16 },
        { header: "Panelist Score", key: "panelistScore", width: 16 },
        { header: "Average Score", key: "averageScore", width: 16 },
      ];
      leaderboardSheet.getRow(1).font = { bold: true };
      for (const track of data.tracks) {
        for (const sub of track.leaderboard) {
          leaderboardSheet.addRow({
            trackName: track.group_name ? `${track.group_name}: ${track.track_name}` : track.track_name,
            rank: sub.rank ?? "N/A",
            paperId: sub.paperId,
            title: sub.title,
            primaryAuthor: sub.primary_author_formatted,
            coAuthors: sub.co_authors_formatted,
            reviewerScore: sub.reviewerScore ?? "",
            panelistScore: sub.panelistScore ?? "",
            averageScore: sub.averageScore ?? "",
          });
        }
      }

      const fcrpSheet = workbook.addWorksheet("Final Camera Ready Papers");
      fcrpSheet.columns = [
        { header: "Subject Area", key: "trackName", width: 25 },
        { header: "Paper ID", key: "paperId", width: 12 },
        { header: "Paper Title", key: "title", width: 40 },
        { header: "Primary Author", key: "primaryAuthor", width: 30 },
        { header: "Co-Authors", key: "coAuthors", width: 30 },
      ];
      fcrpSheet.getRow(1).font = { bold: true };
      for (const track of data.tracks) {
        for (const paper of track.finalCameraReadyPapers) {
          fcrpSheet.addRow({
            trackName: track.group_name ? `${track.group_name}: ${track.track_name}` : track.track_name,
            paperId: paper.paperId,
            title: paper.title,
            primaryAuthor: paper.primary_author_formatted,
            coAuthors: paper.co_authors_formatted,
          });
        }
      }

      const fileName = `oral-sessions-${req.params.id}.xlsx`;
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
      await workbook.xlsx.write(res);
      return res.end();
    } catch (err) {
      console.error("Error exporting oral sessions:", err);
      return res.redirect(`/chair/dashboard/manage-sessions/${req.params.id}?message=` + encodeURIComponent("Error exporting data."));
    }
  }
);

// ---------- paper-wise oral presentation slots (CSV import per Track) ----------
const ORAL_SLOT_STATUSES = [
  "Accepted for Oral Presentation",
  "Submitted Final Camera Ready Paper for Oral Presentation",
  "Presentation Completed",
];
const SLOT_HEADER_ALIASES = {
  "paper id": "paperId", "paperid": "paperId", "paper": "paperId",
  "date": "date", "slot date": "date", "presentation date": "date",
  "start time": "start", "start": "start", "from": "start",
  "end time": "end", "end": "end", "to": "end",
  "mode": "mode", "mode of presentation": "mode",
};

// Small RFC 4180 reader: quoted fields, "" escapes, CRLF. Kept local rather
// than ExcelJS's CSV reader, which turns "10:30" or "05-01-2027" into Dates.
function parseCsvText(text) {
  const rows = [];
  let row = [], field = "", quoted = false;
  text = String(text).replace(/^\uFEFF/, "");
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); rows.push(row); row = []; field = "";
    } else field += c;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((v) => v.trim() !== ""));
}

// "2027-01-05", "05-01-2027", "05/01/2027" or "05.01.2027" -> "2027-01-05".
function parseSlotDate(value) {
  const v = String(value || "").trim();
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(v);
  let y, mo, d;
  if (m) [, y, mo, d] = m;
  else if ((m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(v))) [, d, mo, y] = m;
  else return null;
  const date = new Date(Date.UTC(+y, +mo - 1, +d));
  if (date.getUTCFullYear() !== +y || date.getUTCMonth() !== +mo - 1 || date.getUTCDate() !== +d) return null;
  return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

// "14:30", "14:30:00", "2:30 PM", "2:30:00 pm" -> "14:30".
function parseSlotTime(value) {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([ap]\.?m\.?)?$/i.exec(String(value || "").trim());
  if (!m) return null;
  let h = +m[1];
  const min = +m[2];
  const suffix = m[4] ? m[4].toLowerCase().replace(/\./g, "") : null;
  if (min > 59) return null;
  if (suffix) {
    if (h < 1 || h > 12) return null;
    h = (h % 12) + (suffix === "pm" ? 12 : 0);
  } else if (h > 23) return null;
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

// The oral papers of one Track (group_id, or "none" for subject areas with no
// Track), keyed by paper number, with their subject area's session date.
async function loadTrackOralPapers(conferenceId, groupKey) {
  const result = await pool.query(
    `select s.submission_id, s.paper_number, s.title, s.submission_status, t.track_name, t.presentation_date,
            ps.slot_date, ps.start_time, ps.end_time, ps.mode
       from submissions s
       join conference_tracks t on t.track_id = s.track_id
       left join presentation_slots ps on ps.submission_id = s.submission_id
      where s.conference_id = $1 and s.submission_status = any($2)
        and (case when $3 = 'none' then t.group_id is null else t.group_id::text = $3 end)
      order by s.paper_number`,
    [conferenceId, ORAL_SLOT_STATUSES, String(groupKey)]
  );
  return result.rows;
}

const csvCell = (v) => /[",\r\n]/.test(String(v ?? "")) ? `"${String(v).replace(/"/g, '""')}"` : String(v ?? "");

// A ready-to-fill CSV of the Track's oral papers (existing slots included).
app.get("/chair/dashboard/presentation-slots/:id/template", checkChairAuth, async (req, res) => {
  if (!(await chairOwnsConference(req.user.email, req.params.id))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
  }
  try {
    const papers = await loadTrackOralPapers(req.params.id, req.query.group || "none");
    const lines = [["Paper ID", "Paper Title", "Subject Area", "Date", "Start Time", "End Time", "Mode"]];
    for (const p of papers) {
      lines.push([
        formatPaperId(p.paper_number), p.title, p.track_name,
        p.slot_date || p.presentation_date || "",
        p.start_time ? String(p.start_time).slice(0, 5) : "",
        p.end_time ? String(p.end_time).slice(0, 5) : "",
        p.mode || "",
      ]);
    }
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="paper-wise-schedule.csv"');
    return res.send("\uFEFF" + lines.map((l) => l.map(csvCell).join(",")).join("\r\n") + "\r\n");
  } catch (err) {
    console.error("Error building presentation slot template:", err);
    return res.redirect(`/chair/dashboard/manage-sessions/${req.params.id}?message=` + encodeURIComponent("Error downloading the template."));
  }
});

// Imports a Track's paper-wise slots. Every row is checked first; if any row
// is wrong nothing is saved. Re-importing a paper replaces its slot.
app.post("/chair/dashboard/presentation-slots/:id/import", checkChairAuth, (req, res) => {
  uploadReviewImport.single("file")(req, res, async (err) => {
    const conferenceId = req.params.id;
    const pageUrl = `/chair/dashboard/manage-sessions/${conferenceId}`;
    const back = (message) => res.redirect(`${pageUrl}?message=` + encodeURIComponent(message));
    try {
      if (!(await chairOwnsConference(req.user.email, conferenceId))) {
        return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
      }
      if (err instanceof multer.MulterError) {
        return back(err.code === "LIMIT_FILE_SIZE" ? "Error: File size exceeds 4MB limit." : "Error: Please upload a .csv file.");
      }
      if (err) throw err;
      if (csrfRejectUnlessSkipped(req, res, pageUrl)) return;
      if (!req.file || !/\.csv$/i.test(req.file.originalname || "")) return back("Error: Please upload a .csv file.");

      const groupKey = String(req.body.group_id || "none");
      if (groupKey !== "none") {
        const owned = await pool.query("select 1 from conference_groups where group_id::text = $1 and conference_id = $2", [groupKey, conferenceId]);
        if (!owned.rows[0]) return back("Invalid Track selected.");
      }

      const table = parseCsvText(req.file.buffer.toString("utf8"));
      if (table.length < 2) return back("The file has no data rows.");
      const columns = {};
      table[0].forEach((h, i) => {
        const key = SLOT_HEADER_ALIASES[String(h).trim().toLowerCase().replace(/\s+/g, " ")];
        if (key && columns[key] === undefined) columns[key] = i;
      });
      const missing = [["paperId", "Paper ID"], ["start", "Start Time"], ["end", "End Time"]].filter(([k]) => columns[k] === undefined).map(([, l]) => l);
      if (missing.length) return back(`The file is missing the column(s): ${missing.join(", ")}.`);

      const papers = await loadTrackOralPapers(conferenceId, groupKey);
      const byNumber = new Map(papers.map((p) => [Number(p.paper_number), p]));
      const errors = [];
      const slots = [];
      const seen = new Set();
      for (let r = 1; r < table.length; r++) {
        const cell = (key) => (columns[key] === undefined ? "" : String(table[r][columns[key]] ?? "").trim());
        const line = `Row ${r + 1}`;
        const rawId = cell("paperId");
        if (!/^\d+$/.test(rawId)) { errors.push(`${line}: "${rawId}" is not a Paper ID.`); continue; }
        const paperId = formatPaperId(Number(rawId));
        const paper = byNumber.get(Number(rawId));
        if (!paper) { errors.push(`${line}: Paper ${paperId} is not an oral presentation paper of this Track.`); continue; }
        const rawDate = cell("date");
        const date = rawDate ? parseSlotDate(rawDate) : paper.presentation_date;
        if (!date) {
          errors.push(rawDate
            ? `${line}: "${rawDate}" is not a valid date (use DD-MM-YYYY).`
            : `${line}: Paper ${paperId} has no date, and its subject area has no session date.`);
          continue;
        }
        const start = parseSlotTime(cell("start"));
        const end = parseSlotTime(cell("end"));
        if (!start || !end) { errors.push(`${line}: Start and End Time must be times like 10:30 or 2:15 PM.`); continue; }
        if (end <= start) { errors.push(`${line}: End Time must be after Start Time.`); continue; }
        const rawMode = cell("mode").toLowerCase();
        if (rawMode && rawMode !== "online" && rawMode !== "offline") { errors.push(`${line}: Mode must be Online or Offline.`); continue; }
        if (seen.has(paper.submission_id)) { errors.push(`${line}: Paper ${paperId} appears more than once.`); continue; }
        seen.add(paper.submission_id);
        slots.push({ submissionId: paper.submission_id, date, start, end, mode: rawMode ? rawMode[0].toUpperCase() + rawMode.slice(1) : null });
      }
      if (errors.length) {
        const shown = errors.slice(0, 10).join(" ");
        return back(`Nothing was imported. Please fix ${errors.length === 1 ? "this problem" : `these ${errors.length} problems`} and upload again: ${shown}${errors.length > 10 ? ` (and ${errors.length - 10} more)` : ""}`);
      }

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        for (const s of slots) {
          await client.query(
            `insert into presentation_slots (submission_id, slot_date, start_time, end_time, mode)
             values ($1, $2, $3, $4, $5)
             on conflict (submission_id) do update
               set slot_date = excluded.slot_date, start_time = excluded.start_time,
                   end_time = excluded.end_time, mode = excluded.mode, updated_at = now()`,
            [s.submissionId, s.date, s.start, s.end, s.mode]
          );
        }
        await client.query("COMMIT");
      } catch (txErr) {
        await client.query("ROLLBACK");
        throw txErr;
      } finally {
        client.release();
      }
      return back(`Schedule imported: ${slots.length === 1 ? "1 paper now has" : `${slots.length} papers now have`} a presentation slot.`);
    } catch (error) {
      console.error("Error importing presentation slots:", error);
      return back("Something went wrong while importing the schedule.");
    }
  });
});





// Shared by the chair's manage-poster-sessions page, its Excel export, and
// the Poster Presentation Coordinator's score-posters page - all three show
// the same session details / leaderboard / Final Camera Ready Papers data,
// just with a different authorization check and (for score-posters) an
// added scoring form on top of the FCRP table.
async function loadPosterSessionsDashboardData(conferenceId) {
  // Helper function to format dates for display (dd-mm-yyyy)
  const formatDate = (dateString) => {
    if (!dateString) return dateString;
    const date = new Date(dateString);
    const day = String(date.getUTCDate()).padStart(2, '0');
    const month = String(date.getUTCMonth() + 1).padStart(2, '0');
    const year = date.getUTCFullYear();
    return `${day}-${month}-${year}`;
  };

  // Helper function to format dates for HTML date inputs (yyyy-mm-dd)
  const formatDateForInput = (dateString) => {
    if (!dateString) return '';
    const date = new Date(dateString);
    const year = date.getUTCFullYear();
    const month = String(date.getUTCMonth() + 1).padStart(2, '0');
    const day = String(date.getUTCDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  };

  const confRaw = await pool.query(
    `SELECT * FROM conferences WHERE conference_id = $1 LIMIT 1;`,
    [conferenceId]
  );
  if (!confRaw.rows[0]) return null;

  const conference = {
    ...confRaw.rows[0],
    conference_start_date: formatDate(confRaw.rows[0].conference_start_date),
    conference_end_date: formatDate(confRaw.rows[0].conference_end_date),
    full_paper_submission: formatDate(confRaw.rows[0].full_paper_submission),
    acceptance_notification: formatDate(confRaw.rows[0].acceptance_notification),
    camera_ready_paper_submission: formatDate(confRaw.rows[0].camera_ready_paper_submission)
  };

  const posterSessionResult = await pool.query(
    `SELECT * FROM poster_session WHERE conference_id = $1 LIMIT 1;`,
    [conferenceId]
  );
  const posterSessionRaw = posterSessionResult.rows[0] || {};
  const posterSession = posterSessionRaw.date ? {
    ...posterSessionRaw,
    date: formatDateForInput(posterSessionRaw.date)
  } : posterSessionRaw;

  const posterSubsResult = await pool.query(
    `SELECT * FROM submissions
     WHERE conference_id = $1
     AND submission_status = 'Submitted Final Camera Ready Paper for Poster Presentation';`,
    [conferenceId]
  );
  const posterSubmissions = posterSubsResult.rows;

  // ---------- leaderboard submissions (ONLY presentation completed) ----------
  const leaderboardSubsResult = await pool.query(
    `SELECT * FROM submissions
     WHERE conference_id = $1
     AND submission_status = $2`,
    [conferenceId, "Poster Scored"]
  );
  const leaderboardSubs = leaderboardSubsResult.rows;

  // DB-08 (security-audit/COMPLETE_FINDINGS_REGISTER.md): batched the same
  // way as loadOralSessionsDashboardData - 3 queries total across every
  // leaderboard submission instead of 3 per submission. See
  // buildLeaderboardAndFcrpByTrack's comment for the full rationale; this
  // poster dashboard isn't per-track, so it groups everything into one
  // synthetic bucket (a constant groupKeyFn) rather than a real track
  // grouping - the real track_id column on each submission/entry is left
  // completely untouched, since downstream code may still read it.
  const allBucketKey = () => "__all__";
  const batched = await buildLeaderboardAndFcrpByTrack(
    [{ bucket: "__all__" }],
    leaderboardSubs,
    posterSubmissions,
    allBucketKey
  );

  const finalLeaderboard = batched.leaderboardByTrack["__all__"] || [];
  const posterSubmissionsFormatted = batched.fcrpByTrack["__all__"] || [];

  return {
    conference,
    posterSession,
    submissions: posterSubmissionsFormatted,
    leaderboard: finalLeaderboard,
  };
}

app.get("/chair/dashboard/manage-poster-sessions/:id", checkChairAuth, async (req, res) => {
  if (!(await chairOwnsConference(req.user.email, req.params.id))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
  }
  try {
    const data = await loadPosterSessionsDashboardData(req.params.id);
    if (!data) {
      return res.redirect("/chair/dashboard?message=Conference not found.");
    }
    res.render("chair/manage-poster-sessions.ejs", {
      user: req.user,
      conference: data.conference,
      posterSession: data.posterSession,
      submissions: data.submissions,
      leaderboard: data.leaderboard,
      message: req.query.message || null,
    });

  } catch (err) {
    console.error("manage-poster-sessions error:", err);
    res.redirect("/chair/dashboard?message=" + encodeURIComponent("Error fetching data."));
  }
});

app.get("/chair/dashboard/manage-poster-sessions/:id/export", checkChairAuth, conferenceOperationCooldown("poster-sessions-export", 10), async (req, res) => {
  if (!(await chairOwnsConference(req.user.email, req.params.id))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
  }
  try {
    const data = await loadPosterSessionsDashboardData(req.params.id);
    if (!data) {
      return res.redirect("/chair/dashboard?message=Conference not found.");
    }

    const workbook = new ExcelJS.Workbook();

    const leaderboardSheet = workbook.addWorksheet("Leaderboard");
    leaderboardSheet.columns = [
      { header: "Rank", key: "rank", width: 8 },
      { header: "Paper ID", key: "paperId", width: 12 },
      { header: "Paper Title", key: "title", width: 40 },
      { header: "Primary Author", key: "primaryAuthor", width: 30 },
      { header: "Co-Authors", key: "coAuthors", width: 30 },
      { header: "Reviewer Score", key: "reviewerScore", width: 16 },
      { header: "Panelist Score", key: "panelistScore", width: 16 },
      { header: "Average Score", key: "averageScore", width: 16 },
    ];
    leaderboardSheet.getRow(1).font = { bold: true };
    for (const sub of data.leaderboard) {
      leaderboardSheet.addRow({
        rank: sub.rank ?? "N/A",
        paperId: sub.paperId,
        title: sub.title,
        primaryAuthor: sub.primary_author_formatted,
        coAuthors: sub.co_authors_formatted,
        reviewerScore: sub.reviewerScore ?? "",
        panelistScore: sub.panelistScore ?? "",
        averageScore: sub.averageScore ?? "",
      });
    }

    const fcrpSheet = workbook.addWorksheet("Final Camera Ready Papers");
    fcrpSheet.columns = [
      { header: "Paper ID", key: "paperId", width: 12 },
      { header: "Paper Title", key: "title", width: 40 },
      { header: "Primary Author", key: "primaryAuthor", width: 30 },
      { header: "Co-Authors", key: "coAuthors", width: 30 },
    ];
    fcrpSheet.getRow(1).font = { bold: true };
    for (const sub of data.submissions) {
      fcrpSheet.addRow({
        paperId: sub.paperId,
        title: sub.title,
        primaryAuthor: sub.primary_author_formatted,
        coAuthors: sub.co_authors_formatted,
      });
    }

    const fileName = `poster-sessions-${req.params.id}.xlsx`;
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    await workbook.xlsx.write(res);
    return res.end();
  } catch (err) {
    console.error("Error exporting poster sessions:", err);
    return res.redirect("/chair/dashboard?message=Error exporting poster sessions.");
  }
});


app.post("/chair/dashboard/set-poster-session/:id", checkChairAuth, async (req, res) => {
  if (!(await chairOwnsConference(req.user.email, req.params.id))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
  }
  

  const { session_date, start_time, end_time, conference_id,coordinators, vc_link } = req.body;
 try {
  // Split comma-separated coordinators into an array
  const coordinatorArray = coordinators
    ? coordinators.split(',').map(e => e.trim()).filter(e => e !== '')
    : [];

  // There's only one poster_session row per conference, so (unlike subject
  // areas) a removed coordinator can't still hold the role via "another
  // instance" - just diff old vs new directly.
  const priorCoordinatorsResult = await pool.query(
    "select coodinators from poster_session where conference_id = $1",
    [conference_id]
  );
  const oldCoordinators = priorCoordinatorsResult.rows[0]?.coodinators || [];
  const coordinatorDiff = diffEmailLists(oldCoordinators, coordinatorArray);

const posterClient = await pool.connect();
try {
  await posterClient.query("BEGIN");
  await posterClient.query(
  `UPDATE poster_session
   SET date = $1,
       start_time = $2,
       end_time = $3,
       coodinators = $4,
       vc_link=$5
   WHERE conference_id = $6;`,
  [session_date, start_time, end_time, coordinatorArray, String(vc_link || "").trim() || null, conference_id]
  );
  for (const removed of coordinatorDiff.removed) {
    await posterClient.query(
      "delete from conference_roles where conference_id = $1 and lower(email_id) = lower($2) and role = $3",
      [conference_id, removed, "poster_presentation_coordinator"]
    );
  }
  for (const coordinator of coordinatorDiff.added) {
    const existing = await posterClient.query(
      "select 1 from conference_roles where conference_id = $1 and lower(email_id) = lower($2) and role = $3",
      [conference_id, coordinator, "poster_presentation_coordinator"]
    );
    if (existing.rows.length === 0) {
      await posterClient.query("insert into conference_roles values($1, $2, $3)", [conference_id, coordinator, "poster_presentation_coordinator"]);
    }
  }
  await posterClient.query("COMMIT");
} catch (txErr) {
  await posterClient.query("ROLLBACK");
  throw txErr;
} finally {
  posterClient.release();
}

// Only notify newly added coordinators - not everyone, every time the
// chair re-saves the same list (e.g. just changing the date/time).
for (const coordinator of coordinatorDiff.added) {
  await sendRoleInvitationEmail(coordinator, "poster_presentation_coordinator", conference_id);
}

    res.redirect(
      `/chair/dashboard/manage-poster-sessions/${conference_id}?message=Poster session details saved successfully.`
    );

  } catch (err) {
    console.error("Error updating poster session:", err);
    return res.redirect(
      `/chair/dashboard/manage-poster-sessions/${conference_id}?message=Error setting poster session.`
    );
  }
});


app.post("/chair/dashboard/set-session/:id", checkChairAuth, async (req, res) => {
  try {
    const { session_date, start_time, end_time, panelists, conference_id } = req.body;
    const trackId = req.params.id;

    // DBA-001 (security-audit): this route updated conference_tracks by
    // track_id alone with no ownership check at all - any authenticated
    // chair (of any conference) could overwrite another chair's track
    // schedule/panelists. Derive the track's actual conference_id (never
    // trust req.body.conference_id for authorization - it's only used
    // below for the redirect) and check it the same way every sibling
    // route does, e.g. update-track just above.
    const trackOwner = await pool.query("select conference_id from conference_tracks where track_id = $1", [trackId]);
    if (!trackOwner.rows[0] || !(await chairOwnsConference(req.user.email, trackOwner.rows[0].conference_id))) {
      return res.redirect("/chair/dashboard?message=You are not authorized to manage this subject area.");
    }

    // Convert panelists input → cleaned array
    const panelistArray = panelists
      ? panelists.split(",").map(p => p.trim()).filter(p => p !== "")
      : [];

    await pool.query(
      `UPDATE conference_tracks
       SET presentation_date = $1,
           presentation_start_time = $2,
           presentation_end_time = $3,
           panelists = $4,
           status = 'Scheduled'
       WHERE track_id = $5;`,
      [session_date, start_time, end_time, panelistArray, trackId]
    );

    res.redirect(`/chair/dashboard/manage-sessions/${conference_id || ""}`);

  } catch (err) {
    console.error("Error setting session:", err);
    return res.redirect("/chair/dashboard?message=" + encodeURIComponent("Error setting up the session."));
  }
});


app.get("/panelist/active-session/:id", checkAuth, async (req, res) => {
  try {
    // 1. Fetch the tracks assigned to this panelist for the conference
    const trackResult = await pool.query(
      `SELECT * FROM conference_tracks
       WHERE conference_id = $1
       AND $2 = ANY(panelists)`,
      [req.params.id, req.user.email]
    );
    const trackinfo = trackResult.rows;

    if (trackinfo.length === 0) {
      return res.redirect("/dashboard?message=Subject area not found.");
    }

    const trackIds = trackinfo.map((track) => track.track_id);

    // 2. Session time enforcement
    let session_end_iso = null;
    const activeTrack = trackinfo.find(
      (track) =>
        track.presentation_date &&
        track.presentation_start_time &&
        track.presentation_end_time
    );
    if (activeTrack) {
      const windowResult = checkSessionTimeWindow(
        activeTrack.presentation_date,
        activeTrack.presentation_start_time,
        activeTrack.presentation_end_time
      );
      if (windowResult.blocked === "not_started") {
        return res.redirect('/dashboard?message=Session not started yet.');
      }
      if (windowResult.blocked === "ended") {
        return res.redirect('/dashboard?message=Session has ended.');
      }
      session_end_iso = windowResult.sessionEndIso;
    }

    // 3. Fetch approved oral presentation submissions for only the assigned
    // tracks, and only once registered - an accepted paper whose author
    // never completed registration isn't actually presenting, so panelists
    // shouldn't see it in the active session.
    const sessionResult = await pool.query(
      `SELECT * FROM submissions
       WHERE track_id = ANY($1)
       AND submission_status = 'Submitted Final Camera Ready Paper for Oral Presentation'
       AND EXISTS (SELECT 1 FROM registration r WHERE r.submission_id = submissions.submission_id)`,
      [trackIds]
    );
    const session = sessionResult.rows;

    // Get all unique emails for name lookup
    const allEmails = new Set();
    session.forEach(s => {
      allEmails.add(s.primary_author);
      (s.co_authors || []).forEach(e => allEmails.add(e));
    });

    let usersMap = {};
    if (allEmails.size > 0) {
      const userResult = await pool.query(
        `SELECT email, name FROM users WHERE email = ANY($1);`,
        [Array.from(allEmails)]
      );
      usersMap = Object.fromEntries(userResult.rows.map(u => [u.email, u.name]));
    }

    const formatNameEmail = (email) => usersMap[email] ? `${usersMap[email]} (${email})` : email;

    // 4. For each submission, fetch reviewer mean score and panelist score.
    // DBA-005 (security-audit): this used to run 2 queries PER submission
    // in the loop below (one for peer_review, one for
    // final_camera_ready_submissions) - batched here into 2 queries total
    // for the whole session instead, using = ANY($1), the same pattern
    // buildLeaderboardAndFcrpByTrack already uses for the same kind of
    // per-submission score lookup.
    const sessionSubmissionIds = session.map((s) => s.submission_id);
    let reviewScoresBySubmission = {};
    let panelistScoresBySubmission = {};
    if (sessionSubmissionIds.length > 0) {
      const [reviewScoresResult, panelistScoresResult] = await Promise.all([
        pool.query(
          `SELECT submission_id, mean_score FROM peer_review WHERE submission_id = ANY($1)`,
          [sessionSubmissionIds]
        ),
        pool.query(
          `SELECT submission_id, panelist_score, status FROM final_camera_ready_submissions WHERE submission_id = ANY($1)`,
          [sessionSubmissionIds]
        ),
      ]);
      reviewScoresResult.rows.forEach((r) => {
        if (!reviewScoresBySubmission[r.submission_id]) reviewScoresBySubmission[r.submission_id] = [];
        reviewScoresBySubmission[r.submission_id].push(r.mean_score);
      });
      panelistScoresResult.rows.forEach((r) => (panelistScoresBySubmission[r.submission_id] = r));
    }

    for (const paper of session) {
      // Reviewer scores
      const reviewScores = reviewScoresBySubmission[paper.submission_id] || [];
      if (reviewScores.length > 0) {
        const avg = reviewScores.reduce((sum, s) => sum + (s || 0), 0) / reviewScores.length;
        paper.mean_score = avg.toFixed(2);
      } else {
        paper.mean_score = null;
      }

      // Panelist scores
      const finalRow = panelistScoresBySubmission[paper.submission_id];
      paper.panelist_score = finalRow?.panelist_score ?? null;
      paper.presentation_status = finalRow?.status || null;

      // Add formatted author info
      paper.primary_author_formatted = formatNameEmail(paper.primary_author);
      paper.co_authors_formatted = (paper.co_authors || [])
        .map(formatNameEmail)
        .join(", ");

      // FILE-04: overwrite with a freshly-signed link - see getSignedPaperUrl.
      paper.file_url = getSignedPaperUrl(paper);
    }

    // 5. Render
    return res.render("panelist/active-session.ejs", {
      user:req.user,
      session,
      trackinfo,
      message: req.query.message || null,
      session_end_iso
    });

  } catch (err) {
    console.error("Error in /panelist/active-session:", err);
    return res.redirect("/panelist/dashboard?message=" + encodeURIComponent("Internal Server Error"));
  }
});

app.post("/send-password-reset-link", authRateLimitMemory, accountRateLimit((req) => req.body.email), async(req,res)=>{

  const {email} = req.body;

  // STAB-007 (SERVER_STABILITY_AUDIT_REPORT.md): no local try/catch
  // previously - a DB or SMTP failure here fell through to Express 5's
  // auto-forwarded generic error page instead of this file's usual
  // friendly redirect-with-message. No change to the deliberate
  // same-response-either-way anti-enumeration behavior below.
  try {
    const userResult = await pool.query(
        "SELECT * FROM users WHERE email = $1",
        [email]
      );



      const user = userResult.rows[0];

      if(!user){
        res.redirect("/login/user?message=Password Reset Link has been sent to your Email ID. Kindly reset your password using that link and login using the updated credentials.");
      }
      else {
            const token = crypto.randomBytes(32).toString("hex");

      // Fail closed when the public base URL is not configured (never build links from defaults)
      if (!getAppUrl()) {
        console.error("APP_URL is missing or not HTTPS in production; password reset email not sent.");
        return res.redirect("/login/user?message=Password reset is temporarily unavailable. Please try again later.");
      }

      // Was 15 minutes - unusually tight next to every other time-limited
      // link in this app (account activation and invited-user setup both
      // give 24 hours). A 15-minute window leaves almost no slack for
      // ordinary SMTP delivery delay plus the time it takes someone to
      // actually open their inbox, which looks indistinguishable from a
      // bug ("the link I just got says it's already expired").
      const expiresAt = new Date(Date.now() + 1000 * 60 * 60);

      await pool.query(
          `INSERT INTO password_resets (email, token, expires_at)
           VALUES ($1, $2, $3)`,
          [email, hashToken(token), expiresAt]
      );

      const resetLink = `${getAppUrl()}/reset-password/${token}`;

      await sendMail(email,"Password Reset Link",null,greeting(user.name)+" <br><br>Greetings!<br><br>We have received a request to reset the password associated with your account on the DEI CMT portal.<br><br>To reset your password, please click the link provided below:<br><br><b>Password Reset Link:</b> "+resetLink+" <br><br>For security reasons, this link is valid only for a limited period. If the link expires, you may request a new password reset link through the portal.<br><br>If you did not request a password reset, you may safely ignore this email. Your password will remain unchanged unless the reset process is completed.")
      return res.redirect("/login/user?message=Password Reset Link has been sent to your Email ID. Kindly reset your password using that link and login using the updated credentials.")

      }
  } catch (err) {
    console.error("Error sending password reset link:", err);
    return res.redirect("/login/user?message=" + encodeURIComponent("An unexpected error occurred. Please try again."));
  }
})



// app.get("/virtual-poster-presentation/:id", async (req, res) => {
//     try {
//         const conference = await pool.query(
//             "SELECT * FROM conferences WHERE conference_id = $1",
//             [req.params.id]
//         );

//         if (conference.rows.length === 0) {
//             return res.status(404).json({
//                 success: false,
//                 message: "Conference not found"
//             });
//         }

//         const submissions = await pool.query(
//             `SELECT 
//                 a1.title,
//                 a1.primary_author,
//                 a1.co_authors,
//                 r1.link_to_video
//              FROM final_camera_ready_submissions a1
//              LEFT JOIN registrations r1
//                 ON a1.submission_id = r1.submission_id
//              WHERE a1.conference_id = $1`,
//             [req.params.id]
//         );

//         return res.render("vpp.ejs",{conference, submissions})

//     } catch (error) {
//         console.error("Error fetching virtual poster presentations:", error);

//         return res.status(500).json({
//             success: false,
//             message: "Internal server error"
//         });
//     }
// });


app.post("/contact-chair", checkAuth, async (req, res) => {

    const { subject, msgbody } = req.body;

    // Escape HTML to prevent HTML injection
    const escapeHtml = (str) => String(str || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#039;");

    const email = escapeHtml(req.user.email);
    const safeMessage = escapeHtml(msgbody).replace(/\r?\n/g, "<br>");
    const safeSubject = escapeHtml(subject);

    // Plain text version
    const textBody = `
Message from: ${req.user.email}

${msgbody}

We would appreciate it if the Chairs could kindly respond at their convenience.
    `;

    // HTML version
    const htmlBody = `
        <div style="font-family: Arial, sans-serif; font-size: 14px; line-height: 1.8; color: #333;">

            <p>
                <strong>Message from:</strong> ${email}
            </p>

            <p>${safeMessage}</p>

            <p style="margin-top: 20px;">
                We would appreciate it if the Chairs could kindly respond at their convenience.
            </p>

        </div>
    `;

    const result = await sendMail(
        "gurumaujsatsangi@gmail.com",
        req.user.email + " has sent you a message | " + subject,
        textBody,
        htmlBody
    );

    if (result) {
        return res.redirect("/dashboard?message=Your message has been sent to the Conference Chairs. You will hear from them soon.");
    }

    return res.redirect("/dashboard?message=Unable to send your message. Please try again.");
});



app.get("/reset-password/:token", async (req, res) => {
    const { token } = req.params;
  const message = req.query.message || null;

    const result = await pool.query(
        `SELECT * FROM password_resets
         WHERE token=$1 AND expires_at > NOW()`,
        [hashToken(token)]
    );

    if (result.rows.length === 0) {
        return res.redirect("/login/user?message=This password reset link has expired. Please try again.");
    }

    // The raw URL token - NOT result.rows[0].token, which is the SHA-256
    // hash stored in the database. The view's hidden form field must carry
    // the raw token (POST /update-password hashes it itself before
    // comparing), or every single submission silently compares a
    // hash-of-a-hash against the stored hash and never matches, no matter
    // how fresh the link is.
    res.render("login/reset-password.ejs", {
      result: result.rows[0],
      token,
      message,
    });
});





app.get("/password-reset", async(req,res)=>{

  res.render("login/password-reset");
})

app.post("/start-session", async (req, res) => {
  const { session_code } = req.body;

  try {
    // 1. Fetch track using session_code
    const trackResult = await pool.query(
      `SELECT * FROM conference_tracks WHERE session_code = $1`,
      [session_code]
    );

    const track = trackResult.rows[0];

    if (!track) {
      return res.redirect("/panelist/dashboard?message=Invalid session code.");
    }

    // 2. Time validation (IST check)
    const now = new Date();
    const istOffset = 5.5 * 60 * 60 * 1000;
    const istTime = new Date(now.getTime() + istOffset);
    const currentDate = istTime.toISOString().split("T")[0];
    const currentTime = istTime.toISOString().split("T")[1].slice(0, 5);

    if (formatDateISO(track.presentation_date) === currentDate) {
      if (currentTime < track.presentation_start_time) {
        return res.redirect("/panelist/dashboard?message=Session not started yet.");
      } else if (currentTime > track.presentation_end_time) {
        return res.redirect("/panelist/dashboard?message=Session has ended.");
      } else {
        // 3. Update track status + clear session code
        await pool.query(
          `UPDATE conference_tracks
           SET status = 'In Progress',
               session_code = NULL
           WHERE track_id = $1`,
          [track.track_id]
        );

        return res.redirect(`/panelist/active-session/${track.conference_id}`);
      }
    } else {
      return res.redirect("/panelist/dashboard?message=Session date mismatch.");
    }

  } catch (err) {
    console.error("Error in /start-session:", err);
    return res.redirect("/panelist/dashboard?message=Error starting session.");
  }
});


app.get("/reviewer/dashboard/review/:id", checkAuth, async (req, res) => {
 

  try {
    const paperCode = req.params.id;


    // await pool.query
    // ("insert into peer_review_vault(paper_id,status,locked_by) values ($1,$2,$3)",
    //   [req.params.id,"locked",req.user.email]);


    //
    // 1. Fetch submission by paper_code
    //
    const submissionResult = await pool.query(
      `SELECT * FROM submissions WHERE paper_code = $1 and submission_status=$2 LIMIT 1;`,
      [paperCode,"DESK ACCEPT"]
    );

    const submissionData = submissionResult.rows[0];

    // 2. Handle missing submission
    if (!submissionData) {
      return res.redirect("/reviewer/dashboard?message=" + encodeURIComponent("The submission you are trying to view does not exist."));
    }

    //
    // Authorization: only reviewers assigned to this paper's track may
    // review it - and, once the chair has assigned specific papers on this
    // track, only the reviewer this specific paper was assigned to.
    if (!(await isAuthorizedReviewerForSubmission(req.user.email, submissionData.track_id, submissionData.submission_id))) {
      return res.redirect("/reviewer/dashboard?message=You are not assigned as a reviewer for this submission.");
    }

    // 3. Check if it was already reviewed
    //

    //
    // 4. Fetch conference data
    //
    const conferenceResult = await pool.query(
      `SELECT * FROM conferences WHERE conference_id = $1 LIMIT 1;`,
      [submissionData.conference_id]
    );
    const conferenceRaw = conferenceResult.rows[0];
    // STAB-008 (SERVER_STABILITY_AUDIT_REPORT.md): submissions.conference_id
    // has an ON DELETE CASCADE FK to conferences, so this is only reachable
    // via a narrow delete-between-these-two-queries race, not a normal
    // "deleted conference" case - but the sibling route for a first-round
    // review (a few hundred lines below) already guards the identical
    // shape, so this matches that for consistency/defense-in-depth.
    if (!conferenceRaw) {
      return res.redirect("/reviewer/dashboard?message=" + encodeURIComponent("Conference not found."));
    }

    // Peer-review deadline: once it has passed, a reviewer can no longer open this form
    if (deadlineClosed(conferenceRaw.deadline_peer_review)) {
      return res.redirect("/reviewer/dashboard?message=" + encodeURIComponent("The peer-review deadline for this conference has passed. You can no longer review submissions."));
    }

    // Helper function to format dates
    const formatDate = (dateString) => {
      if (!dateString) return dateString;
      const date = new Date(dateString);
      const day = String(date.getUTCDate()).padStart(2, '0');
      const month = String(date.getUTCMonth() + 1).padStart(2, '0');
      const year = date.getUTCFullYear();
      return `${day}-${month}-${year}`;
    };

    const conferencedata = {
      ...conferenceRaw,
      conference_start_date: formatDate(conferenceRaw.conference_start_date),
      conference_end_date: formatDate(conferenceRaw.conference_end_date),
      full_paper_submission: formatDate(conferenceRaw.full_paper_submission),
      acceptance_notification: formatDate(conferenceRaw.acceptance_notification),
      camera_ready_paper_submission: formatDate(conferenceRaw.camera_ready_paper_submission)
    };

    //
    // 5. Fetch track data
    //
    const trackResult = await pool.query(
      `SELECT * FROM conference_tracks WHERE track_id = $1 LIMIT 1;`,
      [submissionData.track_id]
    );
    const trackRaw = trackResult.rows[0];
    const trackdata = {
      ...trackRaw,
      presentation_date: formatDate(trackRaw.presentation_date)
    };

    const allowedDecisions = await getAllowedDecisionsForTrack(submissionData.track_id);

    //
    // 6. Render review page
    //
    res.render("reviewer/review", {
      user: req.user,
      userSubmissions: withSignedPaperUrl(submissionData),
      conferencedata: conferencedata || null,
      trackdata: trackdata || null,
      message: req.query.message || null,
      allowOral: allowedDecisions.allow_oral,
      allowPoster: allowedDecisions.allow_poster,
    });

  } catch (err) {
    console.error("Error fetching review page data:", err);
    return res.redirect("/reviewer/dashboard?message=" + encodeURIComponent("An unexpected error occurred while loading this submission."));
  }
});


app.get("/reviewer/dashboard/re-review/:id", checkAuth, async (req, res) => {


  try {
    //
    // 1. Fetch the submission by paper_code
    //
    const submissionResult = await pool.query(
      `SELECT * FROM submissions WHERE paper_code = $1 LIMIT 1;`,
      [req.params.id]
    );
    const submissionData = submissionResult.rows[0];

    // 2. Handle missing or failed fetch
    if (!submissionData) {
      return res.redirect("/reviewer/dashboard?message=" + encodeURIComponent("The submission you are trying to view does not exist."));
    }

    //
    // 3. Check status
    //
    // Authorization: only reviewers assigned to this paper's track may
    // re-review it - and, once the chair has assigned specific papers on
    // this track, only the reviewer this specific paper was assigned to.
    if (!(await isAuthorizedReviewerForSubmission(req.user.email, submissionData.track_id, submissionData.submission_id))) {
      return res.redirect("/reviewer/dashboard?message=You are not assigned as a reviewer for this submission.");
    }

    if (submissionData.submission_status !== "Submitted Revised Paper") {
      return res.redirect("/reviewer/dashboard?message=" + encodeURIComponent("This submission does not have a revised paper to review."));
    }

    // Helper function to format dates
    const formatDate = (dateString) => {
      if (!dateString) return dateString;
      const date = new Date(dateString);
      const day = String(date.getUTCDate()).padStart(2, '0');
      const month = String(date.getUTCMonth() + 1).padStart(2, '0');
      const year = date.getUTCFullYear();
      return `${day}-${month}-${year}`;
    };

    //
    // 4. Fetch conference data
    //
    const conferenceResult = await pool.query(
      `SELECT * FROM conferences WHERE conference_id = $1 LIMIT 1;`,
      [submissionData.conference_id]
    );
    const conferenceRaw = conferenceResult.rows[0];
    // STAB-008 (SERVER_STABILITY_AUDIT_REPORT.md): same reasoning as the
    // first-round review route above - only reachable via a narrow
    // delete-between-queries race (submissions.conference_id is FK'd to
    // conferences with ON DELETE CASCADE), guarded here for consistency.
    if (!conferenceRaw) {
      return res.redirect("/reviewer/dashboard?message=" + encodeURIComponent("Conference not found."));
    }

    // Peer-review deadline: once it has passed, a reviewer can no longer open this form
    if (deadlineClosed(conferenceRaw.deadline_peer_review)) {
      return res.redirect("/reviewer/dashboard?message=" + encodeURIComponent("The peer-review deadline for this conference has passed. You can no longer review submissions."));
    }

    const conferencedata = {
      ...conferenceRaw,
      conference_start_date: formatDate(conferenceRaw.conference_start_date),
      conference_end_date: formatDate(conferenceRaw.conference_end_date),
      full_paper_submission: formatDate(conferenceRaw.full_paper_submission),
      acceptance_notification: formatDate(conferenceRaw.acceptance_notification),
      camera_ready_paper_submission: formatDate(conferenceRaw.camera_ready_paper_submission)
    };

    //
    // 5. Fetch track data
    //
    const trackResult = await pool.query(
      `SELECT * FROM conference_tracks WHERE track_id = $1 LIMIT 1;`,
      [submissionData.track_id]
    );
    const trackRaw = trackResult.rows[0];
    const trackdata = {
      ...trackRaw,
      presentation_date: formatDate(trackRaw.presentation_date)
    };

    const allowedDecisions = await getAllowedDecisionsForTrack(submissionData.track_id);

    //
    // 6. Render Page
    //
    return res.render("reviewer/re-review", {
      user: req.user,
      userSubmissions: withSignedPaperUrl(submissionData),
      conferencedata,
      trackdata,
      message: req.query.message || null,
      allowOral: allowedDecisions.allow_oral,
      allowPoster: allowedDecisions.allow_poster,
    });

  } catch (err) {
    console.error("Re-review page load error:", err);
    return res.redirect("/reviewer/dashboard?message=" + encodeURIComponent("An unexpected error occurred while loading the re-review page."));
  }
});


app.post("/mark-as-re-reviewed", checkAuth, async (req, res) => {
  

  const {
    submission_id,
    conference_id,
    status,
    originality_score,
    relevance_score,
    technical_quality_score,
    clarity_score,
    impact_score,
    remarks,
  } = req.body;

  try {
    //
    // 1. Fetch submission for email use
    //
    const submissionResult = await pool.query(
      `SELECT * FROM submissions WHERE submission_id = $1 LIMIT 1;`,
      [submission_id]
    );
    const submissionData = submissionResult.rows[0];

    if (!submissionData) {
      return res.redirect("/reviewer/dashboard?message=Error fetching submission details.");
    }
      // Authorization: only reviewers assigned to this paper's track may
      // review it - and, once the chair has assigned specific papers on
      // this track, only the reviewer this specific paper was assigned to.
      if (!(await isAuthorizedReviewerForSubmission(req.user.email, submissionData.track_id, submissionData.submission_id))) {
        return res.redirect("/reviewer/dashboard?message=You are not assigned as a reviewer for this submission.");
      }

      // The dropdown already hides whichever acceptance option the Track
      // doesn't allow - this is the actual enforcement, not just the UI
      // hint, same as every other access rule in this app being checked
      // on the route itself, not only on what the form happens to show.
      if (!isDecisionAllowed(status, await getAllowedDecisionsForTrack(submissionData.track_id))) {
        return res.redirect("/reviewer/dashboard?message=That decision is not available for this subject area's Track.");
      }

      // Peer-review deadline: once it has passed, no new re-review can be submitted
      const reReviewDeadlineCheck = await pool.query("select deadline_peer_review from conferences where conference_id = $1", [submissionData.conference_id]);
      if (deadlineClosed(reReviewDeadlineCheck.rows[0]?.deadline_peer_review)) {
        return res.redirect("/reviewer/dashboard?message=The peer-review deadline for this conference has passed. You can no longer review submissions.");
      }

    //
    // 2. Compute mean score
    //
    if (![originality_score, relevance_score, technical_quality_score, clarity_score, impact_score].every((s) => Number.isFinite(parseFloat(s)))) {
      return res.redirect("/reviewer/dashboard?message=All review scores must be valid numbers.");
    }
    const mean_score =
      (parseFloat(originality_score) +
        parseFloat(relevance_score) +
        parseFloat(technical_quality_score) +
        parseFloat(clarity_score) +
        parseFloat(impact_score)) / 5;

    //
    // 3. Update revised_submissions table
    //
    await pool.query(
      "insert into revised_submissions(submission_id, originality_score, relevance_score,technical_quality_score, clarity_score, impact_score, mean_score, acceptance_status,review_status,reviewer,remarks) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",[
        submission_id,
        originality_score,
        relevance_score,
        technical_quality_score,
        clarity_score,
        impact_score,
        mean_score,
        status,
        "Re-Reviewed",  
        req.user.email,
        remarks
      ]
    );

    // NOTE: submission_status is intentionally left as "Submitted Revised Paper" here.
    // The Meta-Reviewer dashboard picks up revised submissions that have at least one
    // re-review, and the status only changes once a recommendation is applied at
    // /publish/review-results - the Chair no longer resolves this directly (see
    // the removed /resolve-re-review-conflicts route).

    return res.redirect("/reviewer/"+conference_id+"?message=Revised paper review submitted successfully.");

  } catch (err) {
    console.error("Error during re-review:", err);
    return res.redirect("/reviewer/dashboard?message=Error processing re-review.");
  }
});



app.post("/chair/dashboard/manage-sessions/:id", checkChairAuth, async (req, res) => {
  const conferenceId = req.params.id;
  if (!(await chairOwnsConference(req.user.email, conferenceId))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
  }

  try {
    // 1. Fetch all tracks for this conference
    const tracksResult = await pool.query(
      `SELECT * FROM conference_tracks WHERE conference_id = $1`,
      [conferenceId]
    );
    const tracks = tracksResult.rows;

    // 2. Update each track with its session details
    for (let idx = 0; idx < tracks.length; idx++) {
      const track = tracks[idx];

      const session_date = req.body[`session_date_${idx}`];
      const session_start_time = req.body[`session_start_time_${idx}`];
      const session_end_time = req.body[`session_end_time_${idx}`];

      const session_panelists = req.body[`session_panelists_${idx}`]
        ? req.body[`session_panelists_${idx}`]
            .split(",")
            .map((e) => e.trim())
            .filter((e) => e)
        : [];

      // 3. Update session info
      await pool.query(
        `UPDATE conference_tracks
         SET presentation_date = $1,
             presentation_start_time = $2,
             presentation_end_time = $3,
             panelists = $4,
             status = 'Scheduled'
         WHERE track_id = $5`,
        [
          session_date,
          session_start_time,
          session_end_time,
          session_panelists,
          track.track_id,
        ]
      );

      // 4. Send email notifications to all panelists
      for (const panelistEmail of session_panelists) {
        try {
          const panelistName = await getUserDisplayName(panelistEmail);
          await sendMail(
            panelistEmail,
            `Session Chair Assignment - ${track.track_name}`,
            `You have been assigned as a Session Chair for the subject area "${track.track_name}".`,
            `<p>${greeting(panelistName)}</p>
             <p>You have been assigned as a session chair for the following:</p>
             <p><strong>Subject Area:</strong> ${escapeHtml(track.track_name)}</p>
             <p><strong>Presentation Date:</strong> ${escapeHtml(session_date)}</p>
             <p><strong>Time:</strong> ${escapeHtml(session_start_time)} to ${escapeHtml(session_end_time)}</p>
             <p>Please be available during the scheduled time to evaluate the presentations.</p>
             <p>In case of any technical assistance, please email <strong>multimedia@dei.ac.in</strong> or call <strong>+91 9875691340</strong>.</p>
             <p>Best Regards,<br>DEI Conference Management Toolkit Team</p>`
          );
        } catch (emailError) {
          console.error(`Email error → ${panelistEmail}:`, emailError);
        }
      }
    }

    return res.redirect(`/chair/dashboard`);

  } catch (err) {
    console.error("Error managing sessions:", err);
    return res.redirect("/chair/dashboard?message=" + encodeURIComponent("Error managing sessions."));
  }
});


app.post("/user-registration", async (req, res) => {
  try {
    const { name, email, contact_number, address, password } = req.body;

    // hash password (IMPORTANT: await)
    const hashed_password = await bcrypt.hash(password, 10);

    const check = await pool.query("select * from users where email = $1",[email]);

    if(check.rows.length===0){

      schema
.is().min(8)                                    // Minimum length 8
.is().max(100)                                  // Maximum length 100
.has().uppercase()                              // Must have uppercase letters
.has().lowercase()                              // Must have lowercase letters
.has().digits(2)                                // Must have at least 2 digits
.has().not().spaces()                           // Should not have spaces
.is().not().oneOf(['Passw0rd', 'Password123']);

const result = schema.validate(password);

if(result==true){

 await pool.query(
      "INSERT INTO users (name, email, password, status, contact_number, affiliation) VALUES ($1, $2, $3,$4,$5,$6)",
      [name, email, hashed_password,"ACTIVATION PENDING",contact_number, address]
    );

    const activation_code = crypto.randomUUID();
    await pool.query("insert into activation_requests(email, activation_code, expires_at) values($1, $2, NOW() + INTERVAL '24 hours')",[email,activation_code]);
     await sendMail(email,name+", Welcome to DEI CMT!",null,greeting(name)+" <br><br>Greetings!<br><br>We are pleased to inform you that your account has been successfully created on the DEI CMT portal.<br><br>Visit https://cmt.dei.ac.in/account-activation and enter the below given account activation code to activate your account.<br><br><b>Account Activation Code:</b> "+activation_code).catch((mailErr) => console.error("Welcome email failed:", mailErr));

    return res.redirect("/login/user?message=Your account has been created succesfully, please check your Email inbox for an Email with the subject 'Welcome to DEI CMT!' for the account activation code.");


}
else{
  return res.redirect("/login/user?message=Your password does not match our Password Policy. Please use 8 to 100 characters with at least one uppercase letter, one lowercase letter, two digits, and no spaces.")
}




       

    }
    else{
          return res.redirect("/registration/user?message=Account with this Email Address already exists.");


    }

  
  } catch (err) {
    // console.error(err);
    return res.redirect("/registration/user?message=Something went wrong, please try again later.");
  }
});

app.get("/account-activation", async (req, res) => {

  res.render("login/activation.ejs", {message:req.query.message || null});
});

app.post("/activate-account", authRateLimitMemory, async (req, res) => {
  try {
    const { activation_code } = req.body;

    // SEC-008: expiry now enforced server-side, consistent with every
    // other one-time link in this app (password resets, account setup).
    const data = await pool.query(
      "SELECT * FROM activation_requests WHERE activation_code = $1 AND expires_at > NOW()",
      [activation_code]
    );

    if (!data.rows.length) {
      return res.redirect("/login/user?message=Invalid or expired activation code.");
    }

    const email = data.rows[0].email;

    // Update user status
    const data2 = await pool.query(
      "UPDATE users SET status = $1 WHERE email = $2 RETURNING *",
      ["ACCOUNT ACTIVATED", email]
    );

    if (!data2.rows.length) {
      return res.redirect("/login/user?message=User not found.");
    }

    // Delete activation request
    await pool.query(
      "DELETE FROM activation_requests WHERE activation_code = $1",
      [activation_code]
    );

    await sendMail(email,"DEI CMT Account Successfully Activated",null, greeting(data2.rows[0].name)+" <br><br>Greetings!<br><br>We are pleased to inform you that your account on the DEI CMT portal has been successfully activated.<br><br>You may now log in to the portal and access the features and facilities available");

    return res.redirect(
      "/login/user?message=Account Activated Successfully! Please login."
    );

  } catch (error) {
    // activation_requests.activation_code is uuid-typed - anything typed
    // into the activation-code field that isn't valid UUID shape (a stray
    // paste, a copied password-reset token, etc.) throws Postgres code
    // 22P02 (invalid_text_representation) rather than just finding no
    // rows. Give a clear, specific message for that case instead of
    // folding it into the generic "Server Error" everything else gets.
    if (error.code === "22P02") {
      return res.redirect("/login/user?message=" + encodeURIComponent("Invalid activation code."));
    }
    console.error(error);
    return res.redirect("/login/user?message=" + encodeURIComponent("Server Error"));
  }
});


app.get("/login/user", async (req,res)=>{

  const token = req.cookies['access_token'] || req.cookies['token'];
  if(token){
    return res.redirect("/dashboard");
  }
  const chairtoken = req.cookies['chair_access_token'] || req.cookies['ChairToken'];
  if(chairtoken){
   return  res.redirect("/chair/dashboard");
  }
  const message = req.query.message || null;
  res.render("login/user", { message });
})

app.get("/registration/user", async (req,res)=>{
  const message = req.query.message || null;
  res.render("login/user2", { message });
})



app.get("/user-login", (req, res) => {
  return res.redirect("/login/user");
});


// No authRateLimitMemory here (unlike the other routes below): that's a
// blunt per-IP request-count throttle, and the account-based lockout above
// (isLoginLocked/recordFailedLogin - 3 failed attempts per account, not per
// IP) is a strictly more precise defense against the same threat for this
// specific route. Keeping both would only add false positives for users
// sharing an IP (NAT/office/campus) without stopping anything the lockout
// doesn't already stop.
app.post("/user-login", async (req, res) => {
  try {

    const { email, password } = req.body;

    const lockedFor = await getLoginLockRemainingSeconds("user", email);
    if (lockedFor > 0) {
      return res.redirect(loginLockedRedirect(lockedFor));
    }

    // FETCH USER
    const userResult = await pool.query(
      "SELECT * FROM users WHERE email = $1",
      [email]
    );

    if (userResult.rows.length === 0) {
      const justLockedFor = await recordFailedLogin("user", email);
      return res.redirect(
        justLockedFor > 0
          ? loginLockedRedirect(justLockedFor)
          : "/login/user?message=Invalid email or password"
      );
    }

    const user = userResult.rows[0];


    // CHECK ACTIVATION
    if (user.status === "ACTIVATION PENDING") {
      return res.redirect(
        "/login/user?message=Account not activated. Check your email."
      );
    }

    // COMPARE PASSWORD
    const isMatch = await bcrypt.compare(
      password,
      user.password
    );

    if (!isMatch) {
      const justLockedFor = await recordFailedLogin("user", email);
      return res.redirect(
        justLockedFor > 0
          ? loginLockedRedirect(justLockedFor)
          : "/login/user?message=Invalid email or password"
      );
    }

    await clearLoginAttempts("user", email);

    // ACCESS TOKEN
    const conferenceRolesDict = await loadConferenceRoles(user.email);
    const access_token = jwt.sign(
      {
        typ: "access", email: user.email,
        name: user.name,
        user_id: user.id,
        role: user.role,
        roles: conferenceRolesDict,
      },
      process.env.JWT_ACCESS_TOKEN_SECRET || process.env.JWT_SECRET,
      {
        expiresIn: "15m"
      }
    );

    // REFRESH TOKEN
    const refresh_token = jwt.sign(
      {
        typ: "refresh", user_id: user.id
      },
      process.env.JWT_REFRESH_TOKEN_SECRET || process.env.JWT_SECRET,
      {
        expiresIn: "7d"
      }
    );

    // HASH REFRESH TOKEN
    const hashed_refresh_token = crypto
      .createHash("sha256")
      .update(refresh_token)
      .digest("hex");

    // STORE SESSION
    await pool.query(
      `
      INSERT INTO sessions (
        user_id,
        refresh_token_hash,
        ip_address,
        user_agent,
        expires_at
      )
      VALUES (
        $1,
        $2,
        $3,
        $4,
        NOW() + INTERVAL '7 days'
      )
      `,
      [
        user.id,
        hashed_refresh_token,
        req.ip,
        req.headers["user-agent"]
      ]
    );

    // STORE REFRESH TOKEN COOKIE
    res.cookie("refresh_token", refresh_token, { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "strict", maxAge: 7 * 24 * 60 * 60 * 1000 });

    // STORE ACCESS TOKEN COOKIE
    setAccessTokenCookies(res, access_token);

    // REDIRECT
    return res.redirect("/dashboard");

  } catch (err) {

    console.error(err);

    return res.redirect("/login/user?message=" + encodeURIComponent("Server error"));

  }
});


// Was SEC-004's enumeration-safe design (one fixed message on every path),
// then a real-work fix (a8bc7a3) that still kept that one fixed message.
// Explicit product decision, overriding that enumeration-safety tradeoff:
// tell the visitor plainly what happened - a code was actually sent, the
// account is already active, or no account exists for that email - rather
// than always claiming success. A still-ACTIVATION-PENDING user is the
// only case that gets a fresh code and an email; an already-activated
// account is told to log in instead; an unrecognized email is told so
// too, same as the password-reset flow doesn't currently try to hide
// that one either.
app.post("/activation-check", authRateLimitMemory, accountRateLimit((req) => req.body.email), async(req,res)=>{
  try {
    const {email} = req.body;
    const userResult = await pool.query("select * from users where email=$1", [email]);
    const user = userResult.rows[0];

    if (!user) {
      return res.redirect(`/account-activation?message=${encodeURIComponent("No account was found for that email address.")}`);
    }

    if (user.status === "ACTIVATION PENDING") {
      const activation_code = crypto.randomUUID();
      await pool.query("insert into activation_requests(email, activation_code, expires_at) values($1, $2, NOW() + INTERVAL '24 hours')",[email,activation_code]);
      await sendMail(email, user.name+", Your DEI CMT Activation Code", null, greeting(user.name)+" <br><br>Greetings!<br><br>Visit https://cmt.dei.ac.in/account-activation and enter the below given account activation code to activate your account.<br><br><b>Account Activation Code:</b> "+activation_code);
      return res.redirect(`/account-activation?message=${encodeURIComponent("A new activation code has been sent to your email address.")}`);
    }

    return res.redirect(`/account-activation?message=${encodeURIComponent("This account is already activated. Please log in instead.")}`);
  } catch (err) {
    console.error("Error in /activation-check:", err);
    return res.redirect(`/account-activation?message=${encodeURIComponent("Something went wrong. Please try again later.")}`);
  }
})



// SEC-001 (security-audit/*): POST /refresh and POST /auth/refresh used to
// live here, minting a new access token from the refresh-token cookie and
// returning it in a JSON response body. Confirmed unused: no fetch()/XHR
// call anywhere in public/script.js or any view ever hit either path - the
// app's real token-refresh path is entirely server-side, via checkAuth's
// own silent fallback (refreshUserSessionFromCookie, below), which sets the
// new access token as an httpOnly cookie and never hands it back as
// readable text. Keeping an unused endpoint around that did that was a
// needless way for an XSS bug elsewhere to defeat the httpOnly cookie's
// protection (it could never read the cookie directly, but could still
// fetch() this same-origin endpoint and read the token out of the reply) -
// removed rather than patched, since nothing depends on it.




app.get("/admin", checkAuth, requireAdmin, async (req, res) => {
  const chairs = await pool.query("select name, email, contact_number, faculty, department, status from chairs");
  const conferences = await pool.query("select conference_id, title, created_by from conferences");
  const users = await pool.query("select id, name, email, contact_number, affiliation, status from users order by name nulls last, email");
  const canvaConnection = await canva.getConnectionInfo();

  // "Manage Co-Author Requests" (Manage Conferences accordion) - every
  // co-author request, for every submission, for every conference, grouped
  // below into { [conference_id]: [ { submission, requests: [...] }, ... ] }
  // so the view can render one self-contained modal per conference with no
  // further queries of its own. co_author_requests is authoritative for
  // every co-author relationship, accepted ones included (the accept route
  // flips its status to 'Accepted' rather than deleting the row) - a
  // revoked one is the only case actually deleted (see
  // /remove-co-author/:submission_id/:co_author), which is correct here
  // too since there is then nothing left to show.
  const coAuthorRequestsResult = await pool.query(
    `select cr.request_id, cr.conference_id, cr.submission_id, cr.co_author, cr.status,
            s.title, s.paper_number, s.primary_author
     from co_author_requests cr
     join submissions s on s.submission_id = cr.submission_id
     order by s.paper_number nulls last, cr.co_author`
  );
  const coAuthorRequestsByConference = {};
  const submissionsByConference = {};
  for (const row of coAuthorRequestsResult.rows) {
    if (!submissionsByConference[row.conference_id]) submissionsByConference[row.conference_id] = {};
    const bySubmission = submissionsByConference[row.conference_id];
    if (!bySubmission[row.submission_id]) {
      bySubmission[row.submission_id] = {
        submission_id: row.submission_id,
        paperId: formatPaperId(row.paper_number) || row.submission_id,
        title: row.title,
        primary_author: row.primary_author,
        requests: [],
      };
    }
    bySubmission[row.submission_id].requests.push({ request_id: row.request_id, co_author: row.co_author, status: row.status });
  }
  for (const [conferenceId, bySubmission] of Object.entries(submissionsByConference)) {
    coAuthorRequestsByConference[conferenceId] = Object.values(bySubmission);
  }

  res.render("admin", {
    chairs: chairs.rows,
    conferences: conferences.rows,
    users: users.rows,
    coAuthorRequestsByConference,
    message: req.query.message || null,
    canvaConnection,
  });
})

// Admin authorization: explicit allow-list in ADMIN_EMAILS (comma-separated). Fails closed when unset or empty.
// Chair status, reviewer roles, and client-supplied fields never grant admin access.
function isAdmin(req) {
  const allowed = (process.env.ADMIN_EMAILS || "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
  const email = String(req.user?.email || "").trim().toLowerCase();
  return email !== "" && allowed.includes(email);
}

function requireAdmin(req, res, next) {
  if (!isAdmin(req)) {
    return res.status(403).render("error.ejs");
  }
  return next();
}

// Canva has no server-to-server login - every access token traces back to a
// real person authorizing the app once via the browser. This one-time
// connection is app-wide (one shared canva_connection row), set up by an
// Admin here. codeVerifier/state live in the session between these two
// routes only - never sent to the browser as anything but the opaque
// `state` query parameter.
function canvaRedirectUri() {
  const base = getAppUrl();
  if (!base) throw new Error("APP_URL is not configured; Canva's redirect URI cannot be built.");
  return `${base}/admin/canva/callback`;
}

app.get("/admin/canva/connect", checkAuth, requireAdmin, (req, res) => {
  try {
    const { codeVerifier, codeChallenge, state } = canva.generatePkce();
    // adminEmail travels with the session (not the login cookie) because the
    // login cookie is SameSite=strict and will NOT be sent back by the
    // browser when Canva redirects here across origins - see the callback
    // route below for why it doesn't require checkAuth.
    req.session.canvaOAuth = { codeVerifier, state, adminEmail: req.user.email };
    const authorizeUrl = canva.buildAuthorizeUrl({ codeChallenge, state, redirectUri: canvaRedirectUri() });
    return res.redirect(authorizeUrl);
  } catch (err) {
    console.error("Error starting Canva connect flow:", err);
    return res.redirect("/admin?message=" + encodeURIComponent("Could not start the Canva connection: " + err.message));
  }
});

// Deliberately NOT behind checkAuth/requireAdmin: Canva's redirect back here
// is a cross-site navigation, and the login cookie is SameSite=strict, so
// the browser will not send it on this request even though the same person
// is still logged in - checkAuth would reject a legitimate callback. The
// express-session cookie (SameSite=lax by default) does survive a top-level
// cross-site redirect like this one, so the real security check here is
// that req.session.canvaOAuth exists and its `state` matches what Canva
// echoes back - that pairing could only have been created by
// /admin/canva/connect, which IS checkAuth+requireAdmin gated. The admin's
// identity for the connected_by record also comes from that same stashed
// session data, not from req.user (which isn't available here).
app.get("/admin/canva/callback", async (req, res) => {
  const pending = req.session.canvaOAuth;
  delete req.session.canvaOAuth;

  if (req.query.error) {
    return res.redirect("/admin?message=" + encodeURIComponent("Canva authorization was not completed: " + req.query.error));
  }
  if (!pending || !req.query.state || req.query.state !== pending.state) {
    return res.redirect("/admin?message=" + encodeURIComponent("Canva connection failed: the authorization response could not be verified. Please try connecting again."));
  }

  try {
    const tokens = await canva.exchangeCodeForTokens(req.query.code, pending.codeVerifier, canvaRedirectUri());
    await canva.saveConnection(tokens, pending.adminEmail);
    return res.redirect("/admin?message=" + encodeURIComponent("Canva connected successfully."));
  } catch (err) {
    console.error("Error completing Canva connect flow:", err);
    return res.redirect("/admin?message=" + encodeURIComponent("Could not complete the Canva connection: " + err.message));
  }
});

app.post("/admin/canva/disconnect", checkAuth, requireAdmin, async (req, res) => {
  await canva.disconnect();
  return res.redirect("/admin?message=" + encodeURIComponent("Canva has been disconnected."));
});

// Diagnostic: the real placeholder names/types in a connected Brand
// Template's dataset, so the certificate field mapping in
// /chair/dashboard/enable-pdf-download/:id is set from what the template
// actually has, not guessed. ?role=poster|paper|reviewer|session_chair|invited_speaker
// checks that one template; with no ?role, checks every configured one
// (CANVA_TEMPLATE_IDS) and reports per-role results, skipping any whose
// template id isn't set yet rather than erroring.
app.get("/admin/canva/dataset", checkAuth, requireAdmin, async (req, res) => {
  const role = req.query.role;
  if (role) {
    const templateId = CANVA_TEMPLATE_IDS[role];
    if (!templateId) {
      return res.status(400).json({ error: `Unknown or unconfigured role "${role}". Known roles: ${Object.keys(CANVA_TEMPLATE_IDS).join(", ")}` });
    }
    try {
      return res.json({ role, templateId, dataset: await canva.getBrandTemplateDataset(templateId) });
    } catch (err) {
      console.error(`Error fetching Canva brand template dataset for role "${role}":`, err);
      return res.status(500).json({ error: err.message });
    }
  }

  const results = {};
  for (const [roleName, templateId] of Object.entries(CANVA_TEMPLATE_IDS)) {
    if (!templateId) {
      results[roleName] = { configured: false };
      continue;
    }
    try {
      results[roleName] = { configured: true, templateId, dataset: await canva.getBrandTemplateDataset(templateId) };
    } catch (err) {
      console.error(`Error fetching Canva brand template dataset for role "${roleName}":`, err);
      results[roleName] = { configured: true, templateId, error: err.message };
    }
  }
  return res.json(results);
});

// Issues a 24-hour one-time setup link for a chair. Only the SHA-256 hash of the token is stored.
async function issueAccountSetupLink(email) {
  const token = crypto.randomBytes(32).toString("hex");
  await pool.query("DELETE FROM password_resets WHERE email = $1", [email]);
  await pool.query(
    "INSERT INTO password_resets (email, token, expires_at) VALUES ($1, $2, $3)",
    [email, hashToken(token), new Date(Date.now() + 1000 * 60 * 60 * 24)]
  );
  return `${getAppUrl()}/chair-password-setup?token=${token}`;
}

// AUTHZ-01 (security-audit/COMPLETE_FINDINGS_REGISTER.md): this route had
// no auth middleware at all - anyone could create a fully-activated Chair
// account. Every sibling admin route already carries checkAuth,
// requireAdmin; this one was missing it.
app.post("/create-chair-credentials", checkAuth, requireAdmin, async(req,res)=>{

  const {name,email,contact_number, faculty, department} = req.body;

  if (!getAppUrl()) {
    return res.redirect("/admin?message=" + encodeURIComponent("APP_URL is missing or not HTTPS in production; the setup link cannot be sent."));
  }

  // The chair starts with an unusable random password and sets their own via the setup link
  const unusablePassword = await bcrypt.hash(crypto.randomBytes(32).toString("hex"), 10);
  const result = await pool.query("insert into chairs(name,email,contact_number,faculty,department, password,status) values($1,$2,$3,$4,$5,$6,$7)",[name,email,contact_number, faculty,department, unusablePassword,"ACCOUNT ACTIVATED"]);

  if(!result.rowCount){
    return res.send("Error");
  }

  const setupLink = await issueAccountSetupLink(email);
  await sendMail(email,"DEI CMT Chair Portal Access",null,"Dear "+escapeHtml(name)+" <br><br>You have been granted DEI CMT - CHAIR PORTAL access. Please set your password using the link below. The link is valid for 24 hours. <br><br><a href=\"" + setupLink + "\">Set your password</a> <br><br>Incase of any technical assistance, please feel free to reach out to us at multimedia@dei.ac.in or contact us at +91 9875691340.<br><br>Thanks & Regards,<br>Team DEI Conference Management Toolkit");

  res.redirect("/admin?message=" + encodeURIComponent("Chair Portal access granted to " + name + " (" + email + "). A password setup link has been sent to the user."));
});

app.get("/chair-password-setup", async (req, res) => {
  const token = String(req.query.token || "");
  const result = token ? await pool.query("select 1 from password_resets where token=$1 and expires_at > NOW()", [hashToken(token)]) : { rows: [] };
  if (result.rows.length === 0) {
    return res.redirect("/login/user?message=This setup link is invalid or has expired.");
  }
  return res.render("chair-password-setup.ejs", { token, message: req.query.message || null });
});

app.post("/chair-password-setup", authRateLimitMemory, async (req, res) => {
  const { token, password } = req.body;
  const policy = new passwordValidator()
    .is().min(8)
    .is().max(100)
    .has().uppercase()
    .has().lowercase()
    .has().digits(2)
    .has().not().spaces()
    .is().not().oneOf(['Passw0rd', 'Password123']);
  if (!policy.validate(String(password || ""))) {
    return res.redirect("/chair-password-setup?token=" + encodeURIComponent(String(token || "")) + "&message=" + encodeURIComponent("Your password does not match our policy. Ensure it is 8-100 characters long, contains uppercase and lowercase letters, at least 2 digits, and no spaces."));
  }

  const tokenResult = await pool.query("select email from password_resets where token=$1 and expires_at > NOW()", [hashToken(String(token || ""))]);
  const tokenRow = tokenResult.rows[0];
  if (!tokenRow) {
    return res.redirect("/login/user?message=This setup link is invalid or has expired.");
  }

  const hashedPassword = await bcrypt.hash(password, 10);

  // SEC-002: this same link/route is also what POST /reset-chair-password/:id
  // sends (an admin-triggered chair password reset), so it needs the same
  // session-revocation protection as the user-facing reset flow - a chair
  // refresh token issued before the reset must not keep working after it.
  const setupClient = await pool.connect();
  let updated;
  try {
    await setupClient.query("BEGIN");
    updated = await setupClient.query("update chairs set password=$1 where email=$2 returning user_id, email", [hashedPassword, tokenRow.email]);
    if (!updated.rowCount) {
      await setupClient.query("ROLLBACK");
      return res.redirect("/login/user?message=This setup link is invalid or has expired.");
    }
    await setupClient.query("DELETE FROM password_resets WHERE email = $1", [tokenRow.email]);
    await setupClient.query(
      "UPDATE chair_sessions SET is_revoked = TRUE WHERE chair_id = $1 AND is_revoked = FALSE",
      [updated.rows[0].user_id]
    );
    await setupClient.query("COMMIT");
  } catch (txErr) {
    await setupClient.query("ROLLBACK");
    throw txErr;
  } finally {
    setupClient.release();
  }

  return res.redirect("/login/user?message=Password set. Please log in to the chair portal.");
});

app.post("/reset-chair-password/:id", checkAuth, requireAdmin, async(req,res)=>{
  const email = req.params.id;

  if (!getAppUrl()) {
    return res.redirect("/admin?message=" + encodeURIComponent("APP_URL is missing or not HTTPS in production; the setup link cannot be sent."));
  }

  const unusablePassword = await bcrypt.hash(crypto.randomBytes(32).toString("hex"), 10);
  const data = await pool.query("update chairs set password=$1 where email=$2 returning email, name",[unusablePassword,email]);

  if(!data.rows[0]){
    return res.redirect("/admin?message=Chair not found.");
  }

  const setupLink = await issueAccountSetupLink(email);
  await sendMail(email,"Chair Portal Password Reset",null,greeting(data.rows[0].name)+" <br><br>The Admin has reset your DEI CMT Chair Portal password. Please set a new password using the link below. The link is valid for 24 hours. <br><br><a href=\"" + setupLink + "\">Set your password</a> <br><br>Incase of any queries, please feel free to reach out to us at multimedia@dei.ac.in or contact us at +91 9875691340.<br><br>Thanks & Regards, <br>Team DEI Conference Management Toolkit");

  return res.redirect("/admin?message=" + encodeURIComponent("A password setup link has been sent to " + email + "."));
});

app.post("/grant-access/:id", checkAuth, requireAdmin, async(req,res)=>{

  const email = req.params.id;
  const data = await pool.query("update chairs set status=$1 where email=$2 returning *",["ACCOUNT ACTIVATED",email]);

  if(data.rows[0]){

    await sendMail(email,"Chair Portal Access Re-Granted",null,greeting(data.rows[0].name)+" The Admin has Re-Granted you the access to the DEI CMT Chair Portal. Incase of any queries, please feel free to reach out to us at multimedia@dei.ac.in or contact us at +91 9875691340.");
    return res.redirect("/admin?message=" + encodeURIComponent("Chair Portal Access Re-Granted to " + email + "!"));
  }
  return res.redirect("/admin?message=Chair not found.");

})

app.post("/revoke-access/:id", checkAuth, requireAdmin, async(req,res)=>{

  const email = req.params.id;

  const pre_data = await pool.query("select * from chairs where email=$1 and status=$2",[email,"ACCOUNT ACTIVATED"]);

  if(pre_data.rows.length){

     const data = await pool.query("update chairs set status=$1 where email=$2 returning *",["ACCESS REVOKED",email]);
  if(data.rows[0]){

    await sendMail(email,"Chair Portal Access Revoked",null,greeting(data.rows[0].name)+" The Admin has revoked your DEI CMT Chair Portal Access. Incase of any queries, please feel free to reach out to us at multimedia@dei.ac.in or contact us at +91 9875691340.");
    return res.redirect("/admin?message=" + encodeURIComponent("Chair Access Revoked for " + email));
  }

  } else{
    return res.redirect("/admin?message=User not Found with 'Account Activated' status!");
  }

})

app.post("/delete-account/:id", checkAuth, requireAdmin, async(req,res)=>{
  const email = req.params.id;

  const data = await pool.query("delete from chairs where email = $1 returning *",[email]);

  if(data.rows[0]){
    return res.redirect("/admin?message=" + encodeURIComponent("Account (" + email + ") Deleted!"));
  }
  return res.redirect("/admin?message=Chair not found.");
})

// Same setup-link pattern as issueAccountSetupLink (above), but for the
// users table - completed via the existing self-service flow (GET
// /reset-password/:token, POST /update-password), which already updates
// `users`, not chair-password-setup (which only ever updates `chairs`).
async function issueUserPasswordResetLink(email) {
  const token = crypto.randomBytes(32).toString("hex");
  await pool.query("DELETE FROM password_resets WHERE email = $1", [email]);
  await pool.query(
    "INSERT INTO password_resets (email, token, expires_at) VALUES ($1, $2, $3)",
    [email, hashToken(token), new Date(Date.now() + 1000 * 60 * 60 * 24)]
  );
  return `${getAppUrl()}/reset-password/${token}`;
}

// Admin "Manage Users" (the `users` table - authors/reviewers/etc, distinct
// from the `chairs` table managed above). Admin-created accounts skip the
// self-signup activation-code flow (ACTIVATION PENDING) and start directly
// ACCOUNT ACTIVATED, same convention as create-chair-credentials.
app.post("/admin/users/create", checkAuth, requireAdmin, async (req, res) => {
  const { name, email, contact_number, affiliation } = req.body;

  if (!getAppUrl()) {
    return res.redirect("/admin?message=" + encodeURIComponent("APP_URL is missing or not HTTPS in production; the setup link cannot be sent."));
  }

  const existing = await pool.query("select 1 from users where email = $1", [email]);
  if (existing.rows.length > 0) {
    return res.redirect("/admin?message=" + encodeURIComponent("A user with that email already exists."));
  }

  const unusablePassword = await bcrypt.hash(crypto.randomBytes(32).toString("hex"), 10);
  await pool.query(
    "insert into users(name,email,contact_number,affiliation,password,status) values($1,$2,$3,$4,$5,$6)",
    [name, email, contact_number, affiliation, unusablePassword, "ACCOUNT ACTIVATED"]
  );

  const setupLink = await issueUserPasswordResetLink(email);
  await sendMail(
    email,
    "DEI CMT Account Created",
    null,
    `${greeting(name)}<br><br>An account has been created for you on the DEI CMT portal. Please set your password using the link below. The link is valid for 24 hours.<br><br><a href="${setupLink}">Set your password</a><br><br>In case of any technical assistance, please feel free to reach out to us at multimedia@dei.ac.in or contact us at +91 9875691340.<br><br>Thanks & Regards,<br>Team DEI Conference Management Toolkit`
  );

  return res.redirect("/admin?message=" + encodeURIComponent("Account created for " + name + " (" + email + "). A password setup link has been sent to the user."));
});

app.post("/admin/users/update/:email", checkAuth, requireAdmin, async (req, res) => {
  const email = req.params.email;
  const name = String(req.body.name || "").trim();
  const contact_number = String(req.body.contact_number || "").trim();
  const affiliation = String(req.body.affiliation || "").trim();

  if (!name) {
    return res.redirect("/admin?message=" + encodeURIComponent("Name cannot be empty."));
  }

  const data = await pool.query(
    "update users set name=$1, contact_number=$2, affiliation=$3 where email=$4 returning email",
    [name, contact_number || null, affiliation || null, email]
  );
  if (!data.rows[0]) {
    return res.redirect("/admin?message=User not found.");
  }

  return res.redirect("/admin?message=" + encodeURIComponent("Profile updated for " + email + "."));
});

app.post("/admin/users/delete/:email", checkAuth, requireAdmin, async (req, res) => {
  const email = req.params.email;
  const data = await pool.query("delete from users where email = $1 returning *", [email]);

  if (data.rows[0]) {
    return res.redirect("/admin?message=" + encodeURIComponent("Account (" + email + ") Deleted!"));
  }
  return res.redirect("/admin?message=User not found.");
});

app.post("/admin/users/reset-password/:email", checkAuth, requireAdmin, async (req, res) => {
  const email = req.params.email;

  if (!getAppUrl()) {
    return res.redirect("/admin?message=" + encodeURIComponent("APP_URL is missing or not HTTPS in production; the reset link cannot be sent."));
  }

  const data = await pool.query("select name from users where email = $1", [email]);
  if (!data.rows[0]) {
    return res.redirect("/admin?message=User not found.");
  }

  const resetLink = await issueUserPasswordResetLink(email);
  await sendMail(
    email,
    "DEI CMT Password Reset",
    null,
    `${greeting(data.rows[0].name)}<br><br>The Admin has reset your DEI CMT portal password. Please set a new password using the link below. The link is valid for 24 hours.<br><br><a href="${resetLink}">Set your password</a><br><br>In case of any queries, please feel free to reach out to us at multimedia@dei.ac.in or contact us at +91 9875691340.<br><br>Thanks & Regards,<br>Team DEI Conference Management Toolkit`
  );

  return res.redirect("/admin?message=" + encodeURIComponent("A password reset link has been sent to " + email + "."));
});

// "Profile Update Required" (chair/admin-dashboard button, My Submissions-
// style pattern) - the admin enters a short remarks note, included verbatim
// in the email. Exact wording/template still TBD from the user; this is a
// reasonable placeholder until that's supplied.
app.post("/admin/users/request-profile-update/:email", checkAuth, requireAdmin, async (req, res) => {
  const email = req.params.email;
  const remarks = String(req.body.remarks || "").trim();

  if (!remarks) {
    return res.redirect("/admin?message=" + encodeURIComponent("Please enter remarks before sending."));
  }

  const data = await pool.query("select name from users where email = $1", [email]);
  if (!data.rows[0]) {
    return res.redirect("/admin?message=User not found.");
  }

  const subject = "Action Required: Profile Details Update on DEI CMT Portal";
  const body =
    `${greeting(data.rows[0].name)}<br><br>` +
    `Greetings!<br><br>` +
    `We have identified certain inconsistencies in the profile details associated with your account on the DEI CMT portal that require your attention.<br><br>` +
    `<b>Remarks:</b> ${escapeHtml(remarks)}<br><br>` +
    `We kindly request you to log in to the portal, review your profile information carefully, and make the necessary corrections to ensure that all details are accurate and up to date.<br><br>` +
    `Please treat this as a priority and complete the required updates at the earliest to avoid any discrepancies in the conference records.<br><br>` +
    `Thank you for your prompt attention and cooperation.`;

  await sendMail(email, subject, null, body);

  return res.redirect("/admin?message=" + encodeURIComponent("Profile update request emailed to " + email + "."));
});


// See the comment on /user-login above - the account lockout replaces this
// route's need for the generic per-IP throttle too.
app.post("/chair-login", async (req, res) => {
  try {
    const { email, password } = req.body;

    const lockedFor = await getLoginLockRemainingSeconds("chair", email);
    if (lockedFor > 0) {
      return res.redirect(loginLockedRedirect(lockedFor));
    }

    // fetch user
    const userResult = await pool.query(
      "SELECT * FROM chairs WHERE email = $1 and status=$2",
      [email,"ACCOUNT ACTIVATED"]
    );

    if (userResult.rows.length === 0) {
      const justLockedFor = await recordFailedLogin("chair", email);
      return res.redirect(justLockedFor > 0
        ? loginLockedRedirect(justLockedFor)
        : "/login/user?message=Invalid email or password");
    }

    const user = userResult.rows[0];

    // compare password
    const isMatch = await bcrypt.compare(password, user.password);

    if (!isMatch) {
      const justLockedFor = await recordFailedLogin("chair", email);
      return res.redirect(justLockedFor > 0
        ? loginLockedRedirect(justLockedFor)
        : "/login/user?message=Invalid email or password");
    }

    await clearLoginAttempts("chair", email);

    // generate jwt
    const chairAccessToken = jwt.sign(
      { typ: "chair", email: user.email, name: user.name, user_id: user.user_id, role: "chair" },
      process.env.JWT_ACCESS_TOKEN_SECRET || process.env.JWT_SECRET,
      { expiresIn: "15m" }
    );

    const chairRefreshToken = jwt.sign(
      { typ: "refresh", email: user.email, name: user.name },
      process.env.JWT_REFRESH_TOKEN_SECRET || process.env.JWT_SECRET,
      { expiresIn: "7d" }
    );

    // set cookie with consistent options
    setChairTokenCookies(res, chairAccessToken, chairRefreshToken);



    // HASH CHAIR REFRESH TOKEN and store session with role_type='chair'
    const hashed_chair_refresh_token = crypto
      .createHash("sha256")
      .update(chairRefreshToken)
      .digest("hex");

    const chairUserId = user.user_id || null;

    if (chairUserId) {
      await pool.query(
        `
        INSERT INTO chair_sessions (
          chair_id,
          refresh_token_hash,
          ip_address,
          user_agent,
          expires_at,
          is_revoked
        
        )
        VALUES (
          $1,
          $2,
          $3,
          $4,
          NOW() + INTERVAL '7 days',
          $5
        
        )
        `,
        [chairUserId, hashed_chair_refresh_token, req.ip, req.headers["user-agent"],false]
      );
    } else {
      console.error("Could not determine chair user id; skipping session insert for chair.");
    }

    // ✅ redirect instead of render
    return res.redirect("/chair/dashboard?message=Welcome, " + user.name + " !");

  } catch (err) {
    console.error(err);
    return res.redirect("/login/user?message=" + encodeURIComponent("Server error"));
  }
});

// SEC-001 follow-up: POST /chair/refresh and POST /auth/chair/refresh were
// the chair-equivalent of the same unused, token-in-response-body endpoint
// removed above - same confirmed-unused status (no frontend call site),
// same reasoning for removing rather than patching it.

app.post("/update-password", authRateLimitMemory, async (req, res) => {
  try {
    // SECURITY: Do not accept 'email' from req.body. Rely entirely on the token.
    const { new_password, token } = req.body;

     schema
.is().min(8)                                    // Minimum length 8
.is().max(100)                                  // Maximum length 100
.has().uppercase()                              // Must have uppercase letters
.has().lowercase()                              // Must have lowercase letters
.has().digits(2)                                // Must have at least 2 digits
.has().not().spaces()                           // Should not have spaces
.is().not().oneOf(['Passw0rd', 'Password123']);
    
    // 1. Validate the new password
    const isValidPassword = schema.validate(new_password);

    if (!isValidPassword) {
      // Updated message to match the actual schema (2 digits, no special char mentioned yet)
      return res.redirect(`/reset-password/${token}?message=Your password does not match our policy. Ensure it is 8-100 characters long, contains uppercase and lowercase letters, at least 2 digits, and no spaces.`);
    }

    // 2. Validate the token and get the associated email FIRST
    const tokenRecord = await pool.query(
      "SELECT email FROM password_resets WHERE token=$1 AND expires_at > NOW()",
      [hashToken(token)]
    );

    // If no token is found, it's invalid or expired
    if (tokenRecord.rowCount === 0) {
      return res.redirect("/login/user?message=Your reset link is invalid or has expired. Please request a new one.");
    }

    const verifiedEmail = tokenRecord.rows[0].email;

    // 3. Hash the new password
    const hashed_new_password = await bcrypt.hash(new_password, 10);

    // SEC-002 (security-audit/*): previously a password reset never touched
    // the sessions table, so a refresh token stolen before the reset kept
    // working for the rest of its 7-day life - exactly defeating the point
    // of resetting a password because you suspect compromise. Steps 4-6 are
    // now one transaction: a crash between them must never leave a changed
    // password with the old sessions still valid (or the token still
    // unconsumed), which `deleteSubmissionCascade`-style bare pool.query
    // calls couldn't guarantee.
    const resetClient = await pool.connect();
    let updatedUser;
    try {
      await resetClient.query("BEGIN");

      // 4. Update the user's password using the VERIFIED email
      updatedUser = await resetClient.query(
        "UPDATE users SET password=$1 WHERE email=$2 RETURNING id, name",
        [hashed_new_password, verifiedEmail]
      );

      // 5. Delete the used token to prevent reuse
      await resetClient.query(
        "DELETE FROM password_resets WHERE token=$1",
        [hashToken(token)]
      );

      // 5b. Revoke every existing session for this user, so a refresh
      // token issued before this reset can never mint a new access token
      // again - the same mechanism logout already uses, applied here too.
      await resetClient.query(
        "UPDATE sessions SET is_revoked = TRUE WHERE user_id = $1 AND is_revoked = FALSE",
        [updatedUser.rows[0]?.id]
      );

      await resetClient.query("COMMIT");
    } catch (txErr) {
      await resetClient.query("ROLLBACK");
      throw txErr;
    } finally {
      resetClient.release();
    }

    // 6. Send confirmation email (Removed the stray '+')
    await sendMail(
      verifiedEmail,
      "Password Updated", null,
      greeting(updatedUser.rows[0]?.name)+" <br><br>The password for your DEI CMT account linked to this Email ID was successfully updated. <br><br>In case of any technical assistance, please feel free to reach out to us at multimedia@dei.ac.in or contact us at +91 9875691340.<br><br>Thanks & Regards,<br>Team DEI Conference Management Toolkit"
    );

    // 7. Send success response
    return res.redirect("/login/user?message=Password Updated. Please login with your updated credentials.");

  } catch (error) {
    console.error("Error during password update:", error);
    // Send a generic error so the user doesn't hang
    return res.redirect("/login/user?message=An internal server error occurred while updating your password. Please try again later.");
  }
});



app.post("/chair/dashboard/update-track/:trackId", checkChairAuth, async (req, res) => {
  try {
    const { trackId } = req.params;

    const trackOwner = await pool.query("select conference_id from conference_tracks where track_id = $1", [trackId]);
    if (!trackOwner.rows[0] || !(await chairOwnsConference(req.user.email, trackOwner.rows[0].conference_id))) {
      return res.redirect("/chair/dashboard?message=You are not authorized to modify this subject area.");
    }
    const {
      track_title,
      reviewers,
      session_date,
      start_time,
      end_time,
      panelists,
      vc_link,
      meta_reviewers
    } = req.body;

    // 1. Clean up comma-separated values (filter out empty strings to avoid [""])
    const reviewersArray = reviewers ? reviewers.split(",").map(r => r.trim()).filter(r => r) : [];
    const panelistsArray = panelists ? panelists.split(",").map(p => p.trim()).filter(p => p) : [];
    const metaReviewerEmail = String(meta_reviewers || "").trim() || null;

    const subjectRow = await pool.query("select conference_id, group_id from conference_tracks where track_id = $1", [trackId]);
    const newSubjectName = String(track_title || "").trim();
    if (!newSubjectName) return res.redirect(manageTracksUrl(subjectRow.rows[0].conference_id, "Subject area name cannot be empty."));
    const subjectDup = await pool.query("select 1 from conference_tracks where conference_id = $1 and track_name = $2 and group_id is not distinct from $3 and track_id <> $4", [subjectRow.rows[0].conference_id, newSubjectName, subjectRow.rows[0].group_id, trackId]);
    if (subjectDup.rows.length) return res.redirect(manageTracksUrl(subjectRow.rows[0].conference_id, "A subject area with this name already exists in this track."));

    // 2. FETCH OLD ROLES FIRST (Crucial for invalidating users who are being removed)
    const oldTrackData = await pool.query(
      `SELECT track_reviewers, panelists, meta_reviewer FROM conference_tracks WHERE track_id = $1`,
      [trackId]
    );

    const oldReviewers = oldTrackData.rows[0]?.track_reviewers || [];
    const oldPanelists = oldTrackData.rows[0]?.panelists || [];
    const oldMetaReviewer = oldTrackData.rows[0]?.meta_reviewer || null;

    // 3. Update the database
    // session_date/start_time/end_time are now optional on the form (a
    // chair can save a subject area's reviewers/panelists before its
    // presentation slot is scheduled) - date/time-typed columns reject an
    // empty string outright ("invalid input syntax for type date: \"\"")
    // rather than treating it as absent, so blank fields need the same
    // empty-string-to-null coercion vc_link already gets below.
    await pool.query(
      `UPDATE conference_tracks
       SET track_name = $1,
           track_reviewers = $2,
           presentation_date = $3,
           presentation_start_time = $4,
           presentation_end_time = $5,
           panelists = $6,
           vc_link = $7,
           meta_reviewer = $8
       WHERE track_id = $9`,
      [
        track_title,
        reviewersArray,
        String(session_date || "").trim() || null,
        String(start_time || "").trim() || null,
        String(end_time || "").trim() || null,
        panelistsArray,
        String(vc_link || "").trim() || null,
        metaReviewerEmail,
        trackId
      ]
    );

    // 4. Keep conference_roles in sync with the new reviewer/session-chair
    // lists (see ensureConferenceRole/pruneConferenceRoleIfUnassigned):
    // grant the role to anyone newly added, and revoke it from anyone
    // removed who isn't still assigned to another subject area in this
    // conference.
    const conferenceId = subjectRow.rows[0].conference_id;
    const reviewerDiff = diffEmailLists(oldReviewers, reviewersArray);
    const sessionChairDiff = diffEmailLists(oldPanelists, panelistsArray);

    for (const email of reviewerDiff.removed) {
      await pruneConferenceRoleIfUnassigned(conferenceId, trackId, email, "reviewer", "track_reviewers");
    }
    for (const email of reviewerDiff.added) {
      if (await ensureConferenceRole(conferenceId, email, "reviewer")) {
        await sendRoleInvitationEmail(email, "reviewer", conferenceId);
      }
    }
    for (const email of sessionChairDiff.removed) {
      await pruneConferenceRoleIfUnassigned(conferenceId, trackId, email, "session_chair", "panelists");
    }
    for (const email of sessionChairDiff.added) {
      if (await ensureConferenceRole(conferenceId, email, "session_chair")) {
        await sendRoleInvitationEmail(email, "session_chair", conferenceId);
      }
    }

    // Meta-reviewer is a single scalar field, not a list - diffed directly
    // rather than via diffEmailLists. Previously this route had no field
    // for it at all, so a track's meta-reviewer could only ever be set at
    // creation, never changed afterward.
    if (String(oldMetaReviewer || "").toLowerCase() !== String(metaReviewerEmail || "").toLowerCase()) {
      if (oldMetaReviewer) {
        await pruneMetaReviewerRoleIfUnassigned(conferenceId, trackId, oldMetaReviewer);
      }
      if (metaReviewerEmail) {
        if (await ensureConferenceRole(conferenceId, metaReviewerEmail, "meta_reviewer")) {
          await sendRoleInvitationEmail(metaReviewerEmail, "meta_reviewer", conferenceId);
        }
      }
    }

    res.redirect("/chair/dashboard?message=Track updated successfully!");
  } catch (err) {
    console.error("Error updating track:", err);
    res.redirect("/chair/dashboard?message=Failed to update Track!");
  }
});

// Lets the chair assign each submission in a subject area to one specific
// reviewer (reviewers_assigned_papers), instead of every reviewer on the
// track seeing every submission - see the filtering this drives on
// GET /reviewer/dashboard. A track with no assignment rows at all keeps the
// old "every reviewer sees every submission on the track" behavior, so
// conferences that never use this page are unaffected.
app.get("/chair/dashboard/assign-papers/:id", checkChairAuth, async (req, res) => {
  const trackId = req.params.id;
  try {
    const trackResult = await pool.query("select * from conference_tracks where track_id = $1", [trackId]);
    const track = trackResult.rows[0];
    if (!track) {
      return res.redirect("/chair/dashboard?message=Subject area not found.");
    }
    if (!(await chairOwnsConference(req.user.email, track.conference_id))) {
      return res.redirect("/chair/dashboard?message=You are not authorized to manage this subject area.");
    }

    const conferenceResult = await pool.query("select title from conferences where conference_id = $1", [track.conference_id]);

    // A desk-rejected submission never goes to peer review, so it has no
    // business being assignable to a reviewer here.
    const submissionsResult = await pool.query(
      "select submission_id, paper_number, title from submissions where track_id = $1 and submission_status != 'DESK REJECT' order by paper_number nulls last, created_at",
      [trackId]
    );

    const assignmentsResult = await pool.query(
      "select submission_id, reviewer from reviewers_assigned_papers where track = $1",
      [trackId]
    );
    const assignedReviewerBySubmission = {};
    assignmentsResult.rows.forEach((a) => (assignedReviewerBySubmission[a.submission_id] = a.reviewer));

    const submissions = submissionsResult.rows.map((s) => ({
      ...s,
      paperId: formatPaperId(s.paper_number) || s.submission_id,
      assignedReviewer: assignedReviewerBySubmission[s.submission_id] || "",
    }));

    return res.render("chair/assign-papers.ejs", {
      user: req.user,
      track,
      conferenceTitle: conferenceResult.rows[0]?.title || "",
      reviewers: Array.isArray(track.track_reviewers) ? track.track_reviewers : [],
      submissions,
      message: req.query.message || null,
    });
  } catch (err) {
    console.error("Error loading assign-papers page:", err);
    return res.redirect("/chair/dashboard?message=Error loading the paper assignment page.");
  }
});

app.post("/chair/dashboard/assign-papers/:id", checkChairAuth, async (req, res) => {
  const trackId = req.params.id;
  try {
    const trackResult = await pool.query("select * from conference_tracks where track_id = $1", [trackId]);
    const track = trackResult.rows[0];
    if (!track) {
      return res.redirect("/chair/dashboard?message=Subject area not found.");
    }
    if (!(await chairOwnsConference(req.user.email, track.conference_id))) {
      return res.redirect("/chair/dashboard?message=You are not authorized to manage this subject area.");
    }

    const trackReviewers = new Set((Array.isArray(track.track_reviewers) ? track.track_reviewers : []).map((e) => String(e).toLowerCase()));

    const submissionsResult = await pool.query("select submission_id from submissions where track_id = $1", [trackId]);
    const submissionIds = submissionsResult.rows.map((s) => s.submission_id);

    const assignClient = await pool.connect();
    try {
      await assignClient.query("BEGIN");
      for (const submissionId of submissionIds) {
        const reviewerEmail = String(req.body[`reviewer_${submissionId}`] || "").trim();

        if (!reviewerEmail) {
          // Cleared back to "Unassigned" - remove any existing assignment.
          await assignClient.query("delete from reviewers_assigned_papers where submission_id = $1", [submissionId]);
          continue;
        }

        // Only ever accept an email that's actually one of this track's
        // own reviewers - a submitted value can't be trusted otherwise.
        if (!trackReviewers.has(reviewerEmail.toLowerCase())) {
          continue;
        }

        await assignClient.query(
          `INSERT INTO reviewers_assigned_papers (conference_id, submission_id, reviewer, track)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (submission_id) DO UPDATE SET reviewer = excluded.reviewer, conference_id = excluded.conference_id, track = excluded.track`,
          [track.conference_id, submissionId, reviewerEmail, trackId]
        );
      }
      await assignClient.query("COMMIT");
    } catch (txErr) {
      await assignClient.query("ROLLBACK");
      throw txErr;
    } finally {
      assignClient.release();
    }

    return res.redirect(`/chair/dashboard/assign-papers/${trackId}?message=Paper assignments saved successfully!`);
  } catch (err) {
    console.error("Error saving paper assignments:", err);
    return res.redirect(`/chair/dashboard/assign-papers/${trackId}?message=Error saving paper assignments.`);
  }
});




app.get("/chair/dashboard/invited-talks/:id", checkChairAuth,async (req, res) => {
  if (!(await chairOwnsConference(req.user.email, req.params.id))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
  }
  

  try {
    // Helper function to format dates
    const formatDate = (dateString) => {
      if (!dateString) return dateString;
      const date = new Date(dateString);
      const day = String(date.getUTCDate()).padStart(2, '0');
      const month = String(date.getUTCMonth() + 1).padStart(2, '0');
      const year = date.getUTCFullYear();
      return `${day}-${month}-${year}`;
    };

    const conf = await pool.query(
      `SELECT * FROM conferences WHERE conference_id = $1 LIMIT 1;`,
      [req.params.id]
    );
    const conferenceRaw = conf.rows[0];
    // STAB-008 (SERVER_STABILITY_AUDIT_REPORT.md): conferenceRaw was
    // spread/used below without checking it exists - a conference deleted
    // in another tab while this one still references its id would throw
    // here instead of showing the specific "not found" message this file
    // already uses for the same situation elsewhere (e.g.
    // loadPosterSessionsDashboardData).
    if (!conferenceRaw) {
      return res.redirect("/chair/dashboard?message=" + encodeURIComponent("Conference not found."));
    }
    const conference = {
      ...conferenceRaw,
      conference_start_date: formatDate(conferenceRaw.conference_start_date),
      conference_end_date: formatDate(conferenceRaw.conference_end_date),
      full_paper_submission: formatDate(conferenceRaw.full_paper_submission),
      acceptance_notification: formatDate(conferenceRaw.acceptance_notification),
      camera_ready_paper_submission: formatDate(conferenceRaw.camera_ready_paper_submission)
    };

    const inviteesResult = await pool.query(
      `SELECT * FROM invitees WHERE conference_id = $1;`,
      [req.params.id]
    );
    const invitees = inviteesResult.rows;

    const inviteesWithStatus = invitees.map(inv => ({
      ...inv,
      display_name: inv.name?.trim() || inv.email,
      display_email: inv.email,
      hasLoggedIn: Boolean(inv.name && inv.name.trim() !== "")
    }));

    // DB-08-style fix: one query for every invitee's submissions instead of
    // one query per invitee - the previous Promise.all(...map(...)) fired a
    // DB round trip per row, unbounded by conference size.
    const allSubsResult = await pool.query(
      `SELECT * FROM invited_talk_submissions WHERE conference_id = $1;`,
      [req.params.id]
    );
    const subsByEmail = {};
    for (const sub of allSubsResult.rows) {
      (subsByEmail[sub.invitee_email] ||= []).push(sub);
    }
    const inviteesWithSubmissions = inviteesWithStatus.map(inv => ({
      ...inv,
      submissions: subsByEmail[inv.email] || [],
    }));

    const tracksResult = await pool.query(
      `SELECT track_id, track_name FROM conference_tracks WHERE conference_id = $1;`,
      [req.params.id]
    );
    const trackMap = Object.fromEntries(tracksResult.rows.map(t => [t.track_id, t.track_name]));

    const inviteesEnriched = inviteesWithSubmissions.map(inv => ({
      ...inv,
      submissions: inv.submissions.map(s => ({
        ...s,
        track_name: trackMap[s.track_id] || "N/A"
      }))
    }));

    res.render("chair/invited-talks", {
      user: req.user,
      conference,
      invitees: inviteesEnriched,
      message: req.query.message || null,
    });

  } catch (err) {
    console.error("invited-talks error:", err);
    res.redirect("/chair/dashboard?message=" + encodeURIComponent("Error fetching data."));
  }
});


app.get("/privacy-policy",async(req,res)=>{
  res.render("privacy-policy");
})

app.post("/add-invitee", checkChairAuth,async (req, res) => {
  
  const { email, conference_id,name } = req.body;
  if (!email || !conference_id) {
    return res.status(400).send("Email and conference ID are required.");
  }
  if (!(await chairOwnsConference(req.user.email, conference_id))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
  }

  try {
    // 1. Insert invitee row
    const data2= await pool.query("select * from invitees where conference_id=$1 and email=$2",[conference_id,email]);

    const data = await pool.query("select * from users where email=$1",[email]);
    const conferenceRow = (await pool.query("select title, conference_start_date, conference_end_date from conferences where conference_id=$1",[conference_id])).rows[0];
    const conferenceName = conferenceRow?.title || "the conference";
    const conferenceDates = formatConferenceDateRange(conferenceRow?.conference_start_date, conferenceRow?.conference_end_date);
    const invitedTalkEmailIntro =
      "Dear " + escapeHtml(name) + ",<br><br>" +
      "Greetings from the " + escapeHtml(conferenceName) + " Organizing Committee.<br><br>" +
      "We are pleased to invite you to deliver an Invited Talk at " + escapeHtml(conferenceName) + ", to be held on " + escapeHtml(conferenceDates) + " at Dayalbagh Educational Institute (Deemed to be University), Agra.<br><br>" +
      "We would be honoured to have you share your valuable knowledge, expertise, and insights with the participants. Your presence and contribution would greatly enrich the academic discussions and enhance the overall experience of the conference.<br><br>";
    const invitedTalkEmailOutro =
      "We sincerely hope you will accept our invitation and look forward to your participation in the conference.<br><br>" +
      "Thank you for your valuable time and consideration.<br><br>" ;
    const invitedTalkEmailSubject = "Invitation to Deliver an Invited Talk at " + conferenceName;
    if(data.rows[0] && !data2.rows[0]){
      await pool.query(
      `INSERT INTO invitees (conference_id, name, email)
       VALUES ($1, $2, $3);`,
      [conference_id, name, email]
    );
      await ensureConferenceRole(conference_id, email, "invitee");
     await sendMail(email,invitedTalkEmailSubject,null,
      invitedTalkEmailIntro +
      "We kindly request you to visit the DEI CMT portal at <a href='https://cmt.dei.ac.in'>https://cmt.dei.ac.in</a> to log in and submit your paper/details under the Invited Talk category.<br><br>" +
      invitedTalkEmailOutro
     )
    return res.redirect("/chair/dashboard/invited-talks/"+conference_id+"?message=Succesfully Added Invitee. Invitee already has an account on CMT.");
    }
    else if (data.rows[0] && data2.rows[0]){

    return res.redirect("/chair/dashboard/invited-talks/"+conference_id+"?message=The Email you are trying to add already has been invited as an Invited Speaker for this conference and has an account on CMT.");
    
    }
    else {
await pool.query(
      `INSERT INTO invitees (conference_id, name, email)
       VALUES ($1, $2, $3);`,
      [conference_id, name, email]
    );
     await ensureConferenceRole(conference_id, email, "invitee");

     await pool.query(
      `INSERT INTO users (name, email,password)
       VALUES ($1, $2, $3);`,
      [name, email,"Invited User"]
    );
        // One-time setup token (valid 24 hours), bound to this invitee's email
        const inviteToken = crypto.randomBytes(32).toString("hex");
        await pool.query(
          `INSERT INTO password_resets (email, token, expires_at) VALUES ($1, $2, $3)`,
          [email, hashToken(inviteToken), new Date(Date.now() + 1000 * 60 * 60 * 24)]
        );
        await sendMail(email,invitedTalkEmailSubject,null,
          invitedTalkEmailIntro +
          "We kindly request you to visit the DEI CMT portal to create your account and submit your paper/details under the Invited Talk category. Please use the link below to set up your account password:<br><br>" +
          "<a href='"+(getAppUrl() || "")+"/invited-user/password-update/"+encodeURIComponent(email)+"?token="+inviteToken+"'>Set up your account</a><br><br>This link is valid for 24 hours." +
          invitedTalkEmailOutro
        ).catch((mailErr) => console.error("Invitee setup email failed:", mailErr));
        return res.redirect("/chair/dashboard/invited-talks/"+conference_id+"?message=Succesfully Added Invitee. Instructions to set up account has been sent to Invitee via Email.");

    }
    


  } catch (err) {
    console.error("Error adding invitee:", err);
    return res.redirect(`/chair/dashboard/invited-talks/${conference_id}?message=Error adding invitee.`);
  }


});

// Lets a chair record an invited speaker's full invited-talk entry directly
// (name, email, photo, title, abstract, about me) for a speaker who already
// agreed offline and won't use the portal themselves. Deliberately never
// calls sendMail and never creates a `users` row/password-setup link -
// unlike /add-invitee, this must not notify the speaker at all. The
// resulting invited_talk_submissions row is flagged manually_added so the
// UI can badge it.
app.post("/add-invitee-manual", checkChairAuth, (req, res) => {
  upload.single("profile_photo")(req, res, (err) => {
    const conference_id = req.body?.conference_id;
    if (err instanceof multer.MulterError) {
      const message = err.code === "LIMIT_FILE_SIZE"
        ? "File size exceeds 4MB limit. Please upload a smaller photo."
        : err.message;
      return res.redirect(`/chair/dashboard/invited-talks/${conference_id}?message=Error: ${message}`);
    }

    (async () => {
      if (csrfRejectUnlessSkipped(req, res, `/chair/dashboard/invited-talks/${conference_id}`)) return;

      const { name, email, title, abstract, about_me } = req.body;
      if (!conference_id || !name || !email || !title || !abstract) {
        return res.redirect(`/chair/dashboard/invited-talks/${conference_id}?message=` + encodeURIComponent("Name, email, title and abstract are required."));
      }
      if (!(await chairOwnsConference(req.user.email, conference_id))) {
        return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
      }
      if (!req.file) {
        return res.redirect(`/chair/dashboard/invited-talks/${conference_id}?message=` + encodeURIComponent("A photograph is required."));
      }
      if (!isAllowedImage(req.file)) {
        return res.redirect(`/chair/dashboard/invited-talks/${conference_id}?message=` + encodeURIComponent("Error: Only JPG, JPEG, PNG, and WEBP images are allowed for the photograph."));
      }

      try {
        const existingInvitee = await pool.query(
          "select 1 from invitees where conference_id = $1 and lower(email) = lower($2)",
          [conference_id, email]
        );
        if (existingInvitee.rows.length === 0) {
          await pool.query(
            `INSERT INTO invitees (conference_id, name, email) VALUES ($1, $2, $3);`,
            [conference_id, name, email]
          );
        }

        const profilePhotoUploadResult = await uploadBufferToCloudinary(req.file.buffer, {
          resource_type: "image",
          folder: "profile_photos",
          public_id: `${sanitizeCloudinaryIdSegment(email)}-${Date.now()}`,
        });

        await pool.query(
          `INSERT INTO invited_talk_submissions
           (conference_id, invitee_email, title, abstract, about_me, profile_photo, manually_added, paper_id)
           VALUES ($1, $2, $3, $4, $5, $6, true, gen_random_uuid())`,
          [conference_id, email, title, abstract, about_me || null, profilePhotoUploadResult.secure_url]
        );

        return res.redirect(`/chair/dashboard/invited-talks/${conference_id}?message=` + encodeURIComponent("Invited speaker added manually. No email was sent."));
      } catch (dbErr) {
        console.error("Error manually adding invitee:", dbErr);
        return res.redirect(`/chair/dashboard/invited-talks/${conference_id}?message=` + encodeURIComponent("Error adding invited speaker."));
      }
    })().catch((asyncErr) => {
      console.error("Error manually adding invitee:", asyncErr);
      return res.redirect(`/chair/dashboard/invited-talks/${conference_id}?message=` + encodeURIComponent("Error adding invited speaker."));
    });
  });
});

// Revokes an invitee: removes the `invitees` row and the matching
// conference_roles "invitee" row together, so a later login's JWT no longer
// carries the role. Without this, nothing ever cleared conference_roles,
// and conference.ejs's `!roleStr` check kept hiding the default-author
// "Create New Submission" UI even though the person had no real role left.
app.post("/remove-invitee", checkChairAuth, async (req, res) => {
  const { email, conference_id } = req.body;
  if (!email || !conference_id) {
    return res.status(400).send("Email and conference ID are required.");
  }
  if (!(await chairOwnsConference(req.user.email, conference_id))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
  }

  try {
    await pool.query(
      "delete from invitees where conference_id = $1 and lower(email) = lower($2)",
      [conference_id, email]
    );
    await pool.query(
      "delete from conference_roles where conference_id = $1 and lower(email_id) = lower($2) and role = $3",
      [conference_id, email, "invitee"]
    );
    return res.redirect(`/chair/dashboard/invited-talks/${conference_id}?message=Invitee removed.`);
  } catch (err) {
    console.error("Error removing invitee:", err);
    return res.redirect(`/chair/dashboard/invited-talks/${conference_id}?message=Error removing invitee.`);
  }
});


app.get("/invited-user/password-update/:email",async(req,res)=>{

  const email = req.params.email;
  const token = req.query.token || "";

  const tokenResult = await pool.query('select 1 from password_resets where email=$1 and token=$2 and expires_at > NOW()',[email,hashToken(token)]);
  if (tokenResult.rows.length === 0) {
    return res.redirect("/?message=Not Eligible!");
  }

  const result = await pool.query('select * from users where email=$1 and password=$2',[email,"Invited User"]);

     if (result.rows.length === 0) {
      return res.redirect("/?message=Not Eligible!");
    }

    else{

       res.render("invited-user-password-update.ejs", {
      user: email,
      token: token
    });

    }

})

app.post("/update-invited-user-password", authRateLimitMemory, async(req,res)=>{

  const { email, password, token } = req.body;

  const tokenResult = await pool.query("select 1 from password_resets where email=$1 and token=$2 and expires_at > NOW()",[email,hashToken(token || "")]);
  if (tokenResult.rows.length === 0) {
    return res.redirect("/login/user?message=Your password setup link is invalid or has expired.");
  }

  const hashed_password = await bcrypt.hash(password, 10);

  const result = await pool.query("update users set password = $1 where email = $2 and password = $3",[hashed_password,email,"Invited User"]);

  await pool.query("DELETE FROM password_resets WHERE email = $1",[email]);

  if(result.rowCount){
    return res.redirect("/login/user?message=Password for your account has been updated. Please login with the login credentials.");
  }
  return res.redirect("/login/user?message=Your password setup link is invalid or has expired.");

})


app.post("/mark-as-reviewed", checkAuth, async (req, res) => {
  

  const {
    submission_id,
    conference_id,
    status,
    originality_score,
    relevance_score,
    technical_quality_score,
    clarity_score,
    impact_score,
    remarks,
  } = req.body;

  try {
    //
    // 1. Check if reviewer already reviewed this submission
    //
    const existingReviewResult = await pool.query(
      `SELECT 1 FROM peer_review 
       WHERE submission_id = $1 AND reviewer = $2 LIMIT 1;`,
      [submission_id, req.user.email]
    );

    if (existingReviewResult.rows.length > 0) {
      return res.redirect("/reviewer/dashboard?message=You have already reviewed this submission.");
    }

    //
    // 2. Fetch submission (needed for notification & co-authors)
    //
    const submissionResult = await pool.query(
      `SELECT * FROM submissions WHERE submission_id = $1 LIMIT 1;`,
      [submission_id]
    );
    const submissionData = submissionResult.rows[0];

    if (!submissionData) {
      return res.redirect("/reviewer/dashboard?message=Error fetching submission details.");
    }
      // Authorization: only reviewers assigned to this paper's track may
      // review it - and, once the chair has assigned specific papers on
      // this track, only the reviewer this specific paper was assigned to.
      if (!(await isAuthorizedReviewerForSubmission(req.user.email, submissionData.track_id, submissionData.submission_id))) {
        return res.redirect("/reviewer/dashboard?message=You are not assigned as a reviewer for this submission.");
      }

      // The dropdown already hides whichever acceptance option the Track
      // doesn't allow - this is the actual enforcement, not just the UI
      // hint, same as every other access rule in this app being checked
      // on the route itself, not only on what the form happens to show.
      if (!isDecisionAllowed(status, await getAllowedDecisionsForTrack(submissionData.track_id))) {
        return res.redirect("/reviewer/dashboard?message=That decision is not available for this subject area's Track.");
      }

      // Peer-review deadline: once it has passed, no new review can be submitted
      const reviewDeadlineCheck = await pool.query("select deadline_peer_review from conferences where conference_id = $1", [submissionData.conference_id]);
      if (deadlineClosed(reviewDeadlineCheck.rows[0]?.deadline_peer_review)) {
        return res.redirect("/reviewer/dashboard?message=The peer-review deadline for this conference has passed. You can no longer review submissions.");
      }

    //
    // 3. Insert review into peer_review
    //
    if (![originality_score, relevance_score, technical_quality_score, clarity_score, impact_score].every((s) => Number.isFinite(parseFloat(s)))) {
      return res.redirect("/reviewer/dashboard?message=All review scores must be valid numbers.");
    }
    const mean_score =
      (parseFloat(originality_score) +
        parseFloat(relevance_score) +
        parseFloat(technical_quality_score) +
        parseFloat(clarity_score) +
        parseFloat(impact_score)) / 5;

    // DB-04 (security-audit/COMPLETE_FINDINGS_REGISTER.md): the SELECT
    // check above is a check-then-act race - two concurrent submits (double
    // click, duplicate tab, retried request) could both pass it and both
    // insert, double-weighting this reviewer's score in every leaderboard
    // average. uniq_peer_review_submission_reviewer (migration 014) makes a
    // true duplicate impossible regardless of timing; ON CONFLICT DO
    // NOTHING + a rowCount check turns the race into the same
    // already-reviewed message the pre-check gives in the common case.
    const insertResult = await pool.query(
      `INSERT INTO peer_review (
        conference_id, submission_id, review_status, remarks,
        originality_score, relevance_score, technical_quality_score,
        clarity_score, impact_score, mean_score, reviewer, acceptance_status
      )
      VALUES ($1,$2,'Reviewed',$3,$4,$5,$6,$7,$8,$9,$10,$11)
      ON CONFLICT (submission_id, reviewer) DO NOTHING;`,
      [
        conference_id,
        submission_id,
        remarks,
        originality_score,
        relevance_score,
        technical_quality_score,
        clarity_score,
        impact_score,
        mean_score,
        req.user.email,
        status,
      ]
    );
    if (insertResult.rowCount === 0) {
      return res.redirect("/reviewer/dashboard?message=You have already reviewed this submission.");
    }

    // NOTE: submission_status is intentionally left unchanged (still "DESK ACCEPT")
    // here. The Meta-Reviewer dashboard picks up DESK ACCEPT submissions that have
    // at least one review, and the status only changes once the Meta-Reviewer's
    // recommendation is applied at /publish/review-results.

    //
    // 5. If revision required → insert record for revision
    //
    // if (status === "Revision Required") {
    //   await pool.query(
    //     `INSERT INTO revised_submissions (submission_id) 
    //      VALUES ($1) ON CONFLICT DO NOTHING;`,
    //     [submission_id]
    //   );
    // }

    return res.redirect("/dashboard?message=Submission has been successfully marked as reviewed.");

  } catch (err) {
    console.error("Mark-as-reviewed error:", err);
    return res.redirect("/reviewer/dashboard?message=We are facing some issues in marking this submission as reviewed.");
  }
});

// ...existing code...
// ---------- Tracks (top-level groups of subject areas) ----------
function manageTracksUrl(conferenceId, message) {
  return "/chair/dashboard/manage-tracks/" + conferenceId + "?message=" + encodeURIComponent(message);
}

app.post("/chair/dashboard/create-group/:id", checkChairAuth, async (req, res) => {
  if (!(await chairOwnsConference(req.user.email, req.params.id))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
  }
  const groupName = String(req.body.group_name || "").trim();
  if (!groupName) return res.redirect(manageTracksUrl(req.params.id, "Track name cannot be empty."));
  const dup = await pool.query("select 1 from conference_groups where conference_id = $1 and group_name = $2", [req.params.id, groupName]);
  if (dup.rows.length) return res.redirect(manageTracksUrl(req.params.id, "A track with this name already exists in this conference."));
  await pool.query("insert into conference_groups (conference_id, group_name) values ($1, $2)", [req.params.id, groupName]);
  return res.redirect(manageTracksUrl(req.params.id, "Track created."));
});

app.post("/chair/dashboard/update-group/:groupId", checkChairAuth, async (req, res) => {
  const owner = await pool.query("select conference_id from conference_groups where group_id = $1", [req.params.groupId]);
  if (!owner.rows[0] || !(await chairOwnsConference(req.user.email, owner.rows[0].conference_id))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to manage this subject area.");
  }
  const conferenceId = owner.rows[0].conference_id;
  const groupName = String(req.body.group_name || "").trim();
  if (!groupName) return res.redirect(manageTracksUrl(conferenceId, "Track name cannot be empty."));
  const dup = await pool.query("select 1 from conference_groups where conference_id = $1 and group_name = $2 and group_id <> $3", [conferenceId, groupName, req.params.groupId]);
  if (dup.rows.length) return res.redirect(manageTracksUrl(conferenceId, "A track with this name already exists in this conference."));
  await pool.query("update conference_groups set group_name = $1 where group_id = $2", [groupName, req.params.groupId]);
  return res.redirect(manageTracksUrl(conferenceId, "Track updated."));
});

// Which final decisions reviewers/meta-reviewers may choose, for every
// subject area under this Track - see getAllowedDecisionsForTrack.
// Revision Required and Rejected are never configurable here; only the
// two acceptance outcomes are, and at least one must stay checked
// (conference_groups_at_least_one_decision_check is the DB-level
// backstop - this is the friendlier, same-page error for the normal
// case of someone unchecking both).
app.post("/chair/dashboard/update-group-decisions/:groupId", checkChairAuth, async (req, res) => {
  const owner = await pool.query("select conference_id from conference_groups where group_id = $1", [req.params.groupId]);
  if (!owner.rows[0] || !(await chairOwnsConference(req.user.email, owner.rows[0].conference_id))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to manage this subject area.");
  }
  const conferenceId = owner.rows[0].conference_id;

  // Checkboxes only appear in req.body when checked.
  const allowOral = req.body.allow_oral_decision === "on";
  const allowPoster = req.body.allow_poster_decision === "on";
  if (!allowOral && !allowPoster) {
    return res.redirect(manageTracksUrl(conferenceId, "At least one decision option must stay enabled for a Track."));
  }

  await pool.query(
    "update conference_groups set allow_oral_decision = $1, allow_poster_decision = $2 where group_id = $3",
    [allowOral, allowPoster, req.params.groupId]
  );
  return res.redirect(manageTracksUrl(conferenceId, "Allowed decisions updated."));
});

app.post("/chair/dashboard/delete-group/:groupId", checkChairAuth, async (req, res) => {
  const owner = await pool.query("select conference_id from conference_groups where group_id = $1", [req.params.groupId]);
  if (!owner.rows[0] || !(await chairOwnsConference(req.user.email, owner.rows[0].conference_id))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to delete this track.");
  }
  const conferenceId = owner.rows[0].conference_id;
  const subjects = await pool.query("select 1 from conference_tracks where group_id = $1 limit 1", [req.params.groupId]);
  if (subjects.rows.length) return res.redirect(manageTracksUrl(conferenceId, "This track still has subject areas and cannot be deleted."));
  await pool.query("delete from conference_groups where group_id = $1", [req.params.groupId]);
  return res.redirect(manageTracksUrl(conferenceId, "Track deleted."));
});

app.post("/create-track/:id", checkChairAuth, async (req, res) => {
  if (!(await chairOwnsConference(req.user.email, req.params.id))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
  }
  try {
    const {
      track_title,
      reviewers,
      session_date,
      session_start_time,
      session_end_time,
      session_chairs,
      meta_reviewers,
      group_id,
      vc_link
    } = req.body;

    const normalizeEmails = (value) => {
      if (Array.isArray(value)) return value.map(v => String(v).trim()).filter(Boolean);
      return String(value || "")
        .split(",")
        .map(v => v.trim())
        .filter(Boolean);
    };

    const reviewersArray = normalizeEmails(reviewers);
    const sessionChairsArray = normalizeEmails(session_chairs);
    const metaReviewerEmail = String(meta_reviewers || "").trim() || null;

    const subjectName = String(track_title || "").trim();
    if (!subjectName) return res.redirect(manageTracksUrl(req.params.id, "Subject area name cannot be empty."));
    const trackGroupId = String(group_id || "").trim() || null;
    if (trackGroupId) {
      const groupOwned = await pool.query("select 1 from conference_groups where group_id = $1 and conference_id = $2", [trackGroupId, req.params.id]);
      if (groupOwned.rows.length === 0) return res.redirect(manageTracksUrl(req.params.id, "The selected track does not belong to this conference."));
    }
    const duplicateSubject = await pool.query("select 1 from conference_tracks where conference_id = $1 and track_name = $2 and group_id is not distinct from $3", [req.params.id, subjectName, trackGroupId]);
    if (duplicateSubject.rows.length) return res.redirect(manageTracksUrl(req.params.id, "A subject area with this name already exists in this track."));

    // Only track_title is required (validated above) - session_date/
    // session_start_time/session_end_time are optional on the form, but
    // date/time-typed columns reject an empty string outright ("invalid
    // input syntax for type date: \"\"") instead of treating it as absent,
    // same gap already fixed on POST /chair/dashboard/update-track/:id -
    // coerce blank strings to null here too.
    await pool.query(
      `INSERT INTO conference_tracks
       (track_name, track_reviewers, presentation_date, presentation_start_time, presentation_end_time, panelists, conference_id, meta_reviewer, group_id, vc_link)
       VALUES ($1, $2, $3, $4, $5, $6, $7,$8,$9,$10)`,
      [
        subjectName,
        reviewersArray,
        String(session_date || "").trim() || null,
        String(session_start_time || "").trim() || null,
        String(session_end_time || "").trim() || null,
        sessionChairsArray,
        req.params.id,
        metaReviewerEmail,
        trackGroupId,
        String(vc_link || "").trim() || null
      ]
    );


    for (const reviewerEmail of reviewersArray) {

    await pool.query("insert into conference_roles values($1, $2, $3)",[req.params.id, reviewerEmail, "reviewer"]);

      await sendRoleInvitationEmail(reviewerEmail, "reviewer", req.params.id);
    }

    if (metaReviewerEmail) {
      await sendRoleInvitationEmail(metaReviewerEmail, "meta_reviewer", req.params.id);
    }

    for (const chairEmail of sessionChairsArray) {

      await pool.query("insert into conference_roles values ($1,$2,$3)",[req.params.id,chairEmail,"session_chair"]);
      await sendRoleInvitationEmail(chairEmail, "session_chair", req.params.id);
    }


    if (metaReviewerEmail) {
      await pool.query("insert into conference_roles values ($1,$2,$3)",[req.params.id,metaReviewerEmail,"meta_reviewer"]);
    }

    return res.redirect("/chair/dashboard?message=Track Added Succesfully!");
  } catch (err) {
    console.error("create-track error:", err);
    return res.redirect("/chair/dashboard?message=Error creating track.");
  }
});
// ...existing code...

app.get("/meta-reviewer/dashboard/:id",checkAuth,async(req,res)=>{

  const conference_id = req.params.id;

  if (!hasConferenceRole(req.user, conference_id, "meta_reviewer")) {
    return res.redirect("/dashboard?message=Meta-Reviewer role not found in your current session for this conference. If a chair has just assigned you, please log out and log back in. If you think this is an error, please reach out to the conference chair.");
  }

  // STAB-007 (SERVER_STABILITY_AUDIT_REPORT.md): no local try/catch
  // previously - a DB error fell through to Express 5's generic error
  // page instead of this file's usual friendly redirect-with-message.
  try {
  const assigned_tracks = await pool.query("select * from conference_tracks where lower(meta_reviewer) = lower($1) and conference_id = $2",[req.user.email,conference_id]);

  // One row per SUBMISSION (not per review) across all of this meta-reviewer's
  // assigned tracks - a submission reviewed by multiple reviewers must appear
  // only once here, with every one of those reviews shown together on its
  // recommendation-submission page so the meta-reviewer can weigh them all
  // before deciding. Both a first-round "DESK ACCEPT" submission (once
  // reviewed) and a "Submitted Revised Paper" submission (once re-reviewed)
  // land here - the Chair no longer resolves either of these directly, so the
  // Meta-Reviewer is the only path to a final decision on both rounds.
  //
  // A submission only appears once EVERY reviewer assigned to its Subject
  // Area has submitted their review (or re-review) - not as soon as the
  // first one comes in. "not exists a reviewer in track_reviewers who hasn't
  // reviewed yet" expresses that without assuming review counts line up
  // (e.g. if the reviewer list changes after some reviews are already in).
  const peer_review = assigned_tracks.rows.length
    ? await pool.query(
        `select submission_id, title, paper_number, review_count, round from (
           select s.submission_id, s.title, s.paper_number, count(pr.id)::int as review_count, 'First Review' as round
           from submissions s
           join conference_tracks t on t.track_id = s.track_id
           join peer_review pr on pr.submission_id = s.submission_id
           where s.track_id = ANY($1::uuid[]) and s.submission_status = 'DESK ACCEPT'
             and not exists (select 1 from meta_reviewer_decision d where d.submission_id = pr.submission_id)
             and not exists (
               select 1 from unnest(t.track_reviewers) as required(email)
               where not exists (select 1 from peer_review pr2 where pr2.submission_id = s.submission_id and lower(pr2.reviewer) = lower(required.email))
             )
           group by s.submission_id, s.title, s.paper_number

           union all

           select s.submission_id, s.title, s.paper_number, count(*)::int as review_count, 'Re-Review' as round
           from submissions s
           join conference_tracks t on t.track_id = s.track_id
           join revised_submissions rs on rs.submission_id = s.submission_id
           where s.track_id = ANY($1::uuid[]) and s.submission_status = 'Submitted Revised Paper'
             and not exists (select 1 from meta_reviewer_decision d where d.submission_id = rs.submission_id)
             and not exists (
               select 1 from unnest(t.track_reviewers) as required(email)
               where not exists (select 1 from revised_submissions rs2 where rs2.submission_id = s.submission_id and lower(rs2.reviewer) = lower(required.email))
             )
           group by s.submission_id, s.title, s.paper_number
         ) combined
         order by title`,
        [assigned_tracks.rows.map((t) => t.track_id)]
      )
    : { rows: [] };

  return res.render("meta-reviewer.ejs",{peer_review: peer_review.rows,assigned_tracks:assigned_tracks.rows});
  } catch (err) {
    console.error("Error loading meta-reviewer dashboard:", err);
    return res.redirect("/dashboard?message=" + encodeURIComponent("An unexpected error occurred while loading your dashboard."));
  }
})

app.get("/meta-reviewer/dashboard/recommendation-submission/:id",checkAuth,async(req,res)=>{

  const submission_id = req.params.id;

  // STAB-007 (SERVER_STABILITY_AUDIT_REPORT.md): no local try/catch
  // previously - a DB error fell through to Express 5's generic error
  // page instead of this file's usual friendly redirect-with-message.
  try {
  // Authorization: only the meta-reviewer assigned to this submission's track may open this form
  const metaCheck = await pool.query(
    "select s.submission_status from submissions s join conference_tracks t on t.track_id = s.track_id where s.submission_id = $1 and lower(t.meta_reviewer) = lower($2) limit 1",
    [submission_id, req.user.email]
  );
  if (metaCheck.rows.length === 0) {
    return res.redirect("/dashboard?message=You are not assigned as the meta-reviewer for this submission.");
  }

  // A revised submission's re-reviews live in their own table (revised_submissions),
  // separate from the first round's peer_review table - show whichever round this
  // submission is currently at.
  const isRevised = metaCheck.rows[0].submission_status === "Submitted Revised Paper";

  // Gate of record: this page must not open until every reviewer assigned to
  // this submission's Subject Area has submitted their review (or
  // re-review). The dashboard already filters this out, but a direct URL
  // visit must be blocked too.
  if (!(await allReviewersSubmitted(submission_id, { revised: isRevised }))) {
    return res.redirect("/dashboard?message=Not every reviewer has submitted their review for this submission yet.");
  }

  const submissionResult = await pool.query("select title, paper_number, track_id, file_url, file_public_id, file_resource_type, file_format from submissions where submission_id = $1", [submission_id]);
  const peer_review = isRevised
    ? await pool.query("select * from revised_submissions where submission_id = $1", [submission_id])
    : await pool.query("select * from peer_review where submission_id = $1", [submission_id]);

  const allowedDecisions = await getAllowedDecisionsForTrack(submissionResult.rows[0]?.track_id);

  return res.render("meta-reviewer-form.ejs",{
    peer_review:peer_review.rows,
    submission_id,
    isRevised,
    submission: withSignedPaperUrl(submissionResult.rows[0]),
    allowOral: allowedDecisions.allow_oral,
    allowPoster: allowedDecisions.allow_poster,
  });
  } catch (err) {
    console.error("Error loading meta-reviewer recommendation form:", err);
    return res.redirect("/dashboard?message=" + encodeURIComponent("An unexpected error occurred while loading this submission."));
  }
})

app.post("/submit-meta-reviewer-decision/:id",checkAuth,async(req,res)=>{

  // STAB-007 (SERVER_STABILITY_AUDIT_REPORT.md): no local try/catch
  // previously - a DB error fell through to Express 5's generic error
  // page instead of this file's usual friendly redirect-with-message.
  try {
  // Authorization: only the meta-reviewer assigned to this submission's track may submit a decision
  const metaCheck = await pool.query(
    "select s.submission_status, t.track_id from submissions s join conference_tracks t on t.track_id = s.track_id where s.submission_id = $1 and lower(t.meta_reviewer) = lower($2) limit 1",
    [req.params.id, req.user.email]
  );
  if (metaCheck.rows.length === 0) {
    return res.redirect("/dashboard?message=You are not assigned as the meta-reviewer for this submission.");
  }

  const submission_id = req.params.id;

  // Same completeness gate as the form page - block a direct POST too.
  const isRevisedDecision = metaCheck.rows[0].submission_status === "Submitted Revised Paper";
  if (!(await allReviewersSubmitted(submission_id, { revised: isRevisedDecision }))) {
    return res.redirect("/dashboard?message=Not every reviewer has submitted their review for this submission yet.");
  }

  const {status, remarks} = req.body;

  // The dropdown already hides whichever acceptance option the Track
  // doesn't allow - this is the actual enforcement, not just the UI
  // hint, same as every other access rule in this app being checked on
  // the route itself, not only on what the form happens to show.
  if (!isDecisionAllowed(status, await getAllowedDecisionsForTrack(metaCheck.rows[0].track_id))) {
    return res.redirect("/dashboard?message=That decision is not available for this subject area's Track.");
  }

  // Deliberately NOT applied to submissions.submission_status here. The
  // chair must not be able to see (or have the effect of) a meta-reviewer's
  // recommendation before they choose to publish results - it stays in this
  // advisory table only, and /publish/review-results is the one place that
  // reads it and copies it onto the submission, right before emailing the
  // author with the (now correct) decision.
  //
  // Upsert: resubmitting a recommendation updates the existing decision
  // instead of piling up another row (meta_reviewer_decision.submission_id
  // is unique - see migration 007).
  await pool.query(
    "insert into meta_reviewer_decision (submission_id, status, remarks) values($1,$2,$3) on conflict (submission_id) do update set status = excluded.status, remarks = excluded.remarks",
    [submission_id, status, remarks]
  );

  return res.redirect("/dashboard?message=Meta-Reviewer recommendation successfully saved!");
  } catch (err) {
    console.error("Error submitting meta-reviewer decision:", err);
    return res.redirect("/dashboard?message=" + encodeURIComponent("An unexpected error occurred while saving your recommendation."));
  }
})

app.post("/chair/dashboard/delete-track/:id", checkChairAuth,async(req,res)=>{
  // STAB-007 (SERVER_STABILITY_AUDIT_REPORT.md): no local try/catch
  // previously - a DB error fell through to Express 5's generic error
  // page instead of this file's usual friendly redirect-with-message.
  try {
  const trackOwner = await pool.query("select conference_id from conference_tracks where track_id = $1", [req.params.id]);
  if (!trackOwner.rows[0] || !(await chairOwnsConference(req.user.email, trackOwner.rows[0].conference_id))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to delete this track.");
  }
  const linkedSubmissions = await pool.query("select 1 from submissions where track_id = $1 limit 1", [req.params.id]);
  if (linkedSubmissions.rows.length) return res.redirect(manageTracksUrl(trackOwner.rows[0].conference_id, "This subject area has submissions and cannot be deleted."));

  // Fetch who held roles via this subject area before deleting it, so those
  // roles can be revoked afterward (unless they're still assigned to another
  // subject area in this conference) - see pruneConferenceRoleIfUnassigned.
  const beingDeleted = await pool.query(
    "select track_reviewers, panelists, meta_reviewer from conference_tracks where track_id = $1",
    [req.params.id]
  );
  const conferenceId = trackOwner.rows[0].conference_id;

  const result = await pool.query("delete from conference_tracks where track_id = $1",[req.params.id]);
  if(!result.rowCount){
    return res.redirect("/chair/dashboard?message=Error deleting Track!");
  }

  const deletedRow = beingDeleted.rows[0] || {};
  for (const email of deletedRow.track_reviewers || []) {
    await pruneConferenceRoleIfUnassigned(conferenceId, req.params.id, email, "reviewer", "track_reviewers");
  }
  for (const email of deletedRow.panelists || []) {
    await pruneConferenceRoleIfUnassigned(conferenceId, req.params.id, email, "session_chair", "panelists");
  }
  if (deletedRow.meta_reviewer) {
    const stillMetaReviewerElsewhere = await pool.query(
      "select 1 from conference_tracks where conference_id = $1 and track_id <> $2 and lower(meta_reviewer) = lower($3) limit 1",
      [conferenceId, req.params.id, deletedRow.meta_reviewer]
    );
    if (stillMetaReviewerElsewhere.rows.length === 0) {
      await pool.query(
        "delete from conference_roles where conference_id = $1 and lower(email_id) = lower($2) and role = $3",
        [conferenceId, deletedRow.meta_reviewer, "meta_reviewer"]
      );
    }
  }

  return res.redirect("/chair/dashboard?message=Track Deleted Succesfully!");
  } catch (err) {
    console.error("Error deleting track:", err);
    return res.redirect("/chair/dashboard?message=" + encodeURIComponent("An unexpected error occurred while deleting this subject area."));
  }
})

app.post("/mark-presentation-as-complete", checkAuth, async (req, res) => {
  const { paper_id, panelist_score, track_id } = req.body;

  if (!paper_id || !track_id) {
    return res.redirect("/dashboard?message=" + encodeURIComponent("Missing required fields: paper_id or track_id"));
  }

  const scoreValue = panelist_score ? Number(panelist_score) : null;
  if (panelist_score && isNaN(scoreValue)) {
    return res.redirect("/dashboard?message=" + encodeURIComponent("Invalid panelist score provided"));
  }

  if (!paper_id || typeof paper_id !== "string" || paper_id.trim() === "") {
    return res.redirect("/dashboard?message=" + encodeURIComponent("Invalid paper ID provided"));
  }

  try {
    // Fetch submission to get conference_id
    const submissionResult = await pool.query(
      `SELECT conference_id, primary_author, co_authors FROM submissions WHERE submission_id = $1`,
      [paper_id]
    );

    if (submissionResult.rows.length === 0) {
      return res.redirect("/dashboard?message=" + encodeURIComponent("Submission not found."));
    }

    const conference_id = submissionResult.rows[0].conference_id;

    // Authorization: only a panelist assigned to this submission's track may mark it complete
    const panelistCheck = await pool.query(
      "select 1 from submissions s join conference_tracks t on t.track_id = s.track_id where s.submission_id = $1 and $2 = any(t.panelists) limit 1",
      [paper_id, req.user.email]
    );
    if (panelistCheck.rows.length === 0) {
      return res.redirect(`/panelist/active-session/${conference_id}?message=` + encodeURIComponent("You are not an assigned panelist for this submission."));
    }

    // Update submissions table
    await pool.query(
      `UPDATE submissions
       SET submission_status = 'Presentation Completed'
       WHERE submission_id = $1`,
      [paper_id]
    );

    // Update final_camera_ready_submissions table
    await pool.query(
      `UPDATE final_camera_ready_submissions
       SET panelist_score = $1,
           status = 'Completed'
       WHERE submission_id = $2`,
      [scoreValue, paper_id]
    );

    await invalidateConferenceSubmissionCache(
      [submissionResult.rows[0].primary_author, ...(submissionResult.rows[0].co_authors || [])],
      conference_id
    );

    return res.redirect(
      `/panelist/active-session/${conference_id}?message=Submission has been successfully marked as completed.`
    );
  } catch (err) {
    console.error("Error updating submission:", err);
    return res.redirect("/dashboard?message=" + encodeURIComponent("We are facing some issues in marking this submission as completed."));
  }
});

app.get("/chair/dashboard/manage-tracks/:id",checkChairAuth, async(req,res)=>{
  if (!(await chairOwnsConference(req.user.email, req.params.id))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
  }

  // STAB-007 (SERVER_STABILITY_AUDIT_REPORT.md): no local try/catch
  // previously - a DB error fell through to Express 5's generic error
  // page instead of this file's usual friendly redirect-with-message.
  try {
  const conference = await fetchConference(req.params.id);
  const tracks = await pool.query("select * from conference_tracks where conference_id = $1",[req.params.id]);


  const groups = await pool.query("select group_id, group_name, allow_oral_decision, allow_poster_decision from conference_groups where conference_id = $1 order by group_name", [req.params.id]);
  return res.render("chair/manage-tracks",{tracks:tracks.rows,groups:groups.rows,conference:conference.rows[0]});
  } catch (err) {
    console.error("Error loading manage-tracks:", err);
    return res.redirect("/chair/dashboard?message=" + encodeURIComponent("An unexpected error occurred while loading subject areas."));
  }
})

app.post("/send-email-alert", checkChairAuth, async(req,res)=>{

  // STAB-007 (SERVER_STABILITY_AUDIT_REPORT.md): no local try/catch
  // previously - a DB error fell through to Express 5's generic error
  // page instead of a clean response.
  try {
    const data = await pool.query("SELECT email FROM users WHERE email NOT IN ( SELECT primary_author FROM submissions);");
    console.log(data.rows[0]);
    return res.sendStatus(204);
  } catch (err) {
    console.error("Error in send-email-alert:", err);
    return res.sendStatus(500);
  }
})


app.post("/chair/dashboard/delete-conference/:id", checkChairAuth,async (req, res) => {


  if (!(await chairOwnsConference(req.user.email, req.params.id))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to delete this conference.");
  }

  const conferenceClient = await pool.connect();
  try {
    await conferenceClient.query("BEGIN");

    // DB-02 (security-audit/COMPLETE_FINDINGS_REGISTER.md): previously only
    // conference_tracks was cleaned up before deleting the conference row,
    // leaving every other child table permanently orphaned (no FK exists to
    // even throw an error). Fetch the authors/co-authors first (for cache
    // invalidation below) and the submission ids (for the two child tables
    // that aren't keyed by conference_id directly), then delete everything
    // in dependency order within this one transaction.
    const affectedSubmissions = await conferenceClient.query(
      "SELECT submission_id, primary_author, co_authors FROM submissions WHERE conference_id = $1",
      [req.params.id]
    );
    const submissionIds = affectedSubmissions.rows.map((s) => s.submission_id);

    if (submissionIds.length > 0) {
      await conferenceClient.query(`DELETE FROM revised_submissions WHERE submission_id = ANY($1);`, [submissionIds]);
      await conferenceClient.query(`DELETE FROM meta_reviewer_decision WHERE submission_id = ANY($1);`, [submissionIds]);
      await conferenceClient.query(`DELETE FROM chair_final_decision WHERE submission_id = ANY($1);`, [submissionIds]);
      await conferenceClient.query(`DELETE FROM submission_decision_history WHERE submission_id = ANY($1);`, [submissionIds]);
      await conferenceClient.query(`DELETE FROM desk_review WHERE paper_id = ANY($1);`, [submissionIds]);
    }
    // DBA-003 (security-audit): reviewers_assigned_papers was added later
    // than every table above (migrations 026/032) and was missed when this
    // route was fixed for DB-02 - it has no FK, so a deleted conference's
    // per-paper reviewer assignments were silently left behind with no
    // error. conference_id here is text (not uuid, see DBA-003's larger
    // structural note), but still an exact-match string, so this is a
    // plain equality delete like every other conference_id-scoped row above.
    await conferenceClient.query(`DELETE FROM reviewers_assigned_papers WHERE conference_id = $1;`, [req.params.id]);
    await conferenceClient.query(`DELETE FROM co_author_requests WHERE conference_id = $1;`, [req.params.id]);
    await conferenceClient.query(`DELETE FROM peer_review WHERE conference_id = $1;`, [req.params.id]);
    await conferenceClient.query(`DELETE FROM final_camera_ready_submissions WHERE conference_id = $1;`, [req.params.id]);
    await conferenceClient.query(`DELETE FROM registration WHERE conference_id = $1;`, [req.params.id]);
    await conferenceClient.query(`DELETE FROM certificates WHERE conference_id = $1;`, [req.params.id]);
    await conferenceClient.query(`DELETE FROM poster_presentation_scores WHERE conference_id = $1;`, [req.params.id]);
    await conferenceClient.query(`DELETE FROM submissions WHERE conference_id = $1;`, [req.params.id]);

    await conferenceClient.query(`DELETE FROM invitees WHERE conference_id = $1;`, [req.params.id]);
    await conferenceClient.query(`DELETE FROM invited_talk_submissions WHERE conference_id = $1;`, [req.params.id]);
    await conferenceClient.query(`DELETE FROM conference_roles WHERE conference_id = $1;`, [req.params.id]);
    await conferenceClient.query(`DELETE FROM role_certificates WHERE conference_id = $1;`, [req.params.id]);
    await conferenceClient.query(`DELETE FROM poster_session WHERE conference_id = $1;`, [req.params.id]);
    await conferenceClient.query(`DELETE FROM conference_paper_counters WHERE conference_id = $1;`, [req.params.id]);

    await conferenceClient.query(`DELETE FROM conference_tracks WHERE conference_id = $1;`, [req.params.id]);
    // conference_groups.conference_id -> conferences is ON DELETE RESTRICT,
    // so deleting a conference that has track groups previously failed
    // outright (caught, rolled back, 500) while a conference with no
    // groups deleted fine - inconsistent behavior depending on data that
    // has nothing to do with the user's intent. conference_tracks.group_id
    // -> conference_groups is also RESTRICT, which is why conference_tracks
    // must be (and already was) cleared first.
    await conferenceClient.query(`DELETE FROM conference_groups WHERE conference_id = $1;`, [req.params.id]);

    await conferenceClient.query(`DELETE FROM conferences WHERE conference_id = $1;`, [req.params.id]);
    await conferenceClient.query("COMMIT");

    if (redisClient) {
      await redisClient.del("conferences");
      const emails = affectedSubmissions.rows.flatMap((s) => [s.primary_author, ...(s.co_authors || [])]);
      await invalidateConferenceSubmissionCache(emails, req.params.id);
    }
    res.redirect("/chair/dashboard?message=Conference Deleted Succesfully.");
  } catch (err) {
    await conferenceClient.query("ROLLBACK");
    console.error("Error deleting conference:", err);
    res.redirect("/chair/dashboard?message=" + encodeURIComponent("Error deleting conference."));
  } finally {
    conferenceClient.release();
  }
});

// Certificates that go to people rather than papers, each with its own tab
// on the Manage Certificates page.
const CERTIFICATE_ROLES = {
  reviewer: { label: "Reviewer", tab: "Reviewers" },
  session_chair: { label: "Session Chair", tab: "Session Chairs" },
  volunteer: { label: "Volunteer", tab: "Volunteers" },
};

// A paper's certificate can be generated once it has been presented.
const CERTIFICATE_ELIGIBLE_STATUSES = ["Poster Scored", "Presentation Completed"];

// The tab (and template) a paper belongs to: its track, or its subject area
// when that area is not part of any track.
const CERTIFICATE_TEMPLATE_KEY_SQL = `case
    when t.group_id is not null then 'track:' || t.group_id
    when t.track_id is not null then 'area:' || t.track_id
    else 'none' end`;

// Template ids the chair saved on the Manage Certificates page, by key.
async function loadCertificateTemplates(conferenceId) {
  const result = await pool.query("select template_key, brand_template_id from certificate_templates where conference_id = $1", [conferenceId]);
  return Object.fromEntries(result.rows.map((r) => [r.template_key, r.brand_template_id]));
}

const isPosterSubmission = (submission) => /poster/i.test(submission.submission_status || "");

// A track's own template wins; the ids in .env are the fallback.
function submissionTemplateId(templates, submission) {
  return templates[submission.template_key] || (isPosterSubmission(submission) ? CANVA_TEMPLATE_IDS.poster : CANVA_TEMPLATE_IDS.paper);
}

function roleTemplateId(templates, role) {
  return templates[role] || CANVA_TEMPLATE_IDS[role];
}

// Accepts a template id, or the link of the template copied from Canva.
// Returns null when it is neither.
function parseBrandTemplateId(value) {
  const text = String(value || "").trim();
  const id = text.match(/brand-templates\/([A-Za-z0-9_-]+)/)?.[1] || text;
  return /^[A-Za-z0-9_-]{5,64}$/.test(id) ? id : null;
}

async function loadCertificateSubmission(submissionId) {
  const result = await pool.query(
    `select s.submission_id, s.conference_id, s.title, s.paper_number, s.primary_author, s.co_authors, s.submission_status,
            ${CERTIFICATE_TEMPLATE_KEY_SQL} as template_key, co.title as conference_title
     from submissions s
     join conferences co on co.conference_id = s.conference_id
     left join conference_tracks t on t.track_id = s.track_id
     where s.submission_id = $1`,
    [submissionId]
  );
  return result.rows[0] || null;
}

// Everyone who gets a certificate in one of CERTIFICATE_ROLES. Reviewers and
// session chairs get one per subject area they serve in. `key` identifies a
// row in links and forms without putting the email address in the URL.
async function loadCertificateRecipients(conferenceId, role) {
  let recipients;
  if (role === "volunteer") {
    const result = await pool.query("select volunteer_id, name, email from conference_volunteers where conference_id = $1 order by lower(name)", [conferenceId]);
    recipients = result.rows.map((v) => ({ email: v.email, name: v.name, contextId: v.volunteer_id, area: null }));
  } else {
    const column = role === "reviewer" ? "track_reviewers" : "panelists";
    const result = await pool.query(
      `select distinct on (t.track_id, lower(p.email)) t.track_id, t.track_name, g.group_name, p.email, u.name
       from conference_tracks t
       cross join lateral unnest(t.${column}) as p(email)
       left join conference_groups g on g.group_id = t.group_id
       left join users u on lower(u.email) = lower(p.email)
       where t.conference_id = $1 and p.email <> ''`,
      [conferenceId]
    );
    recipients = result.rows
      .map((r) => ({ email: r.email, name: r.name, contextId: r.track_id, area: r.group_name ? `${r.group_name}: ${r.track_name}` : r.track_name }))
      .sort((a, b) => (a.name || a.email).localeCompare(b.name || b.email));
  }
  const issued = await pool.query(
    "select lower(email) as email, context_id, status, file_url from role_certificates where conference_id = $1 and role = $2",
    [conferenceId, role]
  );
  const byPerson = new Map(issued.rows.map((r) => [`${r.context_id}:${r.email}`, r]));
  return recipients.map((r) => {
    const certificate = byPerson.get(`${r.contextId}:${r.email.toLowerCase()}`);
    return {
      ...r,
      key: crypto.createHash("sha256").update(`${role}:${r.contextId}:${r.email.toLowerCase()}`).digest("hex").slice(0, 32),
      status: certificate?.status || null,
      fileUrl: certificate?.status === "GENERATED" ? certificate.file_url : null,
    };
  });
}

function roleCertificateFields(conferenceTitle, { name, email, paperTitle }) {
  const fields = {
    [CANVA_CERTIFICATE_FIELDS.name]: name || email,
    [CANVA_CERTIFICATE_FIELDS.conferenceTitle]: conferenceTitle,
  };
  if (paperTitle) fields[CANVA_CERTIFICATE_FIELDS.paperTitle] = paperTitle;
  return fields;
}

// The authors of each paper, primary author first, with the state of their own
// certificate. The name entered at registration wins over the account name.
// Returns a Map of submission_id -> authors. `key` identifies an author in
// links and forms without putting the email address in the URL.
async function loadCertificateAuthors(submissions) {
  const emailsOf = (s) => [...new Set([s.primary_author, ...(s.co_authors || [])].filter(Boolean).map((e) => e.trim().toLowerCase()))];
  const ids = submissions.map((s) => s.submission_id);
  const [users, registered, issued] = await Promise.all([
    pool.query("select lower(email) as email, name from users where lower(email) = any($1)", [[...new Set(submissions.flatMap(emailsOf))]]),
    pool.query("select submission_id, lower(email) as email, name from registration_co_authors where submission_id = any($1)", [ids]),
    pool.query(
      `select submission_id, author_email, status, file_url, error_message,
              reserved_at > now() - make_interval(mins => $2) as recently_reserved
       from certificates where submission_id = any($1) and author_email <> ''`,
      [ids, CERTIFICATE_RESERVATION_STALE_AFTER_MINUTES]
    ),
  ]);
  const accountNames = new Map(users.rows.map((u) => [u.email, u.name]));
  const registeredNames = new Map(registered.rows.map((r) => [`${r.submission_id}:${r.email}`, r.name]));
  const certificates = new Map(issued.rows.map((c) => [`${c.submission_id}:${c.author_email}`, c]));
  return new Map(submissions.map((s) => [s.submission_id, emailsOf(s).map((email) => {
    const certificate = certificates.get(`${s.submission_id}:${email}`);
    return {
      email,
      name: registeredNames.get(`${s.submission_id}:${email}`)?.trim() || accountNames.get(email)?.trim() || null,
      key: crypto.createHash("sha256").update(`author:${s.submission_id}:${email}`).digest("hex").slice(0, 32),
      status: certificate?.status || null,
      errorMessage: certificate?.error_message || null,
      fileUrl: certificate?.status === "GENERATED" ? certificate.file_url : null,
      inProgress: certificate?.status === "GENERATING" && Boolean(certificate.recently_reserved),
    };
  })]));
}

const needsCertificate = (author) => author.status !== "GENERATED" && !author.inProgress;

function authorCertificateFields(conferenceTitle, submission, author) {
  return {
    [CANVA_CERTIFICATE_FIELDS.name]: author.name || author.email,
    [CANVA_CERTIFICATE_FIELDS.conferenceTitle]: conferenceTitle,
    [CANVA_CERTIFICATE_FIELDS.paperTitle]: submission.title,
  };
}

// Every preview creates a design in the connected Canva account, so the same
// preview is reused for an hour (Canva's own link lasts 24). Holding the
// promise also means a second click joins the first instead of repeating it.
const CERTIFICATE_PREVIEW_TTL_MS = 60 * 60 * 1000;
const CERTIFICATE_PREVIEW_MAX = 200;
const certificatePreviews = new Map();
function certificatePreviewUrl(templateId, fields) {
  const key = JSON.stringify([templateId, fields]);
  const cached = certificatePreviews.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.url;
  certificatePreviews.delete(key);
  if (certificatePreviews.size >= CERTIFICATE_PREVIEW_MAX) certificatePreviews.delete(certificatePreviews.keys().next().value);
  const url = canva.generateCertificatePdfUrl(templateId, fields);
  certificatePreviews.set(key, { url, expiresAt: Date.now() + CERTIFICATE_PREVIEW_TTL_MS });
  url.catch(() => certificatePreviews.delete(key));
  return url;
}

// Sends a certificate PDF for viewing in the preview window, or as a download
// with ?download=1. A certificate already issued is shown as it was issued;
// otherwise it is made from the template now, without saving or emailing it.
async function sendCertificatePreview(req, res, { fileUrl, templateId, fields, fileName }) {
  try {
    if (!fileUrl && !templateId) {
      return res.status(400).send("No Canva template is set for this certificate yet. Save the brand template ID on this tab first.");
    }
    const pdf = await downloadCertificatePdf(fileUrl || (await certificatePreviewUrl(templateId, await fields())));
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `${req.query.download ? "attachment" : "inline"}; filename="${fileName}.pdf"`);
    res.setHeader("Cache-Control", "private, no-store");
    // The app-wide object-src 'none' would stop some browsers' PDF viewers.
    res.setHeader("Content-Security-Policy", "frame-ancestors 'self'");
    return res.send(pdf);
  } catch (err) {
    console.error("Error previewing certificate:", err);
    return res.status(502).type("text/plain").send(`The preview could not be created. ${err.message}`);
  }
}

async function downloadCertificatePdf(url) {
  // STAB-002 (SERVER_STABILITY_AUDIT_REPORT.md): same reasoning as
  // canva.js's own API calls - fetch() has no default timeout, so a
  // Canva download URL that accepts the connection but never responds
  // previously hung this (and the whole enable-pdf-download/
  // regenerate-certificate request) indefinitely. A failure here already
  // surfaces through the existing reservation/FAILED-status mechanism
  // (see the two callers below), which the chair can retry via
  // "Regenerate" - no separate retry loop needed for a single download.
  let pdfResponse;
  try {
    pdfResponse = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  } catch (err) {
    if (err.name === "TimeoutError" || err.name === "AbortError") {
      throw new Error("Timed out downloading the generated PDF from Canva.");
    }
    throw err;
  }
  if (!pdfResponse.ok) throw new Error(`Could not download the generated PDF from Canva (HTTP ${pdfResponse.status})`);
  return Buffer.from(await pdfResponse.arrayBuffer());
}

// Runs an autofill -> export against the given Brand Template, downloads
// the (24h-only) result, and re-uploads it to Cloudinary for a permanent
// URL. Shared by every certificate category below.
async function generateCertificateAndUpload(templateId, fields, publicId) {
  const pdfBuffer = await downloadCertificatePdf(await canva.generateCertificatePdfUrl(templateId, fields));
  const uploadResult = await uploadBufferToCloudinary(pdfBuffer, {
    resource_type: "raw",
    folder: "certificates",
    public_id: publicId,
    format: "pdf",
  });
  return uploadResult.secure_url;
}

// Generates (if not already generated - see role_certificates' unique
// constraint) and emails a certificate link to a Reviewer, Session Chair,
// or Invited Speaker. Unlike author certificates, these are never shown on
// a dashboard - the email IS the delivery mechanism, so this both
// generates and sends in one step. Returns "generated", "skipped" (no
// email on file, or already has one), or "failed".
// BL-01 (security-audit/COMPLETE_FINDINGS_REGISTER.md): 5 minutes is long
// enough for a real Canva+Cloudinary+email round trip to finish under
// normal conditions, short enough that a genuinely crashed/failed attempt
// doesn't block a retry for long. Shared by both the role-certificate and
// author-certificate reservation queries below.
// DBA-018 (security-audit): kept as a value bound via a parameterized
// make_interval() call below, not interpolated into the SQL text - this
// value is a hardcoded server-side constant (never request input, so
// never an actual injection risk), but parameterizing it removes the one
// place in this file that built a query string by interpolation, in case
// this constant is ever sourced from configurable input later.
const CERTIFICATE_RESERVATION_STALE_AFTER_MINUTES = 5;

async function generateAndEmailRoleCertificate({ conferenceId, role, email, recipientName, contextId, templateId, conferenceTitle, roleLabel, paperTitle, onError }) {
  if (!email) return "skipped";
  try {
    // Atomic reservation: this INSERT only succeeds (returns a row) if no
    // row exists yet, or the existing one isn't GENERATED and its
    // reservation (if any) is stale. A concurrent second call for the same
    // (conference, role, email, context) loses this race and gets zero
    // rows back - it skips instead of re-running the Canva/Cloudinary/email
    // pipeline a second time for the same recipient.
    const reservation = await pool.query(
      `insert into role_certificates (conference_id, role, email, context_id, status, reserved_at)
       values ($1,$2,$3,$4,'GENERATING',now())
       on conflict (conference_id, role, email, context_id) do update
         set status = 'GENERATING', reserved_at = now()
         where role_certificates.status is distinct from 'GENERATED'
           and (role_certificates.reserved_at is null or role_certificates.reserved_at < now() - make_interval(mins => $5))
       returning *`,
      [conferenceId, role, email, contextId, CERTIFICATE_RESERVATION_STALE_AFTER_MINUTES]
    );
    if (reservation.rows.length === 0) return "skipped";

    // Invited Speakers' names live in `invitees` (invited_talk_submissions
    // itself only has their email and talk title, not a name column);
    // everyone else is a regular portal account, looked up the same way
    // author certificates look up a name.
    const name =
      role === "invited_speaker"
        ? (await pool.query("select name from invitees where conference_id = $1 and lower(email) = lower($2) limit 1", [conferenceId, email])).rows[0]?.name
        : recipientName || (await getUserDisplayName(email));

    const fields = roleCertificateFields(conferenceTitle, { name, email, paperTitle });

    const safeEmail = email.replace(/[^a-zA-Z0-9]/g, "_");
    const fileUrl = await generateCertificateAndUpload(templateId, fields, `${role}-${contextId}-${safeEmail}-certificate`);

    // The email IS the delivery mechanism for role certificates (see the
    // comment above this function) - send it BEFORE marking the row
    // 'GENERATED', so a send failure falls through to the catch below and
    // deletes the still-'GENERATING' reservation, letting a later retry
    // regenerate and resend instead of permanently losing the notification
    // with the row stuck looking "done".
    await sendMail(
      email,
      `Certificate of Appreciation | ${conferenceTitle}`,
      null,
      `${greeting(name)}<br><br>Thank you for your valuable contribution as a ${roleLabel} for ${escapeHtml(conferenceTitle)}!<br><br>Your certificate of appreciation is ready. You can download it using the link below:<br><br><a href="${fileUrl}">Download Certificate</a>`
    );

    await pool.query(
      `insert into role_certificates (conference_id, role, email, context_id, status, file_url)
       values ($1,$2,$3,$4,'GENERATED',$5)
       on conflict (conference_id, role, email, context_id) do update set status = excluded.status, file_url = excluded.file_url`,
      [conferenceId, role, email, contextId, fileUrl]
    );

    return "generated";
  } catch (err) {
    console.error(`Error generating ${role} certificate for ${email} (conference ${conferenceId}, context ${contextId}):`, err);
    onError?.(err);
    // Clean up the reservation on a graceful failure (e.g. Canva/Cloudinary
    // error) so no stuck 'GENERATING' row is left behind - preserves the
    // existing "no partial writes on failure" guarantee. A row only
    // survives past this point if the process crashes before reaching this
    // catch block at all, in which case the reservation's staleness check
    // (CERTIFICATE_RESERVATION_STALE_AFTER_MINUTES) lets a later retry reclaim it.
    await pool.query(
      `delete from role_certificates where conference_id = $1 and role = $2 and lower(email) = lower($3) and context_id = $4 and status = 'GENERATING'`,
      [conferenceId, role, email, contextId]
    ).catch((cleanupErr) => console.error("Failed to clean up certificate reservation:", cleanupErr.message));
    return "failed";
  }
}

// Generates (or re-generates) one author's certificate for one paper and
// emails it to that author. `author` is an entry of loadCertificateAuthors.
// Shared by the bulk "Enable PDF Download" loop below and the "Generate"
// actions on the Manage Certificates page. Unlike
// role certificates (generateAndEmailRoleCertificate), a failure here is
// left in place as a visible status = 'FAILED' row with a human-readable
// reason, instead of being deleted - specifically so a chair can see why
// a certificate didn't generate and retry it from the Manage Certificates
// page, rather than needing to read the server log.
async function generateAndEmailAuthorCertificate({ conferenceId, conferenceTitle, submission, author, templateId, onError }) {
  if (!templateId) {
    const message = "No Canva template is set for this track yet. Save the brand template ID on this tab, then generate again.";
    await pool.query(
      `insert into certificates (conference_id, submission_id, author_email, status, error_message)
       values ($1, $2, $3, 'FAILED', $4)
       on conflict (submission_id, author_email) do update
         set status = 'FAILED', error_message = excluded.error_message
         where certificates.status is distinct from 'GENERATED'`,
      [conferenceId, submission.submission_id, author.email, message]
    );
    return "failed";
  }

  try {
    // BL-01 (security-audit/COMPLETE_FINDINGS_REGISTER.md): atomic
    // reservation, same pattern as generateAndEmailRoleCertificate - this
    // INSERT only returns a row if no certificate exists yet for this
    // author of this submission, or the existing one isn't GENERATED and (a) its
    // reservation is stale, or (b) it's a FAILED row. A FAILED status is
    // itself evidence nothing is actually in flight, so a deliberate
    // manual "Regenerate" click can reclaim it immediately rather than
    // waiting out the interval that protects a genuinely in-flight
    // (GENERATING) attempt from being double-processed.
    const reservation = await pool.query(
      `insert into certificates (conference_id, submission_id, author_email, status, reserved_at, error_message)
       values ($1, $2, $3, 'GENERATING', now(), null)
       on conflict (submission_id, author_email) do update
         set status = 'GENERATING', reserved_at = now(), error_message = null
         where certificates.status is distinct from 'GENERATED'
           and (certificates.status = 'FAILED' or certificates.reserved_at is null or certificates.reserved_at < now() - make_interval(mins => $4))
       returning *`,
      [conferenceId, submission.submission_id, author.email, CERTIFICATE_RESERVATION_STALE_AFTER_MINUTES]
    );
    if (reservation.rows.length === 0) return "skipped";

    // The export URL Canva returns is only valid for 24 hours, so it's
    // downloaded and re-uploaded to Cloudinary right away - that
    // permanent URL is what actually gets stored and served.
    const fileUrl = await generateCertificateAndUpload(
      templateId,
      authorCertificateFields(conferenceTitle, submission, author),
      `${submission.submission_id}-${author.key}-certificate`
    );

    await pool.query(
      `insert into certificates (conference_id, submission_id, author_email, status, file_url, error_message)
       values ($1, $2, $3, 'GENERATED', $4, null)
       on conflict (submission_id, author_email) do update set status = excluded.status, file_url = excluded.file_url, error_message = null`,
      [conferenceId, submission.submission_id, author.email, fileUrl]
    );

    // Notify the author only after the certificate is actually stored and
    // downloadable, so the email never promises something that isn't
    // there yet.
    const paperId = formatPaperId(submission.paper_number);
    const certificateType = submission.submission_status === "Poster Scored" ? "Poster Presentation Certificate" : "Paper Presentation Certificate";
    await sendSubmissionLifecycleEmail(
      author.email,
      "certificate_available",
      { authorName: author.name, conferenceName: conferenceTitle, title: submission.title, paperId, certificateType, fileUrl }
    );
    return "generated";
  } catch (certErr) {
    console.error(`Error generating an author certificate for submission ${submission.submission_id}:`, certErr);
    onError?.(certErr);
    const message = canva.isRateLimitError(certErr)
      ? "Canva's usage limit was reached. Try again later."
      : String(certErr?.message || certErr).slice(0, 500);
    await pool.query(
      `update certificates set status = 'FAILED', error_message = $1 where conference_id = $2 and submission_id = $3 and author_email = $4 and status = 'GENERATING'`,
      [message, conferenceId, submission.submission_id, author.email]
    ).catch((cleanupErr) => console.error("Failed to record certificate failure:", cleanupErr.message));
    return "failed";
  }
}

// One button drives every certificate category, each gated on a template
// being set for it (on the Manage Certificates page, or in .env - see
// CANVA_TEMPLATE_IDS). Every category is independently idempotent
// (certificates / role_certificates), so re-clicking this for a conference
// only ever fills in whatever is still missing.
app.post("/chair/dashboard/enable-pdf-download/:id", checkChairAuth, conferenceOperationCooldown("enable-pdf-download", 30), async (req, res) => {
  if (!(await chairOwnsConference(req.user.email, req.params.id))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
  }

  const conferenceId = req.params.id;
  const counts = { authors: 0, reviewer: 0, session_chair: 0, volunteer: 0, invitedSpeakers: 0 };
  const failures = [];
  // STAB-004: bounds how many recipients this one request will attempt -
  // see CERTIFICATE_BATCH_REQUEST_LIMIT's own comment above.
  let attemptsThisRequest = 0;
  let limitReached = false;
  // Once Canva refuses for its usage limit, everyone after would fail too.
  let rateLimited = false;
  const onError = (err) => { if (canva.isRateLimitError(err)) rateLimited = true; };

  try {
    const conferenceResult = await pool.query("select title from conferences where conference_id = $1", [conferenceId]);
    const conferenceTitle = conferenceResult.rows[0]?.title || "";

    const templates = await loadCertificateTemplates(conferenceId);

    // --- Authors: one certificate each, from the template of the paper's track ---
    const eligibleSubmissions = (await pool.query(
      `select s.submission_id, s.title, s.paper_number, s.primary_author, s.co_authors, s.submission_status,
              ${CERTIFICATE_TEMPLATE_KEY_SQL} as template_key
       from submissions s
       left join conference_tracks t on t.track_id = s.track_id
       where s.conference_id = $1 and s.submission_status = any($2)
       order by s.paper_number`,
      [conferenceId, CERTIFICATE_ELIGIBLE_STATUSES]
    )).rows;
    const authorsByPaper = await loadCertificateAuthors(eligibleSubmissions);
    // Those that failed before go last, so that ones which can never succeed
    // do not take up every batch.
    const pendingAuthors = eligibleSubmissions
      .flatMap((submission) => authorsByPaper.get(submission.submission_id).filter(needsCertificate).map((author) => ({ submission, author })))
      .sort((a, b) => (a.author.status === "FAILED") - (b.author.status === "FAILED"));

    for (const { submission, author } of pendingAuthors) {
      const templateId = submissionTemplateId(templates, submission);
      if (rateLimited) break;
      if (attemptsThisRequest >= CERTIFICATE_BATCH_REQUEST_LIMIT) { limitReached = true; break; }
      // A paper whose track has no template fails without calling Canva, so
      // it must not use up the limit on every click.
      if (templateId) attemptsThisRequest++;
      const outcome = await generateAndEmailAuthorCertificate({ conferenceId, conferenceTitle, submission, author, templateId, onError });
      if (outcome === "generated") counts.authors++;
      if (outcome === "failed") failures.push(`submission ${submission.submission_id}`);
      // Keep going - one author's Canva/Cloudinary failure shouldn't
      // block the rest of the batch (now visible on the Manage
      // Certificates page instead of only in the server log).
      if (templateId && outcome !== "skipped") await sleep(CERTIFICATE_BATCH_PACING_MS);
    }

    // --- Reviewers and Session Chairs (one per Subject Area they serve in), Volunteers ---
    // People who already have theirs are left out before the limit is
    // counted, or a long list of them would use it up on every click.
    for (const [role, { label }] of Object.entries(CERTIFICATE_ROLES)) {
      const templateId = roleTemplateId(templates, role);
      if (limitReached || !templateId) continue;
      const pending = (await loadCertificateRecipients(conferenceId, role)).filter((r) => r.status !== "GENERATED");
      for (const recipient of pending) {
        if (rateLimited) break;
        if (attemptsThisRequest >= CERTIFICATE_BATCH_REQUEST_LIMIT) { limitReached = true; break; }
        attemptsThisRequest++;
        const outcome = await generateAndEmailRoleCertificate({
          conferenceId,
          role,
          email: recipient.email,
          recipientName: recipient.name,
          contextId: recipient.contextId,
          templateId,
          conferenceTitle,
          roleLabel: label,
          onError,
        });
        if (outcome === "generated") counts[role]++;
        if (outcome === "failed") failures.push(`${label.toLowerCase()} ${recipient.email}`);
        if (outcome !== "skipped") await sleep(CERTIFICATE_BATCH_PACING_MS);
      }
    }

    // --- Invited Speakers: one certificate per invited talk submission ---
    if (!limitReached && CANVA_TEMPLATE_IDS.invited_speaker) {
      const invitedTalks = await pool.query(
        `select i.paper_id, i.invitee_email, i.title from invited_talk_submissions i
         where i.conference_id = $1
           and not exists (
             select 1 from role_certificates rc
             where rc.conference_id = i.conference_id and rc.role = 'invited_speaker' and rc.status = 'GENERATED'
               and rc.context_id = i.paper_id::text and lower(rc.email) = lower(i.invitee_email))`,
        [conferenceId]
      );
      for (const talk of invitedTalks.rows) {
        if (rateLimited) break;
        if (attemptsThisRequest >= CERTIFICATE_BATCH_REQUEST_LIMIT) { limitReached = true; break; }
        attemptsThisRequest++;
        const outcome = await generateAndEmailRoleCertificate({
          conferenceId,
          role: "invited_speaker",
          email: talk.invitee_email,
          contextId: talk.paper_id,
          templateId: CANVA_TEMPLATE_IDS.invited_speaker,
          conferenceTitle,
          roleLabel: "Invited Speaker",
          paperTitle: talk.title,
          onError,
        });
        if (outcome === "generated") counts.invitedSpeakers++;
        if (outcome === "failed") failures.push(`invited speaker ${talk.invitee_email}`);
        if (outcome !== "skipped") await sleep(CERTIFICATE_BATCH_PACING_MS);
      }
    }

    const parts = [];
    if (counts.authors) parts.push(`${counts.authors} author(s)`);
    for (const [role, { label }] of Object.entries(CERTIFICATE_ROLES)) {
      if (counts[role]) parts.push(`${counts[role]} ${label.toLowerCase()}(s)`);
    }
    if (counts.invitedSpeakers) parts.push(`${counts.invitedSpeakers} invited speaker(s)`);
    const summary = parts.length ? parts.join(", ") : "0 recipients";
    const failureNote = failures.length ? ` (${failures.length} failed - see the status column below for details)` : "";
    // STAB-004: tell the chair there's more to do, rather than silently
    // stopping partway through with a message that implies the batch is
    // complete - clicking "Enable PDF Download" again resumes (every
    // already-GENERATED recipient is skipped, per the reservation logic
    // noted above), it does not restart from scratch or duplicate anything.
    const resumeNote = rateLimited
      ? ` Canva's usage limit was reached, so this batch stopped early. Wait a while, then click "Enable PDF Download" again to continue with the rest.`
      : limitReached
      ? ` This request processed ${attemptsThisRequest} recipient(s) (its per-request limit) - click "Enable PDF Download" again to continue with the rest.`
      : "";
    res.redirect(`/chair/dashboard/manage-certificates/${conferenceId}?message=${encodeURIComponent(`Certificates generated for ${summary}${failureNote}.${resumeNote}`)}`);
  } catch (err) {
    console.error("Error enabling PDF download:", err);
    res.redirect(`/chair/dashboard/manage-certificates/${conferenceId}?message=` + encodeURIComponent("An unexpected error occurred: " + err.message));
  }
});

function certificateStatusLabel(status, errorMessage) {
  return status === "GENERATED" ? "Generated" :
    status === "GENERATING" ? "Generating…" :
    status === "FAILED" ? `Failed: ${errorMessage || "Unknown error"}` :
    "Not Yet Generated";
}

const certificatesPageUrl = (conferenceId, tab, message) =>
  `/chair/dashboard/manage-certificates/${conferenceId}?${tab ? `tab=${encodeURIComponent(tab)}&` : ""}message=${encodeURIComponent(message)}`;

// One tab per track listing its accepted papers (with the certificate status,
// including the reason when one failed), then Reviewers, Session Chairs and
// Volunteers. Each tab holds its own Canva template id.
app.get("/chair/dashboard/manage-certificates/:id", checkChairAuth, async (req, res) => {
  if (!(await chairOwnsConference(req.user.email, req.params.id))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
  }

  const conferenceId = req.params.id;
  // STAB-007 (SERVER_STABILITY_AUDIT_REPORT.md): no local try/catch
  // previously - a DB error fell through to Express 5's generic error
  // page instead of this file's usual friendly redirect-with-message.
  try {
    const conferenceResult = await pool.query("select * from conferences where conference_id = $1", [conferenceId]);
    const conference = conferenceResult.rows[0];
    if (!conference) {
      return res.redirect("/chair/dashboard?message=Conference not found.");
    }

    const templates = await loadCertificateTemplates(conferenceId);
    const tracksResult = await pool.query(
      `select distinct ${CERTIFICATE_TEMPLATE_KEY_SQL} as key, coalesce(g.group_name, t.track_name) as name
       from conference_tracks t
       left join conference_groups g on g.group_id = t.group_id
       where t.conference_id = $1
       order by name`,
      [conferenceId]
    );
    const rowsResult = await pool.query(
      `select s.submission_id, s.paper_number, s.title, s.submission_status, s.primary_author, s.co_authors, t.track_name,
              ${CERTIFICATE_TEMPLATE_KEY_SQL} as template_key, t.group_id
       from submissions s
       left join conference_tracks t on t.track_id = s.track_id
       where s.conference_id = $1 and s.submission_status = ANY($2)
       order by s.paper_number`,
      [conferenceId, ACCEPTED_LINEAGE_STATUSES]
    );

    const authorsByPaper = await loadCertificateAuthors(rowsResult.rows);
    const tabs = tracksResult.rows.map((t) => ({ key: t.key, label: t.name || "Unnamed Track", papers: [] }));
    const tabByKey = new Map(tabs.map((t) => [t.key, t]));
    for (const r of rowsResult.rows) {
      if (!tabByKey.has(r.template_key)) {
        const tab = { key: r.template_key, label: "No Track", papers: [] };
        tabs.push(tab);
        tabByKey.set(tab.key, tab);
      }
      const presented = CERTIFICATE_ELIGIBLE_STATUSES.includes(r.submission_status);
      const authors = authorsByPaper.get(r.submission_id).map((a) => ({
        ...a,
        statusLabel: certificateStatusLabel(a.status, a.errorMessage),
        canGenerate: presented && needsCertificate(a),
      }));
      tabByKey.get(r.template_key).papers.push({
        submissionId: r.submission_id,
        paperId: formatPaperId(r.paper_number) || "—",
        title: r.title,
        subjectArea: r.group_id ? r.track_name : null,
        submissionStatus: r.submission_status,
        presented,
        authors,
        pendingCount: authors.filter((a) => a.canGenerate).length,
      });
    }
    for (const [role, { tab: label }] of Object.entries(CERTIFICATE_ROLES)) {
      const people = await loadCertificateRecipients(conferenceId, role);
      tabs.push({ key: role, label, role, people: people.map((p) => ({ ...p, statusLabel: certificateStatusLabel(p.status) })) });
    }
    for (const tab of tabs) {
      tab.templateId = templates[tab.key] || "";
      if (tab.papers) {
        const authors = tab.papers.flatMap((p) => p.authors);
        tab.progress = {
          total: authors.length,
          generated: authors.filter((a) => a.status === "GENERATED").length,
          ready: authors.filter((a) => a.canGenerate).length,
        };
      }
      tab.hasDefaultTemplate = Boolean(tab.role ? CANVA_TEMPLATE_IDS[tab.role] : CANVA_TEMPLATE_IDS.poster && CANVA_TEMPLATE_IDS.paper);
    }

    res.render("chair/manage-certificates.ejs", {
      user: req.user,
      conference,
      tabs,
      activeTab: tabs.some((t) => t.key === req.query.tab) ? req.query.tab : tabs[0].key,
      message: req.query.message || null,
    });
  } catch (err) {
    console.error("Error loading manage-certificates:", err);
    return res.redirect("/chair/dashboard?message=" + encodeURIComponent("An unexpected error occurred while loading certificates."));
  }
});

const certificateFileName = (text) => `certificate-${String(text).replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "") || "preview"}`;

// Available for a paper at any status, unlike generating the certificate.
app.get("/chair/dashboard/certificate-preview/:id/:key", checkChairAuth, async (req, res) => {
  const submission = await loadCertificateSubmission(req.params.id).catch(() => null);
  if (!submission) return res.status(404).send("Submission not found.");
  if (!(await chairOwnsConference(req.user.email, submission.conference_id))) {
    return res.status(403).send("You are not authorized to manage this conference.");
  }
  const author = (await loadCertificateAuthors([submission])).get(submission.submission_id).find((a) => a.key === req.params.key);
  if (!author) return res.status(404).send("This person is not an author of the paper.");
  return sendCertificatePreview(req, res, {
    fileUrl: author.fileUrl,
    templateId: submissionTemplateId(await loadCertificateTemplates(submission.conference_id), submission),
    fields: () => authorCertificateFields(submission.conference_title || "", submission, author),
    fileName: certificateFileName(`${formatPaperId(submission.paper_number) || ""} ${author.name || ""}`),
  });
});

// Resolves the conference, role and person named by a role-certificate link.
async function findCertificateRecipient(req) {
  const { id: conferenceId, role, key } = req.params;
  if (!Object.hasOwn(CERTIFICATE_ROLES, role) || !(await chairOwnsConference(req.user.email, conferenceId))) return null;
  const recipient = (await loadCertificateRecipients(conferenceId, role)).find((r) => r.key === key);
  if (!recipient) return null;
  const conference = (await pool.query("select title from conferences where conference_id = $1", [conferenceId])).rows[0];
  return {
    ...recipient,
    conferenceTitle: conference?.title || "",
    templateId: roleTemplateId(await loadCertificateTemplates(conferenceId), role),
  };
}

app.get("/chair/dashboard/role-certificate/:id/:role/:key/preview", checkChairAuth, async (req, res) => {
  const recipient = await findCertificateRecipient(req);
  if (!recipient) return res.status(404).send("This person is not on the list.");
  return sendCertificatePreview(req, res, {
    ...recipient,
    fields: () => roleCertificateFields(recipient.conferenceTitle, recipient),
    fileName: certificateFileName(`${req.params.role} ${recipient.name || ""}`),
  });
});

app.post("/chair/dashboard/role-certificate/:id/:role/:key/generate", checkChairAuth, async (req, res) => {
  const { id: conferenceId, role } = req.params;
  const recipient = await findCertificateRecipient(req);
  if (!recipient) return res.redirect("/chair/dashboard?message=" + encodeURIComponent("This person is not on the list."));
  const back = (message) => res.redirect(certificatesPageUrl(conferenceId, role, message));
  if (!recipient.templateId) return back("No Canva template is set for this certificate yet. Save the brand template ID on this tab first.");
  let reason = "";
  const outcome = await generateAndEmailRoleCertificate({
    conferenceId,
    role,
    email: recipient.email,
    recipientName: recipient.name,
    contextId: recipient.contextId,
    templateId: recipient.templateId,
    conferenceTitle: recipient.conferenceTitle,
    roleLabel: CERTIFICATE_ROLES[role].label,
    onError: (err) => { reason = err.message; },
  });
  return back(
    outcome === "generated" ? "Certificate generated and emailed successfully." :
    outcome === "skipped" ? "The certificate is already generated, or another attempt is already in progress." :
    `The certificate could not be generated. ${reason}`
  );
});

app.post("/chair/dashboard/certificate-template/:id", checkChairAuth, async (req, res) => {
  const conferenceId = req.params.id;
  if (!(await chairOwnsConference(req.user.email, conferenceId))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
  }
  const key = String(req.body?.template_key || "");
  const back = (message) => res.redirect(certificatesPageUrl(conferenceId, key, message));
  try {
    const trackKeys = (await pool.query(`select ${CERTIFICATE_TEMPLATE_KEY_SQL} as key from conference_tracks t where t.conference_id = $1`, [conferenceId])).rows;
    if (key !== "none" && !Object.hasOwn(CERTIFICATE_ROLES, key) && !trackKeys.some((t) => t.key === key)) return back("Unknown track.");
    if (!String(req.body.brand_template_id || "").trim()) {
      await pool.query("delete from certificate_templates where conference_id = $1 and template_key = $2", [conferenceId, key]);
      return back("Template removed.");
    }
    const templateId = parseBrandTemplateId(req.body.brand_template_id);
    if (!templateId) return back("That is not a valid Canva brand template ID.");
    await pool.query(
      `insert into certificate_templates (conference_id, template_key, brand_template_id) values ($1,$2,$3)
       on conflict (conference_id, template_key) do update set brand_template_id = excluded.brand_template_id`,
      [conferenceId, key, templateId]
    );
    return back("Template saved. Use the preview to check it.");
  } catch (err) {
    console.error("Error saving certificate template:", err);
    return back("The template could not be saved. Please try again.");
  }
});

const MAX_VOLUNTEERS_PER_REQUEST = 500;

// Takes one volunteer per line: "Name, email". Nothing is added if any line
// is wrong, so the chair can fix it and submit the same list again.
app.post("/chair/dashboard/volunteers/:id", checkChairAuth, async (req, res) => {
  const conferenceId = req.params.id;
  if (!(await chairOwnsConference(req.user.email, conferenceId))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
  }
  const back = (message) => res.redirect(certificatesPageUrl(conferenceId, "volunteer", message));
  const lines = String(req.body?.volunteers || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return back("Please enter at least one volunteer.");
  if (lines.length > MAX_VOLUNTEERS_PER_REQUEST) return back(`Please add at most ${MAX_VOLUNTEERS_PER_REQUEST} volunteers at a time.`);
  const names = [];
  const emails = [];
  for (const line of lines) {
    const match = line.match(/^(.{1,200}?)\s*[,\t]\s*([^\s,@]+@[^\s,@]+\.[^\s,@]+)$/);
    if (!match) return back(`No volunteers were added. Please write this line as "Name, email": ${line.slice(0, 100)}`);
    names.push(match[1].trim());
    emails.push(match[2].toLowerCase());
  }
  try {
    const added = await pool.query(
      `insert into conference_volunteers (conference_id, name, email)
       select $1, v.name, v.email from unnest($2::text[], $3::text[]) as v(name, email)
       on conflict (conference_id, lower(email)) do nothing`,
      [conferenceId, names, emails]
    );
    const repeated = lines.length - added.rowCount;
    return back(`${added.rowCount} volunteer(s) added.${repeated ? ` ${repeated} already on the list.` : ""}`);
  } catch (err) {
    console.error("Error adding volunteers:", err);
    return back("The volunteers could not be added. Please try again.");
  }
});

app.post("/chair/dashboard/volunteers/:id/:volunteerId/delete", checkChairAuth, async (req, res) => {
  const { id: conferenceId, volunteerId } = req.params;
  if (!(await chairOwnsConference(req.user.email, conferenceId))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
  }
  await pool.query("delete from conference_volunteers where conference_id = $1 and volunteer_id::text = $2", [conferenceId, volunteerId]);
  return res.redirect(certificatesPageUrl(conferenceId, "volunteer", "Volunteer removed."));
});

// Generates the certificate (Canva + Cloudinary + the author email) of one
// author when `author` (their key) is posted, otherwise of every author of
// this paper who does not have one yet - the "Generate"/"Regenerate" actions
// of a paper on the Manage Certificates page. Shares generateAndEmailAuthorCertificate
// with the bulk route above, so a regenerated certificate is held to the
// exact same reservation/idempotency guarantees.
app.post("/chair/dashboard/regenerate-certificate/:id", checkChairAuth, conferenceOperationCooldown("regenerate-certificate", 3), async (req, res) => {
  // Note: conferenceOperationCooldown keys its cooldown on req.params.id,
  // which here is the submission_id (not a conference_id) - that's fine,
  // it still rate-limits repeated regenerate clicks per chair account,
  // just scoped per-submission rather than per-conference.
  //
  // STAB-007 (SERVER_STABILITY_AUDIT_REPORT.md): the initial submission
  // lookup below used to sit outside this try block entirely - a DB error
  // there fell through to Express 5's generic error page instead of this
  // route's own friendly redirect. `submission` is declared outside the
  // try so the catch block below can redirect to the right place whether
  // the failure happened before or after it was loaded.
  let submission;
  try {
    submission = await loadCertificateSubmission(req.params.id);
    if (!submission) {
      return res.redirect("/chair/dashboard?message=" + encodeURIComponent("Submission not found."));
    }
    if (!(await chairOwnsConference(req.user.email, submission.conference_id))) {
      return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
    }
    if (!CERTIFICATE_ELIGIBLE_STATUSES.includes(submission.submission_status)) {
      return res.redirect(certificatesPageUrl(submission.conference_id, submission.template_key, "This submission is not yet eligible for a certificate."));
    }

    const templates = await loadCertificateTemplates(submission.conference_id);
    const templateId = submissionTemplateId(templates, submission);
    const authors = (await loadCertificateAuthors([submission])).get(submission.submission_id);
    const authorKey = req.body?.author;
    const chosen = authorKey ? authors.filter((a) => a.key === authorKey) : authors.filter(needsCertificate).slice(0, CERTIFICATE_BATCH_REQUEST_LIMIT);
    if (authorKey && !chosen.length) {
      return res.redirect(certificatesPageUrl(submission.conference_id, submission.template_key, "This person is not an author of the paper."));
    }
    const counts = { generated: 0, skipped: 0, failed: 0 };
    let rateLimited = false;
    for (const author of chosen) {
      if (rateLimited) break;
      const outcome = await generateAndEmailAuthorCertificate({
        conferenceId: submission.conference_id,
        conferenceTitle: submission.conference_title || "",
        submission,
        author,
        templateId,
        onError: (err) => { if (canva.isRateLimitError(err)) rateLimited = true; },
      });
      counts[outcome]++;
    }
    const done = counts.generated ? `${counts.generated} certificate(s) generated and emailed. ` : "";
    const message =
      counts.failed ? `${done}Certificate generation failed for ${counts.failed} author(s) - see the status below for details.` :
      done ? done.trim() :
      "The certificate is already generated, or another attempt is already in progress.";
    return res.redirect(certificatesPageUrl(submission.conference_id, submission.template_key, message));
  } catch (err) {
    console.error("Error regenerating certificate:", err);
    const fallback = submission?.conference_id
      ? `/chair/dashboard/manage-certificates/${submission.conference_id}`
      : "/chair/dashboard";
    return res.redirect(`${fallback}?message=` + encodeURIComponent("An unexpected error occurred: " + err.message));
  }
});

app.get("/submission/download-certificate/:id", checkAuth, async (req, res) => {
  try {
    const submissionResult = await pool.query(
      `SELECT * FROM submissions WHERE submission_id = $1 LIMIT 1;`,
      [req.params.id]
    );
    const submission = submissionResult.rows[0];
    if (!submission) {
      return res.redirect("/dashboard?message=Submission not found.");
    }
    if (submission.primary_author !== req.user.email && !(Array.isArray(submission.co_authors) && submission.co_authors.includes(req.user.email))) {
      return res.redirect("/dashboard?message=You are not authorized to download this certificate.");
    }

    // The author's own certificate; '' is the shared one issued before each
    // author got their own.
    const certificateResult = await pool.query(
      "select file_url from certificates where submission_id = $1 and status = 'GENERATED' and author_email in (lower($2), '') order by author_email desc limit 1",
      [req.params.id, req.user.email]
    );
    const fileUrl = certificateResult.rows[0]?.file_url;
    if (!fileUrl) {
      return res.redirect(`/conference/${submission.conference_id}?message=Certificate has not been generated yet.`);
    }

    // The certificate is a permanent Cloudinary file by this point (see
    // /chair/dashboard/enable-pdf-download/:id), not generated on demand -
    // just hand the browser straight to it.
    return res.redirect(fileUrl);
  } catch (err) {
    console.error("Error downloading certificate:", err);
    res.redirect("/dashboard?message=An unexpected error occurred while downloading the certificate.");
  }
});

app.get("/submission/co-author/:id", checkAuth, async (req, res) => {

    const isReviewerResult = await isReviewer(req.user.email);
    const isSessionChairResult = await isSessionChair(req.user.email, req.params.id);
    const isInviteeResult = await isInvitee(req.user.email);

    if(isInviteeResult === true || isReviewerResult===true || isSessionChairResult===true){
      return res.redirect("/dashboard?message=Please note, Reviewers / Session Chairs / Invited Speakers are not allowed to submit papers. If you think this is an error, please reach out to us at multimedia@dei.ac.in.")
    }
    
  

  try {
    // Helper function to format dates
    const formatDate = (dateString) => {
      if (!dateString) return dateString;
      const date = new Date(dateString);
      const day = String(date.getUTCDate()).padStart(2, '0');
      const month = String(date.getUTCMonth() + 1).padStart(2, '0');
      const year = date.getUTCFullYear();
      return `${day}-${month}-${year}`;
    };

    // Fetch conference
    const conferenceResult = await pool.query(
      `SELECT * FROM conferences WHERE conference_id = $1 LIMIT 1;`,
      [req.params.id]
    );

    const conferenceRaw = conferenceResult.rows[0];

    // Was previously below the deadline check, which dereferenced
    // conferenceRaw.full_paper_submission first - an exception on a
    // nonexistent conference_id, before this check ever got to run. Same
    // bug already fixed on the other two "new submission" routes.
    if (!conferenceRaw) {
      return res.redirect("/dashboard?message=" + encodeURIComponent("Conference not found."));
    }

    const currentDate = getCurrentDateIST();
      const deadline = formatDateISO(conferenceRaw.full_paper_submission);

      // Check if current date is AFTER the deadline (not on the deadline day)
      if (!deadline || currentDate > deadline) {
        return res.redirect("/dashboard?message=The full paper submission deadline has passed.");
      }

    const conference = {
      ...conferenceRaw,
      conference_start_date: formatDate(conferenceRaw.conference_start_date),
      conference_end_date: formatDate(conferenceRaw.conference_end_date),
      full_paper_submission: formatDate(conferenceRaw.full_paper_submission),
      acceptance_notification: formatDate(conferenceRaw.acceptance_notification),
      camera_ready_paper_submission: formatDate(conferenceRaw.camera_ready_paper_submission)
    };

    res.render("submission2.ejs", {
      user: req.user,
      conferences: conference,
      submission: null,
      message: req.query.message || null,
    });

  } catch (err) {
    console.error("Error fetching conference:", err);
    return res.redirect("/dashboard?message=" + encodeURIComponent("Error fetching conference."));
  }
});


// Looks up a paper by code before the actual join request, purely so the
// frontend can show the real paper title and primary author in the
// SweetAlert confirmation ("are you sure you want to join THIS specific
// submission") - a co-author typing a wrong digit shouldn't find out only
// after a request has already been sent and emailed to a stranger. Same
// auth/rate-limit as the real join, and deliberately only returns what
// the confirmation needs - the full eligibility checks (already a
// co-author, wrong status, duplicate pending request, etc.) stay exactly
// where they already are, in POST /join, as the one place that enforces
// them.
app.get("/join/lookup", checkAuth, authRateLimitMemory, async (req, res) => {
  const { paper_code, id } = req.query;
  if (!paper_code || !id) {
    return res.status(400).json({ ok: false, message: "Missing paper code." });
  }

  const submissionResult = await pool.query(
    `SELECT title, primary_author FROM submissions
     WHERE paper_code = $1 AND conference_id = $2
     LIMIT 1;`,
    [paper_code, id]
  );
  const submission = submissionResult.rows[0];
  if (!submission) {
    return res.status(404).json({ ok: false, message: "Invalid Paper Code. Please try again." });
  }

  const primaryAuthorName = await getUserDisplayName(submission.primary_author);
  return res.json({
    ok: true,
    title: submission.title,
    primaryAuthorName: primaryAuthorName || submission.primary_author,
    primaryAuthorEmail: submission.primary_author,
  });
});

app.post("/join", checkAuth, authRateLimitMemory, async (req, res) => {
 

  const { paper_code, id } = req.body;

  try {
    // 1. Get submission by paper_code + conference_id
    const submissionResult = await pool.query(
      `SELECT * FROM submissions 
       WHERE paper_code = $1 AND conference_id = $2 
       LIMIT 1;`,
      [paper_code, id]
    );

    const submission = submissionResult.rows[0];

    if (!submission) {
      return res.redirect(`${postActionRedirect(id)}?message=Invalid Paper Code. Please try again.`);
    }

    // 2. Check status requirement for joining
    if (submission.submission_status !== "Submitted for Review") {
      return res.redirect(
        `${postActionRedirect(id)}?message=Cannot join this paper as co-author. Current status: ${submission.submission_status}. Co-authors can only join papers with 'Submitted for Review' status.`
      );
    }

    // 3. Prevent primary author from joining as co-author
    if (submission.primary_author === req.user.email) {
      return res.redirect(`${postActionRedirect(id)}?message=You are the primary author of this paper. You cannot join as a co-author.`);
    }

    const coAuthors = submission.co_authors || [];

    // 4. Prevent duplicate co-author entries
    if (coAuthors.includes(req.user.email)) {
      return res.redirect(`${postActionRedirect(id)}?message=You are already a co-author of this paper.`);
    }

    // 5. Check if join request already exists
    const existingReqResult = await pool.query(
      `SELECT * FROM co_author_requests
       WHERE submission_id = $1 AND co_author = $2 AND status!=$3
       LIMIT 1;`,
      [submission.submission_id, req.user.email,"Rejected"]
    );

    if (existingReqResult.rows.length > 0) {
      return res.redirect(`${postActionRedirect(id)}?message=You have already sent a request to join this paper.`);
    }

    // 6. Insert new co-author request (track primary author and set clear pending status)
    // DB-05 (security-audit/COMPLETE_FINDINGS_REGISTER.md): the existence
    // check above is a check-then-act race - two near-simultaneous requests
    // could both pass it and both insert a duplicate pending request.
    // uniq_co_author_requests_pending (migration 014) makes a true
    // duplicate impossible regardless of timing.
    const joinInsertResult = await pool.query(
      `INSERT INTO co_author_requests (conference_id, submission_id, primary_author, co_author, status)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (submission_id, co_author) WHERE status != 'Rejected' DO NOTHING;`,
      [id, submission.submission_id, submission.primary_author, req.user.email, "Pending"]
    );
    if (joinInsertResult.rowCount === 0) {
      return res.redirect(`${postActionRedirect(id)}?message=You have already sent a request to join this paper.`);
    }

    // 7. Send notification email to primary author
    try {
      const primaryAuthorName = await getUserDisplayName(submission.primary_author);
      const requesterName = await getUserDisplayName(req.user.email);
      const conferenceTitle = (await pool.query("select title from conferences where conference_id = $1", [id])).rows[0]?.title || "the conference";
      const paperId = formatPaperId(submission.paper_number);
      await sendMail(
        submission.primary_author,
        `${requesterName} has requested to join the Paper ID - ${paperId} as Co-Author | ${conferenceTitle}`,
        null,
        `<p>${greeting(primaryAuthorName)}</p>
         <p>${escapeHtml(requesterName)}, has requested to join your paper titled &ldquo;${escapeHtml(submission.title)}&rdquo; (${paperId}) as a co-author.</p>
         <p>Please log in to the DEI CMT portal to review and approve or reject the request.</p>`
      );
    } catch (emailErr) {
      console.error("Email send error:", emailErr);
      // We intentionally do NOT stop request due to mail failure
    }

    return res.redirect("/dashboard?message=Co-author request submitted successfully.");

  } catch (err) {
    console.error("Join error:", err);
    return res.redirect(`${postActionRedirect(id)}?message=Something went wrong while submitting your request.`);
  }
});


app.post("/co-author-request/accept/:request_id", checkAuth, async (req, res) => {
 

  const requestId = req.params.request_id;

  try {
    // 1. Fetch co-author request
    const coAuthorReqResult = await pool.query(
      `SELECT * FROM co_author_requests WHERE request_id = $1 LIMIT 1;`,
      [requestId]
    );
    const coAuthorRequest = coAuthorReqResult.rows[0];

    if (!coAuthorRequest) {
      return res.redirect("/dashboard?message=Co-author request not found.");
    }

    if (coAuthorRequest.status !== "Pending") {
      return res.redirect("/dashboard?message=This co-author request is no longer pending.");
    }

    // 2. Fetch submission
    const submissionResult = await pool.query(
      `SELECT * FROM submissions WHERE submission_id = $1 LIMIT 1;`,
      [coAuthorRequest.submission_id]
    );
    const submission = submissionResult.rows[0];

    if (!submission) {
      return res.redirect("/dashboard?message=Submission not found.");
    }

    // 3. Verify current user is primary author
    if (submission.primary_author !== req.user.email) {
      return res.redirect("/dashboard?message=You are not authorized to accept this request.");
    }

    // 4-6. DB-05 (security-audit/COMPLETE_FINDINGS_REGISTER.md): this used
    // to be a read-modify-write (read co_authors, push in JS, write the
    // whole array back) - a classic lost-update race. If a primary author
    // accepted two pending requests for the same submission at nearly the
    // same time, both handlers could read the same starting array, each
    // append a different email, and whichever UPDATE committed last would
    // silently overwrite the other - one accepted co-author would vanish
    // from the paper despite their request showing "Accepted". Replaced
    // with a single atomic array_append, and the status flip is now
    // conditioned on the request still being Pending (also race-safe) and
    // wrapped in a transaction with the array update so a crash between the
    // two can't leave one written without the other.
    const acceptClient = await pool.connect();
    let coAuthors;
    try {
      await acceptClient.query("BEGIN");
      const updatedSubmission = await acceptClient.query(
        `UPDATE submissions
         SET co_authors = array_append(COALESCE(co_authors, ARRAY[]::text[]), $1)
         WHERE submission_id = $2 AND NOT ($1 = ANY(COALESCE(co_authors, ARRAY[]::text[])))
         RETURNING co_authors;`,
        [coAuthorRequest.co_author, coAuthorRequest.submission_id]
      );
      coAuthors = updatedSubmission.rows[0]?.co_authors || submission.co_authors || [];

      const statusUpdate = await acceptClient.query(
        `UPDATE co_author_requests SET status = 'Accepted' WHERE request_id = $1 AND status = 'Pending';`,
        [requestId]
      );
      if (statusUpdate.rowCount === 0) {
        await acceptClient.query("ROLLBACK");
        return res.redirect("/dashboard?message=This co-author request is no longer pending.");
      }
      await acceptClient.query("COMMIT");
    } catch (txErr) {
      await acceptClient.query("ROLLBACK");
      throw txErr;
    } finally {
      acceptClient.release();
    }

    await invalidateConferenceSubmissionCache([submission.primary_author, ...coAuthors], submission.conference_id);

    // 7. Send email to co-author
    const coAuthorName = await getUserDisplayName(coAuthorRequest.co_author);
    const acceptConferenceTitle = (await pool.query("select title from conferences where conference_id = $1", [submission.conference_id])).rows[0]?.title || "the conference";
    const acceptPaperId = formatPaperId(submission.paper_number);
    await sendMail(
      coAuthorRequest.co_author,
      `Your request to join the Paper ID - ${acceptPaperId} as Co-Author has been APPROVED | ${acceptConferenceTitle}`,
      null,
      `<p>${greeting(coAuthorName)}</p>
       <p>Your request to join the paper titled &ldquo;${escapeHtml(submission.title)}&rdquo; (${acceptPaperId}) has been approved by the Primary Author.</p>
       <p>The submission is now available on your dashboard under the My Submissions section.</p>`,
      submission.primary_author
    );

    return res.redirect("/dashboard?message=Co-author request accepted successfully.");

  } catch (err) {
    console.error("Error accepting co-author request:", err);
    return res.redirect("/dashboard?message=Something went wrong.");
  }
});
app.post("/co-author-request/reject/:request_id", checkAuth, async (req, res) => {
 

  const requestId = req.params.request_id;

  try {
    // 1. Fetch co-author request
    const coAuthorReqResult = await pool.query(
      `SELECT * FROM co_author_requests WHERE request_id = $1 LIMIT 1;`,
      [requestId]
    );
    const coAuthorRequest = coAuthorReqResult.rows[0];

    if (!coAuthorRequest) {
      return res.redirect("/dashboard?message=Co-author request not found.");
    }

    if (coAuthorRequest.status !== "Pending") {
      return res.redirect("/dashboard?message=This co-author request is no longer pending.");
    }

    // 2. Fetch submission
    const submissionResult = await pool.query(
      `SELECT * FROM submissions WHERE submission_id = $1 LIMIT 1;`,
      [coAuthorRequest.submission_id]
    );
    const submission = submissionResult.rows[0];

    if (!submission) {
      return res.redirect("/dashboard?message=Submission not found.");
    }

    // 3. Verify ownership
    if (submission.primary_author !== req.user.email) {
      return res.redirect("/dashboard?message=You are not authorized to reject this request.");
    }

    // 4. Update request status to Rejected
    await pool.query(
      `UPDATE co_author_requests SET status = 'Rejected' WHERE request_id = $1;`,
      [requestId]
    );

    // 5. Notify via email
    const rejectedCoAuthorName = await getUserDisplayName(coAuthorRequest.co_author);
    const rejectConferenceTitle = (await pool.query("select title from conferences where conference_id = $1", [submission.conference_id])).rows[0]?.title || "the conference";
    const rejectPaperId = formatPaperId(submission.paper_number);
    await sendMail(
      coAuthorRequest.co_author,
      `Your request to join the Paper ID - ${rejectPaperId} as Co-Author has been REJECTED | ${rejectConferenceTitle}`,
      null,
      `<p>${greeting(rejectedCoAuthorName)}</p>
       <p>Your request to join the paper titled &ldquo;${escapeHtml(submission.title)}&rdquo; (${rejectPaperId}) has been rejected by the Primary Author.</p>`,
      submission.primary_author
    );


    return res.redirect("/dashboard?message=Co-author request rejected successfully.");

  } catch (err) {
    console.error("Error rejecting co-author request:", err);
    return res.redirect("/dashboard?message=Something went wrong.");
  }
});

// Lets a primary author revoke a co-author who was previously accepted.
// Deletes the co_author_requests row entirely (not just a status flip) so
// uniq_co_author_requests_pending (migration 014, partial unique index on
// (submission_id, co_author) WHERE status != 'Rejected') doesn't leave a
// stale 'Accepted' row blocking that person from ever sending a new join
// request for this paper again.
app.post("/remove-co-author/:submission_id/:co_author", checkAuth, async (req, res) => {
  const { submission_id } = req.params;
  const co_author = decodeURIComponent(req.params.co_author);

  try {
    const submissionResult = await pool.query(
      `SELECT * FROM submissions WHERE submission_id = $1 LIMIT 1;`,
      [submission_id]
    );
    const submission = submissionResult.rows[0];

    if (!submission) {
      return res.redirect("/dashboard?message=Submission not found.");
    }
    if (submission.primary_author !== req.user.email) {
      return res.redirect("/dashboard?message=You are not authorized to remove co-authors from this submission.");
    }

    const removeClient = await pool.connect();
    let remainingCoAuthors;
    try {
      await removeClient.query("BEGIN");
      const updated = await removeClient.query(
        `UPDATE submissions SET co_authors = array_remove(COALESCE(co_authors, ARRAY[]::text[]), $1) WHERE submission_id = $2 RETURNING co_authors;`,
        [co_author, submission_id]
      );
      remainingCoAuthors = updated.rows[0]?.co_authors || [];
      await removeClient.query(
        `DELETE FROM co_author_requests WHERE submission_id = $1 AND lower(co_author) = lower($2);`,
        [submission_id, co_author]
      );
      await removeClient.query("COMMIT");
    } catch (txErr) {
      await removeClient.query("ROLLBACK");
      throw txErr;
    } finally {
      removeClient.release();
    }

    await invalidateConferenceSubmissionCache([submission.primary_author, co_author, ...remainingCoAuthors], submission.conference_id);

    const removedCoAuthorName = await getUserDisplayName(co_author);
    const removeConferenceTitle = (await pool.query("select title from conferences where conference_id = $1", [submission.conference_id])).rows[0]?.title || "the conference";
    const removePaperId = formatPaperId(submission.paper_number);
    await sendMail(
      co_author,
      `You have been removed as a Co-Author from Paper ID - ${removePaperId} | ${removeConferenceTitle}`,
      null,
      `<p>${greeting(removedCoAuthorName)}</p>
       <p>You have been removed as a co-author from the paper titled &ldquo;${escapeHtml(submission.title)}&rdquo; (${removePaperId}) by the Primary Author.</p>`,
      submission.primary_author
    );

    return res.redirect(`/submission/view-co-author-requests/${submission_id}?message=Co-author removed successfully.`);
  } catch (err) {
    console.error("Error removing co-author:", err);
    return res.redirect("/dashboard?message=Something went wrong.");
  }
});

// Admin equivalents of the three routes just above (accept/reject/remove),
// for the "Manage Co-Author Requests" modal on the admin dashboard's
// Manage Conferences accordion. Separate routes rather than widening the
// primary-author-only checks on the originals, so the heavily-exercised
// author-facing flow above is untouched; these three gate on requireAdmin
// instead of submission ownership, and redirect back to /admin.

app.post("/admin/co-author-requests/accept/:request_id", checkAuth, requireAdmin, async (req, res) => {
  const requestId = req.params.request_id;

  try {
    const coAuthorReqResult = await pool.query(`SELECT * FROM co_author_requests WHERE request_id = $1 LIMIT 1;`, [requestId]);
    const coAuthorRequest = coAuthorReqResult.rows[0];
    if (!coAuthorRequest) {
      return res.redirect("/admin?message=Co-author request not found.");
    }
    if (coAuthorRequest.status !== "Pending") {
      return res.redirect("/admin?message=This co-author request is no longer pending.");
    }

    const submissionResult = await pool.query(`SELECT * FROM submissions WHERE submission_id = $1 LIMIT 1;`, [coAuthorRequest.submission_id]);
    const submission = submissionResult.rows[0];
    if (!submission) {
      return res.redirect("/admin?message=Submission not found.");
    }

    const acceptClient = await pool.connect();
    let coAuthors;
    try {
      await acceptClient.query("BEGIN");
      const updatedSubmission = await acceptClient.query(
        `UPDATE submissions
         SET co_authors = array_append(COALESCE(co_authors, ARRAY[]::text[]), $1)
         WHERE submission_id = $2 AND NOT ($1 = ANY(COALESCE(co_authors, ARRAY[]::text[])))
         RETURNING co_authors;`,
        [coAuthorRequest.co_author, coAuthorRequest.submission_id]
      );
      coAuthors = updatedSubmission.rows[0]?.co_authors || submission.co_authors || [];

      const statusUpdate = await acceptClient.query(
        `UPDATE co_author_requests SET status = 'Accepted' WHERE request_id = $1 AND status = 'Pending';`,
        [requestId]
      );
      if (statusUpdate.rowCount === 0) {
        await acceptClient.query("ROLLBACK");
        return res.redirect("/admin?message=This co-author request is no longer pending.");
      }
      await acceptClient.query("COMMIT");
    } catch (txErr) {
      await acceptClient.query("ROLLBACK");
      throw txErr;
    } finally {
      acceptClient.release();
    }

    await invalidateConferenceSubmissionCache([submission.primary_author, ...coAuthors], submission.conference_id);

    const coAuthorName = await getUserDisplayName(coAuthorRequest.co_author);
    const acceptConferenceTitle = (await pool.query("select title from conferences where conference_id = $1", [submission.conference_id])).rows[0]?.title || "the conference";
    const acceptPaperId = formatPaperId(submission.paper_number);
    await sendMail(
      coAuthorRequest.co_author,
      `Your request to join the Paper ID - ${acceptPaperId} as Co-Author has been APPROVED | ${acceptConferenceTitle}`,
      null,
      `<p>${greeting(coAuthorName)}</p>
       <p>Your request to join the paper titled &ldquo;${escapeHtml(submission.title)}&rdquo; (${acceptPaperId}) has been approved.</p>
       <p>The submission is now available on your dashboard under the My Submissions section.</p>`,
      submission.primary_author
    );

    return res.redirect("/admin?message=" + encodeURIComponent("Co-author request accepted."));
  } catch (err) {
    console.error("Error accepting co-author request (admin):", err);
    return res.redirect("/admin?message=Something went wrong.");
  }
});

app.post("/admin/co-author-requests/reject/:request_id", checkAuth, requireAdmin, async (req, res) => {
  const requestId = req.params.request_id;

  try {
    const coAuthorReqResult = await pool.query(`SELECT * FROM co_author_requests WHERE request_id = $1 LIMIT 1;`, [requestId]);
    const coAuthorRequest = coAuthorReqResult.rows[0];
    if (!coAuthorRequest) {
      return res.redirect("/admin?message=Co-author request not found.");
    }
    if (coAuthorRequest.status !== "Pending") {
      return res.redirect("/admin?message=This co-author request is no longer pending.");
    }

    const submissionResult = await pool.query(`SELECT * FROM submissions WHERE submission_id = $1 LIMIT 1;`, [coAuthorRequest.submission_id]);
    const submission = submissionResult.rows[0];
    if (!submission) {
      return res.redirect("/admin?message=Submission not found.");
    }

    await pool.query(`UPDATE co_author_requests SET status = 'Rejected' WHERE request_id = $1;`, [requestId]);

    const rejectedCoAuthorName = await getUserDisplayName(coAuthorRequest.co_author);
    const rejectConferenceTitle = (await pool.query("select title from conferences where conference_id = $1", [submission.conference_id])).rows[0]?.title || "the conference";
    const rejectPaperId = formatPaperId(submission.paper_number);
    await sendMail(
      coAuthorRequest.co_author,
      `Your request to join the Paper ID - ${rejectPaperId} as Co-Author has been REJECTED | ${rejectConferenceTitle}`,
      null,
      `<p>${greeting(rejectedCoAuthorName)}</p>
       <p>Your request to join the paper titled &ldquo;${escapeHtml(submission.title)}&rdquo; (${rejectPaperId}) has been rejected.</p>`,
      submission.primary_author
    );

    return res.redirect("/admin?message=" + encodeURIComponent("Co-author request rejected."));
  } catch (err) {
    console.error("Error rejecting co-author request (admin):", err);
    return res.redirect("/admin?message=Something went wrong.");
  }
});

app.post("/admin/co-author-requests/remove/:submission_id/:co_author", checkAuth, requireAdmin, async (req, res) => {
  const { submission_id } = req.params;
  const co_author = decodeURIComponent(req.params.co_author);

  try {
    const submissionResult = await pool.query(`SELECT * FROM submissions WHERE submission_id = $1 LIMIT 1;`, [submission_id]);
    const submission = submissionResult.rows[0];
    if (!submission) {
      return res.redirect("/admin?message=Submission not found.");
    }

    const removeClient = await pool.connect();
    let remainingCoAuthors;
    try {
      await removeClient.query("BEGIN");
      const updated = await removeClient.query(
        `UPDATE submissions SET co_authors = array_remove(COALESCE(co_authors, ARRAY[]::text[]), $1) WHERE submission_id = $2 RETURNING co_authors;`,
        [co_author, submission_id]
      );
      remainingCoAuthors = updated.rows[0]?.co_authors || [];
      await removeClient.query(
        `DELETE FROM co_author_requests WHERE submission_id = $1 AND lower(co_author) = lower($2);`,
        [submission_id, co_author]
      );
      await removeClient.query("COMMIT");
    } catch (txErr) {
      await removeClient.query("ROLLBACK");
      throw txErr;
    } finally {
      removeClient.release();
    }

    await invalidateConferenceSubmissionCache([submission.primary_author, co_author, ...remainingCoAuthors], submission.conference_id);

    const removedCoAuthorName = await getUserDisplayName(co_author);
    const removeConferenceTitle = (await pool.query("select title from conferences where conference_id = $1", [submission.conference_id])).rows[0]?.title || "the conference";
    const removePaperId = formatPaperId(submission.paper_number);
    await sendMail(
      co_author,
      `You have been removed as a Co-Author from Paper ID - ${removePaperId} | ${removeConferenceTitle}`,
      null,
      `<p>${greeting(removedCoAuthorName)}</p>
       <p>You have been removed as a co-author from the paper titled &ldquo;${escapeHtml(submission.title)}&rdquo; (${removePaperId}).</p>`,
      submission.primary_author
    );

    return res.redirect("/admin?message=" + encodeURIComponent("Co-author removed successfully."));
  } catch (err) {
    console.error("Error removing co-author (admin):", err);
    return res.redirect("/admin?message=Something went wrong.");
  }
});

// Lets the admin raise a co-author request on someone's behalf by email -
// unlike /join (which requires the co-author to know the paper code), this
// is for cases where support needs to get a request on file for them (e.g.
// a paper code mistyped due to a confusable character). Everything past
// that point is identical to a normal /join request: it still lands as
// Pending and the primary author still has to approve or reject it from
// their own dashboard, same as /admin/co-author-requests/accept|reject.
app.post("/admin/submissions/:submission_id/add-co-author", checkAuth, requireAdmin, async (req, res) => {
  const { submission_id } = req.params;
  const email = (req.body.email || "").trim().toLowerCase();

  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.redirect("/admin?message=" + encodeURIComponent("Please enter a valid email address."));
  }

  try {
    const submissionResult = await pool.query(`SELECT * FROM submissions WHERE submission_id = $1 LIMIT 1;`, [submission_id]);
    const submission = submissionResult.rows[0];
    if (!submission) {
      return res.redirect("/admin?message=Submission not found.");
    }

    if (submission.primary_author.toLowerCase() === email) {
      return res.redirect("/admin?message=" + encodeURIComponent("This user is already the primary author of this paper."));
    }

    if ((submission.co_authors || []).some((e) => e.toLowerCase() === email)) {
      return res.redirect("/admin?message=" + encodeURIComponent("This user is already a co-author of this paper."));
    }

    const insertResult = await pool.query(
      `INSERT INTO co_author_requests (conference_id, submission_id, primary_author, co_author, status)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (submission_id, co_author) WHERE status != 'Rejected' DO NOTHING;`,
      [submission.conference_id, submission_id, submission.primary_author, email, "Pending"]
    );
    if (insertResult.rowCount === 0) {
      return res.redirect("/admin?message=" + encodeURIComponent("A pending or accepted request for this email already exists on this paper."));
    }

    try {
      const primaryAuthorName = await getUserDisplayName(submission.primary_author);
      const conferenceTitle = (await pool.query("select title from conferences where conference_id = $1", [submission.conference_id])).rows[0]?.title || "the conference";
      const paperId = formatPaperId(submission.paper_number);
      await sendMail(
        submission.primary_author,
        `A co-author request has been raised for your Paper ID - ${paperId} | ${conferenceTitle}`,
        null,
        `<p>${greeting(primaryAuthorName)}</p>
         <p>${escapeHtml(email)} has been added as a co-author request for your paper titled &ldquo;${escapeHtml(submission.title)}&rdquo; (${paperId}), raised by the conference admin.</p>
         <p>Please log in to the DEI CMT portal to review and approve or reject the request.</p>`
      );
    } catch (emailErr) {
      console.error("Email send error:", emailErr);
    }

    return res.redirect("/admin?message=" + encodeURIComponent("Co-author request created - awaiting the primary author's approval."));
  } catch (err) {
    console.error("Error adding co-author request (admin):", err);
    return res.redirect("/admin?message=Something went wrong.");
  }
});

// "Send Email Alert" (Manage Co-Author Requests modal, admin dashboard) -
// reminds the primary author that this submission has pending co-author
// requests awaiting their decision. Lists every currently-pending request
// for the submission (not just whichever one the admin clicked from),
// since the email itself is phrased as a general reminder, not about one
// specific request.
app.post("/admin/co-author-requests/send-reminder/:submission_id", checkAuth, requireAdmin, async (req, res) => {
  const submissionId = req.params.submission_id;

  const submissionResult = await pool.query(
    "select conference_id, primary_author, title, paper_number from submissions where submission_id = $1",
    [submissionId]
  );
  const submission = submissionResult.rows[0];
  if (!submission) {
    return res.redirect("/admin?message=Submission not found.");
  }

  const pendingResult = await pool.query(
    "select co_author from co_author_requests where submission_id = $1 and status = 'Pending'",
    [submissionId]
  );
  if (pendingResult.rows.length === 0) {
    return res.redirect("/admin?message=" + encodeURIComponent("There are no pending co-author requests for this submission."));
  }

  try {
    const conferenceResult = await pool.query("select title from conferences where conference_id = $1", [submission.conference_id]);
    const conferenceTitle = conferenceResult.rows[0]?.title || "the conference";
    const primaryAuthorName = await getUserDisplayName(submission.primary_author);
    const paperId = formatPaperId(submission.paper_number);

    const pendingList = await Promise.all(
      pendingResult.rows.map(async (r) => {
        const name = await getUserDisplayName(r.co_author);
        return name ? `${escapeHtml(name)} (${escapeHtml(r.co_author)})` : escapeHtml(r.co_author);
      })
    );

    const subject = `Action Required: Pending Co-Author Requests | Paper ID: ${paperId} | ${conferenceTitle}`;
    const body =
      `${greeting(primaryAuthorName)}<br><br>` +
      `Greetings!<br><br>` +
      `There are pending co-author requests associated with your submission on the DEI CMT portal that require your attention.<br><br>` +
      `<b>Paper ID:</b> ${escapeHtml(paperId)}<br>` +
      `<b>Paper Title:</b> ${escapeHtml(submission.title)}<br><br>` +
      `<b>Pending Co-Author Requests:</b> ${pendingList.join(", ")}<br><br>` +
      `We kindly request you to log in to the portal and review the pending requests at the earliest.<br><br>` +
      `1) Click on My Submissions<br>` +
      `2) Click on Co-Author Requests<br>` +
      `3) Approve or Reject Co-Author Requests<br><br>` +
      `Thank you for your cooperation.`;

    await sendMail(submission.primary_author, subject, null, body);
    return res.redirect("/admin?message=" + encodeURIComponent("Reminder emailed to the primary author."));
  } catch (err) {
    console.error("Error sending co-author request reminder:", err);
    return res.redirect("/admin?message=" + encodeURIComponent("An unexpected error occurred while sending the email."));
  }
});

app.post("/create-new-conference", checkChairAuth,async (req, res) => {
  const {
    title,
    description,
    conference_start_date,
    conference_end_date,
    full_paper_submission,
    acceptance_notification,
    camera_ready_paper_submission,
    deadline_peer_review,
    deadline_registration,
    cfp_link
  } = req.body;

  try {
    // 1. Insert conference and return row
    const confResult = await pool.query(
      `INSERT INTO conferences
      (title, description, conference_start_date, conference_end_date, full_paper_submission, acceptance_notification, camera_ready_paper_submission,deadline_peer_review,registration_deadline, created_by,cfp_link)
      VALUES ($1, $2, $3, $4, $5, $6, $7,$8,$9,$10,$11)
      RETURNING conference_id;`,
      [
        title,
        sanitizeDescription(description),
        conference_start_date,
        conference_end_date,
        full_paper_submission,
        acceptance_notification,
        camera_ready_paper_submission,
        deadline_peer_review,
        deadline_registration,
        req.user.email,
        cfp_link || null
      ]
    );

    const conference_id = confResult.rows[0].conference_id;

    // 2. Insert poster session placeholder row
    await pool.query(
      `INSERT INTO poster_session (conference_id, date, start_time, end_time, coodinators)
       VALUES ($1, null, null, null, ARRAY[]::text[]);`,
      [conference_id]
    );



    if (redisClient) await redisClient.del("conferences");



    res.redirect("/chair/dashboard?message=Congratulations!!! Conference Created Successfully. Now you can proceed with configuring the tracks for the conference, once this is done you will be able to schedule the oral and poster presentation sessions.");

  } catch (err) {
    console.error("Create conference error:", err);
    return res.redirect("/chair/dashboard?message=Error creating conference.");
  }
});


app.get("/chair/create-new-conference", checkChairAuth,(req, res) => {
  
  res.render("chair/create-new-conference.ejs" , {
    user: req.user,
    message: req.query.message || null,
  });
});

app.get("/submission/primary-author/:id", checkAuth, async (req, res) => {
  
  const isReviewerResult = await isReviewer(req.user.email);
    const isSessionChairResult = await isSessionChair(req.user.email, req.params.id);
    const isInviteeResult = await isInvitee(req.user.email);

    if(isInviteeResult === true || isReviewerResult===true || isSessionChairResult===true){
      return res.redirect("/dashboard?message=Please note, Reviewers / Session Chairs / Invited Speakers are not allowed to submit papers. If you think this is an error, please reach out to us at multimedia@dei.ac.in.")
    }
    
   


  try {
    // Helper function to format dates
    const formatDate = (dateString) => {
      if (!dateString) return dateString;
      const date = new Date(dateString);
      const day = String(date.getUTCDate()).padStart(2, '0');
      const month = String(date.getUTCMonth() + 1).padStart(2, '0');
      const year = date.getUTCFullYear();
      return `${day}-${month}-${year}`;
    };

    // 1. Fetch conference by conference_id
    const conferenceResult = await pool.query(
      `SELECT * FROM conferences WHERE conference_id = $1 LIMIT 1;`,
      [req.params.id]
    );



    const conferenceRaw = conferenceResult.rows[0];

    // Was previously below the deadline check, which dereferenced
    // conferenceRaw.full_paper_submission first - an exception on a
    // nonexistent conference_id, before this check ever got to run.
    if (!conferenceRaw) {
      return res.redirect("/dashboard?message=" + encodeURIComponent("Conference not found."));
    }

     const currentDate = getCurrentDateIST();
      const deadline = formatDateISO(conferenceRaw.full_paper_submission);

      // Check if current date is AFTER the deadline (not on the deadline day)
      if (!deadline || currentDate > deadline) {
        return res.redirect("/dashboard?message=The full paper submission deadline has passed.");
      }

    const conference = {
      ...conferenceRaw,
      conference_start_date: formatDate(conferenceRaw.conference_start_date),
      conference_end_date: formatDate(conferenceRaw.conference_end_date),
      full_paper_submission: formatDate(conferenceRaw.full_paper_submission),
      acceptance_notification: formatDate(conferenceRaw.acceptance_notification),
      camera_ready_paper_submission: formatDate(conferenceRaw.camera_ready_paper_submission)
    };

    // 2. Fetch tracks for this conference
    // Submission itself still stores/compares by track_id only (unique
    // regardless of which Track/group it sits under) - group_name is
    // fetched purely so the frontend can label each option
    // "Track Name: Subject Area Name" and disambiguate same-named subject
    // areas that live under different Tracks. Same join/order already
    // used by the chair's own manage-tracks/edit-sessions queries.
    const tracksResult = await pool.query(
      `SELECT t.*, g.group_name FROM conference_tracks t
       LEFT JOIN conference_groups g ON g.group_id = t.group_id
       WHERE t.conference_id = $1
       ORDER BY g.group_name NULLS LAST, t.track_name;`,
      [req.params.id]
    );

    const tracks = tracksResult.rows.map(track => ({
      ...track,
      presentation_date: formatDate(track.presentation_date)
    }));

    


    res.render("submission.ejs", {
      user: req.user,
      conferences: conference,
      tracks: tracks || [],
      message: req.query.message || null,
    });

  } catch (err) {
    console.error("Database error:", err);
    return res.redirect("/dashboard?message=" + encodeURIComponent("Error fetching data from database."));
  }
});

// DBA-002 (security-audit): removed /delete/invited-submission/:id - dead,
// unreferenced (grepped: no view/script links to it), and broken on every
// call (`const { submission_id } = req.params.id` destructures a string,
// always undefined; invited_talk_submissions has no submission_id column
// at all - its key is paper_id). It also had no ownership check, unlike
// its correct, working, already-existing replacement below
// (POST /submission/delete/invitee/:id), which scopes the delete to
// paper_id = $1 AND invitee_email = $2.

app.get("/submission/invited-talk/:id", checkAuth, async (req, res) => {


 

  try {
    const conferenceId = req.params.id;

    const data = await pool.query("select * from invitees where conference_id=$1 and email=$2",[conferenceId,req.user.email]);
    const result = data.rows[0];

    if(!result){
      return res.redirect("/dashboard?message=We could not find your Email ID in the list of Invited Speakers. If you think this is an error, please reach out to the conference chairs.")
    }


    // Helper function to format dates
    const formatDate = (dateString) => {
      if (!dateString) return dateString;
      const date = new Date(dateString);
      const day = String(date.getUTCDate()).padStart(2, '0');
      const month = String(date.getUTCMonth() + 1).padStart(2, '0');
      const year = date.getUTCFullYear();
      return `${day}-${month}-${year}`;
    };

    //
    // Fetch conference
    //
    const conferenceResult = await pool.query(
      `SELECT * FROM conferences WHERE conference_id = $1 LIMIT 1`,
      [conferenceId]
    );
    const conferenceRaw = conferenceResult.rows[0];

    // Was previously below the deadline check, which dereferenced
    // conferenceRaw.full_paper_submission first - an exception on a
    // nonexistent conference_id, before this check ever got to run.
    if (!conferenceRaw) {
      return res.redirect("/dashboard?message=" + encodeURIComponent("Conference not found."));
    }

     const currentDate = getCurrentDateIST();
      const deadline = formatDateISO(conferenceRaw.full_paper_submission);

      // Check if current date is AFTER the deadline (not on the deadline day)
      if (!deadline || currentDate > deadline) {
        return res.redirect("/dashboard?message=The full paper submission deadline has passed.");
      }

    const conference = {
      ...conferenceRaw,
      conference_start_date: formatDate(conferenceRaw.conference_start_date),
      conference_end_date: formatDate(conferenceRaw.conference_end_date),
      full_paper_submission: formatDate(conferenceRaw.full_paper_submission),
      acceptance_notification: formatDate(conferenceRaw.acceptance_notification),
      camera_ready_paper_submission: formatDate(conferenceRaw.camera_ready_paper_submission)
    };

    //
    // Fetch tracks for this conference
    //
    // Submission itself still stores/compares by track_id only (unique
    // regardless of which Track/group it sits under) - group_name is
    // fetched purely so the frontend can label each option
    // "Track Name: Subject Area Name" and disambiguate same-named subject
    // areas that live under different Tracks. Same join/order already
    // used by the chair's own manage-tracks/edit-sessions queries.
    const tracksResult = await pool.query(
      `SELECT t.*, g.group_name FROM conference_tracks t
       LEFT JOIN conference_groups g ON g.group_id = t.group_id
       WHERE t.conference_id = $1
       ORDER BY g.group_name NULLS LAST, t.track_name`,
      [conferenceId]
    );
    const tracks = tracksResult.rows.map(track => ({
      ...track,
      presentation_date: formatDate(track.presentation_date)
    }));

    //
    // Render submission form
    //
    res.render("invitee/submission.ejs", {
      user: req.user,
      conferences: conference,
      tracks: tracks || [],
      message: req.query.message || null,
    });

  } catch (err) {
    console.error("Error loading invited talk submission page:", err);
    return res.redirect("/dashboard?message=" + encodeURIComponent("Server error loading submission page."));
  }
});


app.get("/submission/edit/primary-author/:id", checkAuth, async (req, res) => {


  try {
    // 1. Fetch the submission
    const submissionResult = await pool.query(
      `SELECT * FROM submissions WHERE submission_id = $1 LIMIT 1;`,
      [req.params.id]
    );

    const submission = submissionResult.rows[0];

    if (!submission) {
      return res.redirect("/dashboard?message=Submission not found.");
    }

    // 2. Permission check - co-authors can view the submission on their
    // dashboard, but editing stays primary-author-only.
    if (submission.primary_author !== req.user.email) {
      return res.redirect("/dashboard?message=Only the primary author can edit this submission.");
    }

    // 3. Allow edit only if status is Submitted for Review
    if (submission.submission_status !== "Submitted for Review") {
      return res.redirect(
        `/dashboard?message=Papers can only be edited when status is Submitted for Review. Current status: ${submission.submission_status}`
      );
    }

    // 4. Fetch tracks for the same conference
    const tracksResult = await pool.query(
      `SELECT * FROM conference_tracks 
       WHERE conference_id = $1 
       ORDER BY track_name ASC;`,
      [submission.conference_id]
    );

    const tracks = tracksResult.rows;

    // Debug Logging (safe)
    console.log("Submission data:", {
      submission_id: submission.submission_id,
      track_id: submission.track_id,
      track_id_type: typeof submission.track_id
    });

    console.log("Tracks data:", tracks.map(t => ({
      track_id: t.track_id,
      track_name: t.track_name,
      track_id_type: typeof t.track_id
    })));

    // 5. Render page
    res.render("submission3.ejs", {
      user: req.user,
      submission: withSignedPaperUrl(submission),
      tracks,
      message: req.query.message || null,
    });

  } catch (error) {
    console.error("Error in edit submission route:", error);
    return res.redirect("/dashboard?message=An unexpected error occurred.");
  }
});


app.get("/submission/revised/primary-author/:id", checkAuth, async (req, res) => {
 

  try {
    const submissionId = req.params.id;

    //
    // 1. Fetch submission
    //
    const submissionResult = await pool.query(
      `SELECT * FROM submissions WHERE submission_id = $1 LIMIT 1`,
      [submissionId]
    );

    const submission = submissionResult.rows[0];

    if (!submission) {
      return res.redirect("/dashboard?message=Submission not found.");
    }

    //
    // 2. Security check
    //
    if (submission.primary_author !== req.user.email) {
      return res.redirect("/dashboard?message=Only the primary author can submit revised papers.");
    }

    //
    // 3. Ensure status is correct
    //
    if (submission.submission_status !== "Revision Required") {
      return res.redirect(
        `/dashboard?message=Revised papers can only be submitted for papers with 'Revision Required' status. Current status: ${submission.submission_status}`
      );
    }

    //
    // 4. Fetch tracks for this conference
    //
    const tracksResult = await pool.query(
      `SELECT * FROM conference_tracks WHERE conference_id = $1 ORDER BY track_name`,
      [submission.conference_id]
    );
    const tracks = tracksResult.rows;

    //
    // 5. Fetch reviewer remarks and scores
    //
    const reviewerResult = await pool.query(
      `SELECT * FROM peer_review WHERE submission_id = $1`,
      [submissionId]
    );
    const reviewerData = reviewerResult.rows;

    //
    // 6. Render page
    //
    res.render("submission5.ejs", {
      user: req.user,
      submission,
      tracks,
      reviewerData,
      message: req.query.message || null,
    });

  } catch (error) {
    console.error("Error in revised submission route:", error);
    res.redirect("/dashboard?message=An unexpected error occurred.");
  }
});


app.get("/submission/final-camera-ready/primary-author/:id", checkAuth, async (req, res) => {

    const isReviewerResult = await isReviewer(req.user.email);
    const isSessionChairResult = await isSessionChair(req.user.email, (await pool.query("select conference_id from submissions where submission_id = $1", [req.params.id])).rows[0]?.conference_id);
    const isInviteeResult = await isInvitee(req.user.email);

    if(isInviteeResult === true || isReviewerResult===true || isSessionChairResult===true){
      return res.redirect("/dashboard?message=Please note, Reviewers / Session Chairs / Invited Speakers are not allowed to submit papers. If you think this is an error, please reach out to us at multimedia@dei.ac.in.")
    }



  try {
    // 1. Fetch submission
    const submissionResult = await pool.query(
      `SELECT * FROM submissions WHERE submission_id = $1 LIMIT 1;`,
      [req.params.id]
    );
    const submission = submissionResult.rows[0];

    if (!submission) {
      return res.redirect("/dashboard?message=Submission not found.");
    }
    // Co-authors can view the submission on their dashboard, but submitting
    // the camera-ready paper stays primary-author-only (matches the POST
    // /final-camera-ready-submission route's own check).
    if (submission.primary_author !== req.user.email) {
      return res.redirect("/dashboard?message=Only the primary author can submit the camera-ready paper.");
    }

    // 2. Get track name (optional)
    let trackName = "Unknown Track";

    if (submission.track_id) {
      const trackResult = await pool.query(
        `SELECT track_name FROM conference_tracks WHERE track_id = $1 LIMIT 1;`,
        [submission.track_id]
      );

      if (trackResult.rows.length > 0) {
        trackName = trackResult.rows[0].track_name;
      }
    }

    // 3. Fetch reviewer remarks
    const reviewerResult = await pool.query(
      `SELECT * FROM peer_review WHERE submission_id = $1;`,
      [req.params.id]
    );
    const reviewerRemarks = reviewerResult.rows;

    // 4. Fetch revised submission if exists
    let revisedSubmissionData = null;
    const revisedResult = await pool.query(
      `SELECT * FROM revised_submissions WHERE submission_id = $1;`,
      [req.params.id]
    );
    if (revisedResult.rows.length > 0) {
      revisedSubmissionData = revisedResult.rows;
      console.log("Revised submission found:", revisedSubmissionData);
    } else {
      console.log("No revised submission found for:", req.params.id);
    }

    // 5. Fetch camera-ready deadline
    const confResult = await pool.query(
      `SELECT camera_ready_paper_submission FROM conferences WHERE conference_id = $1 LIMIT 1;`,
      [submission.conference_id]
    );
    const conferenceInfo = confResult.rows[0];

    // 6. Deadline check (IST date conversion)
    if (!conferenceInfo || !conferenceInfo.camera_ready_paper_submission) {
      return res.redirect("/dashboard?message=The camera-ready deadline is not configured for this conference.");
    }
    {
      const currentDate = getCurrentDateIST();
      const deadline = formatDateISO(conferenceInfo.camera_ready_paper_submission);

      // Check if current date is AFTER the deadline (not on the deadline day)
      if (!deadline || currentDate > deadline) {
        return res.redirect("/dashboard?message=The camera-ready submission deadline has passed.");
      }
    }

  

    // 7. Status-based access restrictions
    if (submission.submission_status === "Submitted for Review") {
      return res.redirect("/dashboard?message=Your submission is under review.");
    }
    if (submission.submission_status === "Rejected") {
      return res.redirect("/dashboard?message=Your submission has been rejected.");
    }
    if (submission.submission_status === "Submitted Final Camera Ready Paper") {
      return res.redirect("/dashboard?message=You have already submitted the final camera ready paper.");
    }
    if(submission.submission_status === "Presentation Completed") {
      return res.redirect("/dashboard?message=You have already submitted your Final Camera Ready Paper and your Presentation is also over.")
    }
    if (!CAMERA_READY_ALLOWED_STATUSES.includes(submission.submission_status)) {
      return res.redirect("/dashboard?message=The camera-ready paper can only be submitted once your paper has been accepted.");
    }

    // 7b. Every published round's meta-reviewer recommendation and chair
    // decision (migration 040) - "Round 1", "Round 2", etc. below, so a
    // revised submission's pre-revision decision stays visible alongside
    // the one that actually accepted it.
    const decisionHistoryResult = await pool.query(
      `SELECT meta_reviewer_status, meta_reviewer_remarks, chair_status, chair_remarks, decided_at FROM submission_decision_history WHERE submission_id = $1 ORDER BY decided_at ASC;`,
      [req.params.id]
    );

    // 8. Render page
    res.render("submission4.ejs", {
      user: req.user,
      submission: { ...submission, track_name: trackName },
      reviewerRemarks: reviewerRemarks || [],
      revisedSubmissionData: revisedSubmissionData || null,
      decisionHistory: buildDecisionHistoryForDisplay(decisionHistoryResult.rows, submission),
      message: req.query.message || null,
    });

  } catch (err) {
    console.error("Error in final camera ready route:", err);
    return res.redirect("/dashboard?message=An unexpected error occurred.");
  }
});

// A camera-ready paper can only be submitted for an accepted paper.
const CAMERA_READY_ALLOWED_STATUSES = [
  "Accepted for Oral Presentation",
  "Accepted for Poster Presentation",
];

const REGISTRATION_STATUSES = [
  "Submitted Final Camera Ready Paper for Oral Presentation",
  "Submitted Final Camera Ready Paper for Poster Presentation",
];

const MAX_BIO_WORDS = 100;
const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
const MAX_PPT_BYTES = 25 * 1024 * 1024;
const MAX_PHOTO_BYTES = 1.5 * 1024 * 1024;

// Written to disk rather than memory: a video can be 100 MB.
const registrationUpload = multer({
  storage: multer.diskStorage({ destination: os.tmpdir() }),
  limits: { fileSize: MAX_VIDEO_BYTES, files: 60, fields: 100, fieldSize: 16 * 1024 },
});

// The primary author, then the co-authors in submission order, with their
// account names.
async function loadAuthors(submission) {
  const primary = String(submission.primary_author).trim();
  const coAuthors = [...new Set((submission.co_authors || []).map((e) => String(e).trim()).filter(Boolean))]
    .filter((e) => e.toLowerCase() !== primary.toLowerCase());
  const emails = [primary, ...coAuthors];
  const result = await pool.query("select email, name from users where lower(email) = ANY($1)", [emails.map((e) => e.toLowerCase())]);
  const names = Object.fromEntries(result.rows.map((u) => [u.email.toLowerCase(), u.name]));
  return emails.map((email, i) => ({ email, name: names[email.toLowerCase()] || "", isPrimary: i === 0 }));
}

async function fileStartsWith(filePath, bytes) {
  const handle = await fs.promises.open(filePath, "r");
  try {
    const head = Buffer.alloc(bytes.length);
    await handle.read(head, 0, bytes.length, 0);
    return head.equals(Buffer.from(bytes));
  } finally {
    await handle.close();
  }
}

// The address of the author picked as presenting author, as the submission
// lists it, or null if the choice isn't one of the paper's authors.
function presentingAuthorOf(body, authors) {
  const picked = String(body.presenting_author || "").trim().toLowerCase();
  return authors.find((a) => a.email.toLowerCase() === picked)?.email || null;
}

// Who must upload a PPT: every oral paper, and posters presented online.
function isPptRequired(submission, mode) {
  return submission.submission_status === "Submitted Final Camera Ready Paper for Oral Presentation" || mode === "Online";
}

// Returns an error message for the first invalid input, or null.
async function validateRegistration({ submission, body, files, authors }) {
  if (!["Online", "Offline"].includes(body.mode_of_presentation)) return "Please select a valid mode of presentation.";
  if (!presentingAuthorOf(body, authors)) return "Please select the presenting author.";
  const offline = String(body.attending_offline ?? "").trim();
  if (!/^\d{1,3}$/.test(offline)) return "Please enter a valid number of authors attending offline.";

  const video = files.video;
  if (!video) return "Please upload your presentation video.";
  if (path.extname(video.originalname).toLowerCase() !== ".mp4") return "The video must be an MP4 file.";

  const ppt = files.ppt;
  if (!ppt && isPptRequired(submission, body.mode_of_presentation)) {
    return "Please upload your PPT - it is mandatory for Oral Presentation and for Online Poster Presentation.";
  }
  if (ppt) {
    if (path.extname(ppt.originalname).toLowerCase() !== ".pptx" || !(await fileStartsWith(ppt.path, [0x50, 0x4b, 0x03, 0x04]))) {
      return "The presentation must be a .pptx file.";
    }
    if (ppt.size > MAX_PPT_BYTES) return "The PPT must not exceed 25 MB.";
  }

  for (let i = 0; i < authors.length; i++) {
    const who = authors[i].name || authors[i].email;
    const bio = String(body[`bio_${i}`] || "").trim();
    if (!bio) return `Please enter a short bio for ${who}.`;
    if (bio.split(/\s+/).length > MAX_BIO_WORDS) return `The bio for ${who} must not exceed ${MAX_BIO_WORDS} words.`;
    const photo = files[`photo_${i}`];
    if (!photo) return `Please upload a photograph of ${who}.`;
    if (photo.size > MAX_PHOTO_BYTES) return `The photograph of ${who} must not exceed 1.5 MB.`;
    const ext = path.extname(photo.originalname).toLowerCase();
    const isPng = ext === ".png" && (await fileStartsWith(photo.path, [0x89, 0x50, 0x4e, 0x47]));
    const isJpeg = [".jpg", ".jpeg"].includes(ext) && (await fileStartsWith(photo.path, [0xff, 0xd8, 0xff]));
    if (!isPng && !isJpeg) return `The photograph of ${who} must be a PNG, JPG or JPEG image.`;
  }
  return null;
}

// The answers already collected through the Google Form, or null. They are
// final: the form shows them locked, and they replace whatever is posted.
async function loadRegistrationPrefill(submissionId) {
  const result = await pool.query(
    "select mode_of_presentation, attending_offline from registration_prefill where submission_id = $1",
    [submissionId]
  );
  return result.rows[0] || null;
}

// Shared by both routes below: loads the submission, checks the requester
// may act on it, and checks it's actually at a registration-eligible
// status. Returns { submission } on success, or null after already sending
// a redirect response.
async function loadRegistrationEligibleSubmission(req, res) {
  const submissionResult = await pool.query(
    `SELECT * FROM submissions WHERE submission_id = $1 LIMIT 1;`,
    [req.params.id]
  );
  const submission = submissionResult.rows[0];

  if (!submission) {
    res.redirect("/dashboard?message=Submission not found.");
    return null;
  }
  // Co-authors can view the submission on their dashboard, but registration
  // stays primary-author-only.
  if (submission.primary_author !== req.user.email) {
    res.redirect(`${postActionRedirect(submission.conference_id)}?message=Only the primary author can register this submission.`);
    return null;
  }
  if (!REGISTRATION_STATUSES.includes(submission.submission_status)) {
    res.redirect(`${postActionRedirect(submission.conference_id)}?message=Registration is not open for this submission yet.`);
    return null;
  }

  // registration_deadline is optional (null for any conference where a
  // chair hasn't set one, including every conference created before this
  // column existed) - lenient on null, same reasoning as other
  // not-yet-configured schedule fields elsewhere in this app: it means
  // "no deadline configured", not "block everyone until one is set".
  const confResult = await pool.query(
    `SELECT registration_deadline FROM conferences WHERE conference_id = $1 LIMIT 1;`,
    [submission.conference_id]
  );
  const deadline = confResult.rows[0]?.registration_deadline ? formatDateISO(confResult.rows[0].registration_deadline) : null;
  if (deadline && getCurrentDateIST() > deadline) {
    res.redirect(`${postActionRedirect(submission.conference_id)}?message=The registration deadline for this conference has passed.`);
    return null;
  }

  return submission;
}

app.get("/submission/register/:id", checkAuth, async (req, res) => {
  try {
    const submission = await loadRegistrationEligibleSubmission(req, res);
    if (!submission) return;

    // Once registered, this route is done - disable it rather than letting
    // the form be filled in again.
    const existing = await pool.query("select 1 from registration where submission_id = $1", [req.params.id]);
    if (existing.rows.length > 0) {
      return res.redirect(`${postActionRedirect(submission.conference_id)}?message=This submission has already been registered.`);
    }

    const conferenceResult = await pool.query(
      "select title from conferences where conference_id = $1 limit 1",
      [submission.conference_id]
    );

    const authorEmails = [submission.primary_author, ...(submission.co_authors || [])].filter(Boolean);
    const usersResult = authorEmails.length
      ? await pool.query("select email, name from users where email = ANY($1)", [authorEmails])
      : { rows: [] };
    const nameByEmail = Object.fromEntries(usersResult.rows.map((u) => [u.email, u.name]));
    const formatAuthor = (email) => (nameByEmail[email] ? `${nameByEmail[email]} (${email})` : email);

    const prefill = await loadRegistrationPrefill(req.params.id);

    return res.render("registration.ejs", {
      user: req.user,
      submission,
      prefill,
      authors: await loadAuthors(submission),
      maxBioWords: MAX_BIO_WORDS,
      conferenceTitle: conferenceResult.rows[0]?.title || "",
      primaryAuthorFormatted: formatAuthor(submission.primary_author),
      coAuthorsFormatted: (submission.co_authors || []).map(formatAuthor).join(", ") || "None",
      message: req.query.message || null,
    });
  } catch (err) {
    console.error("Error loading registration page:", err);
    return res.redirect("/dashboard?message=An unexpected error occurred.");
  }
});

app.post("/submission/register/:id", checkAuth, async (req, res) => {
  const formUrl = `/submission/register/${req.params.id}`;
  const back = (message) => res.redirect(`${formUrl}?message=${encodeURIComponent(message)}`);
  try {
    // Checked before the upload is read, so nobody else can send large files.
    const submission = await loadRegistrationEligibleSubmission(req, res);
    if (!submission) return;
    const existing = await pool.query("select 1 from registration where submission_id = $1", [req.params.id]);
    if (existing.rows.length > 0) {
      return res.redirect(`${postActionRedirect(submission.conference_id)}?message=This submission has already been registered.`);
    }

    registrationUpload.any()(req, res, async (uploadErr) => {
      const driveIds = [];
      const photoIds = [];
      let saved = false;
      try {
        if (uploadErr) {
          return back(uploadErr.code === "LIMIT_FILE_SIZE" ? "The video must not exceed 100 MB." : "The upload could not be read. Please try again.");
        }
        if (csrfRejectUnlessSkipped(req, res, formUrl)) return;

        const files = Object.fromEntries((req.files || []).map((f) => [f.fieldname, f]));
        const authors = await loadAuthors(submission);
        req.body = { ...req.body, ...(await loadRegistrationPrefill(submission.submission_id)) };
        const problem = await validateRegistration({ submission, body: req.body, files, authors });
        if (problem) return back(problem);
        if (!isDriveConfigured()) {
          console.error("Google Drive is not configured; registration uploads are unavailable.");
          return back("File upload is temporarily unavailable. Please contact the conference team.");
        }

        const paperId = formatPaperId(submission.paper_number) || submission.submission_id;
        const video = await uploadToDrive({ filePath: files.video.path, name: `${paperId}_Video.mp4`, mimeType: "video/mp4", kind: "video" });
        driveIds.push(video.id);
        let ppt = null;
        if (files.ppt) {
          ppt = await uploadToDrive({
            filePath: files.ppt.path,
            name: `${paperId}_PPT.pptx`,
            mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            kind: "ppt",
          });
          driveIds.push(ppt.id);
        }

        const people = [];
        for (let i = 0; i < authors.length; i++) {
          const photo = await uploadBufferToCloudinary(await fs.promises.readFile(files[`photo_${i}`].path), {
            resource_type: "image",
            folder: "co-author-photos",
            public_id: `${submission.submission_id}-${i}-${Date.now()}`,
          });
          photoIds.push(photo.public_id);
          people.push({ ...authors[i],bio: String(req.body[`bio_${i}`]).trim(), photoUrl: photo.secure_url, photoId: photo.public_id });
        }

        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          await client.query(
            "insert into registration (conference_id, submission_id, mode_of_presentation, link_to_video, attending_offline, ppt_link, presenting_author) values ($1,$2,$3,$4,$5,$6,$7)",
            [submission.conference_id, submission.submission_id, req.body.mode_of_presentation, video.link, Number(req.body.attending_offline), ppt?.link || null, presentingAuthorOf(req.body, authors)]
          );
          for (const person of people) {
            await client.query(
              "insert into registration_co_authors (submission_id, email, name, bio, photo_url, photo_public_id) values ($1,$2,$3,$4,$5,$6)",
              [submission.submission_id, person.email, person.name || null, person.bio, person.photoUrl, person.photoId]
            );
          }
          await client.query("COMMIT");
          saved = true;
        } catch (txErr) {
          await client.query("ROLLBACK");
          if (txErr.code === "23505") {
            return res.redirect(`${postActionRedirect(submission.conference_id)}?message=This submission has already been registered.`);
          }
          throw txErr;
        } finally {
          client.release();
        }

        return res.redirect(`/conference/${submission.conference_id}?message=Registration submitted successfully!`);
      } catch (err) {
        console.error("Error submitting registration:", err);
        return back("An unexpected error occurred. Please try again.");
      } finally {
        // Nothing uploaded is kept unless the registration was saved.
        if (!saved) {
          await Promise.all(driveIds.map(deleteDriveFile));
          await Promise.all(photoIds.map((publicId) => deleteSupersededCloudinaryAsset({ publicId, resourceType: "image", type: "upload" })));
        }
        await Promise.all((req.files || []).map((f) => fs.promises.unlink(f.path).catch(() => {})));
      }
    });
  } catch (err) {
    console.error("Error submitting registration:", err);
    return back("An unexpected error occurred. Please try again.");
  }
});


app.get("/remarks/:id", checkAuth, async (req, res) => {

    const isReviewerResult = await isReviewer(req.user.email);
    const isSessionChairResult = await isSessionChair(req.user.email, (await pool.query("select conference_id from submissions where submission_id = $1", [req.params.id])).rows[0]?.conference_id);
    const isInviteeResult = await isInvitee(req.user.email);

    if(isInviteeResult === true || isReviewerResult===true || isSessionChairResult===true){
      return res.redirect("/dashboard?message=Please note, Reviewers / Session Chairs / Invited Speakers are not allowed to submit papers. If you think this is an error, please reach out to us at multimedia@dei.ac.in.")
    }
    
 

  try {
    // 1. Fetch submission
    const submissionResult = await pool.query(
      `SELECT * FROM submissions WHERE submission_id = $1 LIMIT 1;`,
      [req.params.id]
    );
    const submission = submissionResult.rows[0];

    if (!submission) {
      return res.redirect("/dashboard?message=Submission not found.");
    }
    if (submission.primary_author !== req.user.email && !(Array.isArray(submission.co_authors) && submission.co_authors.includes(req.user.email))) {
      return res.redirect("/dashboard?message=You are not authorized to view this submission.");
    }

    // 2. Get track name (optional)
    let trackName = "Unknown Track";

    if (submission.track_id) {
      const trackResult = await pool.query(
        `SELECT track_name FROM conference_tracks WHERE track_id = $1 LIMIT 1;`,
        [submission.track_id]
      );

      if (trackResult.rows.length > 0) {
        trackName = trackResult.rows[0].track_name;
      }
    }

    // 3. Fetch reviewer remarks
    const reviewerResult = await pool.query(
      `SELECT * FROM peer_review WHERE submission_id = $1;`,
      [req.params.id]
    );
    const reviewerRemarks = reviewerResult.rows;

    // 4. Fetch revised submission if exists
    let revisedSubmissionData = null;
    const revisedResult = await pool.query(
      `SELECT * FROM revised_submissions WHERE submission_id = $1;`,
      [req.params.id]
    );
    if (revisedResult.rows.length > 0) {
      revisedSubmissionData = revisedResult.rows;
      console.log("Revised submission found:", revisedSubmissionData);
    } else {
      console.log("No revised submission found for:", req.params.id);
    }

    // 5. Fetch camera-ready deadline
    const confResult = await pool.query(
      `SELECT camera_ready_paper_submission FROM conferences WHERE conference_id = $1 LIMIT 1;`,
      [submission.conference_id]
    );
    const conferenceInfo = confResult.rows[0];

    // 6. Deadline check (IST date conversion)
    if (!conferenceInfo || !conferenceInfo.camera_ready_paper_submission) {
      return res.redirect("/dashboard?message=The camera-ready deadline is not configured for this conference.");
    }
    {
      const currentDate = getCurrentDateIST();
      const deadline = formatDateISO(conferenceInfo.camera_ready_paper_submission);

      // Check if current date is AFTER the deadline (not on the deadline day)
      if (!deadline || currentDate > deadline) {
        return res.redirect("/dashboard?message=The camera-ready submission deadline has passed.");
      }
    }

  

    // 7. Status-based access restrictions
    if (submission.submission_status === "Submitted for Review") {
      return res.redirect("/dashboard?message=Your submission is under review.");
    }
    if (submission.submission_status === "Rejected") {
      return res.redirect("/dashboard?message=Your submission has been rejected.");
    }
    if (submission.submission_status === "Submitted Final Camera Ready Paper") {
      return res.redirect("/dashboard?message=You have already submitted the final camera ready paper.");
    }
    if(submission.submission_status === "Presentation Completed") {
      return res.redirect("/dashboard?message=You have already submitted your Final Camera Ready Paper and your Presentation is also over.")
    }

    // 8. Render page
    res.render("remarks.ejs", {
      user: req.user,
      submission: { ...submission, track_name: trackName },
      reviewerRemarks: reviewerRemarks || [],
      revisedSubmissionData: revisedSubmissionData || null,
      message: req.query.message || null,
    });

  } catch (err) {
    console.error("Error in final camera ready route:", err);
    return res.redirect("/dashboard?message=An unexpected error occurred.");
  }
});

app.post("/final-camera-ready-submission", checkAuth, (req, res) => {
  upload.single("file")(req, res, async (err) => {
    const confid = req.body?.confid;
    try {
      if (err instanceof multer.MulterError) {
        const message = err.code === "LIMIT_FILE_SIZE"
          ? "File size exceeds 4MB limit. Please upload a smaller file."
          : err.message;
        return res.redirect(`${postActionRedirect(confid)}?message=Error: ${message}`);
      }

      if (csrfRejectUnlessSkipped(req, res, postActionRedirect(confid))) return;

      if (!req.file) {
        return res.redirect(`${postActionRedirect(confid)}?message=Error: No file uploaded. File size must not exceed 4MB.`);
      }

      const { title, abstract, areas, id, co_authors } = req.body;

      // Authorization: only the primary author of this submission (in this conference) may submit its camera-ready paper
      const finalOwnerResult = await pool.query(
        `SELECT primary_author, submission_status, file_public_id, file_resource_type FROM submissions WHERE submission_id = $1 AND conference_id = $2 LIMIT 1;`,
        [id, confid]
      );
      const finalOwnerRow = finalOwnerResult.rows[0];
      if (!finalOwnerRow || finalOwnerRow.primary_author !== req.user.email) {
        return res.redirect(`${postActionRedirect(confid)}?message=You are not authorized to submit a camera-ready paper for this submission.`);
      }
      if (!CAMERA_READY_ALLOWED_STATUSES.includes(finalOwnerRow.submission_status)) {
        return res.redirect(`${postActionRedirect(confid)}?message=Camera-ready paper cannot be submitted at the current submission status.`);
      }

      // 1. Verify camera-ready deadline
      try {
        const confResult = await pool.query(
          `SELECT camera_ready_paper_submission
           FROM conferences
           WHERE conference_id = $1 LIMIT 1;`,
          [confid]
        );

        const confRow = confResult.rows[0];

        if (!confRow || !confRow.camera_ready_paper_submission) {
          return res.redirect(`${postActionRedirect(confid)}?message=The camera-ready deadline is not configured for this conference.`);
        }
        {
          const currentDate = getCurrentDateIST();
          const deadline = formatDateISO(confRow.camera_ready_paper_submission);

          // Check if current date is AFTER the deadline (not on the deadline day)
          if (!deadline || currentDate > deadline) {
            return res.redirect(`${postActionRedirect(confid)}?message=The camera-ready submission deadline has passed.`);
          }
        }
      } catch (deadlineErr) {
        console.error("Deadline check error:", deadlineErr);
        return res.redirect(`${postActionRedirect(confid)}?message=Unable to verify the camera-ready deadline. Please try again later.`);
      }

      // 2. Upload to Cloudinary
      if (!isAllowedDocument(req.file)) {
        return res.redirect(`${postActionRedirect(confid)}?message=Error: Only PDF files are allowed.`);
      }
      // FILE-04: type:"private" - this is the camera-ready paper/poster,
      // same sensitivity as the original manuscript, visible only through
      // a signed URL generated on demand (getSignedPaperUrl).
      const uploadResult = await uploadBufferToCloudinary(req.file.buffer, {
        resource_type: "auto",
        type: "private",
        folder: "submissions",
        public_id: `${sanitizeCloudinaryIdSegment(req.user.user_id)}-${Date.now()}-Final`,
      });

      // 3. Insert into final_camera_ready_submissions
      await pool.query(
        `INSERT INTO final_camera_ready_submissions
         (conference_id, submission_id, primary_author, title, abstract, track_id, co_authors, file_url, file_public_id, file_resource_type, file_format)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11);`,
        [
          confid,
          id,
          req.user.email,
          title,
          abstract,
          areas,
          co_authors,
          uploadResult.secure_url,
          uploadResult.public_id,
          uploadResult.resource_type,
          uploadResult.format
        ]
      );

      // 4. Get current submission status
      const submissionStatusResult = await pool.query(
        `SELECT submission_status FROM submissions WHERE submission_id = $1 LIMIT 1;`,
        [id]
      );
      const submissionData = submissionStatusResult.rows[0];

      let newStatus = "Submitted Final Camera Ready Paper";
      if (submissionData) {
        if (submissionData.submission_status === "Accepted for Poster Presentation") {
          newStatus = "Submitted Final Camera Ready Paper for Poster Presentation";
        } else if (submissionData.submission_status === "Accepted for Oral Presentation") {
          newStatus = "Submitted Final Camera Ready Paper for Oral Presentation";
        }
      }

      // 5. Update submission record
      await pool.query(
        `UPDATE submissions
         SET submission_status = $1, file_url = $2, file_public_id = $3, file_resource_type = $4, file_format = $5
         WHERE submission_id = $6;`,
        [newStatus, uploadResult.secure_url, uploadResult.public_id, uploadResult.resource_type, uploadResult.format, id]
      );

      // The originally-accepted manuscript is superseded by the camera-ready
      // file above (and already tracked separately in
      // final_camera_ready_submissions) - safe to delete now that the DB
      // no longer points at it.
      await deleteSupersededCloudinaryAsset({
        publicId: finalOwnerRow.file_public_id,
        resourceType: finalOwnerRow.file_resource_type,
        type: "private",
      });

      await invalidateConferenceSubmissionCache(
        [req.user.email, ...(Array.isArray(co_authors) ? co_authors : [])],
        confid
      );

      return res.redirect(postActionRedirect(confid));

    } catch (error) {
      console.error("Final camera-ready submission error:", error);
      return res.redirect(`${postActionRedirect(confid)}?message=Something went wrong while submitting the final camera-ready paper.`);
    }
  });
});


// app.get("/login" , async (req,res)=>{
//   res.render("login.ejs", {
//     message: req.query.message || null
//   });
// });

app.get("/chair/dashboard", checkChairAuth, async (req, res) => {
  

  try {
    // Helper function to format dates
    const formatDate = (dateString) => {
      if (!dateString) return dateString;
      const date = new Date(dateString);
      const day = String(date.getUTCDate()).padStart(2, '0');
      const month = String(date.getUTCMonth() + 1).padStart(2, '0');
      const year = date.getUTCFullYear();
      return `${day}-${month}-${year}`;
    };
    // NOTE: this used to cache under `${email}_initiated_conferences`, but the
    // read (`redisClient.get(...)`) was never awaited, so `data` was always a
    // pending Promise - `data.length` was always undefined and the cache
    // branch was dead code; every request silently fell through to the DB
    // query below anyway. Removed rather than "fixed into" a real cache,
    // since this list is cheap (indexed by created_by) and a real cache here
    // would need its own invalidation wired into every conference-edit route.
    const result = await pool.query("SELECT * FROM conferences where created_by = $1",[req.user.email]);
    const conferences = result.rows.map(conference => ({
      ...conference,
      conference_start_date: formatDate(conference.conference_start_date),
      conference_end_date: formatDate(conference.conference_end_date),
      full_paper_submission: formatDate(conference.full_paper_submission),
      acceptance_notification: formatDate(conference.acceptance_notification),
      camera_ready_paper_submission: formatDate(conference.camera_ready_paper_submission),
      deadline_peer_review:formatDate(conference.deadline_peer_review)
    }));

    res.render("chair/dashboard.ejs", {
      user: req.user,
      conferences,
      message: req.query.message || null,
    });
  } catch (err) {
    console.error("Database error:", err);
    return res.redirect("/?message=We are facing some issues in connecting to the database. Please try again later. Apologies for the inconvinience.");
  }
});


app.get("/chair/dashboard/edit-conference/:id", checkChairAuth,async (req, res) => {
  if (!(await chairOwnsConference(req.user.email, req.params.id))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
  }
  

  try {
    // Helper function to format dates for HTML date inputs (yyyy-mm-dd)
    const formatDateForInput = (dateString) => {
      if (!dateString) return '';
      const date = new Date(dateString);
      const year = date.getUTCFullYear();
      const month = String(date.getUTCMonth() + 1).padStart(2, '0');
      const day = String(date.getUTCDate()).padStart(2, '0');
      return `${year}-${month}-${day}`;
    };

    // Fetch conference
    const confResult = await pool.query(
      `SELECT * FROM conferences WHERE conference_id = $1 LIMIT 1;`,
      [req.params.id]
    );
    const conferenceRaw = confResult.rows[0];

    if (!conferenceRaw) return res.redirect("/chair/dashboard?message=" + encodeURIComponent("Conference not found."));

    const conference = {
      ...conferenceRaw,
      conference_start_date: formatDateForInput(conferenceRaw.conference_start_date),
      conference_end_date: formatDateForInput(conferenceRaw.conference_end_date),
      full_paper_submission: formatDateForInput(conferenceRaw.full_paper_submission),
      acceptance_notification: formatDateForInput(conferenceRaw.acceptance_notification),
      camera_ready_paper_submission: formatDateForInput(conferenceRaw.camera_ready_paper_submission)
    };

    // Fetch tracks
    const tracksResult = await pool.query(
      `SELECT * FROM conference_tracks WHERE conference_id = $1;`,
      [req.params.id]
    );
    const tracks = tracksResult.rows.map(track => ({
      ...track,
      presentation_date: formatDateForInput(track.presentation_date)
    }));

    res.render("chair/edit-conference.ejs", {
      user: req.user,
      conference,
      tracks,
      message: req.query.message || null,
    });
  } catch (err) {
    console.error("Error:", err);
    return res.redirect("/chair/dashboard?message=" + encodeURIComponent("Error fetching conference data."));
  }
});


app.post("/chair/dashboard/update-conference/:id", checkChairAuth, async (req, res) => {
  const conferenceId = req.params.id;

  if (!(await chairOwnsConference(req.user.email, conferenceId))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to modify this conference.");
  }

  const {
    title,
    description,
    conference_start_date,
    conference_end_date,
    full_paper_submission,
    acceptance_notification,
    peer_review,
    camera_ready_paper_submission,
    cfp_link,
    deadline_registration,
  } = req.body;

  try {
    //
    // 1. Update conference details
    //
    await pool.query(
      `UPDATE conferences
       SET title = $1,
           description = $2,
           conference_start_date = $3,
           conference_end_date = $4,
           full_paper_submission = $5,
           acceptance_notification = $6,
           camera_ready_paper_submission = $7,
           cfp_link = $8,
           deadline_peer_review = $9,
           registration_deadline = $10
       WHERE conference_id = $11;`,
      [
        title,
        sanitizeDescription(description),
        conference_start_date,
        conference_end_date,
        full_paper_submission,
        acceptance_notification,
        camera_ready_paper_submission,
        cfp_link || null,
        peer_review,
        deadline_registration || null,
        conferenceId
      ]
    );


    if (redisClient) await redisClient.del("conferences");
  return res.redirect("/chair/dashboard?message=Conference Updated Successfully!");

  } catch (err) {
    console.error("Update conference error:", err);
    return res.redirect("/chair/dashboard?message=" + encodeURIComponent("Error updating conference."));
  }
});

// The Chair no longer records a submission's final decision directly - both a
// first-round "DESK ACCEPT" submission (once reviewed) and a "Submitted
// Revised Paper" submission (once re-reviewed) now go to the Meta-Reviewer
// for a recommendation, applied at /publish/review-results. The routes that
// used to let a Chair read reviews directly and set the decision themselves
// (GET/POST resolve-conflicts, GET/POST resolve-re-review-conflicts) have
// been removed.

app.get("/chair/dashboard/view-submissions/:id", checkChairAuth, async (req, res) => {
  if (!(await chairOwnsConference(req.user.email, req.params.id))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
  }
  try {
    // Helper function to format dates
    const formatDate = (dateString) => {
      if (!dateString) return dateString;
      const date = new Date(dateString);
      const day = String(date.getUTCDate()).padStart(2, '0');
      const month = String(date.getUTCMonth() + 1).padStart(2, '0');
      const year = date.getUTCFullYear();
      return `${day}-${month}-${year}`;
    };


    // const revised_submissions = await pool.query("select * from revised_submissions where conference_id=$1",[req.params.id]);

    // Fetch submissions
    const submissionsResult = await pool.query(
      `SELECT * FROM submissions WHERE conference_id = $1;`,
      [req.params.id]
    );
    const submissions = submissionsResult.rows;

    // Fetch tracks (with their Track's group_name, for the "Track: Subject
    // Area" label used both in the filter dropdown and the chair's
    // "Change Track" modal below - same label format as the author-facing
    // submission form).
    const tracksResult = await pool.query(
      `SELECT t.*, g.group_name,
              coalesce(g.allow_oral_decision, true) as allow_oral_decision,
              coalesce(g.allow_poster_decision, true) as allow_poster_decision
       FROM conference_tracks t
       LEFT JOIN conference_groups g ON g.group_id = t.group_id
       WHERE t.conference_id = $1
       ORDER BY g.group_name NULLS LAST, t.track_name;`,
      [req.params.id]
    );
    const tracks = tracksResult.rows.map(track => ({
      ...track,
      presentation_date: formatDate(track.presentation_date)
    }));

    // Fetch conference data
    const confResult = await pool.query(
      `SELECT * FROM conferences WHERE conference_id = $1 LIMIT 1;`,
      [req.params.id]
    );
    const confdataRaw = confResult.rows[0];
    const confdata = {
      ...confdataRaw,
      conference_start_date: formatDate(confdataRaw.conference_start_date),
      conference_end_date: formatDate(confdataRaw.conference_end_date),
      full_paper_submission: formatDate(confdataRaw.full_paper_submission),
      acceptance_notification: formatDate(confdataRaw.acceptance_notification),
      camera_ready_paper_submission: formatDate(confdataRaw.camera_ready_paper_submission)
    };

    // Track map for lookup (both the Subject Area's own name, and the
    // Track/group it belongs to)
    const trackMap = {};
    tracks.forEach(t => (trackMap[t.track_id] = {
      track_name: t.track_name,
      group_name: t.group_name,
      allow_oral: t.allow_oral_decision,
      allow_poster: t.allow_poster_decision,
    }));

    // Build set of all author emails
    const allEmails = new Set();
    submissions.forEach(sub => {
      allEmails.add(sub.primary_author);
      if (Array.isArray(sub.co_authors)) {
        sub.co_authors.forEach(e => allEmails.add(e));
      }
    });

    let emailArray = Array.from(allEmails);
    let emailToNameMap = {};

    if (emailArray.length > 0) {
      const usersResult = await pool.query(
        `SELECT email, name FROM users WHERE email = ANY($1);`,
        [emailArray]
      );
      usersResult.rows.forEach(u => (emailToNameMap[u.email] = u.name));
    }

    const formatNameEmail = email =>
      emailToNameMap[email] ? `${emailToNameMap[email]} (${email})` : email;

    // Attach formatted fields
    const submissionsWithTracks = submissions.map(sub => ({
      ...sub,
      track_name: trackMap[sub.track_id]?.track_name || "Unknown Subject Area",
      group_name: trackMap[sub.track_id]?.group_name || "Unknown Track",
      // Which final decisions the chair's "Submit Final Decision" dropdown
      // may offer below - same per-Track setting that already gates the
      // meta-reviewer's own recommendation form (allow_oral_decision/
      // allow_poster_decision on conference_groups). Defaults to allowed
      // when the submission has no track yet, matching getAllowedDecisionsForTrack.
      allowOral: trackMap[sub.track_id]?.allow_oral !== false,
      allowPoster: trackMap[sub.track_id]?.allow_poster !== false,
      primary_author_formatted: formatNameEmail(sub.primary_author),
      co_authors_formatted: Array.isArray(sub.co_authors)
        ? sub.co_authors.map(formatNameEmail).join(", ")
        : (sub.co_authors ? formatNameEmail(sub.co_authors) : "None")
    }));

    // Fetch all review details for each submission.
    // DBA-006 (security-audit): this used to run one peer_review query PER
    // submission, then one more users query PER review row returned (an
    // N+1, really N×M) - batched here into 2 queries total for the whole
    // conference instead, the same technique already used a few lines
    // below for desk_review/revised_submissions/meta_reviewer_decision.
    const submissionIdsForReviews = submissionsWithTracks.map((s) => s.submission_id);
    let reviewsBySubmission = {};
    if (submissionIdsForReviews.length > 0) {
      const reviewRows = (await pool.query(
        `SELECT pr.submission_id, pr.reviewer, pr.mean_score, pr.remarks, u.name AS reviewer_name
         FROM peer_review pr
         LEFT JOIN users u ON u.email = pr.reviewer
         WHERE pr.submission_id = ANY($1);`,
        [submissionIdsForReviews]
      )).rows;
      reviewRows.forEach((r) => {
        if (!reviewsBySubmission[r.submission_id]) reviewsBySubmission[r.submission_id] = [];
        reviewsBySubmission[r.submission_id].push({
          email: r.reviewer,
          name: r.reviewer_name || r.reviewer,
          mean_score: r.mean_score !== null ? parseFloat(r.mean_score).toFixed(2) : null,
          remarks: r.remarks,
        });
      });
    }
    for (const s of submissionsWithTracks) {
      s.reviews = reviewsBySubmission[s.submission_id] || [];
    }

    // Desk review decision, re-review (revised_submissions), and any
    // meta-reviewer recommendation still sitting unpublished - all used to
    // build each submission's "Review Details" modal (journey timeline +
    // score/remarks tables) below. This modal is chair-only (never reached
    // by an author - see views/conference.ejs, which never queries or
    // renders peer_review/revised_submissions/meta_reviewer_decision), so
    // showing it here as soon as a reviewer/meta-reviewer saves their own
    // submission does not expose anything to the author - the author only
    // ever learns a decision once /publish/review-results runs (the email
    // it sends, and submissions.submission_status, which nothing
    // author-facing reads before that point).
    const allSubmissionIds = submissionsWithTracks.map((s) => s.submission_id);
    let deskReviewBySubmission = {};
    let revisedReviewsBySubmission = {};
    let pendingMetaBySubmission = {};
    let pendingChairBySubmission = {};
    let decisionHistoryBySubmission = {};

    if (allSubmissionIds.length > 0) {
      const [deskReviewResult, revisedReviewsResult, pendingMetaResult, pendingChairResult, decisionHistoryResult] = await Promise.all([
        pool.query(
          `SELECT paper_id AS submission_id, decision, remarks FROM desk_review WHERE paper_id = ANY($1);`,
          [allSubmissionIds]
        ),
        pool.query(
          `SELECT rs.submission_id, rs.reviewer, u.name AS reviewer_name, rs.mean_score, rs.remarks
           FROM revised_submissions rs
           LEFT JOIN users u ON u.email = rs.reviewer
           WHERE rs.submission_id = ANY($1);`,
          [allSubmissionIds]
        ),
        pool.query(
          `SELECT submission_id, status, remarks FROM meta_reviewer_decision WHERE submission_id = ANY($1);`,
          [allSubmissionIds]
        ),
        pool.query(
          `SELECT submission_id, status, remarks FROM chair_final_decision WHERE submission_id = ANY($1);`,
          [allSubmissionIds]
        ),
        // Every past published round for this submission (migration 040) -
        // ordered oldest-first so "Round 1", "Round 2", etc. below just
        // follow array order.
        pool.query(
          `SELECT submission_id, meta_reviewer_status, meta_reviewer_remarks, chair_status, chair_remarks, decided_at
           FROM submission_decision_history WHERE submission_id = ANY($1) ORDER BY decided_at ASC;`,
          [allSubmissionIds]
        ),
      ]);

      deskReviewResult.rows.forEach((d) => (deskReviewBySubmission[d.submission_id] = d));
      revisedReviewsResult.rows.forEach((r) => {
        if (!revisedReviewsBySubmission[r.submission_id]) revisedReviewsBySubmission[r.submission_id] = [];
        revisedReviewsBySubmission[r.submission_id].push({
          email: r.reviewer,
          name: r.reviewer_name || r.reviewer,
          mean_score: r.mean_score !== null ? parseFloat(r.mean_score).toFixed(2) : null,
          remarks: r.remarks,
        });
      });
      pendingMetaResult.rows.forEach((d) => (pendingMetaBySubmission[d.submission_id] = d));
      pendingChairResult.rows.forEach((d) => (pendingChairBySubmission[d.submission_id] = d));
      decisionHistoryResult.rows.forEach((h) => {
        if (!decisionHistoryBySubmission[h.submission_id]) decisionHistoryBySubmission[h.submission_id] = [];
        decisionHistoryBySubmission[h.submission_id].push(h);
      });
    }

    for (const s of submissionsWithTracks) {
      s.deskReview = deskReviewBySubmission[s.submission_id] || null;
      s.revisedReviews = revisedReviewsBySubmission[s.submission_id] || [];

      const pendingMeta = pendingMetaBySubmission[s.submission_id];
      const pendingChair = pendingChairBySubmission[s.submission_id];
      s.journey = buildSubmissionJourney(s.submission_status, !!(pendingMeta || pendingChair));

      // Every already-published round for this submission, oldest first -
      // "Round 1", "Round 2", etc. on the modal, each with its own
      // meta-reviewer recommendation AND the chair's own decision for that
      // round, exactly as they stood when that round was published (never
      // overwritten by a later round - see migration 040).
      s.decisionHistory = buildDecisionHistoryForDisplay(decisionHistoryBySubmission[s.submission_id], s);

      // The CURRENT, not-yet-published round in progress (if any) - a new
      // meta-reviewer recommendation and/or the chair's own not-yet-
      // published decision. Once published this becomes another entry in
      // decisionHistory above instead.
      s.metaDecisionLabel = pendingMeta ? decisionLabelForStatus(pendingMeta.status) : null;
      s.metaRemarks = pendingMeta ? pendingMeta.remarks : null;
      s.chairDecisionLabel = pendingChair ? decisionLabelForStatus(pendingChair.status) : null;
      s.chairRemarks = pendingChair ? pendingChair.remarks : null;

      // Drives both the "Submit Final Decision" form's prefill (the
      // chair's own previously-saved decision if there is one, else the
      // meta-reviewer's recommendation as a convenient starting point) and
      // the "Publish Results for This Submission" button, which should
      // appear whenever there's anything waiting to publish - the chair's
      // own decision, or (if the chair hasn't acted yet) the
      // meta-reviewer's recommendation alone, matching what POST
      // /chair/dashboard/publish-submission-decision/:id itself applies.
      s.hasPendingDecision = !!(pendingChair || pendingMeta);
      const prefillDecision = pendingChair || pendingMeta;
      s.pendingDecisionStatus = prefillDecision ? prefillDecision.status : null;
      s.pendingDecisionRemarks = prefillDecision ? prefillDecision.remarks : null;

      // The form stays available for a brand new submission (no round
      // published yet, so the chair may decide before the meta-reviewer
      // even has) and whenever a new round is actively in progress; once a
      // round is fully published with nothing new pending, it's hidden
      // until a new round starts (a revision cycle producing a fresh
      // meta-reviewer recommendation, or the chair choosing to re-decide).
      s.canSubmitFinalDecision = s.hasPendingDecision || s.decisionHistory.length === 0;
    }

    const uniqueStatuses = [...new Set(submissions.map(sub => sub.submission_status))];

    // if(revised_submissions.rows){

    //   res.render("chair/view-submissions.ejs", {
    //   user: req.user,
    //   submissions: submissionsWithTracks,
    //   tracks,
    //   uniqueStatuses,
    //   conferencedata: req.params.id,
    //   confdata,
    //   message: req.query.message || "There are Re-Review Conflicts that have to be resolved. Please set the 'Status' filter to 'Submitted Revised Paper' to view such submissions.",
    // })
      
    // }

    res.render("chair/view-submissions.ejs", {
      user: req.user,
      submissions: submissionsWithTracks.map((s) => ({ ...withSignedPaperUrl(s), plagiarismReportUrl: getSignedPlagiarismReportUrl(s) })),
      tracks,
      uniqueStatuses,
      conferencedata: req.params.id,
      confdata,
      message: req.query.message || null,
    });
  } catch (err) {
    console.error("Error in chair view submissions:", err);
    return res.redirect("/chair/dashboard?message=" + encodeURIComponent("Error fetching data."));
  }
});


// Every status a submission passes through from the moment it's accepted
// onward - used to count "accepted" papers even after they've since moved
// past the two "Accepted for ..." statuses (which only last until FCRP is
// submitted, at which point the status becomes one of REGISTRATION_STATUSES
// or later). Without this lineage, a submission that has already progressed
// to Poster Scored/Presentation Completed would stop counting as "accepted".
const ACCEPTED_LINEAGE_STATUSES = [
  "Accepted for Oral Presentation",
  "Accepted for Poster Presentation",
  "Submitted Final Camera Ready Paper for Oral Presentation",
  "Submitted Final Camera Ready Paper for Poster Presentation",
  "Submitted Final Camera Ready Paper",
  "Poster Scored",
  "Presentation Completed",
];

// Same idea, scoped to "has at least submitted the final camera ready
// paper" - a superset of REGISTRATION_STATUSES that also counts papers
// that have since been scored/presented.
const FCRP_LINEAGE_STATUSES = [
  "Submitted Final Camera Ready Paper for Oral Presentation",
  "Submitted Final Camera Ready Paper for Poster Presentation",
  "Submitted Final Camera Ready Paper",
  "Poster Scored",
  "Presentation Completed",
];

async function loadRegistrationsDashboardData(conferenceId) {
  const conferenceResult = await pool.query("select conference_id, title from conferences where conference_id = $1", [conferenceId]);
  const conference = conferenceResult.rows[0];
  if (!conference) return null;

  const statusCounts = await pool.query(
    `select
       count(*) filter (where submission_status = ANY($2)) as accepted_count,
       count(*) filter (where submission_status = ANY($3)) as fcrp_count,
       count(*) filter (where submission_status = ANY($4)) as fcrp_pending_count
     from submissions
     where conference_id = $1`,
    [conferenceId, ACCEPTED_LINEAGE_STATUSES, FCRP_LINEAGE_STATUSES, CAMERA_READY_ALLOWED_STATUSES]
  );

  const registrationCounts = await pool.query(
    `select
       count(*) as registered_count,
       count(*) filter (where mode_of_presentation = 'Online') as online_count,
       count(*) filter (where mode_of_presentation = 'Offline') as offline_count
     from registration
     where conference_id = $1`,
    [conferenceId]
  );

  // Scoped to the FCRP lineage (not just the two literal
  // REGISTRATION_STATUSES), same as the counters above: once a registered
  // submission is scored or marked presented its status moves on to
  // "Poster Scored"/"Presentation Completed", and it should stay on this
  // list (still registered, just further along) rather than disappear.
  const submissionsResult = await pool.query(
    `select s.submission_id, s.title, s.primary_author, s.co_authors, s.paper_number, s.submission_status,
            r.mode_of_presentation, r.link_to_video, r.attending_offline, r.ppt_link, r.presenting_author,
            g.group_id, g.group_name
     from submissions s
     left join registration r on r.submission_id = s.submission_id
     left join conference_tracks t on t.track_id = s.track_id
     left join conference_groups g on g.group_id = t.group_id
     where s.conference_id = $1 and s.submission_status = ANY($2)
     order by s.paper_number`,
    [conferenceId, FCRP_LINEAGE_STATUSES]
  );

  const authorEmails = [...new Set(
    submissionsResult.rows.flatMap((s) => [s.primary_author, ...(s.co_authors || [])]).filter(Boolean)
  )];
  const usersResult = authorEmails.length
    ? await pool.query("select email, name from users where email = ANY($1)", [authorEmails])
    : { rows: [] };
  const nameByEmail = Object.fromEntries(usersResult.rows.map((u) => [u.email, u.name]));
  const formatNameEmail = (email) => (nameByEmail[email] ? `${nameByEmail[email]} (${email})` : email);

  const detailsResult = await pool.query(
    "select c.* from registration_co_authors c join submissions s on s.submission_id = c.submission_id where c.submission_id = ANY($1) order by (lower(c.email) = lower(s.primary_author)) desc, c.email",
    [submissionsResult.rows.map((s) => s.submission_id)]
  );
  const detailsBySubmission = {};
  detailsResult.rows.forEach((d) => (detailsBySubmission[d.submission_id] ||= []).push(d));

  const rows = submissionsResult.rows.map((s) => ({
    coAuthorDetails: detailsBySubmission[s.submission_id] || [],
    submissionId: s.submission_id,
    paperId: formatPaperId(s.paper_number) || "—",
    title: s.title,
    primaryAuthor: formatNameEmail(s.primary_author),
    coAuthors: Array.isArray(s.co_authors) && s.co_authors.length ? s.co_authors.map(formatNameEmail).join(", ") : "None",
    submissionStatus: s.submission_status,
    registered: s.mode_of_presentation != null,
    // Once scored or presented, the author could not register again.
    canReset: s.mode_of_presentation != null && REGISTRATION_STATUSES.includes(s.submission_status),
    canRemind: s.mode_of_presentation == null && REGISTRATION_STATUSES.includes(s.submission_status),
    isOnlinePoster: s.mode_of_presentation === "Online" &&
      ["Submitted Final Camera Ready Paper for Poster Presentation", "Poster Scored"].includes(s.submission_status),
    trackKey: s.group_id == null ? "none" : String(s.group_id),
    trackLabel: s.group_name || "No Track",
    modeOfPresentation: s.mode_of_presentation,
    linkToVideo: s.link_to_video,
    attendingOffline: s.attending_offline,
    pptLink: s.ppt_link,
    presentingAuthor: s.presenting_author ? formatNameEmail(s.presenting_author) : null,
  }));

  // The Tracks that have online posters to download, and how many.
  const posterTracks = new Map();
  for (const { isOnlinePoster, trackKey, trackLabel } of rows) {
    if (!isOnlinePoster) continue;
    const track = posterTracks.get(trackKey) || { key: trackKey, label: trackLabel, count: 0 };
    track.count++;
    posterTracks.set(trackKey, track);
  }

  return {
    conference,
    rows,
    posterTracks: [...posterTracks.values()].sort((a, b) => a.label.localeCompare(b.label)),
    counts: {
      accepted: Number(statusCounts.rows[0].accepted_count),
      fcrpSubmitted: Number(statusCounts.rows[0].fcrp_count),
      fcrpPending: Number(statusCounts.rows[0].fcrp_pending_count),
      registered: Number(registrationCounts.rows[0].registered_count),
      online: Number(registrationCounts.rows[0].online_count),
      offline: Number(registrationCounts.rows[0].offline_count),
    },
  };
}

app.get("/chair/dashboard/registrations/:id", checkChairAuth, async (req, res) => {
  if (!(await chairOwnsConference(req.user.email, req.params.id))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
  }
  try {
    const data = await loadRegistrationsDashboardData(req.params.id);
    if (!data) {
      return res.redirect("/chair/dashboard?message=Conference not found.");
    }
    return res.render("chair/registrations.ejs", {
      conference: data.conference,
      rows: data.rows,
      posterTracks: data.posterTracks,
      counts: data.counts,
      message: req.query.message || null,
    });
  } catch (err) {
    console.error("Error loading registrations dashboard:", err);
    return res.redirect("/chair/dashboard?message=Error loading registrations.");
  }
});

// What the public online-poster page and the printed poster show. Null unless
// the paper is registered, so the titles of other papers are never exposed.
// Email addresses are left out on purpose: the page is open to anyone.
async function loadOnlinePoster(submissionId) {
  const result = await pool.query(
    `select s.submission_id, s.conference_id, s.title, s.paper_number, s.primary_author, s.co_authors,
            c.title as conference_title, t.track_name, g.group_name, r.link_to_video, r.presenting_author
     from submissions s
     join registration r on r.submission_id = s.submission_id
     join conferences c on c.conference_id = s.conference_id
     left join conference_tracks t on t.track_id = s.track_id
     left join conference_groups g on g.group_id = t.group_id
     where s.submission_id::text = $1`,
    [String(submissionId).toLowerCase()]
  );
  const paper = result.rows[0];
  if (!paper) return null;

  const emails = [paper.primary_author, ...(paper.co_authors || [])].filter(Boolean);
  const lowered = emails.map((e) => e.toLowerCase());
  const details = await pool.query("select lower(email) as email, name, bio, photo_url from registration_co_authors where submission_id = $1", [paper.submission_id]);
  const users = await pool.query("select lower(email) as email, name from users where lower(email) = ANY($1)", [lowered]);
  const detailByEmail = Object.fromEntries(details.rows.map((d) => [d.email, d]));
  const nameByEmail = Object.fromEntries(users.rows.map((u) => [u.email, u.name]));

  return {
    submissionId: paper.submission_id,
    conferenceId: paper.conference_id,
    conferenceTitle: paper.conference_title || "",
    paperId: formatPaperId(paper.paper_number) || "—",
    title: paper.title,
    track: paper.group_name ? `${paper.group_name}: ${paper.track_name}` : paper.track_name,
    trackOnly: paper.group_name,
    videoLink: /^https?:\/\//i.test(paper.link_to_video || "") ? paper.link_to_video : null,
    driveVideoId: driveFileIdFromLink(paper.link_to_video),
    authors: lowered.map((email, i) => ({
      name: detailByEmail[email]?.name || nameByEmail[email] || (i === 0 ? "Primary Author" : "Co-Author"),
      role: i === 0 ? "Primary Author" : "Co-Author",
      presenting: paper.presenting_author?.toLowerCase() === email,
      bio: detailByEmail[email]?.bio || null,
      photoUrl: detailByEmail[email]?.photo_url || null,
    })),
  };
}

// Public: the QR code on the printed poster opens this page.
app.get("/online-poster/:id", async (req, res) => {
  const poster = await loadOnlinePoster(req.params.id);
  if (!poster) return res.status(404).render("error.ejs");
  return res.render("online-poster.ejs", { poster });
});

// Plays the registration video through this server: a Drive link is a web
// page, not a video file, so a player cannot open it directly. Only the
// video registered for this paper can be requested.
app.get("/online-poster/:id/video", async (req, res) => {
  const poster = await loadOnlinePoster(req.params.id);
  if (!poster?.driveVideoId) return res.status(404).end();
  const range = /^bytes=\d*-\d*$/.test(req.headers.range || "") ? req.headers.range : undefined;
  const controller = new AbortController();
  res.on("close", () => controller.abort());
  try {
    const upstream = await openDriveFile(poster.driveVideoId, { range, signal: controller.signal });
    if (![200, 206, 416].includes(upstream.status)) {
      await upstream.body?.cancel();
      console.error(`Drive returned HTTP ${upstream.status} for the video of submission ${poster.submissionId}`);
      return res.status(502).end();
    }
    res.status(upstream.status);
    for (const header of ["content-length", "content-range"]) {
      if (upstream.headers.get(header)) res.setHeader(header, upstream.headers.get(header));
    }
    res.setHeader("Accept-Ranges", "bytes");
    const type = upstream.headers.get("content-type") || "";
    res.setHeader("Content-Type", type.startsWith("video/") ? type : "video/mp4");
    res.setHeader("Cache-Control", "private, max-age=3600");
    return await pipeline(Readable.fromWeb(upstream.body), res);
  } catch (err) {
    // The viewer closing the page or seeking ends the request early.
    if (controller.signal.aborted || err.code === "ERR_STREAM_PREMATURE_CLOSE") return;
    console.error("Error streaming the poster video:", err);
    if (!res.headersSent) return res.status(502).end();
    res.destroy();
  }
});

// What the printed QR codes open.
const onlinePosterUrl = (poster) => `${getAppUrl() || "https://cmt.dei.ac.in"}/online-poster/${poster.submissionId}`;

// The Track sheets: one PDF per chosen Track with the QR codes of all its
// online poster presentations. One Track downloads as a PDF, more as a .zip.
// ?tracks= takes the keys listed in posterTracks, once per Track.
app.get("/chair/dashboard/posters/:id/download", checkChairAuth, conferenceOperationCooldown("posters-download", 10), async (req, res) => {
  if (!(await chairOwnsConference(req.user.email, req.params.id))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
  }
  const back = (message) => res.redirect(`/chair/dashboard/registrations/${req.params.id}?message=${encodeURIComponent(message)}`);
  try {
    const chosen = new Set([req.query.tracks ?? []].flat().map(String));
    if (!chosen.size) return back("Please select at least one Track.");
    const data = await loadRegistrationsDashboardData(req.params.id);
    if (!data.posterTracks.some((track) => chosen.has(track.key))) return back("The selected Tracks have no registered online poster presentations.");

    // Every sheet is made before anything is sent, so that a failure shows
    // up as a message instead of a .zip with a sheet missing.
    const files = [];
    // The colour comes from the position among all the Tracks, so it does not
    // depend on which ones were selected.
    for (const [colorIndex, track] of data.posterTracks.entries()) {
      if (!chosen.has(track.key)) continue;
      const rows = data.rows
        .filter((row) => row.isOnlinePoster && row.trackKey === track.key)
        .sort((a, b) => String(a.paperId).localeCompare(String(b.paperId), "en", { numeric: true }));
      const papers = [];
      for (const row of rows) {
        const poster = await loadOnlinePoster(row.submissionId);
        papers.push({ paperId: poster.paperId, title: poster.title, authors: poster.authors.map((a) => a.name), url: onlinePosterUrl(poster) });
      }
      const heading = track.key === "none" ? data.conference.title : track.label;
      const content = await streamToBuffer(createTrackSheetPdf({ track: heading, papers, colorIndex }));
      const base = track.label.replace(/[^\p{L}\p{N}\p{M}()&,-]+/gu, " ").trim().slice(0, 100) || "Track";
      const name = files.some((file) => file.name === `${base}.pdf`) ? `${base} (${track.key}).pdf` : `${base}.pdf`;
      files.push({ name, content });
    }

    if (files.length === 1) return res.attachment(files[0].name).send(files[0].content);

    res.attachment("online-poster-qr.zip");
    const archive = new ZipArchive();
    archive.on("error", (err) => {
      console.error("Error building the poster QR zip:", err);
      res.destroy();
    });
    archive.pipe(res);
    for (const { name, content } of files) archive.append(content, { name });
    await archive.finalize();
  } catch (err) {
    console.error("Error creating the poster QR sheets:", err);
    if (res.headersSent) return res.destroy();
    return back("Error creating the QR sheets. Nothing was downloaded.");
  }
});

// A 2 ft x 3 ft PDF with a QR code for the paper's online-poster page.
app.get("/chair/dashboard/poster/:id", checkChairAuth, async (req, res) => {
  try {
    const poster = await loadOnlinePoster(req.params.id);
    if (!poster) return res.redirect("/chair/dashboard?message=This paper is not registered yet.");
    if (!(await chairOwnsConference(req.user.email, poster.conferenceId))) {
      return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
    }
    // The printed poster names the Track only, without the subject area.
    const pdf = createPosterPdf({ ...poster, track: poster.trackOnly, authors: poster.authors.map((a) => a.name), url: onlinePosterUrl(poster) });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="poster-${poster.paperId.replace(/\D/g, "") || "paper"}.pdf"`);
    return await pipeline(pdf, res);
  } catch (err) {
    console.error("Error creating poster:", err);
    if (res.headersSent) return res.destroy();
    return res.redirect("/chair/dashboard?message=Error creating the poster.");
  }
});

const MAX_RESET_REMARKS_LENGTH = 2000;

// "22 December 2026"
function formatLongDate(date) {
  return new Date(formatDateISO(date)).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}

// sendMail() cuts a body off at "In case of ", as an old-style sign-off; the
// non-breaking space keeps text typed by a user from triggering that.
function userText(value) {
  return escapeHtml(value).replace(/case of /gi, (m) => m.replace(" ", "&nbsp;"));
}

// Tells the authors that they have to register again, and why.
async function sendRegistrationResetEmail(submission, conference, remarks) {
  const paperId = formatPaperId(submission.paper_number) || "—";
  const deadline = conference.registration_deadline
    ? `by <b>${formatLongDate(conference.registration_deadline)}</b>`
    : "at the earliest";
  const body =
    `${greeting(await getUserDisplayName(submission.primary_author))}<br><br>` +
    `This is to inform you that the Conference Admin has reset the registration of your submission. Your earlier registration is no longer valid, and you are required to register again.<br><br>` +
    `<b>Conference:</b> ${userText(conference.title)}<br>` +
    `<b>Paper ID:</b> ${paperId}<br>` +
    `<b>Paper Title:</b> ${userText(submission.title)}<br><br>` +
    `<b>Remarks from the Conference Admin:</b><br>${userText(remarks).replace(/\r?\n/g, "<br>")}<br><br>` +
    `<b>What you need to do:</b><br>` +
    `1. Log in to the <a href="https://cmt.dei.ac.in">DEI Conference Management Toolkit</a> using the primary author's account.<br>` +
    `2. Open the conference page and click <b>Register</b> next to your submission.<br>` +
    `3. Fill in the registration form again, including the presentation video, the PPT (if applicable), and the short bio and photograph of every author.<br><br>` +
    `Please complete your registration ${deadline}. The details submitted earlier have been cleared, so all files need to be uploaded again.<br><br>` +
    `Your paper and its acceptance status are not affected by this reset.`;
  return sendMail(
    submission.primary_author,
    `URGENT: Re-Registration Required | Paper ID: ${paperId} | ${conference.title}`,
    null,
    body,
    submission.co_authors?.length ? submission.co_authors : null
  );
}

// Clears what the author submitted so they can register again, and emails
// them the chair's remarks. The paper, its status, the imported Google Form
// answers and the uploaded files are kept.
app.post("/chair/dashboard/reset-registration/:id", checkChairAuth, async (req, res) => {
  try {
    const submission = (await pool.query(
      "select conference_id, submission_status, title, primary_author, co_authors, paper_number from submissions where submission_id = $1",
      [req.params.id]
    )).rows[0];
    if (!submission) return res.redirect("/chair/dashboard?message=Submission not found.");
    if (!(await chairOwnsConference(req.user.email, submission.conference_id))) {
      return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
    }
    const back = (message) => res.redirect(`/chair/dashboard/registrations/${submission.conference_id}?message=${encodeURIComponent(message)}`);
    if (!REGISTRATION_STATUSES.includes(submission.submission_status)) {
      return back("This registration can't be reset because the paper has already been scored or presented.");
    }
    const remarks = String(req.body?.remarks || "").trim();
    if (!remarks) return back("Please enter the remarks for the author. The registration was not reset.");
    if (remarks.length > MAX_RESET_REMARKS_LENGTH) {
      return back(`The remarks must not exceed ${MAX_RESET_REMARKS_LENGTH} characters. The registration was not reset.`);
    }
    const conference = (await pool.query(
      "select title, registration_deadline from conferences where conference_id = $1",
      [submission.conference_id]
    )).rows[0];
    // The author would be told to register again but find the form closed.
    if (conference.registration_deadline && getCurrentDateIST() > formatDateISO(conference.registration_deadline)) {
      return back("The registration deadline has passed, so the author could not register again. Please extend the deadline first. The registration was not reset.");
    }
    // One statement, so both tables are cleared or neither is.
    const deleted = await pool.query(
      `with authors as (delete from registration_co_authors where submission_id = $1)
       delete from registration where submission_id = $1`,
      [req.params.id]
    );
    if (!deleted.rowCount) return back("This paper has no registration to reset.");
    try {
      await sendRegistrationResetEmail(submission, conference, remarks);
    } catch (mailErr) {
      console.error(`Error emailing the registration reset of submission ${req.params.id}:`, mailErr);
      return back("Registration reset, but the email to the author could not be sent. Please inform them yourself.");
    }
    return back("Registration reset. The author has been emailed to register again.");
  } catch (err) {
    console.error("Error resetting registration:", err);
    return res.redirect("/chair/dashboard?message=Error resetting the registration.");
  }
});

// One email per paper: to the primary author, with the co-authors on CC.
// `pending` names what is missing in the subject; `opening` and `action` are
// the HTML before and after the paper's details.
async function sendPaperReminderEmail(submission, conference, { pending, opening, action }) {
  const paperId = formatPaperId(submission.paper_number) || "—";
  const [primary, ...coAuthors] = await loadAuthors(submission);
  const body =
    `${greeting(primary.name)}<br><br>` +
    `Greetings from the ${userText(conference.title)} Organizing Committee.<br><br>` +
    `${opening}<br><br>` +
    `<b>Conference:</b> ${userText(conference.title)}<br>` +
    `<b>Paper ID:</b> ${paperId}<br>` +
    `<b>Paper Title:</b> ${userText(submission.title)}<br><br>` +
    action;
  return sendMail(
    primary.email,
    `REMINDER: ${pending} Pending | Paper ID: ${paperId} | ${conference.title}`,
    null,
    body,
    coAuthors.length ? coAuthors.map((a) => a.email) : null
  );
}

// Returns the message for the chair: how many were sent, and which failed.
async function sendPaperReminders(label, submissions, conference, content) {
  // All at once: the mailer itself limits the connections and the rate.
  const results = await Promise.allSettled(submissions.map((s) => sendPaperReminderEmail(s, conference, content)));
  const failed = [];
  results.forEach((result, i) => {
    if (result.status === "fulfilled") return;
    const paperId = formatPaperId(submissions[i].paper_number) || submissions[i].title;
    console.error(`Error sending the ${label} reminder for paper ${paperId}:`, result.reason);
    failed.push(paperId);
  });
  const sent = submissions.length - failed.length;
  return (
    `${label} reminder sent for ${sent} ${sent === 1 ? "paper" : "papers"}.` +
    (failed.length ? ` The email could not be sent for: ${failed.join(", ")}.` : "")
  );
}

function registrationReminderContent(conference) {
  const deadline = conference.registration_deadline
    ? `by <b>${formatLongDate(conference.registration_deadline)} (11:59 PM IST)</b>`
    : "at the earliest";
  return {
    pending: "Conference Registration",
    opening: `Thank you for submitting the final camera-ready paper for your submission. Our records show that the <b>conference registration for this paper has not been completed yet</b>.`,
    action:
      `Please complete your registration ${deadline}.<br><br>` +
      `<b>How to register:</b><br>` +
      `1. Log in to the DEI Conference Management Toolkit (<a href="https://cmt.dei.ac.in">https://cmt.dei.ac.in</a>) using the <b>primary author's account</b>. Only the primary author can register the paper.<br>` +
      `2. Open the conference page and click <b>Register</b> next to your submission.<br>` +
      `3. Fill in the registration form and submit it.<br><br>` +
      `Please make sure that all co-authors have been added to the paper on the portal before you register. The registration details cannot be edited after submission.<br><br>` +
      `If you have completed the registration in the meantime, please ignore this email.`,
  };
}

function cameraReadyReminderContent(conference) {
  return {
    pending: "Final Camera Ready Paper Submission",
    opening: `Congratulations once again on the acceptance of your paper. Our records show that the <b>final camera-ready paper has not been submitted yet</b>.`,
    action:
      `Please submit your final camera-ready paper by <b>${formatLongDate(conference.camera_ready_paper_submission)} (11:59 PM IST)</b>.<br><br>` +
      `<b>How to submit:</b><br>` +
      `1. Log in to the DEI Conference Management Toolkit (<a href="https://cmt.dei.ac.in">https://cmt.dei.ac.in</a>) using the <b>primary author's account</b>. Only the primary author can submit the final camera-ready paper.<br>` +
      `2. Open the conference page and click <b>Submit Final Camera Ready Paper</b> in the status column of your submission.<br>` +
      `3. Upload the final paper as a PDF (up to 4 MB) and submit it.<br><br>` +
      `Once the final camera-ready paper has been submitted, a <b>Register</b> button will appear next to your submission. Please complete the conference registration as well.<br><br>` +
      `If you have submitted the final camera-ready paper in the meantime, please ignore this email.`,
  };
}

// Emails the authors of every paper that could be registered but isn't. The
// cooldown keeps a double click from emailing everyone twice.
app.post("/chair/dashboard/registration-reminder/:id", checkChairAuth, conferenceOperationCooldown("registration-reminder", 60), async (req, res) => {
  try {
    if (!(await chairOwnsConference(req.user.email, req.params.id))) {
      return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
    }
    const back = (message) => res.redirect(`/chair/dashboard/registrations/${req.params.id}?message=${encodeURIComponent(message)}`);
    const conference = (await pool.query(
      "select title, registration_deadline from conferences where conference_id = $1",
      [req.params.id]
    )).rows[0];
    // The authors would be told to register but find the form closed.
    if (conference.registration_deadline && getCurrentDateIST() > formatDateISO(conference.registration_deadline)) {
      return back("The registration deadline has passed, so the authors could not register. Please extend the deadline first. No reminders were sent.");
    }
    const submissions = (await pool.query(
      `select s.title, s.primary_author, s.co_authors, s.paper_number
       from submissions s
       where s.conference_id = $1 and s.submission_status = ANY($2)
         and not exists (select 1 from registration r where r.submission_id = s.submission_id)
       order by s.paper_number`,
      [req.params.id, REGISTRATION_STATUSES]
    )).rows;
    if (!submissions.length) return back("Every paper with a final camera ready submission is already registered. No reminders were sent.");

    return back(await sendPaperReminders("Registration", submissions, conference, registrationReminderContent(conference)));
  } catch (err) {
    console.error("Error sending registration reminders:", err);
    return res.redirect("/chair/dashboard?message=Error sending the registration reminders.");
  }
});

// Emails the authors of every accepted paper whose final camera ready paper
// (FCRP) is still missing.
app.post("/chair/dashboard/fcrp-reminder/:id", checkChairAuth, conferenceOperationCooldown("fcrp-reminder", 60), async (req, res) => {
  try {
    if (!(await chairOwnsConference(req.user.email, req.params.id))) {
      return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
    }
    const back = (message) => res.redirect(`/chair/dashboard/registrations/${req.params.id}?message=${encodeURIComponent(message)}`);
    const conference = (await pool.query(
      "select title, camera_ready_paper_submission from conferences where conference_id = $1",
      [req.params.id]
    )).rows[0];
    // Unlike registration, the portal takes no camera ready paper without a deadline.
    if (!conference.camera_ready_paper_submission) {
      return back("The final camera ready deadline is not set, so the authors could not submit. Please set it first. No reminders were sent.");
    }
    if (getCurrentDateIST() > formatDateISO(conference.camera_ready_paper_submission)) {
      return back("The final camera ready deadline has passed, so the authors could not submit. Please extend the deadline first. No reminders were sent.");
    }
    const submissions = (await pool.query(
      `select title, primary_author, co_authors, paper_number
       from submissions
       where conference_id = $1 and submission_status = ANY($2)
       order by paper_number`,
      [req.params.id, CAMERA_READY_ALLOWED_STATUSES]
    )).rows;
    if (!submissions.length) return back("Every accepted paper already has a final camera ready submission. No reminders were sent.");

    return back(await sendPaperReminders("FCRP", submissions, conference, cameraReadyReminderContent(conference)));
  } catch (err) {
    console.error("Error sending FCRP reminders:", err);
    return res.redirect("/chair/dashboard?message=Error sending the FCRP reminders.");
  }
});

app.get("/chair/dashboard/registrations/:id/export", checkChairAuth, conferenceOperationCooldown("registrations-export", 10), async (req, res) => {
  if (!(await chairOwnsConference(req.user.email, req.params.id))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
  }
  try {
    const data = await loadRegistrationsDashboardData(req.params.id);
    if (!data) {
      return res.redirect("/chair/dashboard?message=Conference not found.");
    }

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Registrations");
    sheet.columns = [
      { header: "Paper ID", key: "paperId", width: 12 },
      { header: "Title", key: "title", width: 40 },
      { header: "Primary Author", key: "primaryAuthor", width: 30 },
      { header: "Co-Authors", key: "coAuthors", width: 40 },
      { header: "Submission Status", key: "submissionStatus", width: 30 },
      { header: "Registration Status", key: "registrationStatus", width: 20 },
      { header: "Mode of Presentation", key: "modeOfPresentation", width: 20 },
      { header: "Presenting Author", key: "presentingAuthor", width: 30 },
      { header: "Attending Offline", key: "attendingOffline", width: 16 },
      { header: "Link to Video", key: "linkToVideo", width: 40 },
      { header: "Link to PPT", key: "pptLink", width: 40 },
    ];
    sheet.getRow(1).font = { bold: true };

    for (const row of data.rows) {
      sheet.addRow({
        paperId: row.paperId,
        title: row.title,
        primaryAuthor: row.primaryAuthor,
        coAuthors: row.coAuthors,
        submissionStatus: row.submissionStatus,
        registrationStatus: row.registered ? "Registered" : "Not Registered",
        modeOfPresentation: row.modeOfPresentation || "",
        presentingAuthor: row.presentingAuthor || "",
        attendingOffline: row.attendingOffline ?? "",
        linkToVideo: row.linkToVideo || "",
        pptLink: row.pptLink || "",
      });
    }

    const coAuthorSheet = workbook.addWorksheet("Author Details");
    coAuthorSheet.columns = [
      { header: "Paper ID", key: "paperId", width: 12 },
      { header: "Title", key: "title", width: 40 },
      { header: "Author Name", key: "name", width: 28 },
      { header: "Author Email", key: "email", width: 32 },
      { header: "Short Bio", key: "bio", width: 70 },
      { header: "Photograph", key: "photo", width: 60 },
    ];
    coAuthorSheet.getRow(1).font = { bold: true };
    for (const row of data.rows) {
      for (const person of row.coAuthorDetails) {
        coAuthorSheet.addRow({
          paperId: row.paperId,
          title: row.title,
          name: person.name || "",
          email: person.email,
          bio: person.bio,
          photo: person.photo_url,
        });
      }
    }

    const fileName = `registrations-${data.conference.conference_id}.xlsx`;
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    await workbook.xlsx.write(res);
    return res.end();
  } catch (err) {
    console.error("Error exporting registrations:", err);
    return res.redirect("/chair/dashboard?message=Error exporting registrations.");
  }
});

// Read-only API for the standalone "Conference Presentation Desk" desktop
// app (a separate Electron app, not part of this web app) - it has no
// portal login of its own, so it authenticates with a single shared API
// key instead of a JWT. Compared with timingSafeEqual, same pattern as
// csrf.js's timingSafeEqualStrings. Deliberately GET-only and never writes
// to the database: it exists purely so that app isn't given direct
// Postgres credentials (which would ship inside a distributed .exe).
function presentationDeskKeyValid(req) {
  const expected = process.env.PRESENTATION_DESK_API_KEY;
  if (!expected) return false; // fail closed if the key isn't configured
  const submitted = req.get("x-api-key") || "";
  const expectedBuf = Buffer.from(expected);
  const submittedBuf = Buffer.from(submitted);
  if (expectedBuf.length !== submittedBuf.length) {
    crypto.timingSafeEqual(expectedBuf, expectedBuf); // keep timing constant either way
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, submittedBuf);
}

function requirePresentationDeskKey(req, res, next) {
  if (!presentationDeskKeyValid(req)) {
    return res.status(403).json({ error: "Invalid or missing API key." });
  }
  next();
}

// Lists conferences by title so the desk app's host console can offer a
// picker instead of requiring a pasted UUID. No other conference detail is
// exposed.
app.get("/presentation-desk/api/conferences", requirePresentationDeskKey, async (_req, res) => {
  try {
    const result = await pool.query("select conference_id, title from conferences order by title");
    return res.json({ conferences: result.rows });
  } catch (err) {
    console.error("Error listing conferences for presentation desk:", err);
    return res.status(500).json({ error: "Could not load conferences." });
  }
});

// The oral-presentation queue for one conference: only submissions that
// reached "Submitted Final Camera Ready Paper for Oral Presentation",
// registered for offline attendance, and have a ppt_link on file - the same
// three conditions that make a paper presentable in person. Returns only
// the fields the podium/host screens show; never the author's email (the
// podium screen can face the audience).
app.get("/presentation-desk/api/papers/:conferenceId", requirePresentationDeskKey, async (req, res) => {
  try {
    const conferenceResult = await pool.query(
      "select conference_id, title from conferences where conference_id = $1",
      [req.params.conferenceId]
    );
    const conference = conferenceResult.rows[0];
    if (!conference) return res.status(404).json({ error: "Conference not found." });

    const submissionsResult = await pool.query(
      `select s.submission_id, s.title, s.primary_author, s.co_authors, s.paper_number, r.ppt_link,
              t.track_name
       from submissions s
       join registration r on r.submission_id = s.submission_id
       left join conference_tracks t on t.track_id = s.track_id
       where s.conference_id = $1
         and s.submission_status = 'Submitted Final Camera Ready Paper for Oral Presentation'
         and r.mode_of_presentation = 'Offline'
         and r.ppt_link is not null and r.ppt_link <> ''
       order by s.paper_number nulls last`,
      [req.params.conferenceId]
    );

    const authorEmails = [...new Set(
      submissionsResult.rows.flatMap((s) => [s.primary_author, ...(s.co_authors || [])]).filter(Boolean)
    )];
    const usersResult = authorEmails.length
      ? await pool.query("select email, name from users where email = ANY($1)", [authorEmails])
      : { rows: [] };
    const nameByEmail = Object.fromEntries(usersResult.rows.map((u) => [u.email, u.name]));
    // Name only - unlike formatNameEmail elsewhere in this file, this never
    // includes the email address, since the podium screen can be visible
    // to the whole room.
    const displayName = (email) => nameByEmail[email] || "Unknown Author";

    const papers = submissionsResult.rows.map((s) => ({
      id: formatPaperId(s.paper_number) || s.submission_id,
      title: s.title,
      primary: displayName(s.primary_author),
      coauthors: (s.co_authors || []).map(displayName),
      session: s.track_name || "",
      pptLink: s.ppt_link,
    }));

    return res.json({ conference, papers });
  } catch (err) {
    console.error("Error loading presentation desk papers:", err);
    return res.status(500).json({ error: "Could not load papers." });
  }
});

// DB-03 (security-audit/COMPLETE_FINDINGS_REGISTER.md): shared by both
// submission-delete routes below so neither one can drift out of sync with
// the other on which child tables it cleans up. Must run inside a caller-
// owned transaction (BEGIN already issued on `client`) and does not delete
// the submission's own row - the caller does that last, after this returns,
// so it can still read submission fields (primary_author, co_authors, etc.)
// beforehand for cache invalidation without a second round-trip.
//
// role_certificates is deliberately NOT included here: its context_id is
// never a submission_id for any role (reviewer/session_chair use a
// track_id, invited_speaker uses invited_talk_submissions.paper_id, which
// is a separate table/id space from submissions.submission_id) - see
// generateAndEmailRoleCertificate's callers.
async function deleteSubmissionCascade(client, submissionId) {
  await client.query("DELETE FROM co_author_requests WHERE submission_id = $1", [submissionId]);
  await client.query("DELETE FROM revised_submissions WHERE submission_id = $1", [submissionId]);
  await client.query("DELETE FROM peer_review WHERE submission_id = $1", [submissionId]);
  await client.query("DELETE FROM final_camera_ready_submissions WHERE submission_id = $1", [submissionId]);
  await client.query("DELETE FROM registration WHERE submission_id = $1", [submissionId]);
  await client.query("DELETE FROM certificates WHERE submission_id = $1", [submissionId]);
  await client.query("DELETE FROM meta_reviewer_decision WHERE submission_id = $1", [submissionId]);
  await client.query("DELETE FROM chair_final_decision WHERE submission_id = $1", [submissionId]);
  await client.query("DELETE FROM submission_decision_history WHERE submission_id = $1", [submissionId]);
  await client.query("DELETE FROM poster_presentation_scores WHERE submission_id = $1", [submissionId]);
  await client.query("DELETE FROM desk_review WHERE paper_id = $1", [submissionId]);
  // DBA-003 (security-audit): reviewers_assigned_papers (migrations
  // 026/032, added after this helper was written) has no FK, so a deleted
  // submission's per-paper reviewer assignment row was silently left
  // behind with no error - same gap as the conference-delete route, fixed
  // there too.
  await client.query("DELETE FROM reviewers_assigned_papers WHERE submission_id = $1", [submissionId]);
}

app.post('/chair/dashboard/delete-submission/:id', checkChairAuth, async (req, res) => {
  
  const submissionId = req.params.id;
  const conferenceId = req.query.conference_id;

  console.log('Delete submission request:', { submissionId, conferenceId, query: req.query });

  if (!conferenceId) {
    console.error('Conference ID is missing');
    return res.redirect('/chair/dashboard?message=Error: Conference ID is required.');
  }


  // Note: this must use pool, not deleteClient - that client isn't connected
  // until after this check (it previously referenced deleteClient here, which
  // threw a ReferenceError on every call and crashed the route).
  const submission = await pool.query("select submission_status, conference_id, primary_author, co_authors from submissions where submission_id=$1",[submissionId]);

  if (!submission.rows[0] || !(await chairOwnsConference(req.user.email, submission.rows[0].conference_id))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to delete this submission.");
  }

  if(submission.rows[0].submission_status!='Submitted for Review'){
    return res.redirect("/chair/dashboard?message=This submission cannot be deleted at the moment. Any submission can be deleted only when the submission status is 'Submitted for Review'. Current Submission Status: "+submission.rows[0].submission_status);
  }

  const deleteClient = await pool.connect();
  try {
    await deleteClient.query("BEGIN");
    await deleteSubmissionCascade(deleteClient, submissionId);
    await deleteClient.query(
      `DELETE FROM submissions WHERE submission_id = $1;`,
      [submissionId]
    );

    await deleteClient.query("COMMIT");
    console.log('Submission deleted successfully:', submissionId);

    await invalidateConferenceSubmissionCache(
      [submission.rows[0].primary_author, ...(submission.rows[0].co_authors || [])],
      conferenceId
    );

    return res.redirect(
      `/chair/dashboard/view-submissions/${conferenceId}?message=Submission deleted successfully.`
    );

  } catch (err) {
    await deleteClient.query("ROLLBACK");
    console.error('Error deleting submission:', err);
    return res.redirect(
      `/chair/dashboard/view-submissions/${conferenceId}?message=Error deleting submission.`
    );
  } finally {
    deleteClient.release();
  }
});

// Lets a chair move a submission to a different Subject Area/Track of the
// same conference (e.g. correcting an author's mistaken selection). This
// only ever updates submissions.track_id - every reviewer/re-review/
// meta-reviewer rule elsewhere (isAuthorizedReviewerForSubmission,
// getAllowedDecisionsForTrack, allReviewersSubmitted, etc.) always looks
// up the submission's CURRENT track_id at query time rather than a
// snapshot taken at submission time, so they automatically follow the
// new Track/Subject Area without any further change here.
app.post("/chair/dashboard/change-submission-track/:id", checkChairAuth, async (req, res) => {
  const submissionId = req.params.id;
  const { track_id } = req.body;

  const submission = await pool.query(
    "select conference_id, primary_author, co_authors from submissions where submission_id = $1",
    [submissionId]
  );
  if (!submission.rows[0] || !(await chairOwnsConference(req.user.email, submission.rows[0].conference_id))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to manage this submission.");
  }
  const conferenceId = submission.rows[0].conference_id;

  const trackOwned = await pool.query(
    "select 1 from conference_tracks where track_id = $1 and conference_id = $2",
    [track_id, conferenceId]
  );
  if (!trackOwned.rows[0]) {
    return res.redirect(`/chair/dashboard/view-submissions/${conferenceId}?message=Invalid Subject Area selected.`);
  }

  await pool.query("update submissions set track_id = $1 where submission_id = $2", [track_id, submissionId]);

  await invalidateConferenceSubmissionCache(
    [submission.rows[0].primary_author, ...(submission.rows[0].co_authors || [])],
    conferenceId
  );

  return res.redirect(`/chair/dashboard/view-submissions/${conferenceId}?message=Subject Area updated successfully.`);
});

// The papers printed in the abstract book: those whose final camera ready
// paper is in, including the ones already presented or scored since.
const ABSTRACT_BOOK_STATUSES = [...REGISTRATION_STATUSES, "Presentation Completed", "Poster Scored"];

// "5–7 January 2027", "30 January – 2 February 2027", or one date.
function formatDateRange(start, end) {
  if (!start || !end || formatDateISO(start) === formatDateISO(end)) return start || end ? formatLongDate(start || end) : "";
  const [from, to] = [formatLongDate(start).split(" "), formatLongDate(end).split(" ")];
  if (from[2] !== to[2]) return `${from.join(" ")} – ${to.join(" ")}`;
  if (from[1] !== to[1]) return `${from[0]} ${from[1]} – ${to.join(" ")}`;
  return `${from[0]}–${to.join(" ")}`;
}

// The abstract book's content, plus the Paper IDs the chair should look at:
// abstracts whose capitals were rewritten, authors without a name, and photos
// that could not be fetched.
async function loadAbstractBook(conferenceId) {
  const conference = (await pool.query("select title, conference_start_date, conference_end_date from conferences where conference_id = $1", [conferenceId])).rows[0];
  const submissions = (await pool.query(
    `select s.submission_id, s.paper_number, s.title, s.abstract, s.primary_author, s.co_authors, g.group_name
     from submissions s
     left join conference_tracks t on t.track_id = s.track_id
     left join conference_groups g on g.group_id = t.group_id
     where s.conference_id = $1 and s.submission_status = ANY($2)`,
    [conferenceId, ABSTRACT_BOOK_STATUSES]
  )).rows;
  submissions.sort((a, b) =>
    (a.group_name == null) - (b.group_name == null) ||
    String(a.group_name).localeCompare(String(b.group_name), "en", { numeric: true }) ||
    (a.paper_number ?? Infinity) - (b.paper_number ?? Infinity) || 0);

  const emailsOf = (s) => [...new Set([s.primary_author, ...(s.co_authors || [])].map((e) => String(e || "").trim().toLowerCase()).filter(Boolean))];
  const users = (await pool.query("select lower(email) as email, name, affiliation from users where lower(email) = ANY($1)", [[...new Set(submissions.flatMap(emailsOf))]])).rows;
  const userByEmail = Object.fromEntries(users.map((u) => [u.email, u]));
  const details = (await pool.query("select submission_id, lower(email) as email, name, photo_url from registration_co_authors where submission_id = ANY($1)", [submissions.map((s) => s.submission_id)])).rows;
  const detailByKey = Object.fromEntries(details.map((d) => [`${d.submission_id} ${d.email}`, d]));

  const check = { casing: [], names: [], photos: [] };
  const photoJobs = [];
  const papers = submissions.map((s) => {
    const paperId = formatPaperId(s.paper_number) || "—";
    if (cleanAbstract(s.abstract).recased) check.casing.push(paperId);
    const authors = emailsOf(s).map((email) => {
      const detail = detailByKey[`${s.submission_id} ${email}`];
      const name = detail?.name?.trim() || userByEmail[email]?.name?.trim();
      if (!name) check.names.push(paperId);
      const author = { name: name || "Name not available", affiliation: userByEmail[email]?.affiliation, photo: null };
      if (detail?.photo_url) photoJobs.push({ author, paperId, url: detail.photo_url });
      return author;
    });
    return { paperId, title: s.title, track: s.group_name, abstract: s.abstract, authors };
  });

  // A few at a time, so that a big conference does not open hundreds of
  // connections at once.
  const queue = photoJobs.values();
  await Promise.all(Array.from({ length: 10 }, async () => {
    for (const { author, paperId, url } of queue) {
      author.photo = await fetchAuthorPhoto(url);
      if (!author.photo) check.photos.push(paperId);
    }
  }));
  for (const key of Object.keys(check)) check[key] = [...new Set(check[key])].sort();
  return { book: { conferenceTitle: conference.title || "", dates: formatDateRange(conference.conference_start_date, conference.conference_end_date), papers }, check };
}

const ABSTRACT_BOOK_FORMATS = {
  pdf: { create: createAbstractBookPdf, type: "application/pdf" },
  docx: { create: createAbstractBookDocx, type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" },
};

// ?format=pdf or ?format=docx
app.get("/chair/dashboard/abstract-book/:id", checkChairAuth, conferenceOperationCooldown("abstract-book", 10), async (req, res) => {
  if (!(await chairOwnsConference(req.user.email, req.params.id))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
  }
  const back = (message) => res.redirect(`/chair/dashboard/view-submissions/${req.params.id}?message=${encodeURIComponent(message)}`);
  try {
    const name = String(req.query.format);
    if (!Object.hasOwn(ABSTRACT_BOOK_FORMATS, name)) return back("Please choose Word or PDF.");
    const format = ABSTRACT_BOOK_FORMATS[name];
    const { book, check } = await loadAbstractBook(req.params.id);
    if (!book.papers.length) return back("There are no submissions with a final camera ready paper yet.");
    const file = await format.create(book);
    // Read by the page after the download. Kept short: proxies limit headers.
    const short = (ids) => (ids.length > 40 ? [...ids.slice(0, 40), `and ${ids.length - 40} more`] : ids);
    res.setHeader("X-Abstract-Book-Check", encodeURIComponent(JSON.stringify(Object.fromEntries(Object.entries(check).map(([key, ids]) => [key, short(ids)])))));
    res.attachment(`Book of Abstracts.${name}`);
    res.setHeader("Content-Type", format.type);
    return res.send(file);
  } catch (err) {
    console.error("Error creating the abstract book:", err);
    return back("Error creating the abstract book. Nothing was downloaded.");
  }
});

// Lets a chair correct a submission's title, abstract and/or paper PDF at
// any status, after the deadline too (authors can only edit their own while
// it is "Submitted for Review"). Emails the primary author, co-authors in CC,
// listing what changed; nothing is sent when nothing changed.
app.post("/chair/dashboard/update-submission/:id", checkChairAuth, (req, res) => {
  upload.single("file")(req, res, async (err) => {
    let listUrl = "/chair/dashboard";
    try {
      const submissionId = req.params.id;
      const found = await pool.query(
        `select conference_id, primary_author, co_authors, title, abstract, paper_number, paper_code,
                file_public_id, file_resource_type
           from submissions where submission_id = $1`,
        [submissionId]
      );
      const row = found.rows[0];
      if (!row || !(await chairOwnsConference(req.user.email, row.conference_id))) {
        return res.redirect("/chair/dashboard?message=You are not authorized to manage this submission.");
      }
      listUrl = `/chair/dashboard/view-submissions/${row.conference_id}`;
      const back = (message) => res.redirect(`${listUrl}?message=` + encodeURIComponent(message));

      if (err instanceof multer.MulterError) {
        return back(err.code === "LIMIT_FILE_SIZE"
          ? "Error: File size exceeds 4MB limit. Please upload a smaller file."
          : `Error: ${err.message}`);
      }
      if (csrfRejectUnlessSkipped(req, res, listUrl)) return;

      const title = String(req.body.title ?? "").trim();
      const abstract = String(req.body.abstract ?? "").trim();
      const remarks = String(req.body.remarks ?? "").trim();
      if (!title || !abstract) return back("Paper Title and Abstract are required.");
      if (remarks.length > 2000) return back("Remarks must not exceed 2000 characters.");
      if (req.file && !isAllowedDocument(req.file)) return back("Error: Only PDF files are allowed.");

      const changes = [];
      if (title !== (row.title || "").trim()) changes.push("Paper Title");
      if (abstract !== (row.abstract || "").trim()) changes.push("Abstract");
      if (req.file) changes.push("Paper File");
      if (changes.length === 0) return back("No changes were made, so no email was sent.");

      const fields = ["title = $1", "abstract = $2"];
      const values = [title, abstract];
      if (req.file) {
        if (!process.env.CLOUDINARY_CLOUD_NAME || !process.env.CLOUDINARY_API_KEY || !process.env.CLOUDINARY_API_SECRET) {
          return back("Upload service is not configured. Please contact the administrator.");
        }
        // FILE-04: type:"private" - see getSignedPaperUrl.
        const uploaded = await uploadBufferToCloudinary(req.file.buffer, {
          resource_type: "auto",
          type: "private",
          folder: "submissions",
          public_id: `${sanitizeCloudinaryIdSegment(row.primary_author)}-${Date.now()}`,
        });
        for (const [column, value] of [
          ["file_url", uploaded.secure_url],
          ["file_public_id", uploaded.public_id],
          ["file_resource_type", uploaded.resource_type],
          ["file_format", uploaded.format],
        ]) {
          values.push(value);
          fields.push(`${column} = $${values.length}`);
        }
      }
      values.push(submissionId);
      await pool.query(`update submissions set ${fields.join(", ")} where submission_id = $${values.length}`, values);

      if (req.file) {
        await deleteSupersededCloudinaryAsset({
          publicId: row.file_public_id,
          resourceType: row.file_resource_type,
          type: "private",
        });
      }

      await invalidateConferenceSubmissionCache([row.primary_author, ...(row.co_authors || [])], row.conference_id);

      let emailNote = " The authors have been informed by email.";
      try {
        const conference = await pool.query("select title from conferences where conference_id = $1", [row.conference_id]);
        await sendSubmissionLifecycleEmail(
          row.primary_author,
          "submission_updated_by_admin",
          {
            authorName: await getUserDisplayName(row.primary_author),
            conferenceName: conference.rows[0]?.title || "the conference",
            title,
            paperId: formatPaperId(row.paper_number),
            paperCode: row.paper_code,
            changes: changes.join(", "),
            remarks,
            updatedAt: getCurrentDateTimeIST(),
          },
          row.co_authors
        );
      } catch (emailErr) {
        console.error("Error emailing authors about chair submission update:", emailErr);
        emailNote = " But the email to the authors could not be sent.";
      }

      return back(`Submission updated.${emailNote}`);
    } catch (error) {
      console.error("Error updating submission (chair):", error);
      return res.redirect(`${listUrl}?message=` + encodeURIComponent("Something went wrong while updating the submission."));
    }
  });
});

// Lets a chair add a submission to the conference directly, on behalf of an
// author (e.g. a paper collected outside the portal). Same Cloudinary
// upload + paper_code/paper_number allocation as the author-facing /submit
// route above, except the primary author is whatever email the chair types
// in rather than req.user, and the confirmation email makes clear it was
// the admin who submitted it on their behalf.
app.post("/chair/dashboard/add-submission/:id", checkChairAuth, (req, res) => {
  upload.single("file")(req, res, async (err) => {
    const conferenceId = req.params.id;
    try {
      if (err instanceof multer.MulterError) {
        const message = err.code === "LIMIT_FILE_SIZE"
          ? "File size exceeds 4MB limit. Please upload a smaller file."
          : err.message;
        return res.redirect(`/chair/dashboard/view-submissions/${conferenceId}?message=Error: ${message}`);
      }

      if (csrfRejectUnlessSkipped(req, res, `/chair/dashboard/view-submissions/${conferenceId}`)) return;

      if (!(await chairOwnsConference(req.user.email, conferenceId))) {
        return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
      }

      const { title, abstract, track_id, primary_author } = req.body;
      const email = (primary_author || "").trim().toLowerCase();

      if (!title || !abstract || !track_id || !email) {
        return res.redirect(`/chair/dashboard/view-submissions/${conferenceId}?message=` + encodeURIComponent("All fields are required: Title, Abstract, Track, Primary Author Email and File."));
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.redirect(`/chair/dashboard/view-submissions/${conferenceId}?message=` + encodeURIComponent("Please enter a valid email address for the primary author."));
      }

      if (!req.file) {
        return res.redirect(`/chair/dashboard/view-submissions/${conferenceId}?message=Error: No file uploaded. File size must not exceed 4MB.`);
      }

      if (!process.env.CLOUDINARY_CLOUD_NAME || !process.env.CLOUDINARY_API_KEY || !process.env.CLOUDINARY_API_SECRET) {
        return res.redirect(`/chair/dashboard/view-submissions/${conferenceId}?message=` + encodeURIComponent("Upload service is not configured. Please contact the administrator."));
      }

      const trackCheck = await pool.query(
        `SELECT 1 FROM conference_tracks WHERE track_id = $1 AND conference_id = $2 LIMIT 1;`,
        [track_id, conferenceId]
      );
      if (trackCheck.rows.length === 0) {
        return res.redirect(`/chair/dashboard/view-submissions/${conferenceId}?message=` + encodeURIComponent("Invalid Track/Subject Area selected."));
      }

      if (!isAllowedDocument(req.file)) {
        return res.redirect(`/chair/dashboard/view-submissions/${conferenceId}?message=Error: Only PDF files are allowed.`);
      }
      // FILE-04: type:"private" - see getSignedPaperUrl.
      const uploadResult = await uploadBufferToCloudinary(req.file.buffer, {
        resource_type: "auto",
        type: "private",
        folder: "submissions",
        public_id: `${sanitizeCloudinaryIdSegment(email)}-${Date.now()}`,
      });

      let paperCode;
      let isUnique = false;
      for (let attempt = 0; !isUnique; attempt++) {
        if (attempt >= 20) throw new Error("Could not allocate a unique paper code");
        paperCode = generator.generate({ length: 6, numbers: true });
        const addedCount = redisClient
          ? await redisClient.sAdd("paper_codes_set", paperCode)
          : ((await pool.query("select 1 from submissions where paper_code = $1 limit 1", [paperCode])).rows.length === 0 ? 1 : 0);
        if (addedCount === 1) {
          isUnique = true;
        }
      }

      const paperNumber = await nextPaperNumber(conferenceId);

      let submission_result;
      for (let insertAttempt = 1; ; insertAttempt++) {
        try {
          submission_result = await pool.query(
            `INSERT INTO submissions
             (conference_id, primary_author, title, abstract, track_id, file_url, file_public_id, file_resource_type, file_format, paper_code, paper_number)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *;`,
            [
              conferenceId,
              email,
              title,
              abstract,
              track_id,
              uploadResult.secure_url,
              uploadResult.public_id,
              uploadResult.resource_type,
              uploadResult.format,
              paperCode,
              paperNumber
            ]
          );
          break;
        } catch (insertErr) {
          if (insertErr.code !== "23505" || insertAttempt >= 5) throw insertErr;
          paperCode = generator.generate({ length: 6, numbers: true });
        }
      }

      await invalidateConferenceSubmissionCache([email], conferenceId);

      const conference_data = await pool.query("select title from conferences where conference_id=$1", [conferenceId]);
      const authorName = await getUserDisplayName(email);

      try {
        await sendSubmissionLifecycleEmail(
          email,
          "submission_added_by_admin",
          {
            authorName,
            conferenceName: conference_data.rows[0].title,
            title,
            paperId: formatPaperId(paperNumber),
            paperCode,
          }
        );
      } catch (emailErr) {
        console.error("Email send error:", emailErr);
      }

      return res.redirect(`/chair/dashboard/view-submissions/${conferenceId}?message=` + encodeURIComponent("Submission added successfully. A confirmation email has been sent to " + email + "."));
    } catch (error) {
      console.error("Error adding submission (chair):", error);
      return res.redirect(`/chair/dashboard/view-submissions/${conferenceId}?message=Something went wrong while adding the submission.`);
    }
  });
});

// Step 1 of "Import Reviews": parses + validates the uploaded sheet (see
// parseReviewImportFile above) and renders a preview - nothing is written
// to peer_review/revised_submissions/meta_reviewer_decision yet. The valid
// rows are stashed in the chair's own session, keyed by a one-time import
// id, for POST .../confirm (just below) to actually insert once the chair
// reviews the preview and submits that second form.
app.post("/chair/dashboard/import-reviews/:id", checkChairAuth, (req, res) => {
  uploadReviewImport.single("file")(req, res, async (err) => {
    const conferenceId = req.params.id;
    try {
      if (err instanceof multer.MulterError) {
        const message = err.code === "LIMIT_FILE_SIZE"
          ? "File size exceeds 4MB limit."
          : err.message;
        return res.redirect(`/chair/dashboard/view-submissions/${conferenceId}?message=Error: ${message}`);
      }

      if (csrfRejectUnlessSkipped(req, res, `/chair/dashboard/view-submissions/${conferenceId}`)) return;

      if (!(await chairOwnsConference(req.user.email, conferenceId))) {
        return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
      }

      if (!req.file) {
        return res.redirect(`/chair/dashboard/view-submissions/${conferenceId}?message=` + encodeURIComponent("No file uploaded."));
      }

      const confResult = await pool.query("select conference_id, title from conferences where conference_id=$1", [conferenceId]);
      if (!confResult.rows[0]) {
        return res.redirect("/chair/dashboard?message=Conference not found.");
      }

      const { headerError, rows } = await parseReviewImportFile(req.file.buffer, req.file.originalname, conferenceId);
      if (headerError) {
        return res.redirect(`/chair/dashboard/view-submissions/${conferenceId}?message=` + encodeURIComponent(headerError));
      }
      if (rows.length === 0) {
        return res.redirect(`/chair/dashboard/view-submissions/${conferenceId}?message=` + encodeURIComponent("The file has no data rows."));
      }

      const validRows = rows.filter((r) => r.valid);
      const importId = crypto.randomBytes(16).toString("hex");
      req.session.pendingReviewImports = req.session.pendingReviewImports || {};
      req.session.pendingReviewImports[importId] = {
        conferenceId,
        createdAt: Date.now(),
        validRows,
      };

      return res.render("chair/import-reviews-preview.ejs", {
        confdata: confResult.rows[0],
        importId,
        rows,
        validCount: validRows.length,
        invalidCount: rows.length - validRows.length,
      });
    } catch (error) {
      console.error("Error parsing review import file:", error);
      return res.redirect(`/chair/dashboard/view-submissions/${conferenceId}?message=` + encodeURIComponent("Something went wrong while reading the file."));
    }
  });
});

// Step 2 of "Import Reviews": actually inserts the rows the chair confirmed
// from the preview. AI/Human rows go to peer_review (round 1) or
// revised_submissions (round 2), same shape/columns POST /mark-as-reviewed
// and /mark-as-re-reviewed already use (those two routes are untouched and
// keep requiring all 5 scores for a reviewer's own portal submission - this
// relaxed, scores-optional path exists only here). Meta rows upsert
// meta_reviewer_decision by submission_id, identical to
// POST /submit-meta-reviewer-decision/:id's own insert. Chair rows upsert
// chair_final_decision the same way POST /chair/dashboard/submit-final-decision/:id
// does - staged only, nothing reaches the author until the chair publishes.
app.post("/chair/dashboard/import-reviews/:id/confirm", checkChairAuth, async (req, res) => {
  const conferenceId = req.params.id;
  try {
    if (!(await chairOwnsConference(req.user.email, conferenceId))) {
      return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
    }

    const importId = req.body.import_id;
    const pending = req.session.pendingReviewImports && req.session.pendingReviewImports[importId];
    if (!pending || pending.conferenceId !== conferenceId) {
      return res.redirect(`/chair/dashboard/view-submissions/${conferenceId}?message=` + encodeURIComponent("This import has expired or was already processed. Please upload the file again."));
    }

    let importedCount = 0;
    let skippedDuplicate = 0;

    for (const row of pending.validRows) {
      if (row.reviewType === "Meta") {
        await pool.query(
          `INSERT INTO meta_reviewer_decision (submission_id, status, remarks)
           VALUES ($1, $2, $3)
           ON CONFLICT (submission_id) DO UPDATE SET status = excluded.status, remarks = excluded.remarks;`,
          [row.submissionId, row.decision, row.remarks]
        );
        importedCount++;
        continue;
      }

      if (row.reviewType === "Chair") {
        await pool.query(
          `INSERT INTO chair_final_decision (submission_id, status, remarks)
           VALUES ($1, $2, $3)
           ON CONFLICT (submission_id) DO UPDATE SET status = excluded.status, remarks = excluded.remarks;`,
          [row.submissionId, row.decision, row.remarks]
        );
        importedCount++;
        continue;
      }

      if (row.round === "2") {
        await pool.query(
          `INSERT INTO revised_submissions (
             submission_id, originality_score, relevance_score, technical_quality_score,
             clarity_score, impact_score, mean_score, acceptance_status, review_status,
             reviewer, remarks, review_type
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'Re-Reviewed',$9,$10,$11);`,
          [
            row.submissionId,
            row.scores.originality, row.scores.relevance, row.scores.technicalQuality,
            row.scores.clarity, row.scores.impact, row.meanScore,
            row.decision, row.reviewerName, row.remarks, row.reviewType,
          ]
        );
        importedCount++;
      } else {
        const insertResult = await pool.query(
          `INSERT INTO peer_review (
             conference_id, submission_id, review_status, remarks,
             originality_score, relevance_score, technical_quality_score,
             clarity_score, impact_score, mean_score, reviewer, acceptance_status, review_type
           )
           VALUES ($1,$2,'Reviewed',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
           ON CONFLICT (submission_id, reviewer) DO NOTHING;`,
          [
            conferenceId, row.submissionId, row.remarks,
            row.scores.originality, row.scores.relevance, row.scores.technicalQuality,
            row.scores.clarity, row.scores.impact, row.meanScore,
            row.reviewerName, row.decision, row.reviewType,
          ]
        );
        if (insertResult.rowCount === 0) { skippedDuplicate++; continue; }
        importedCount++;
      }
    }

    delete req.session.pendingReviewImports[importId];

    const summary = `Imported ${importedCount} review(s).` +
      (skippedDuplicate > 0 ? ` ${skippedDuplicate} row(s) skipped (that Reviewer Name already has a review for that paper).` : "");
    return res.redirect(`/chair/dashboard/view-submissions/${conferenceId}?message=` + encodeURIComponent(summary));
  } catch (error) {
    console.error("Error confirming review import:", error);
    return res.redirect(`/chair/dashboard/view-submissions/${conferenceId}?message=` + encodeURIComponent("Something went wrong while importing reviews."));
  }
});

// Escapes a single CSV field per RFC 4180: wraps in quotes (doubling any
// embedded quote) whenever the value contains a comma, quote, or newline -
// left bare otherwise so plain values stay readable in the raw file.
function csvField(value) {
  const str = value === null || value === undefined ? "" : String(value);
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

// Downloads every submitted paper for this conference (optionally narrowed
// to one Subject Area/track via ?track_id=) into a single .zip, same
// streaming-fetch-from-Cloudinary approach as the Desk Review page's own
// "Download All" (see /chair/dashboard/desk/download-all/:id above) - never
// buffers the whole set in memory, and purely reads/downloads: nothing is
// deleted or modified. Entry names are "<Paper ID> - <Paper Title>.<ext>",
// deduped the same way.
app.get("/chair/dashboard/export-submissions/:id", checkChairAuth, async (req, res) => {
  const conference_id = req.params.id;
  if (!(await chairOwnsConference(req.user.email, conference_id))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
  }

  const trackId = req.query.track_id && req.query.track_id !== "all" ? req.query.track_id : null;

  try {
    const submissionsResult = trackId
      ? await pool.query(
          "select * from submissions where conference_id=$1 and track_id=$2 order by paper_number nulls last, created_at",
          [conference_id, trackId]
        )
      : await pool.query(
          "select * from submissions where conference_id=$1 order by paper_number nulls last, created_at",
          [conference_id]
        );
    const submissions = submissionsResult.rows;

    if (submissions.length === 0) {
      return res.redirect(`/chair/dashboard/view-submissions/${conference_id}?message=` + encodeURIComponent("No submissions found to export for that track."));
    }

    let zipName = `submissions-${conference_id}.zip`;
    if (trackId) {
      const trackRow = await pool.query("select track_name from conference_tracks where track_id=$1", [trackId]);
      const safeTrackName = String(trackRow.rows[0]?.track_name || trackId).replace(/[\\/:*?"<>|]/g, "_").trim().slice(0, 60);
      zipName = `submissions-${safeTrackName}.zip`;
    }

    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="${zipName}"`);

    const archive = new ZipArchive({ zlib: { level: 9 } });
    archive.on("error", (archiveErr) => {
      console.error("Error building submissions export zip:", archiveErr);
      res.end();
    });
    archive.pipe(res);

    const usedEntryNames = new Set();

    for (const submission of submissions) {
      const signedUrl = getSignedPaperUrl(submission);
      if (!signedUrl) continue;

      let fileResponse;
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15_000);
        try {
          fileResponse = await fetch(signedUrl, { signal: controller.signal });
        } finally {
          clearTimeout(timer);
        }
      } catch (fetchErr) {
        console.error(`Error fetching file for submission ${submission.submission_id}:`, fetchErr);
        continue;
      }
      if (!fileResponse.ok) {
        console.error(`Non-OK response (${fileResponse.status}) fetching file for submission ${submission.submission_id}`);
        continue;
      }

      const fileBuffer = Buffer.from(await fileResponse.arrayBuffer());
      const paperId = formatPaperId(submission.paper_number) || submission.submission_id;
      const extension = submission.file_format ? `.${submission.file_format}` : "";
      const safeTitle = String(submission.title || "Untitled").replace(/[\\/:*?"<>|]/g, "_").trim().slice(0, 80);

      let entryName = `${paperId} - ${safeTitle}${extension}`;
      let dedupeSuffix = 2;
      while (usedEntryNames.has(entryName)) {
        entryName = `${paperId} - ${safeTitle} (${dedupeSuffix})${extension}`;
        dedupeSuffix++;
      }
      usedEntryNames.add(entryName);

      archive.append(fileBuffer, { name: entryName });
    }

    await archive.finalize();
  } catch (err) {
    console.error("Error building submissions export:", err);
    if (!res.headersSent) {
      return res.redirect(`/chair/dashboard/view-submissions/${conference_id}?message=Error exporting submissions.`);
    }
    res.end();
  }
});

// A single-sheet CSV of every submission in this conference - Paper ID,
// Paper Title, File Link, Primary Author Name/Email, Track (the
// conference_groups umbrella) and Subject Area (the conference_tracks row
// underneath it) - same Track/Subject Area naming split already used
// elsewhere on this page (see trackMap above). Read-only: nothing is
// deleted or changed.
app.get("/chair/dashboard/export-submissions-csv/:id", checkChairAuth, async (req, res) => {
  const conference_id = req.params.id;
  if (!(await chairOwnsConference(req.user.email, conference_id))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to manage this conference.");
  }

  try {
    const result = await pool.query(
      `SELECT s.*, t.track_name, g.group_name, u.name AS primary_author_name
       FROM submissions s
       LEFT JOIN conference_tracks t ON t.track_id = s.track_id
       LEFT JOIN conference_groups g ON g.group_id = t.group_id
       LEFT JOIN users u ON u.email = s.primary_author
       WHERE s.conference_id = $1
       ORDER BY s.paper_number NULLS LAST, s.created_at;`,
      [conference_id]
    );

    const header = ["Paper ID", "Paper Title", "File Link", "Primary Author Name", "Primary Author Email", "Track", "Subject Area"];
    const lines = [header.map(csvField).join(",")];

    for (const s of result.rows) {
      lines.push([
        formatPaperId(s.paper_number) || s.submission_id,
        s.title,
        getSignedPaperUrl(s) || "",
        s.primary_author_name || "",
        s.primary_author || "",
        s.group_name || "",
        s.track_name || "",
      ].map(csvField).join(","));
    }

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="submissions-${conference_id}.csv"`);
    res.send(lines.join("\r\n"));
  } catch (err) {
    console.error("Error building submissions CSV export:", err);
    return res.redirect(`/chair/dashboard/view-submissions/${conference_id}?message=Error exporting submissions CSV.`);
  }
});

// Lets a chair nudge a primary author to add their co-authors on the
// portal (e.g. the chair notices, from the uploaded paper itself, that
// co-authors are listed there but never joined via Paper Code). Purely a
// notification - no database write beyond what's needed to compose it.
app.post("/chair/dashboard/request-co-author-update/:id", checkChairAuth, async (req, res) => {
  const submissionId = req.params.id;

  const submissionResult = await pool.query(
    "select conference_id, primary_author, title, paper_code, paper_number from submissions where submission_id = $1",
    [submissionId]
  );
  const submission = submissionResult.rows[0];
  if (!submission || !(await chairOwnsConference(req.user.email, submission.conference_id))) {
    return res.redirect("/chair/dashboard?message=You are not authorized to manage this submission.");
  }
  const conferenceId = submission.conference_id;

  try {
    const conferenceResult = await pool.query(
      "select title, full_paper_submission from conferences where conference_id = $1 limit 1",
      [conferenceId]
    );
    const conferenceTitle = conferenceResult.rows[0]?.title || "";
    const rawDeadline = conferenceResult.rows[0]?.full_paper_submission;
    const deadline = rawDeadline
      ? (() => {
          const d = new Date(rawDeadline);
          return `${String(d.getUTCDate()).padStart(2, "0")}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${d.getUTCFullYear()}`;
        })()
      : "Not yet set";

    const primaryAuthorName = await getUserDisplayName(submission.primary_author);
    const paperId = formatPaperId(submission.paper_number) || submission.paper_code;

    const subject = `Request to Add Co-Authors on the DEI CMT Portal | Paper ID: ${paperId} | ${conferenceTitle}`;
    const body =
      `${greeting(primaryAuthorName)}<br><br>` +
      `Greetings!<br><br>` +
      `We noticed that while the co-authors are mentioned in your submitted paper, they have not yet been added to the DEI CMT portal.<br><br>` +
      `<b>Paper ID:</b> ${escapeHtml(paperId)}<br>` +
      `<b>Paper Title:</b> ${escapeHtml(submission.title)}<br>` +
      `<b>Paper Code:</b> ${escapeHtml(submission.paper_code)}<br><br>` +
      `We kindly request you to ensure that all co-authors are added to the portal. Co-authors can join the paper as co-authors by logging into the DEI CMT portal and using the Paper Code associated with the submission.<br><br>` +
      `Please note, the deadline to join a paper as co-author is <b>${escapeHtml(deadline)}</b>.<br><br>` +
      `We request you to complete this process at the earliest to ensure that all authors are correctly reflected in the conference records.<br><br>` +
      `Thank you for your cooperation.`;

    await sendMail(submission.primary_author, subject, null, body);

    return res.redirect(`/chair/dashboard/view-submissions/${conferenceId}?message=` + encodeURIComponent("Co-author update request emailed to the primary author."));
  } catch (err) {
    console.error("Error sending co-author update request:", err);
    return res.redirect(`/chair/dashboard/view-submissions/${conferenceId}?message=` + encodeURIComponent("An unexpected error occurred while sending the email."));
  }
});


app.post("/submit-revised-paper", checkAuth, (req, res, next) => {
  upload.single("file")(req, res, (err) => {
    if (err instanceof multer.MulterError) {
      const message = err.code === 'LIMIT_FILE_SIZE'
        ? 'File size exceeds 4MB limit. Please upload a smaller file.'
        : err.message;
      return res.redirect(`/dashboard?message=Error: ${message}`);
    }

    (async () => {

      if (csrfRejectUnlessSkipped(req, res, "/dashboard")) return;

      const { submission_id } = req.body;

      if (!req.file) {
        return res.redirect(`/dashboard?message=Error: No file uploaded. File size must not exceed 4MB.`);
      }

      try {
        //
        // 1. Fetch submission
        //
        const submissionResult = await pool.query(
          `SELECT * FROM submissions WHERE submission_id = $1 LIMIT 1`,
          [submission_id]
        );
        const submission = submissionResult.rows[0];

        if (!submission) {
          return res.redirect("/dashboard?message=Submission not found.");
        }

        //
        // 2. Security + Status checks
        //
        if (submission.primary_author !== req.user.email) {
          return res.redirect(`${postActionRedirect(submission.conference_id)}?message=Only the primary author can submit revised papers.`);
        }

        if (submission.submission_status !== "Revision Required") {
          return res.redirect(`${postActionRedirect(submission.conference_id)}?message=This submission is not waiting for revisions.`);
        }

        //
        // 3. Upload File
        //
        if (!isAllowedDocument(req.file)) {
          return res.redirect(`${postActionRedirect(submission.conference_id)}?message=Error: Only PDF files are allowed.`);
        }
        // FILE-04: type:"private" - see getSignedPaperUrl.
        const uploadResult = await uploadBufferToCloudinary(req.file.buffer, {
          resource_type: "auto",
          type: "private",
          folder: "revised_submissions",
          public_id: `${sanitizeCloudinaryIdSegment(req.user.name)}-${submission_id}-${Date.now()}`,
        });

        //
        // 5. Update submissions status + file_url
        //
        await pool.query(
          `UPDATE submissions SET submission_status = 'Submitted Revised Paper', file_url = $1, file_public_id = $2, file_resource_type = $3, file_format = $4 WHERE submission_id = $5`,
          [uploadResult.secure_url, uploadResult.public_id, uploadResult.resource_type, uploadResult.format, submission_id]
        );

        // The pre-revision draft is superseded by the file just uploaded -
        // safe to delete now that the DB no longer points at it.
        await deleteSupersededCloudinaryAsset({
          publicId: submission.file_public_id,
          resourceType: submission.file_resource_type,
          type: "private",
        });

        await invalidateConferenceSubmissionCache(
          [submission.primary_author, ...(submission.co_authors || [])],
          submission.conference_id
        );

        return res.redirect(`${postActionRedirect(submission.conference_id)}?message=Revised paper submitted successfully for re-review!`);

      } catch (error) {
        console.error("Error in submit revised paper:", error);
        return res.redirect("/dashboard?message=Error uploading revised paper.");
      }
    })().catch(next);
  });
});


app.post("/edit-submission", checkAuth, (req, res) => {
  upload.single("file")(req, res, async (err) => {
    let editRow;
    try {
      if (err instanceof multer.MulterError) {
        const message = err.code === "LIMIT_FILE_SIZE"
          ? "File size exceeds 4MB limit. Please upload a smaller file."
          : err.message;
        return res.redirect(`/dashboard?message=Error: ${message}`);
      }

      if (csrfRejectUnlessSkipped(req, res, "/dashboard")) return;

      let { title, abstract, areas, id } = req.body;

      // Authorization: only the primary author or a co-author may edit this submission
      const editOwnerResult = await pool.query(
        `SELECT primary_author, co_authors, submission_status, conference_id, paper_number, paper_code, file_public_id, file_resource_type FROM submissions WHERE submission_id = $1 LIMIT 1;`,
        [id]
      );
      editRow = editOwnerResult.rows[0];
      if (!editRow || (editRow.primary_author !== req.user.email && !(Array.isArray(editRow.co_authors) && editRow.co_authors.includes(req.user.email)))) {
        return res.redirect(`${postActionRedirect(editRow?.conference_id)}?message=You can only edit your own submissions.`);
      }
      if (editRow.submission_status !== "Submitted for Review") {
        return res.redirect(`${postActionRedirect(editRow.conference_id)}?message=Papers can only be edited when status is Submitted for Review.`);
      }

      // Deadline (same full-paper deadline enforced by the submission pages); fail closed
      const editConfResult = await pool.query(
        `SELECT full_paper_submission FROM conferences WHERE conference_id = $1 LIMIT 1;`,
        [editRow.conference_id]
      );
      if (!editConfResult.rows[0] || deadlineClosed(editConfResult.rows[0].full_paper_submission)) {
        return res.redirect(`${postActionRedirect(editRow.conference_id)}?message=The full paper submission deadline has passed.`);
      }

      // Track must belong to the submission's conference
      if (areas && areas !== "undefined" && areas !== "") {
        const editTrackResult = await pool.query(
          `SELECT 1 FROM conference_tracks WHERE track_id = $1 AND conference_id = $2 LIMIT 1;`,
          [areas, editRow.conference_id]
        );
        if (editTrackResult.rows.length === 0) {
          return res.redirect(`${postActionRedirect(editRow.conference_id)}?message=Invalid track selection for the chosen conference.`);
        }
      }
      if (typeof areas !== "string") areas = String(areas).trim();

      const updateFields = [];
      const updateValues = [];
      let index = 1;

      updateFields.push(`title = $${index++}`);
      updateValues.push(title);

      updateFields.push(`abstract = $${index++}`);
      updateValues.push(abstract);

      if (areas && areas !== "undefined" && areas !== "") {
        updateFields.push(`track_id = $${index++}`);
        updateValues.push(areas);
      }

      // If user uploaded a new file
      if (req.file) {
        if (!isAllowedDocument(req.file)) {
          return res.redirect(`${postActionRedirect(editRow.conference_id)}?message=Error: Only PDF files are allowed.`);
        }
        // FILE-04: type:"private" - see getSignedPaperUrl.
        const uploadResult = await uploadBufferToCloudinary(req.file.buffer, {
          resource_type: "auto",
          type: "private",
          folder: "submissions",
          public_id: `${sanitizeCloudinaryIdSegment(req.user.user_id)}-${Date.now()}`,
        });

        updateFields.push(`file_url = $${index++}`);
        updateValues.push(uploadResult.secure_url);
        updateFields.push(`file_public_id = $${index++}`);
        updateValues.push(uploadResult.public_id);
        updateFields.push(`file_resource_type = $${index++}`);
        updateValues.push(uploadResult.resource_type);
        updateFields.push(`file_format = $${index++}`);
        updateValues.push(uploadResult.format);
      }

      // Add WHERE clause argument
      updateValues.push(id);

      const sql = `
        UPDATE submissions 
        SET ${updateFields.join(", ")}
        WHERE submission_id = $${index};
      `;

      await pool.query(sql, updateValues);

      // Only superseded when a new file was actually uploaded this edit -
      // editRow still holds the old (now-overwritten) public_id/resource_type,
      // since that's whatever the original SELECT above returned.
      if (req.file) {
        await deleteSupersededCloudinaryAsset({
          publicId: editRow.file_public_id,
          resourceType: editRow.file_resource_type,
          type: "private",
        });
      }

      await invalidateConferenceSubmissionCache(
        [editRow.primary_author, ...(editRow.co_authors || [])],
        editRow.conference_id
      );

      const editConferenceResult = await pool.query("select title from conferences where conference_id = $1", [editRow.conference_id]);
      const editAuthorName = await getUserDisplayName(editRow.primary_author);
      await sendSubmissionLifecycleEmail(
        editRow.primary_author,
        "submission_edited",
        {
          authorName: editAuthorName,
          conferenceName: editConferenceResult.rows[0]?.title || "the conference",
          title,
          paperId: formatPaperId(editRow.paper_number),
          paperCode: editRow.paper_code,
          updatedAt: getCurrentDateTimeIST(),
        },
        editRow.co_authors
      );

      return res.redirect(`${postActionRedirect(editRow.conference_id)}?message=Submission updated successfully!`);

    } catch (error) {
      console.error("Error in edit submission:", error);
      return res.redirect(`${postActionRedirect(editRow?.conference_id)}?message=Error updating submission.`);
    }
  });
});


app.post("/submission/delete/primary-author/:id", checkAuth, async (req, res) => {


  try {
    // Authorization: only the primary author may delete, and only while the paper is awaiting review
    const ownerResult = await pool.query(
      `SELECT primary_author, submission_status, conference_id FROM submissions WHERE submission_id = $1 LIMIT 1;`,
      [req.params.id]
    );
    const ownerRow = ownerResult.rows[0];
    if (!ownerRow || ownerRow.primary_author !== req.user.email) {
      return res.redirect(`${postActionRedirect(ownerRow?.conference_id)}?message=You are not authorized to delete this submission.`);
    }
    if (ownerRow.submission_status !== "Submitted for Review") {
      return res.redirect(`${postActionRedirect(ownerRow.conference_id)}?message=This submission cannot be deleted at its current status.`);
    }

    const selfDeleteClient = await pool.connect();
    let conferenceId;
    try {
      await selfDeleteClient.query("BEGIN");
      await deleteSubmissionCascade(selfDeleteClient, req.params.id);
      const conference = await selfDeleteClient.query(
        `DELETE FROM submissions WHERE submission_id = $1 AND primary_author = $2 returning conference_id;`,
        [req.params.id, req.user.email]
      );
      await selfDeleteClient.query("COMMIT");
      conferenceId = conference.rows[0]?.conference_id;
    } catch (err) {
      await selfDeleteClient.query("ROLLBACK");
      throw err;
    } finally {
      selfDeleteClient.release();
    }

    if (redisClient && conferenceId) await redisClient.del(submissionsCacheKey(req.user.email, conferenceId));

    return res.redirect(`${postActionRedirect(conferenceId || ownerRow.conference_id)}?message=Submission deleted Successfully!`);
  } catch (err) {
    console.error("Error deleting submission:", err);
    return res.redirect("/dashboard?message=Error deleting submission.");
  }
});

app.post("/submission/delete/invitee/:id", checkAuth, async (req, res) => {


  try {
    const deleted = await pool.query(
      `DELETE FROM invited_talk_submissions WHERE paper_id = $1 AND invitee_email = $2 RETURNING conference_id`,
      [req.params.id, req.user.email]
    );

    return res.redirect(`${postActionRedirect(deleted.rows[0]?.conference_id)}?message=Submission deleted successfully!`);
  } catch (err) {
    console.error("Error deleting invited talk submission:", err);
    return res.redirect("/?message=Error deleting submission.");
  }
});

app.post("/submit", checkAuth, async (req, res) => {
  upload.single("file")(req, res, async (err) => {
    // Known as soon as multer parses the form's non-file fields, regardless
    // of whether the file itself failed - every redirect below goes back
    // to this specific conference instead of the generic /dashboard.
    const conferenceId = req.body?.id;
    try {
      if (err instanceof multer.MulterError) {
        const message = err.code === "LIMIT_FILE_SIZE"
          ? "File size exceeds 4MB limit. Please upload a smaller file."
          : err.message;
        return res.redirect(`${postActionRedirect(conferenceId)}?message=Error: ${message}`);
      }

      if (csrfRejectUnlessSkipped(req, res, postActionRedirect(conferenceId))) return;

      if (!req.file) {
        return res.redirect(`${postActionRedirect(conferenceId)}?message=Error: No file uploaded. File size must not exceed 4MB.`);
      }

      const { title, abstract, areas, id } = req.body;

      if (!title || !abstract || !areas || !id) {
        return res.redirect(`${postActionRedirect(conferenceId)}?message=` + encodeURIComponent("All fields are required: Title, Abstract, Area and Conference."));
      }

      if (!process.env.CLOUDINARY_CLOUD_NAME || !process.env.CLOUDINARY_API_KEY || !process.env.CLOUDINARY_API_SECRET) {
        return res.redirect(`${postActionRedirect(conferenceId)}?message=` + encodeURIComponent("Upload service is not configured. Please contact the administrator."));
      }

      // Track Validation
      const trackCheck = await pool.query(
        `SELECT 1 FROM conference_tracks WHERE track_id = $1 AND conference_id = $2 LIMIT 1;`,
        [areas, id]
      );
      if (trackCheck.rows.length === 0) {
        return res.redirect(`${postActionRedirect(conferenceId)}?message=` + encodeURIComponent("Invalid track selection for the chosen conference."));
      }

      // Deadline (same full-paper deadline enforced by the submission page); fail closed
      const submitConfResult = await pool.query(`SELECT full_paper_submission FROM conferences WHERE conference_id = $1 LIMIT 1;`, [id]);
      if (!submitConfResult.rows[0] || deadlineClosed(submitConfResult.rows[0].full_paper_submission)) {
        return res.redirect(`${postActionRedirect(conferenceId)}?message=` + encodeURIComponent("The full paper submission deadline has passed."));
      }

      // Cloudinary Upload
      if (!isAllowedDocument(req.file)) {
        return res.redirect(`${postActionRedirect(conferenceId)}?message=Error: Only PDF files are allowed.`);
      }
      // FILE-04: type:"private" - see getSignedPaperUrl.
      const uploadResult = await uploadBufferToCloudinary(req.file.buffer, {
        resource_type: "auto",
        type: "private",
        folder: "submissions",
        public_id: `${sanitizeCloudinaryIdSegment((req.user && (req.user.user_id || req.user.email)) || "user")}-${Date.now()}`,
      });

      // --- FIXED: Thread-safe Unique Paper Code Generation via Redis Sets ---
      let paperCode;
      let isUnique = false;
      for (let attempt = 0; !isUnique; attempt++) {
        if (attempt >= 20) throw new Error("Could not allocate a unique paper code");
        paperCode = generator.generate({ length: 6, numbers: true });
        // SADD adds to a Set and returns 1 if element is new, or 0 if it already exists
        const addedCount = redisClient
          ? await redisClient.sAdd("paper_codes_set", paperCode)
          : ((await pool.query("select 1 from submissions where paper_code = $1 limit 1", [paperCode])).rows.length === 0 ? 1 : 0);
        if (addedCount === 1) {
          isUnique = true;
        }
      }
      console.log(`Generated and safely saved unique code: ${paperCode}`);

      // Sequential, per-conference paper number (e.g. 0001, 0002, ...), distinct
      // from the random paper_code used for co-author linking. Allocated once,
      // outside the retry loop below, since a paper_code collision there is a
      // new attempt at the same submission, not a new paper.
      const paperNumber = await nextPaperNumber(id);

      // Insert into PostgreSQL
      let submission_result;
      for (let insertAttempt = 1; ; insertAttempt++) {
      try {
      submission_result = await pool.query(
        `INSERT INTO submissions
         (conference_id, primary_author, title, abstract, track_id, file_url, file_public_id, file_resource_type, file_format, paper_code, paper_number)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *;`,
        [
          id,
          req.user.email,
          title,
          abstract,
          areas,
          uploadResult.secure_url,
          uploadResult.public_id,
          uploadResult.resource_type,
          uploadResult.format,
          paperCode,
          paperNumber
        ]
      );
      break;
      } catch (insertErr) {
        if (insertErr.code !== "23505" || insertAttempt >= 5) throw insertErr;
        paperCode = generator.generate({ length: 6, numbers: true });
      }
      }

      const conference_data = await pool.query("select * from conferences where conference_id=$1", [id]);
      console.log("ADDED TO DB!");

      // --- FIXED: Consistent User Submissions Cache handling ---
      const cacheKey = submissionsCacheKey(req.user.email, id);
      const newSubmissionItem = submission_result.rows[0];

      const cacheSubmissions = await getJsonCacheValue(cacheKey);

      if (cacheSubmissions) {
        // If cache exists, parse it, push item, rewrite string
        const submissionsArray = cacheSubmissions;
        submissionsArray.push(newSubmissionItem);
        if (redisClient) {
          await redisClient.set(cacheKey, JSON.stringify(submissionsArray), { EX: DATA_CACHE_TTL_SECONDS });
        }
      } else {
        // If cache is empty, seed a brand new array containing the item
        if (redisClient) {
          await redisClient.set(cacheKey, JSON.stringify([newSubmissionItem]), { EX: DATA_CACHE_TTL_SECONDS });
        }
      }
      console.log("ADDED TO CACHE!");

      // Send Confirmation Email
      await sendSubmissionLifecycleEmail(
        req.user.email,
        "submission_created",
        {
          authorName: req.user.name,
          conferenceName: conference_data.rows[0].title,
          title,
          paperId: formatPaperId(paperNumber),
          paperCode,
        }
      );

      return res.redirect(`${postActionRedirect(id)}?message=` + encodeURIComponent("Paper Submitted Successfully, You can now share the Paper Code with your Co-Authors."));
    } catch (error) {
      console.error("Submit error:", error);
      return res.redirect(`${postActionRedirect(conferenceId)}?message=Something went wrong while submitting the paper.`);
    }
  });
});





app.post("/submit-invited-talk", checkAuth, (req, res, next) => {
  upload.fields([{ name: "file", maxCount: 1 }, { name: "profile_photo", maxCount: 1 }])(req, res, (err) => {
    const conferenceId = req.body?.conference_id;
    if (err instanceof multer.MulterError) {
      const message = err.code === 'LIMIT_FILE_SIZE'
        ? 'File size exceeds 4MB limit. Please upload a smaller file.'
        : err.message;
      return res.redirect(`${postActionRedirect(conferenceId)}?message=Error: ${message}`);
    }

    (async () => {

      if (csrfRejectUnlessSkipped(req, res, postActionRedirect(conferenceId))) return;

      // The paper and subject area are both optional for an invited talk -
      // only the profile photo is required.
      const paperFile = req.files?.file?.[0] || null;
      const profilePhotoFile = req.files?.profile_photo?.[0] || null;

      if (!profilePhotoFile) {
        return res.redirect(`${postActionRedirect(conferenceId)}?message=` + encodeURIComponent("Error: A profile photo is required."));
      }

      const { title, abstract, areas, conference_id } = req.body;
      if (!title || !abstract) {
        return res.redirect(`${postActionRedirect(conferenceId)}?message=` + encodeURIComponent("Title and Abstract are required."));
      }

      // Only invitees of this conference may submit an invited talk, and only before the deadline
      const inviteeCheckResult = await pool.query(
        `SELECT 1 FROM invitees WHERE conference_id = $1 AND email = $2 LIMIT 1;`,
        [conference_id, req.user.email]
      );
      if (inviteeCheckResult.rows.length === 0) {
        return res.redirect(`${postActionRedirect(conferenceId)}?message=` + encodeURIComponent("We could not find your Email ID in the list of Invited Speakers."));
      }
      const inviteConfResult = await pool.query(
        `SELECT full_paper_submission FROM conferences WHERE conference_id = $1 LIMIT 1;`,
        [conference_id]
      );
      if (!inviteConfResult.rows[0] || deadlineClosed(inviteConfResult.rows[0].full_paper_submission)) {
        return res.redirect(`${postActionRedirect(conferenceId)}?message=` + encodeURIComponent("The full paper submission deadline has passed."));
      }

      if (!isAllowedImage(profilePhotoFile)) {
        return res.redirect(`${postActionRedirect(conferenceId)}?message=Error: Only JPG, JPEG, PNG, and WEBP images are allowed for the profile photo.`);
      }
      if (paperFile && !isAllowedDocument(paperFile)) {
        return res.redirect(`${postActionRedirect(conferenceId)}?message=Error: Only PDF files are allowed for the paper.`);
      }

      const profilePhotoUploadResult = await uploadBufferToCloudinary(profilePhotoFile.buffer, {
        resource_type: "image",
        folder: "profile_photos",
        public_id: `${sanitizeCloudinaryIdSegment(req.user.email)}-${Date.now()}`,
      });

      const paperUploadResult = paperFile
        ? await uploadBufferToCloudinary(paperFile.buffer, {
            resource_type: "auto",
            folder: "submissions",
            public_id: `${sanitizeCloudinaryIdSegment(req.user.email)}-${Date.now()}`,
          })
        : null;

      const paper_id = crypto.randomUUID();

      try {
        await pool.query(
          `INSERT INTO invited_talk_submissions
           (conference_id, invitee_email, title, abstract, track_id, file_url, paper_id, profile_photo)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            conference_id,
            req.user.email,
            title,
            abstract,
            areas || null,
            paperUploadResult?.secure_url || null,
            paper_id,
            profilePhotoUploadResult.secure_url
          ]
        );
      } catch (dbErr) {
        console.error("Error inserting submission:", dbErr);
        return res.redirect(`${postActionRedirect(conferenceId)}?message=` + encodeURIComponent("Submission failed."));
      }

      return res.redirect(`${postActionRedirect(conferenceId)}?message=` + encodeURIComponent("Submission saved successfully"));
    })().catch(next);
  });
});



async function handleLogout(req, res) {

  try {

    // GET REFRESH TOKEN FROM COOKIE
    const refresh_token = req.cookies.refresh_token;

    // IF TOKEN EXISTS
    if (refresh_token) {

      // HASH TOKEN
      const hashed_refresh_token = crypto
        .createHash("sha256")
        .update(refresh_token)
        .digest("hex");

      // REVOKE SESSION
      await pool.query(
        `
        UPDATE sessions
        SET is_revoked = TRUE
        WHERE refresh_token_hash = $1
        `,
        [hashed_refresh_token]
      );

    }

    // ALSO REVOKE CHAIR REFRESH TOKEN IF PRESENT
    const chair_refresh_token = req.cookies.chair_refresh_token;
    if (chair_refresh_token) {
      const hashed_chair_refresh_token = crypto
        .createHash("sha256")
        .update(chair_refresh_token)
        .digest("hex");

      await pool.query(
        `
        UPDATE chair_sessions
        SET is_revoked = TRUE
        WHERE refresh_token_hash = $1
        `,
        [hashed_chair_refresh_token]
      );
    }

    // CLEAR COOKIES
    res.clearCookie("access_token");
    res.clearCookie("refresh_token");
    res.clearCookie("token");
    res.clearCookie("ChairToken");
    res.clearCookie("chair_access_token");
    res.clearCookie("chair_refresh_token");

    // REDIRECT
    return res.redirect("/login/user");

  } catch (err) {

    console.error(err);

    return res.redirect("/login/user?message=" + encodeURIComponent("Logout failed"));

  }

}

app.post("/logout", handleLogout);



app.use(function(req, res) {
    res.status(404).render("error.ejs");
});

app.use((err, req, res, next) => {
  console.error("Unhandled application error:", err);

  if (res.headersSent) {
    return next(err);
  }

  // Every other error path in this app redirects to a known page with a
  // SweetAlert message (via partials/header's `message` handling) rather
  // than rendering a bare error page with no explanation - this was the
  // one place that didn't, so a genuinely unhandled exception anywhere
  // left the visitor on a static "Oops...Page Not Found!" page with no
  // indication anything had actually gone wrong. res.locals.user is set
  // by an early, ordinary (non-error) middleware - skipped entirely once
  // something earlier in the chain throws - so it can't be relied on here
  // to pick an authenticated vs. public destination; "/" is always safe
  // and always renders regardless of auth state.
  return res.redirect("/?message=" + encodeURIComponent("Something went wrong. Please try again later."));
});

// SKIP_AUTOLISTEN: test-only escape hatch. A test that needs the real Redis
// connection above (so it can't set VERCEL=1, which also skips that
// connection) still needs to avoid this module-level app.listen() - an
// unclosable second listener on `port` - and instead call app.listen(0)
// itself and close that one in `after`. Unset in every other environment,
// so normal/dev/production startup is unchanged.
if (process.env.VERCEL !== "1" && process.env.SKIP_AUTOLISTEN !== "1") {
  // STAB-005 (SERVER_STABILITY_AUDIT_REPORT.md): validateRequiredEnv()
  // above only checks that DB_* env vars are PRESENT, never that they
  // actually work - a deploy with a wrong DB_PASSWORD or an unreachable
  // DB_HOST previously still bound the port and logged "Server running",
  // while every DB-touching route (nearly all of them) failed per-request
  // behind a generic error message. A naive health check (is the port
  // listening?) would report this as healthy. One read-only query, bound
  // by the pool's own existing connectionTimeoutMillis (config/db.js) -
  // no extra timeout/retry logic needed, and no retry-forever risk since
  // this runs exactly once at startup, not in a loop. Mirrors
  // validateRequiredEnv()'s own production-only fail-fast philosophy;
  // Redis stays optional and deliberately isn't checked here.
  try {
    await pool.query("select 1");
  } catch (err) {
    console.error(`FATAL: could not connect to the database at startup (${err.code || ""} ${err.message}).`);
    if (process.env.NODE_ENV === "production") {
      process.exit(1);
    } else {
      console.warn("Continuing to start in non-production mode despite the failed database connectivity check.");
    }
  }

  const server = app.listen(port, () => {
    console.log(`Server running on port ${port}`);
  });

  // REL-02 (security-audit/COMPLETE_FINDINGS_REGISTER.md): previously
  // there was no SIGTERM/SIGINT handling at all - a container redeploy or
  // orchestrator-initiated restart terminated the process immediately,
  // dropping any in-flight request mid-response instead of letting it
  // finish, and never closing the Postgres pool / Redis client cleanly.
  // Stop accepting new connections first, give in-flight requests a
  // bounded window to finish, then close both clients and exit - repeated
  // signals (e.g. an impatient double Ctrl-C) are handled safely by only
  // acting on the first one and force-exiting if shutdown itself hangs.
  const GRACEFUL_SHUTDOWN_TIMEOUT_MS = 10_000;
  let shuttingDown = false;
  async function gracefulShutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${signal} received: starting graceful shutdown.`);

    const forceExitTimer = setTimeout(() => {
      console.error("Graceful shutdown timed out - forcing exit.");
      process.exit(1);
    }, GRACEFUL_SHUTDOWN_TIMEOUT_MS);
    forceExitTimer.unref();

    server.close(async (err) => {
      if (err) console.error("Error while closing the HTTP server:", err.message);
      try {
        await pool.end();
      } catch (poolErr) {
        console.error("Error while closing the database pool:", poolErr.message);
      }
      // Only attempt to close a connection that's actually open - quit()
      // on a client that already dropped (e.g. mid-reconnect after an
      // earlier outage) throws "The client is closed", which is harmless
      // noise here (shutdown proceeds either way) but looked like a real
      // failure in the logs.
      if (redisClient && redisClient.isOpen) {
        try {
          await redisClient.quit();
        } catch (redisErr) {
          console.error("Error while closing the Redis client:", redisErr.message);
        }
      }
      clearTimeout(forceExitTimer);
      console.log("Graceful shutdown complete.");
      process.exit(0);
    });
  }
  process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
  process.on("SIGINT", () => gracefulShutdown("SIGINT"));

  // Last-resort safety net: a genuinely uncaught exception or unhandled
  // rejection means the process may be in a corrupted/unknown state -
  // logging and continuing would risk serving requests against that state,
  // so this logs with full context and exits, relying on the container/
  // process manager to restart cleanly, rather than limping on.
  process.on("uncaughtException", (err) => {
    console.error("Uncaught exception - exiting:", err);
    process.exit(1);
  });
  process.on("unhandledRejection", (reason) => {
    console.error("Unhandled promise rejection - exiting:", reason);
    process.exit(1);
  });
}

export default app;


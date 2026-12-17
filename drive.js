// Google Drive uploads for the registration form (video and PPT).
// The target folders live in a personal "My Drive", where a service account
// has no storage of its own, so this acts as the folder owner through an
// OAuth2 refresh token. Get one with: node scripts/get-drive-token.mjs
import fs from "fs";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const API = "https://www.googleapis.com/drive/v3";
const UPLOAD_API = "https://www.googleapis.com/upload/drive/v3";
const UPLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const API_TIMEOUT_MS = 20_000;

const DEFAULT_FOLDERS = {
  ppt: "1rmfUUgy2bWtF7IvlVJWKGm73ch5C85dS",
  video: "1vvntyDD5_pseQ0f58WEKijGWtytdjtpt",
};

// Test-only record of uploads and deletes made while SKIP_AUTOLISTEN=1,
// when Google is never contacted (same pattern as mailer.js).
export const testDriveUploads = [];
export const testDriveDeletes = [];

export function folderId(kind) {
  const fromEnv = kind === "ppt" ? process.env.GOOGLE_DRIVE_PPT_FOLDER_ID : process.env.GOOGLE_DRIVE_VIDEO_FOLDER_ID;
  return fromEnv || DEFAULT_FOLDERS[kind];
}

export function isDriveConfigured() {
  if (process.env.SKIP_AUTOLISTEN === "1") return true;
  return Boolean(
    process.env.GOOGLE_DRIVE_CLIENT_ID &&
    process.env.GOOGLE_DRIVE_CLIENT_SECRET &&
    process.env.GOOGLE_DRIVE_REFRESH_TOKEN
  );
}

async function getAccessToken() {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_DRIVE_CLIENT_ID,
      client_secret: process.env.GOOGLE_DRIVE_CLIENT_SECRET,
      refresh_token: process.env.GOOGLE_DRIVE_REFRESH_TOKEN,
      grant_type: "refresh_token",
    }),
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Google token request failed (${res.status}): ${data.error || "unknown"}`);
  return data.access_token;
}

async function assertOk(res, what) {
  if (res.ok) return res;
  const data = await res.json().catch(() => ({}));
  throw new Error(`Google Drive ${what} failed (${res.status}): ${data.error?.message || "unknown"}`);
}

export async function deleteDriveFile(fileId) {
  if (process.env.SKIP_AUTOLISTEN === "1") {
    testDriveDeletes.push(fileId);
    return;
  }
  try {
    const token = await getAccessToken();
    await assertOk(await fetch(`${API}/files/${fileId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    }), "delete");
  } catch (err) {
    console.error(`Could not delete Drive file ${fileId}:`, err.message);
  }
}

// Streams a file from disk into the folder for `kind` ("ppt" or "video"),
// makes it viewable by anyone with the link, and returns { id, link }.
export async function uploadToDrive({ filePath, name, mimeType, kind }) {
  if (process.env.SKIP_AUTOLISTEN === "1") {
    const id = `test-${kind}-${testDriveUploads.length + 1}`;
    testDriveUploads.push({ id, name, mimeType, kind, folder: folderId(kind) });
    return { id, link: `https://drive.google.com/file/d/${id}/view` };
  }

  const token = await getAccessToken();
  const { size } = await fs.promises.stat(filePath);

  const session = await assertOk(await fetch(`${UPLOAD_API}/files?uploadType=resumable&supportsAllDrives=true&fields=id,webViewLink`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json; charset=UTF-8",
      "X-Upload-Content-Type": mimeType,
      "X-Upload-Content-Length": String(size),
    },
    body: JSON.stringify({ name, parents: [folderId(kind)] }),
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  }), "upload start");

  const uploaded = await (await assertOk(await fetch(session.headers.get("location"), {
    method: "PUT",
    headers: { "Content-Type": mimeType, "Content-Length": String(size) },
    body: fs.createReadStream(filePath),
    duplex: "half",
    signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
  }), "upload")).json();

  try {
    await assertOk(await fetch(`${API}/files/${uploaded.id}/permissions?supportsAllDrives=true`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ role: "reader", type: "anyone" }),
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    }), "sharing");
  } catch (err) {
    await deleteDriveFile(uploaded.id);
    throw err;
  }

  return { id: uploaded.id, link: uploaded.webViewLink };
}

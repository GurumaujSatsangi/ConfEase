// One-time helper: prints a Google Drive refresh token for .env.
// 1. In Google Cloud Console, enable the Google Drive API.
// 2. Create an OAuth client of type "Desktop app".
// 3. Set the OAuth consent screen to "In production" (in "Testing", the
//    refresh token stops working after 7 days).
// 4. Put GOOGLE_DRIVE_CLIENT_ID and GOOGLE_DRIVE_CLIENT_SECRET in .env.
// 5. Run: node scripts/get-drive-token.mjs
//    Sign in with the Google account that owns the folders.
import http from "http";
import crypto from "crypto";
import dotenv from "dotenv";

dotenv.config();
const { GOOGLE_DRIVE_CLIENT_ID: clientId, GOOGLE_DRIVE_CLIENT_SECRET: clientSecret } = process.env;
if (!clientId || !clientSecret) {
  console.error("Set GOOGLE_DRIVE_CLIENT_ID and GOOGLE_DRIVE_CLIENT_SECRET in .env first.");
  process.exit(1);
}

const state = crypto.randomBytes(16).toString("hex");
let redirectUri;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, redirectUri);
  const code = url.searchParams.get("code");
  if (!code || url.searchParams.get("state") !== state) {
    res.end("Waiting for Google sign-in.");
    return;
  }
  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, grant_type: "authorization_code" }),
  });
  const data = await tokenRes.json();
  res.end("Done. You can close this tab and return to the terminal.");
  if (data.refresh_token) console.log(`\nAdd this line to .env:\nGOOGLE_DRIVE_REFRESH_TOKEN=${data.refresh_token}`);
  else console.error("No refresh token returned:", data.error || data);
  server.close();
});

server.listen(0, "127.0.0.1", () => {
  redirectUri = `http://127.0.0.1:${server.address().port}`;
  const authUrl = "https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "https://www.googleapis.com/auth/drive",
    access_type: "offline",
    prompt: "consent",
    state,
  });
  console.log("Open this link in your browser:\n\n" + authUrl);
});

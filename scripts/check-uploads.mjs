// Checks real Google Drive and Cloudinary uploads with the keys in .env.
// Uploads tiny files and deletes them again. Uses no database and no Redis.
// Run from the project folder: node scripts/check-uploads.mjs
import fs from "fs";
import os from "os";
import path from "path";
import dotenv from "dotenv";
import { v2 as cloudinary } from "cloudinary";
import { uploadToDrive, deleteDriveFile, isDriveConfigured } from "../drive.js";

dotenv.config();
delete process.env.SKIP_AUTOLISTEN; // that setting would fake Drive

let failed = false;
async function check(label, run) {
  try {
    await run();
    console.log(`OK    ${label}`);
  } catch (err) {
    failed = true;
    console.log(`FAIL  ${label}: ${err.message || err.error?.message || "unknown error"}`);
  }
}

const tmp = path.join(os.tmpdir(), `confease-check-${Date.now()}.txt`);
fs.writeFileSync(tmp, "ConfEase upload check");

if (!isDriveConfigured()) {
  failed = true;
  console.log("FAIL  Google Drive: set GOOGLE_DRIVE_CLIENT_ID, _CLIENT_SECRET and _REFRESH_TOKEN in .env");
} else {
  for (const [kind, label] of [["ppt", "Drive PPT folder"], ["video", "Drive video folder"]]) {
    await check(label, async () => {
      const file = await uploadToDrive({ filePath: tmp, name: "confease-check.txt", mimeType: "text/plain", kind });
      await deleteDriveFile(file.id);
    });
  }
}

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});
// 1x1 PNG
const pixel = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWpMIQAAAABJRU5ErkJggg==";
for (const [label, options] of [
  ["Cloudinary co-author photo", { folder: "co-author-photos", type: "upload" }],
  ["Cloudinary private report", { folder: "plagiarism-reports", type: "private" }],
]) {
  await check(label, async () => {
    const result = await cloudinary.uploader.upload(pixel, options);
    await cloudinary.uploader.destroy(result.public_id, { type: options.type, resource_type: "image" });
  });
}

fs.unlinkSync(tmp);
console.log(failed ? "\nSome checks failed." : "\nAll upload checks passed.");
process.exitCode = failed ? 1 : 0;

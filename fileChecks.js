// Content checks for uploaded files, plus ZIP reading for bulk reports.
import fs from "fs";
import yauzl from "yauzl";

// Duration in seconds from an MP4's moov/mvhd box, or null if the file
// isn't an MP4 or doesn't record its length.
export async function getMp4DurationSeconds(filePath) {
  const handle = await fs.promises.open(filePath, "r");
  try {
    const { size: fileSize } = await handle.stat();
    const read = async (position, length) => {
      const buf = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buf, 0, length, position);
      return bytesRead === length ? buf : null;
    };
    // Finds a child box of the given type between start and end.
    const findBox = async (type, start, end) => {
      let offset = start;
      while (offset + 8 <= end) {
        const header = await read(offset, 8);
        if (!header) return null;
        let size = header.readUInt32BE(0);
        let headerSize = 8;
        if (size === 1) {
          const large = await read(offset + 8, 8);
          if (!large) return null;
          size = Number(large.readBigUInt64BE(0));
          headerSize = 16;
        } else if (size === 0) {
          size = end - offset;
        }
        if (size < headerSize) return null;
        if (header.toString("latin1", 4, 8) === type) {
          return { start: offset + headerSize, end: Math.min(offset + size, end) };
        }
        offset += size;
      }
      return null;
    };

    if (!(await findBox("ftyp", 0, fileSize))) return null;
    const moov = await findBox("moov", 0, fileSize);
    const mvhd = moov && (await findBox("mvhd", moov.start, moov.end));
    if (!mvhd) return null;

    const version = (await read(mvhd.start, 1))?.[0];
    const body = await read(mvhd.start, version === 1 ? 32 : 20);
    if (!body) return null;
    const timescale = body.readUInt32BE(version === 1 ? 20 : 12);
    const duration = version === 1 ? Number(body.readBigUInt64BE(24)) : body.readUInt32BE(16);
    return timescale && duration ? duration / timescale : null;
  } finally {
    await handle.close();
  }
}

// Lists a ZIP's files. With `wanted`, also returns those entries' contents.
// Folders and macOS metadata are skipped; oversized entries get no data.
export function readZip(zipPath, { wanted = new Set(), maxEntryBytes, maxEntries = 1000 } = {}) {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (openErr, zip) => {
      if (openErr) return reject(openErr);
      const entries = [];
      const fail = (err) => { zip.close(); reject(err); };
      zip.on("error", reject);
      zip.on("end", () => resolve(entries));
      zip.on("entry", (entry) => {
        const fileName = entry.fileName;
        const baseName = fileName.split("/").pop();
        if (!baseName || baseName.startsWith(".") || fileName.startsWith("__MACOSX/")) return zip.readEntry();
        if (entries.length >= maxEntries) return fail(new Error("Too many files in the ZIP."));
        const item = { fileName, baseName, size: entry.uncompressedSize };
        entries.push(item);
        if (!wanted.has(fileName) || (maxEntryBytes && entry.uncompressedSize > maxEntryBytes)) return zip.readEntry();
        zip.openReadStream(entry, (streamErr, stream) => {
          if (streamErr) return fail(streamErr);
          const chunks = [];
          stream.on("data", (c) => chunks.push(c));
          stream.on("error", fail);
          stream.on("end", () => { item.data = Buffer.concat(chunks); zip.readEntry(); });
        });
      });
      zip.readEntry();
    });
  });
}

// "DB_AI_Report_0120 - Study of ..." -> 120
export function paperNumberFromReportName(baseName) {
  const match = baseName.match(/report[\s_-]*(\d{1,6})(?!\d)/i) || baseName.match(/^\D*?(\d{4})(?!\d)/);
  return match ? Number(match[1]) : null;
}

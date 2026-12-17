// Content checks for uploaded files, plus ZIP reading for bulk reports.
import yauzl from "yauzl";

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

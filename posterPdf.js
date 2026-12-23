// The printable poster for a registered paper: 2 ft wide x 3 ft tall, with a
// QR code that opens the paper's public online-poster page.
import path from "path";
import { createRequire } from "module";
import PDFDocument from "pdfkit";
import QRCode from "qrcode";

// DejaVu covers Greek, Cyrillic and maths symbols in paper titles, which the
// fonts built into PDF readers do not.
const fontDir = path.join(path.dirname(createRequire(import.meta.url).resolve("dejavu-fonts-ttf/package.json")), "ttf");
const REGULAR = path.join(fontDir, "DejaVuSansCondensed.ttf");
const BOLD = path.join(fontDir, "DejaVuSansCondensed-Bold.ttf");

const INCH = 72;
export const POSTER_WIDTH = 24 * INCH;
export const POSTER_HEIGHT = 36 * INCH;
const MARGIN = 1.5 * INCH;
const CONTENT_WIDTH = POSTER_WIDTH - 2 * MARGIN;
const QR_SIZE = 13.5 * INCH;
const HEADER_HEIGHT = 5.5 * INCH;
const BLUE = "#0d6efd";
const DARK = "#1b1f24";
const GREY = "#495057";

// Draws text centred in a box, at the largest size (up to maxSize) that fits.
// With oneLineMin, it is shrunk to stay on one line, and only wraps if that
// would make it smaller than oneLineMin.
function drawFitted(doc, text, { font, color, y, height, maxSize, minSize = 18, oneLineMin }) {
  doc.font(font);
  const options = { width: CONTENT_WIDTH, align: "center", lineGap: 4 };
  const oneLine = oneLineMin && doc.fontSize(oneLineMin).widthOfString(text) <= CONTENT_WIDTH;
  const longestWord = oneLine ? text : String(text).split(/\s+/).reduce((a, b) => (b.length > a.length ? b : a), "");
  let size = maxSize;
  for (; size > minSize; size -= 2) {
    doc.fontSize(size);
    if (doc.heightOfString(text, options) <= height && doc.widthOfString(longestWord) <= CONTENT_WIDTH) break;
  }
  doc.fontSize(size);
  const used = Math.min(doc.heightOfString(text, options), height);
  doc.fillColor(color).text(text, MARGIN, y + (height - used) / 2, { ...options, height, ellipsis: true });
}

function drawQr(doc, url, x, y, size) {
  const { modules } = QRCode.create(url, { errorCorrectionLevel: "Q" });
  // The white border of 4 modules is what scanners need around the code.
  const cell = size / (modules.size + 8);
  doc.rect(x, y, size, size).fill("#ffffff");
  for (let row = 0; row < modules.size; row++) {
    for (let col = 0; col < modules.size; col++) {
      if (modules.get(row, col)) doc.rect(x + (col + 4) * cell, y + (row + 4) * cell, cell, cell);
    }
  }
  doc.fill("#000000");
}

// Returns a readable PDF stream.
export function createPosterPdf({ conferenceTitle, paperId, title, authors, track, url }) {
  const doc = new PDFDocument({
    size: [POSTER_WIDTH, POSTER_HEIGHT],
    margin: 0,
    info: { Title: `Paper ${paperId} - ${title}` },
  });

  doc.rect(0, 0, POSTER_WIDTH, HEADER_HEIGHT).fill(BLUE);
  drawFitted(doc, conferenceTitle, { font: BOLD, color: "#ffffff", y: 0.75 * INCH, height: HEADER_HEIGHT - 1.5 * INCH, maxSize: 110, oneLineMin: 50 });

  let y = HEADER_HEIGHT + 0.7 * INCH;
  const block = (text, height, style) => {
    drawFitted(doc, text, { ...style, y, height });
    y += height;
  };
  block(`Paper ID: ${paperId}`, 1.3 * INCH, { font: BOLD, color: BLUE, maxSize: 70 });
  y += 0.2 * INCH;
  block(title, 5.2 * INCH, { font: BOLD, color: DARK, maxSize: 92 });
  y += 0.3 * INCH;
  // Non-breaking spaces keep each name on one line.
  block(authors.map((name) => name.replace(/\s+/g, "\u00a0")).join(", "), 2.7 * INCH, { font: REGULAR, color: DARK, maxSize: 56 });
  if (track) block(/^track\b/i.test(track) ? track : `Track: ${track}`, 1.7 * INCH, { font: REGULAR, color: GREY, maxSize: 46 });

  const qrTop = POSTER_HEIGHT - QR_SIZE - 3.1 * INCH;
  drawQr(doc, url, (POSTER_WIDTH - QR_SIZE) / 2, qrTop, QR_SIZE);
  drawFitted(doc, "Scan to watch the presentation and meet the authors", { font: BOLD, color: DARK, y: qrTop + QR_SIZE, height: 1.1 * INCH, maxSize: 48 });
  drawFitted(doc, url, { font: REGULAR, color: GREY, y: qrTop + QR_SIZE + 1.1 * INCH, height: 0.7 * INCH, maxSize: 30 });

  doc.end();
  return doc;
}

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

// Greek letters are symbols in a title (α-rhythm, µm), and their capitals
// would read as different letters.
export const upperCase = (text) => text.replace(/[^\p{Script=Greek}µ]+/gu, (part) => part.toUpperCase());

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
function drawFitted(doc, text, { font, color, y, height, maxSize, minSize = 18, oneLineMin, x = MARGIN, width = CONTENT_WIDTH }) {
  doc.font(font);
  const options = { width, align: "center", lineGap: 4 };
  const oneLine = oneLineMin && doc.fontSize(oneLineMin).widthOfString(text) <= width;
  const longestWord = oneLine ? text : String(text).split(/\s+/).reduce((a, b) => (b.length > a.length ? b : a), "");
  let size = maxSize;
  for (; size > minSize; size -= 2) {
    doc.fontSize(size);
    if (doc.heightOfString(text, options) <= height && doc.widthOfString(longestWord) <= width) break;
  }
  doc.fontSize(size);
  const used = Math.min(doc.heightOfString(text, options), height);
  doc.fillColor(color).text(text, x, y + (height - used) / 2, { ...options, height, ellipsis: true });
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

// The Track sheet: every online poster of one Track as a card with its QR
// code, on a 7 ft wide x 3 ft tall page.
export const SHEET_WIDTH = 84 * INCH;
export const SHEET_HEIGHT = 36 * INCH;
export const SHEET_MAX_CARDS = 16;
const SHEET_MARGIN = 1.5 * INCH;
const SHEET_HEADER = 6 * INCH;
const CARD_GAP = 0.9 * INCH;
const CARD_PADDING = 0.55 * INCH;
// Two rows of cards on every page.
const CARD_HEIGHT = (SHEET_HEIGHT - SHEET_HEADER - 2 * SHEET_MARGIN - CARD_GAP) / 2;

// Each Track gets the next colour, so neighbouring Tracks never match.
export const TRACK_COLORS = [
  { main: "#0b5ed7", tint: "#eaf2ff" }, // blue
  { main: "#e8590c", tint: "#fff1e6" }, // orange
  { main: "#2b8a3e", tint: "#ebf8ee" }, // green
  { main: "#7b2cbf", tint: "#f5ebfd" }, // purple
  { main: "#c2255c", tint: "#fdebf2" }, // pink
  { main: "#0b7285", tint: "#e6f7fa" }, // teal
];

// Where everything goes inside a card: Paper ID, then the QR code, then the
// title and authors, all centred.
function cardLayout(width) {
  const qrSize = 6.6 * INCH;
  const qrTop = CARD_PADDING + 0.95 * INCH;
  const textTop = qrTop + qrSize + 0.35 * INCH;
  return {
    qr: { x: (width - qrSize) / 2, y: qrTop, size: qrSize },
    text: { x: CARD_PADDING, y: textTop, width: width - 2 * CARD_PADDING, height: CARD_HEIGHT - CARD_PADDING - textTop },
  };
}

// Non-breaking spaces keep a name on one line. Very long names may wrap, so
// that one of them does not shrink the text of the whole Track.
function sheetAuthorName(name) {
  const text = upperCase(name.trim().replace(/\s+/g, " "));
  return text.length <= 26 ? text.replaceAll(" ", "\u00a0") : text;
}

function paperTextBlocks(doc, paper, { width }, scale) {
  return [
    { text: upperCase(paper.title), font: BOLD, size: 30 * scale, color: DARK, after: 14 * scale },
    { text: paper.authors.map(sheetAuthorName).join(", "), font: REGULAR, size: 24 * scale, color: GREY, after: 0 },
  ].map((block) => {
    doc.font(block.font).fontSize(block.size);
    const options = { width, align: "center", lineGap: 3 * scale };
    return {
      ...block, options, height: doc.heightOfString(block.text, options),
      // Checked per word, with the space after it as pdfkit counts it: a word
      // that is too wide would be split in two.
      fits: block.text.split(/[ \t\n]+/).every((word) => doc.widthOfString(`${word} `) <= width),
    };
  });
}

// The largest text size at which every paper fits its card, so that all the
// cards of a Track use the same size.
function sharedTextScale(doc, papers, box) {
  const fits = (paper, scale) => {
    const blocks = paperTextBlocks(doc, paper, box, scale);
    return blocks.every((block) => block.fits) && blocks.reduce((sum, block) => sum + block.height + block.after, 0) <= box.height;
  };
  let scale = 1.3;
  for (const paper of papers) while (scale > 0.5 && !fits(paper, scale)) scale -= 0.02;
  return scale;
}

function drawCard(doc, paper, { x, y, width, color, layout, scale }) {
  doc.roundedRect(x, y, width, CARD_HEIGHT, 22).fillAndStroke(color.tint, color.main);
  doc.font(BOLD).fontSize(44).fillColor(color.main)
    .text(`Paper ID: ${paper.paperId}`, x + CARD_PADDING, y + CARD_PADDING, { width: width - 2 * CARD_PADDING, align: "center", lineBreak: false });

  const { qr, text } = layout;
  drawQr(doc, paper.url, x + qr.x, y + qr.y, qr.size);
  doc.rect(x + qr.x, y + qr.y, qr.size, qr.size).stroke(color.main);

  let top = y + text.y;
  const bottom = top + text.height;
  for (const block of paperTextBlocks(doc, paper, text, scale)) {
    if (bottom - top < block.size) break;
    doc.font(block.font).fontSize(block.size).fillColor(block.color)
      .text(block.text, x + text.x, top, { ...block.options, height: bottom - top + 1, ellipsis: true });
    top += block.height + block.after;
  }
}

// Returns a readable PDF stream. One page holds up to SHEET_MAX_CARDS papers;
// a bigger Track is shared evenly between as few pages as possible.
export function createTrackSheetPdf({ track, papers, colorIndex = 0 }) {
  const color = TRACK_COLORS[colorIndex % TRACK_COLORS.length];
  const doc = new PDFDocument({
    size: [SHEET_WIDTH, SHEET_HEIGHT],
    margin: 0,
    autoFirstPage: false,
    info: { Title: `${track} - Virtual Posters` },
  });
  const pageCount = Math.max(1, Math.ceil(papers.length / SHEET_MAX_CARDS));
  const perPage = Math.ceil(papers.length / pageCount);
  const columns = Math.max(4, Math.ceil(perPage / 2));
  const cardWidth = (SHEET_WIDTH - 2 * SHEET_MARGIN - (columns - 1) * CARD_GAP) / columns;
  const layout = cardLayout(cardWidth);
  const scale = sharedTextScale(doc, papers, layout.text);

  for (let page = 0; page < pageCount; page++) {
    doc.addPage();
    doc.rect(0, 0, SHEET_WIDTH, SHEET_HEADER).fill(color.main);
    const heading = { x: SHEET_MARGIN, width: SHEET_WIDTH - 2 * SHEET_MARGIN, color: "#ffffff" };
    drawFitted(doc, track, { ...heading, font: BOLD, y: 0.6 * INCH, height: 2.9 * INCH, maxSize: 130, oneLineMin: 60 });
    drawFitted(doc, "Virtual Posters", { ...heading, font: REGULAR, y: 3.7 * INCH, height: 1.6 * INCH, maxSize: 84 });

    const cards = papers.slice(page * perPage, (page + 1) * perPage);
    doc.lineWidth(3);
    cards.forEach((paper, index) => {
      const row = Math.floor(index / columns);
      // A row that is not full is centred.
      const inRow = Math.min(columns, cards.length - row * columns);
      const rowWidth = inRow * cardWidth + (inRow - 1) * CARD_GAP;
      drawCard(doc, paper, {
        x: (SHEET_WIDTH - rowWidth) / 2 + (index % columns) * (cardWidth + CARD_GAP),
        y: SHEET_HEADER + SHEET_MARGIN + row * (CARD_HEIGHT + CARD_GAP),
        width: cardWidth, color, layout, scale,
      });
    });
  }

  doc.end();
  return doc;
}

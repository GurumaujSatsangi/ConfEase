// The Book of Abstracts of a conference, as a PDF or a Word document: a cover,
// the contents, then every paper on a page of its own.
//
// book = { conferenceTitle, dates, papers: [{ paperId, title, track, abstract,
//          authors: [{ name, affiliation, photo }] }] }
// Papers are printed in the order given; photo is a JPEG/PNG Buffer or null.
import path from "path";
import { createRequire } from "module";
import { buffer as streamToBuffer } from "node:stream/consumers";
import PDFDocument from "pdfkit";
import { ZipArchive } from "archiver";
import { upperCase } from "./posterPdf.js";

// ---------------------------------------------------------------- the text

// Written in capitals even when the text around them is put in sentence case.
// Left out: those that are also ordinary words, such as IT, US, WHO and LED.
const ACRONYMS = new Set(("AI ML DL NLP IOT CNN RNN LSTM GAN GPU CPU API SQL GIS GPS UAV EEG ECG EMG MRI FMRI CT DNA RNA PCR HIV UN UK USA EU " +
  "UNESCO UNICEF ICT NEP SDG SDGS COVID SARS UV IR XRD SEM TEM FTIR NMR HPLC PH PV AC DC RF PCB VLSI FPGA SVM PCA KNN ANN DNN BERT GPT LLM LLMS " +
  "IEEE ISO NGO GDP CSR HR MSME DEI DSC AQI BMI").split(" "));
const PROPER = new Map(("India Indian Indians Bharat Hindi Sanskrit English Urdu Tamil Bengali Hindu Hinduism Buddhist Buddhism Jain Jainism Sikh Christian Islamic Muslim " +
  "Vedic Vedas Veda Vedanta Upanishad Upanishads Upanishadic Bhagavad Gita Krishna Rama Buddha Patanjali Yoga-Sutra Radhasoami Dayalbagh Agra Delhi Mumbai Uttar Pradesh " +
  "Asia Asian Africa African Europe European America American China Chinese Japan Japanese Germany German France French Greek Western Bayesian Gaussian Markov Fourier " +
  "Boolean Euclidean Newtonian Python Java Google Facebook Twitter Windows Android Linux IoT").split(" ").map((word) => [word.toLowerCase(), word]));

const ABBREVIATION = /(?:\b(?:e\.\s?g|i\.\s?e|et al|etc|vs|cf|figs?|eqs?|nos?|dr|prof|mr|mrs|ms|st|approx|viz|resp|ca|sec|ref)\.|\b\p{L}\.|\.\.\.|…)["'’”)\]]*\s+$/iu;
const upperFirst = (word) => word.charAt(0).toUpperCase() + word.slice(1);

// Capitalises the start of every sentence, and leaves words such as pH, mRNA
// and iPhone, and the word after an abbreviation, as they are.
function capitaliseSentences(text) {
  return text.replace(/(^["'“‘([]*|[.!?]["'’”)\]]*\s+["'“‘(]*)(\p{Ll}[\p{L}]*)/gu, (match, before, word, offset) => {
    if (/^\p{Ll}{1,2}\p{Lu}/u.test(word)) return match;
    if (offset > 0 && ABBREVIATION.test(text.slice(0, offset) + before.replace(/["'“‘(]+$/, ""))) return match;
    return before + upperFirst(word);
  });
}

// "caps" for text typed in capitals, "title" for text With Every Word Like
// This, null for ordinary text.
function casingProblem(text) {
  const letters = text.match(/\p{L}/gu) || [];
  const capitals = text.match(/\p{Lu}/gu) || [];
  if (letters.length >= 30 && capitals.length / letters.length > 0.7) return "caps";
  const words = text.match(/\p{L}{5,}/gu) || [];
  if (words.length >= 15 && words.filter((word) => /^\p{Lu}/u.test(word)).length / words.length > 0.8) return "title";
  return null;
}

function toSentenceCase(text, problem) {
  // An abbreviation given in brackets, "NEURAL NETWORKS (XNN)", is kept.
  const acronyms = new Set(ACRONYMS);
  for (const [, word] of text.matchAll(/\(([\p{Lu}\p{N}]{2,7})s?\)/gu)) acronyms.add(word);
  return text.replace(/[\p{L}\p{N}]+(?:['’]\p{L}+)?/gu, (word) => {
    const proper = PROPER.get(word.toLowerCase());
    if (proper) return proper;
    if (problem === "title" && /\p{L}.*\p{Lu}/u.test(word)) return word;
    if (acronyms.has(word.toUpperCase()) && /^\p{Lu}+$/u.test(word)) return word === "PH" ? "pH" : word;
    if (/\p{N}/u.test(word) && word.length <= 8) return word;
    return word === "I" ? word : word.toLowerCase();
  }).replace(/\b(dr|prof|mr|mrs|ms)\. ?(\p{L})/gu, (match, title, initial) => `${upperFirst(title)}. ${initial.toUpperCase()}`);
}

const KEYWORDS = /(^|\n|[.;!?)\]"”]\s*|\s)(?:key\s?-?\s?words?(?:\s+and\s+phrases)?|index\s+terms)\s*(?:[:–—-]+\s*|\n\s*)/giu;

function tidy(text) {
  return String(text ?? "").normalize("NFC")
    .replace(/\r\n?|\u2028|\u2029/g, "\n")
    // Joined letters and invisible characters that come with text copied out of a PDF.
    .replace(/\uFB00/g, "ff").replace(/\uFB01/g, "fi").replace(/\uFB02/g, "fl").replace(/\uFB03/g, "ffi").replace(/\uFB04/g, "ffl")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u200B\u2060\uFEFF\uFFFE\uFFFF]/g, "")
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "")
    .replace(/[^\S\n]+/g, " ").replace(/ ?\n ?/g, "\n").trim();
}
const oneLine = (text) => tidy(text).replace(/\s+/g, " ");

// Splits an abstract into paragraphs and keywords, and corrects its casing.
// recased says that capitals were removed, which can lower-case a name.
export function cleanAbstract(raw) {
  let text = tidy(raw).replace(/^abstract\s*(?:[:.–—-]+\s*|\n+)/i, "").replace(/^ABSTRACT\s+/, "");
  let keywords = [];
  const match = [...text.matchAll(KEYWORDS)].pop();
  if (match) {
    const start = match.index + match[1].trimEnd().length;
    const rest = text.slice(match.index + match[0].length);
    const end = rest.search(/\n\s*\n|\n(?=abstract\b|introduction\b)/i);
    let list = end < 0 ? rest : rest.slice(0, end);
    if (list.length > 400) list = list.split("\n")[0];
    const remaining = `${text.slice(0, start)}\n${rest.slice(list.length)}`.trim();
    if (remaining && list.trim() && list.length <= 400) {
      text = remaining.replace(/^abstract\s*(?:[:.–—-]+\s*|\n+)/i, "");
      keywords = list.split(/[;,•·|\n]+/).map((item) => item.replace(/\s+/g, " ").trim().replace(/^(?:and\s+)/i, "").replace(/\.$/, "")).filter(Boolean);
    }
  }

  // Text copied out of a PDF has a line break at the end of every line; in
  // other text a line break starts a new paragraph.
  const lines = text.split(/\n+/);
  const midSentence = lines.slice(0, -1).filter((line) => !/[.!?:;]["'’”)\]]*$/.test(line)).length;
  const wrapped = lines.length > 3 && midSentence > (lines.length - 1) / 2;
  let paragraphs = text.split(wrapped ? /\n{2,}/ : /\n+/)
    .map((p) => p.replace(/(\p{L}-)\n(?=\p{Ll})/gu, "$1").replace(/\s+/g, " ").replace(/ +([,.;:!?)])(?!\d)/g, "$1").replace(/\( +/g, "(").trim()).filter(Boolean);

  const problem = casingProblem(paragraphs.join(" "));
  if (problem) paragraphs = paragraphs.map((p) => toSentenceCase(p, problem));
  paragraphs = paragraphs.map(capitaliseSentences);

  const shouted = casingProblem(keywords.join(" ")) === "caps" || (problem === "caps" && keywords.every((k) => k === k.toUpperCase()));
  keywords = keywords.map((k) => (shouted ? toSentenceCase(k, "caps") : k)).map((k) => (/^\p{Ll}{1,2}\p{Lu}/u.test(k) ? k : upperFirst(k)));
  return { paragraphs, keywords, recased: Boolean(problem) };
}

// Everything both formats print, ready to lay out.
function prepare(book) {
  return {
    conferenceTitle: oneLine(book.conferenceTitle),
    dates: oneLine(book.dates),
    papers: book.papers.map((paper) => {
      const affiliations = [];
      const authors = paper.authors.map((author) => {
        const affiliation = oneLine(author.affiliation);
        let mark = 0;
        if (affiliation) {
          mark = affiliations.findIndex((a) => a.toLowerCase() === affiliation.toLowerCase()) + 1;
          if (!mark) mark = affiliations.push(affiliation);
        }
        return { name: upperCase(oneLine(author.name)), mark, photo: author.photo || null };
      });
      // Numbers are only needed to tell affiliations or authors apart.
      if (affiliations.length === 1 && authors.every((author) => author.mark)) authors.forEach((author) => { author.mark = 0; });
      const numbered = authors.some((author) => author.mark);
      return {
        paperId: oneLine(paper.paperId), title: upperCase(oneLine(paper.title)), track: oneLine(paper.track),
        authors, affiliations, numbered, ...cleanAbstract(paper.abstract),
      };
    }),
  };
}

const BOOK_NAME = "Book of Abstracts";
const PHOTOS_PER_ROW = 5;
const rowsOf = (list, size) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));

// ----------------------------------------------------------------- the PDF

const CM = 72 / 2.54;
const PAGE = { width: 21 * CM, height: 29.7 * CM };
const MARGIN = 2.5 * CM;
const WIDTH = PAGE.width - 2 * MARGIN;
const BOTTOM = PAGE.height - MARGIN;
const PHOTO = { width: 2.5 * CM, height: 3.05 * CM };

// Times is built into every PDF reader but has Western European letters only;
// a word with any other letter or symbol is set in DejaVu Serif.
const fontDir = path.join(path.dirname(createRequire(import.meta.url).resolve("dejavu-fonts-ttf/package.json")), "ttf");
const FONTS = {
  regular: ["Times-Roman", path.join(fontDir, "DejaVuSerifCondensed.ttf")],
  bold: ["Times-Bold", path.join(fontDir, "DejaVuSerifCondensed-Bold.ttf")],
  italic: ["Times-Italic", path.join(fontDir, "DejaVuSerifCondensed-Italic.ttf")],
};
const IN_TIMES = /^[\u0020-\u007E\u00A0-\u00FF€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ]*$/;

function setFont(doc, piece) {
  const times = IN_TIMES.test(piece.text);
  doc.font(FONTS[piece.style][times ? 0 : 1]).fontSize(piece.size * (times ? 1 : 0.9));
}
function widthOf(doc, piece) {
  setFont(doc, piece);
  return doc.widthOfString(piece.text);
}

// segments: [{ text, style, size, rise }]. A segment that does not start with
// a space continues the word before it. Returns lines of words.
function breakLines(doc, segments, width) {
  const words = [];
  let joined = false;
  for (const segment of segments) {
    for (const part of segment.text.split(/( +)/)) {
      if (!part) continue;
      if (part.trim() === "") { joined = false; continue; }
      const piece = { ...segment, text: part };
      piece.width = widthOf(doc, piece);
      if (joined) words.at(-1).push(piece);
      else words.push([piece]);
      joined = true;
    }
  }
  const lines = [];
  let line = { words: [], width: 0 };
  const space = widthOf(doc, { ...segments[0], text: " " });
  for (let word of words) {
    let size = word.reduce((sum, piece) => sum + piece.width, 0);
    // A word wider than the line, such as a long link, is cut.
    while (size > width && word.length === 1 && word[0].text.length > 1) {
      if (line.words.length) { lines.push(line); line = { words: [], width: 0 }; }
      let count = word[0].text.length - 1;
      while (count > 1 && widthOf(doc, { ...word[0], text: word[0].text.slice(0, count) }) > width) count--;
      const head = { ...word[0], text: word[0].text.slice(0, count) };
      lines.push({ words: [[{ ...head, width: widthOf(doc, head) }]], width: widthOf(doc, head) });
      const tail = { ...word[0], text: word[0].text.slice(count) };
      word = [{ ...tail, width: widthOf(doc, tail) }];
      size = word[0].width;
    }
    if (line.words.length && line.width + space + size > width) { lines.push(line); line = { words: [], width: 0 }; }
    line.width += (line.words.length ? space : 0) + size;
    line.words.push(word);
  }
  if (line.words.length) lines.push(line);
  return { lines, space };
}

function drawLine(doc, line, { x, y, width, align, space, last }) {
  const gaps = line.words.length - 1;
  const justify = align === "justify" && !last && gaps > 0;
  const gap = space + (justify ? (width - line.width) / gaps : 0);
  let left = x + (align === "center" ? (width - line.width) / 2 : 0);
  for (const [i, word] of line.words.entries()) {
    for (const [j, piece] of word.entries()) {
      setFont(doc, piece);
      // The space is drawn too, so that copied text keeps its words apart.
      const text = j === word.length - 1 && i < gaps ? `${piece.text} ` : piece.text;
      doc.fillColor("#000000").text(text, left, y - (piece.rise || 0), { lineBreak: false, baseline: "alphabetic" });
      left += piece.width;
    }
    left += gap;
  }
}

export async function createAbstractBookPdf(input) {
  return (await renderPdf(prepare(input))).pdf;
}

async function renderPdf(book) {
  const doc = new PDFDocument({
    size: [PAGE.width, PAGE.height], margin: 0, autoFirstPage: false, bufferPages: true,
    info: { Title: `${book.conferenceTitle} - ${BOOK_NAME}` },
  });
  const pdf = streamToBuffer(doc);
  let y = 0;

  const addPage = () => { doc.addPage(); y = MARGIN; };
  // Draws a paragraph from y on, going to a new page when this one is full.
  const paragraph = (segments, { align = "justify", lineHeight = 1.2, after = 0, x = MARGIN, width = WIDTH, paged = true } = {}) => {
    const { lines, space } = breakLines(doc, segments, width);
    const height = Math.max(...segments.map((s) => (s.rise ? 0 : s.size))) * lineHeight;
    lines.forEach((line, i) => {
      if (paged && y + height > BOTTOM) addPage();
      drawLine(doc, line, { x, y: y + height * 0.78, width, align, space, last: i === lines.length - 1 });
      y += height;
    });
    y += after;
  };
  const text = (value, size, style = "regular") => [{ text: value, size, style }];

  // Cover
  addPage();
  doc.lineWidth(1.5).rect(1.5 * CM, 1.5 * CM, PAGE.width - 3 * CM, PAGE.height - 3 * CM).stroke("#000000");
  doc.lineWidth(0.5).rect(1.65 * CM, 1.65 * CM, PAGE.width - 3.3 * CM, PAGE.height - 3.3 * CM).stroke("#000000");
  y = 9 * CM;
  paragraph(text(BOOK_NAME.toUpperCase(), 26, "bold"), { align: "center", after: 14 });
  doc.lineWidth(1).moveTo(PAGE.width / 2 - 3 * CM, y).lineTo(PAGE.width / 2 + 3 * CM, y).stroke("#000000");
  y += 24;
  paragraph(text(book.conferenceTitle, 22, "bold"), { align: "center", after: 12 });
  if (book.dates) paragraph(text(book.dates, 14), { align: "center" });

  // The contents pages are laid out now and drawn last, once the page of
  // every paper is known.
  const entries = [];
  let track = null;
  for (const [index, paper] of book.papers.entries()) {
    if (paper.track && paper.track !== track) entries.push({ heading: paper.track });
    track = paper.track;
    entries.push({ index, paper });
  }
  const idWidth = 1.5 * CM, titleWidth = WIDTH - idWidth - 1.2 * CM;
  const contents = [[]];
  let used = 40;
  for (const [i, entry] of entries.entries()) {
    const names = entry.paper?.authors.map((a) => a.name).join(", ");
    entry.height = entry.heading
      ? 10 + breakLines(doc, text(entry.heading, 12, "bold"), WIDTH).lines.length * 14.4 + 6
      : breakLines(doc, text(entry.paper.title, 10.5), titleWidth).lines.length * 12.6 + breakLines(doc, text(names || " ", 9.5, "italic"), titleWidth).lines.length * 11.4 + 7;
    // A heading is never left alone at the end of a page.
    const next = entry.heading && entries[i + 1] ? 45 : 0;
    if (used + entry.height + next > BOTTOM - MARGIN) { contents.push([]); used = 0; }
    contents.at(-1).push(entry);
    used += entry.height;
  }
  for (let i = 0; i < contents.length; i++) addPage();

  // Papers
  const pageOf = [];
  for (const [index, paper] of book.papers.entries()) {
    addPage();
    pageOf[index] = doc.bufferedPageRange().count;
    doc.addNamedDestination(`paper-${index}`);
    doc.outline.addItem(`${paper.paperId}  ${paper.title}`);

    paragraph(text([`Paper ID: ${paper.paperId}`, paper.track].filter(Boolean).join("  |  "), 9.5, "italic"), { align: "center", after: 10 });
    paragraph(text(paper.title, 14, "bold"), { align: "center", after: 9 });
    paragraph(paper.authors.flatMap((author, i) => [
      // Non-breaking spaces keep a name on one line.
      { text: `${i ? " " : ""}${author.name.length <= 40 ? author.name.replaceAll(" ", "\u00a0") : author.name}`, size: 11.5, style: "bold" },
      ...(author.mark ? [{ text: String(author.mark), size: 7.5, style: "bold", rise: 4 }] : []),
      ...(i < paper.authors.length - 1 ? [{ text: ",", size: 11.5, style: "bold" }] : []),
    ]), { align: "center", after: 4 });
    paper.affiliations.forEach((affiliation, i) => {
      paragraph([...(paper.numbered ? [{ text: String(i + 1), size: 7, style: "italic", rise: 3.5 }] : []), { text: affiliation, size: 10.5, style: "italic" }], { align: "center" });
    });
    y += 9;

    const pictured = [];
    for (const author of paper.authors) {
      if (!author.photo) continue;
      try {
        pictured.push({ author, image: doc.openImage(author.photo) });
      } catch (err) {
        console.error(`Photo left out of the abstract book (paper ${paper.paperId}):`, err.message);
      }
    }
    for (const row of rowsOf(pictured, PHOTOS_PER_ROW)) {
      const cell = WIDTH / PHOTOS_PER_ROW;
      if (y + PHOTO.height + 30 > BOTTOM) addPage();
      const top = y;
      let lowest = y;
      row.forEach(({ author, image }, i) => {
        const x = MARGIN + (WIDTH - row.length * cell) / 2 + i * cell;
        const left = x + (cell - PHOTO.width) / 2;
        doc.save().rect(left, top, PHOTO.width, PHOTO.height).clip()
          .image(image, left, top, { cover: [PHOTO.width, PHOTO.height], align: "center", valign: "center" }).restore();
        doc.lineWidth(0.5).rect(left, top, PHOTO.width, PHOTO.height).stroke("#000000");
        y = top + PHOTO.height + 4;
        paragraph(text(author.name, 8), { align: "center", x: x + 3, width: cell - 6, paged: false });
        lowest = Math.max(lowest, y);
      });
      y = lowest + 8;
    }

    if (y + 45 > BOTTOM) addPage();
    y += 4;
    paragraph(text("Abstract", 12, "bold"), { align: "center", after: 5 });
    for (const p of paper.paragraphs.length ? paper.paragraphs : ["Abstract not available."]) paragraph(text(p, 11), { lineHeight: 1.28, after: 6 });
    if (paper.keywords.length) {
      y += 3;
      paragraph([{ text: "Keywords:", size: 11, style: "bold" }, { text: ` ${paper.keywords.join(", ")}`, size: 11, style: "italic" }], { lineHeight: 1.28 });
    }
  }

  // Contents
  for (const [i, page] of contents.entries()) {
    doc.switchToPage(1 + i);
    y = MARGIN;
    if (i === 0) paragraph(text("CONTENTS", 14, "bold"), { align: "center", after: 16, paged: false });
    for (const entry of page) {
      if (entry.heading) {
        y += 10;
        paragraph(text(entry.heading, 12, "bold"), { align: "left", after: 6, paged: false });
        continue;
      }
      const top = y;
      const at = { align: "left", x: MARGIN + idWidth, width: titleWidth, paged: false };
      paragraph(text(entry.paper.paperId, 10.5), { ...at, x: MARGIN, width: idWidth });
      y = top;
      paragraph(text(entry.paper.title, 10.5), at);
      paragraph(text(entry.paper.authors.map((a) => a.name).join(", ") || " ", 9.5, "italic"), { ...at, after: 7 });
      const bottom = y;
      const number = { text: String(pageOf[entry.index]), size: 10.5, style: "regular" };
      drawLine(doc, { words: [[{ ...number, width: widthOf(doc, number) }]], width: 0 }, { x: MARGIN + WIDTH - widthOf(doc, number), y: top + 12.6 * 0.78, width: 0, align: "left", space: 0 });
      doc.goTo(MARGIN, top, WIDTH, bottom - top - 7, `paper-${entry.index}`);
      y = bottom;
    }
  }

  // Running head and page number, on every page but the cover
  const { count } = doc.bufferedPageRange();
  const head = MARGIN - 0.75 * CM;
  const name = text(BOOK_NAME, 9, "italic");
  const nameWidth = widthOf(doc, name[0]);
  for (let page = 1; page < count; page++) {
    doc.switchToPage(page);
    const title = breakLines(doc, text(book.conferenceTitle, 9, "italic"), WIDTH - nameWidth - 20);
    drawLine(doc, title.lines[0], { x: MARGIN, y: head, width: WIDTH, align: "left", space: title.space });
    drawLine(doc, { words: [[{ ...name[0], width: nameWidth }]], width: nameWidth }, { x: MARGIN + WIDTH - nameWidth, y: head, width: nameWidth, align: "left", space: 0 });
    doc.lineWidth(0.5).moveTo(MARGIN, head + 5).lineTo(MARGIN + WIDTH, head + 5).stroke("#000000");
    y = PAGE.height - 1.6 * CM;
    paragraph(text(String(page + 1), 10), { align: "center", paged: false });
  }
  doc.end();
  return { pdf: await pdf, pageOf };
}

// ------------------------------------------------------- the Word document

const xml = (value) => String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const run = (value, props = "") => `<w:r>${props ? `<w:rPr>${props}</w:rPr>` : ""}<w:t xml:space="preserve">${xml(value)}</w:t></w:r>`;
const para = (style, content, props = "") => `<w:p><w:pPr><w:pStyle w:val="${style}"/>${props}</w:pPr>${content}</w:p>`;
const field = (code, shown, props = "") => {
  const rPr = props ? `<w:rPr>${props}</w:rPr>` : "";
  return `<w:r>${rPr}<w:fldChar w:fldCharType="begin"/></w:r><w:r>${rPr}<w:instrText xml:space="preserve"> ${code} </w:instrText></w:r>` +
    `<w:r>${rPr}<w:fldChar w:fldCharType="separate"/></w:r><w:r>${rPr}<w:t>${shown}</w:t></w:r><w:r>${rPr}<w:fldChar w:fldCharType="end"/></w:r>`;
};
const SUPERSCRIPT = '<w:vertAlign w:val="superscript"/>';
const twips = (points) => Math.round(points * 20);
const emu = (points) => Math.round(points * 12700);
const NAMESPACES = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
  'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"';
const HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

function wordStyles() {
  const style = (id, name, { size, bold, italic, align = "center", before = 0, after = 0, line = 240, extra = "", base = "Normal" }) =>
    `<w:style w:type="paragraph" w:customStyle="${name.startsWith("heading") ? 0 : 1}" w:styleId="${id}"><w:name w:val="${name}"/><w:basedOn w:val="${base}"/><w:qFormat/>` +
    `<w:pPr>${extra}<w:spacing w:before="${before * 20}" w:after="${after * 20}" w:line="${line}" w:lineRule="auto"/><w:jc w:val="${align}"/>${name === "heading 1" ? '<w:outlineLvl w:val="0"/>' : ""}</w:pPr>` +
    `<w:rPr>${bold ? "<w:b/><w:bCs/>" : ""}${italic ? "<w:i/><w:iCs/>" : ""}<w:sz w:val="${size * 2}"/><w:szCs w:val="${size * 2}"/></w:rPr></w:style>`;
  return `${HEADER}<w:styles ${NAMESPACES}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="Times New Roman" w:cs="Times New Roman"/><w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="en-GB"/></w:rPr></w:rPrDefault>` +
    `<w:pPrDefault><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>` +
    `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>` +
    `<w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:tblPr><w:tblInd w:w="0" w:type="dxa"/><w:tblCellMar><w:left w:w="60" w:type="dxa"/><w:right w:w="60" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>` +
    style("CoverTitle", "Cover Title", { size: 26, bold: true, before: 200, after: 18, extra: '<w:pBdr><w:bottom w:val="single" w:sz="8" w:space="10" w:color="000000"/></w:pBdr>' }) +
    style("CoverConference", "Cover Conference", { size: 22, bold: true, before: 10, after: 12 }) +
    style("CoverDates", "Cover Dates", { size: 14 }) +
    style("ContentsHeading", "Contents Heading", { size: 14, bold: true, after: 10 }) +
    style("ContentsTrack", "Contents Track", { size: 12, bold: true, align: "left", before: 10, after: 6, extra: "<w:keepNext/>" }) +
    style("ContentsPaper", "Contents Paper", { size: 10.5, align: "left", extra: `<w:keepNext/><w:keepLines/><w:tabs><w:tab w:val="left" w:pos="850"/><w:tab w:val="right" w:pos="${twips(WIDTH)}"/></w:tabs>` }) +
    style("ContentsAuthors", "Contents Authors", { size: 9.5, italic: true, align: "left", after: 7, extra: "<w:keepLines/>" }) +
    style("PaperInfo", "Paper Information", { size: 9.5, italic: true, after: 10 }) +
    style("Heading1", "heading 1", { size: 14, bold: true, after: 9 }) +
    style("Authors", "Authors", { size: 11.5, bold: true, after: 4 }) +
    style("Affiliation", "Affiliation", { size: 10.5, italic: true }) +
    style("Photo", "Author Photograph", { size: 8, after: 3 }) +
    style("AbstractHeading", "Abstract Heading", { size: 12, bold: true, before: 13, after: 5, extra: "<w:keepNext/>" }) +
    style("AbstractText", "Abstract Text", { size: 11, align: "both", after: 6, line: 268 }) +
    style("Keywords", "Keywords", { size: 11, align: "both", before: 3, line: 268 }) +
    "</w:styles>";
}

function imageType(data) {
  if (data[0] === 0xff && data[1] === 0xd8) return "jpeg";
  if (data.subarray(0, 4).toString("latin1") === "\x89PNG") return "png";
  return null;
}

export async function createAbstractBookDocx(input) {
  const book = prepare(input);
  // The page numbers in the contents are first filled in from the PDF; Word
  // works them out again when its fields are updated.
  const { pageOf } = await renderPdf(book);
  const media = [];
  const drawing = (photo, name) => {
    const type = imageType(photo);
    const id = media.push({ name: `image${media.length + 1}.${type}`, data: photo });
    const [cx, cy] = [emu(PHOTO.width), emu(PHOTO.height)];
    return `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${id}" name="Photo ${id}" descr="Photograph of ${xml(name)}"/>` +
      `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="${id}" name="Photo ${id}"/><pic:cNvPicPr/></pic:nvPicPr>` +
      `<pic:blipFill><a:blip r:embed="rIdImage${id}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
      `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:ln w="6350"><a:solidFill><a:srgbClr val="000000"/></a:solidFill></a:ln></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
  };

  const page = (extra) => `<w:sectPr>${extra}<w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1417" w:right="1417" w:bottom="1417" w:left="1417" w:header="800" w:footer="700" w:gutter="0"/>`;
  const border = ["top", "left", "bottom", "right"].map((side) => `<w:${side} w:val="double" w:sz="6" w:space="24" w:color="000000"/>`).join("");
  const body = [
    para("CoverTitle", run(BOOK_NAME.toUpperCase())),
    para("CoverConference", run(book.conferenceTitle)),
    para("CoverDates", run(book.dates)),
    `<w:p><w:pPr>${page("")}<w:pgBorders w:offsetFrom="page">${border}</w:pgBorders></w:sectPr></w:pPr></w:p>`,
    para("ContentsHeading", run("CONTENTS")),
  ];
  let track = null;
  for (const [i, paper] of book.papers.entries()) {
    if (paper.track && paper.track !== track) body.push(para("ContentsTrack", run(paper.track)));
    track = paper.track;
    body.push(para("ContentsPaper", `${run(paper.paperId)}<w:r><w:tab/></w:r><w:hyperlink w:anchor="paper_${i}">${run(paper.title)}</w:hyperlink><w:r><w:tab/></w:r>${field(`PAGEREF paper_${i} \\h`, pageOf[i])}`,
      `<w:ind w:left="850" w:right="700" w:hanging="850"/>`));
    body.push(para("ContentsAuthors", run(paper.authors.map((a) => a.name).join(", ")), `<w:ind w:left="850" w:right="700"/>`));
  }

  for (const [i, paper] of book.papers.entries()) {
    body.push(para("PaperInfo", run([`Paper ID: ${paper.paperId}`, paper.track].filter(Boolean).join("  |  ")), "<w:pageBreakBefore/>"));
    body.push(para("Heading1", `<w:bookmarkStart w:id="${i}" w:name="paper_${i}"/>${run(paper.title)}<w:bookmarkEnd w:id="${i}"/>`));
    body.push(para("Authors", paper.authors.map((author, j) =>
      run(author.name.length <= 40 ? author.name.replaceAll(" ", "\u00a0") : author.name) + (author.mark ? run(author.mark, SUPERSCRIPT) : "") + (j < paper.authors.length - 1 ? run(", ") : "")).join("")));
    paper.affiliations.forEach((affiliation, j) => body.push(para("Affiliation", (paper.numbered ? run(j + 1, SUPERSCRIPT) : "") + run(affiliation))));

    const pictured = paper.authors.filter((author) => author.photo && imageType(author.photo));
    const cell = twips(WIDTH / PHOTOS_PER_ROW);
    for (const row of rowsOf(pictured, PHOTOS_PER_ROW)) {
      // An empty line before each table also keeps Word from merging two rows of photos.
      body.push(para("Photo", ""));
      body.push(`<w:tbl><w:tblPr><w:tblW w:w="${cell * row.length}" w:type="dxa"/><w:jc w:val="center"/><w:tblLayout w:type="fixed"/></w:tblPr><w:tblGrid>${`<w:gridCol w:w="${cell}"/>`.repeat(row.length)}</w:tblGrid>` +
        `<w:tr><w:trPr><w:cantSplit/></w:trPr>${row.map((author) => `<w:tc><w:tcPr><w:tcW w:w="${cell}" w:type="dxa"/></w:tcPr>${para("Photo", drawing(author.photo, author.name), "<w:keepNext/>")}${para("Photo", run(author.name))}</w:tc>`).join("")}</w:tr></w:tbl>`);
    }

    body.push(para("AbstractHeading", run("Abstract")));
    for (const p of paper.paragraphs.length ? paper.paragraphs : ["Abstract not available."]) body.push(para("AbstractText", run(p)));
    if (paper.keywords.length) body.push(para("Keywords", run("Keywords: ", "<w:b/><w:bCs/>") + run(paper.keywords.join(", "), "<w:i/><w:iCs/>")));
  }

  const small = '<w:i/><w:iCs/><w:sz w:val="18"/><w:szCs w:val="18"/>';
  const files = {
    "[Content_Types].xml": `${HEADER}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="jpeg" ContentType="image/jpeg"/><Default Extension="png" ContentType="image/png"/>` +
      [["document", "document.main"], ["styles", "styles"], ["header1", "header"], ["footer1", "footer"]].map(([file, type]) => `<Override PartName="/word/${file}.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${type}+xml"/>`).join("") +
      '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>',
    "_rels/.rels": `${HEADER}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`,
    "docProps/core.xml": `${HEADER}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${xml(`${book.conferenceTitle} - ${BOOK_NAME}`)}</dc:title></cp:coreProperties>`,
    "word/styles.xml": wordStyles(),
    "word/header1.xml": `${HEADER}<w:hdr ${NAMESPACES}><w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="4" w:space="3" w:color="000000"/></w:pBdr><w:tabs><w:tab w:val="right" w:pos="${twips(WIDTH)}"/></w:tabs></w:pPr>${run(book.conferenceTitle, small)}<w:r><w:tab/></w:r>${run(BOOK_NAME, small)}</w:p></w:hdr>`,
    "word/footer1.xml": `${HEADER}<w:ftr ${NAMESPACES}><w:p><w:pPr><w:jc w:val="center"/></w:pPr>${field("PAGE", "2", '<w:sz w:val="20"/><w:szCs w:val="20"/>')}</w:p></w:ftr>`,
    "word/document.xml": `${HEADER}<w:document ${NAMESPACES}><w:body>${body.join("")}${page('<w:headerReference w:type="default" r:id="rIdHeader"/><w:footerReference w:type="default" r:id="rIdFooter"/>')}</w:sectPr></w:body></w:document>`,
    "word/_rels/document.xml.rels": `${HEADER}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      [["rIdStyles", "styles", "styles.xml"], ["rIdHeader", "header", "header1.xml"], ["rIdFooter", "footer", "footer1.xml"], ...media.map((m, i) => [`rIdImage${i + 1}`, "image", `media/${m.name}`])]
        .map(([id, type, target]) => `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`).join("") + "</Relationships>",
  };
  const archive = new ZipArchive({ zlib: { level: 6 } });
  const output = streamToBuffer(archive);
  archive.on("error", (err) => archive.destroy(err));
  for (const [name, content] of Object.entries(files)) archive.append(content, { name });
  for (const { name, data } of media) archive.append(data, { name: `word/media/${name}` });
  await archive.finalize();
  return output;
}

// -------------------------------------------------------------- the photos

// Downloads an author's photo from Cloudinary, cut to the size it is printed
// at around the face. Null if it cannot be fetched.
export async function fetchAuthorPhoto(url) {
  if (!/^https:\/\/res\.cloudinary\.com\//.test(url || "")) return null;
  const sized = url.replace("/image/upload/", "/image/upload/c_fill,g_face,w_400,h_488,q_85,f_jpg/");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(sized, { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = Buffer.from(await response.arrayBuffer());
      if (!imageType(data)) throw new Error("not a JPEG or PNG");
      return data;
    } catch (err) {
      if (attempt) console.error("Could not download an author photo for the abstract book:", err.message);
    }
  }
  return null;
}

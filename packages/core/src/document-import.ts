/**
 * CC-3 document parser and heading-aware chunker (ADR-0005 D4, D5).
 *
 * Pure TypeScript + Node built-ins (`node:crypto`, `node:zlib`) with zero
 * external runtime dependencies. Supports Markdown, TXT, HTML, DOCX, and PDF.
 * Produces deterministic `contentHash` and `externalRefId` per section so
 * re-uploading a revised document updates in place instead of duplicating.
 */
import { createHash } from "node:crypto";
import { inflateRawSync, inflateSync } from "node:zlib";

export const SUPPORTED_DOCUMENT_FORMATS = ["markdown", "txt", "html", "docx", "pdf"] as const;
export type DocumentFormat = (typeof SUPPORTED_DOCUMENT_FORMATS)[number];

export const MAX_IMPORT_FILE_BYTES = 10 * 1024 * 1024; // 10 MiB
export const DEFAULT_MAX_CHUNK_CHARS = 4_000;

export class DocumentParseError extends Error {
  override name = "DocumentParseError";
}

export interface ParsedDocument {
  format: DocumentFormat;
  filename: string;
  mimeType: string;
  fileHash: string;
  byteSize: number;
  text: string;
}

export interface DocumentChunk {
  index: number;
  heading: string;
  sectionSlug: string;
  content: string;
  contentHash: string;
  externalRefId: string;
}

export function computeContentHash(content: string): string {
  const normalized = content.replace(/\r\n/g, "\n").replaceAll("\u0000", "").trim();
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

export function slugifyImportRef(raw: string, fallback = "section"): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return slug || fallback;
}

export function detectDocumentFormat(filename: string, mimeType?: string): DocumentFormat {
  const ext = filename.trim().toLowerCase().split(".").pop() ?? "";
  if (ext === "md" || ext === "markdown" || ext === "mdx") return "markdown";
  if (ext === "txt" || ext === "text" || ext === "log") return "txt";
  if (ext === "html" || ext === "htm") return "html";
  if (ext === "docx") return "docx";
  if (ext === "pdf") return "pdf";

  const mime = (mimeType ?? "").toLowerCase().split(";")[0]?.trim() ?? "";
  if (mime === "text/markdown" || mime === "text/x-markdown") return "markdown";
  if (mime === "text/plain") return "txt";
  if (mime === "text/html" || mime === "application/xhtml+xml") return "html";
  if (mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") {
    return "docx";
  }
  if (mime === "application/pdf") return "pdf";

  throw new DocumentParseError(
    `Unsupported document format for "${filename}" (supported: .md, .txt, .html, .docx, .pdf)`,
  );
}

function defaultMimeForFormat(format: DocumentFormat): string {
  switch (format) {
    case "markdown":
      return "text/markdown";
    case "txt":
      return "text/plain";
    case "html":
      return "text/html";
    case "docx":
      return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    case "pdf":
      return "application/pdf";
  }
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : "";
    })
    .replace(/&#([0-9]+);/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : "";
    });
}

function cleanText(raw: string): string {
  return raw
    .replaceAll("\u0000", "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function extractHtmlToMarkdown(html: string): string {
  let s = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript|svg|head)\b[^>]*>[\s\S]*?<\/\1>/gi, "\n");

  // Preserve h1..h6 headings as ATX markdown headings
  s = s.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level: string, inner: string) => {
    const hashes = "#".repeat(Number(level));
    const text = decodeHtmlEntities(inner.replace(/<[^>]+>/g, " "))
      .replace(/\s+/g, " ")
      .trim();
    return text ? `\n\n${hashes} ${text}\n\n` : "\n\n";
  });

  s = s
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|section|article|tr|blockquote|pre|ul|ol|table)>/gi, "\n\n")
    .replace(/<(td|th)\b[^>]*>/gi, " | ")
    .replace(/<[^>]+>/g, "");

  return cleanText(decodeHtmlEntities(s));
}

/**
 * Minimal ZIP entry extractor for `.docx` (`word/document.xml`), supporting
 * stored (method 0) and deflate (method 8) entries via `node:zlib`.
 */
function readZipEntry(zip: Buffer, targetName: string): Buffer | null {
  // Locate End of Central Directory (EOCD) signature 0x06054b50 from end
  const minEocd = Math.max(0, zip.length - 65_557);
  let eocdOffset = -1;
  for (let i = zip.length - 22; i >= minEocd; i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new DocumentParseError("Invalid DOCX archive: missing ZIP end-of-central-directory");
  }

  const entryCount = zip.readUInt16LE(eocdOffset + 10);
  let cdOffset = zip.readUInt32LE(eocdOffset + 16);

  for (let idx = 0; idx < entryCount; idx++) {
    if (cdOffset + 46 > zip.length || zip.readUInt32LE(cdOffset) !== 0x02014b50) {
      throw new DocumentParseError("Invalid DOCX archive: corrupt central directory");
    }
    const method = zip.readUInt16LE(cdOffset + 10);
    const compressedSize = zip.readUInt32LE(cdOffset + 20);
    const nameLen = zip.readUInt16LE(cdOffset + 28);
    const extraLen = zip.readUInt16LE(cdOffset + 30);
    const commentLen = zip.readUInt16LE(cdOffset + 32);
    const localHeaderOffset = zip.readUInt32LE(cdOffset + 42);
    const name = zip.subarray(cdOffset + 46, cdOffset + 46 + nameLen).toString("utf8");

    if (name === targetName) {
      if (
        localHeaderOffset + 30 > zip.length ||
        zip.readUInt32LE(localHeaderOffset) !== 0x04034b50
      ) {
        throw new DocumentParseError("Invalid DOCX archive: corrupt local file header");
      }
      const localNameLen = zip.readUInt16LE(localHeaderOffset + 26);
      const localExtraLen = zip.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
      const dataEnd = dataStart + compressedSize;
      if (dataEnd > zip.length) {
        throw new DocumentParseError("Invalid DOCX archive: truncated entry payload");
      }
      const payload = zip.subarray(dataStart, dataEnd);
      if (method === 0) return payload;
      if (method === 8) return inflateRawSync(payload);
      throw new DocumentParseError(`Unsupported ZIP compression method ${method} in DOCX`);
    }

    cdOffset += 46 + nameLen + extraLen + commentLen;
  }

  return null;
}

export function extractDocxToMarkdown(buf: Buffer): string {
  const xmlBuf = readZipEntry(buf, "word/document.xml");
  if (!xmlBuf) {
    throw new DocumentParseError("Invalid DOCX archive: word/document.xml not found");
  }
  const xml = xmlBuf.toString("utf8");
  const paragraphs: string[] = [];
  const pRe = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g;

  for (const match of xml.matchAll(pRe)) {
    const pXml = match[1] ?? "";
    const styleMatch = /<w:pStyle\b[^>]*w:val="([^"]+)"/i.exec(pXml);
    const styleVal = styleMatch?.[1] ?? "";
    const headingMatch = /^Heading([1-6])$/i.exec(styleVal);

    const textParts: string[] = [];
    const runRe = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:tab\s*\/>|<w:br\s*\/>/g;
    for (const r of pXml.matchAll(runRe)) {
      if (r[0].startsWith("<w:tab")) {
        textParts.push("\t");
      } else if (r[0].startsWith("<w:br")) {
        textParts.push("\n");
      } else if (r[1] !== undefined) {
        textParts.push(decodeHtmlEntities(r[1]));
      }
    }
    const line = textParts.join("").trim();
    if (!line) continue;
    if (headingMatch) {
      const level = Number(headingMatch[1]);
      paragraphs.push(`${"#".repeat(level)} ${line}`);
    } else {
      paragraphs.push(line);
    }
  }

  const out = cleanText(paragraphs.join("\n\n"));
  if (!out) {
    throw new DocumentParseError("DOCX file contained no extractable text");
  }
  return out;
}

function unescapePdfLiteral(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "\\" && i + 1 < raw.length) {
      const next = raw[++i];
      switch (next) {
        case "n":
          out += "\n";
          break;
        case "r":
          out += "\r";
          break;
        case "t":
          out += "\t";
          break;
        case "b":
          out += "\b";
          break;
        case "f":
          out += "\f";
          break;
        case "(":
        case ")":
        case "\\":
          out += next;
          break;
        case "\n":
          break;
        case "\r":
          if (raw[i + 1] === "\n") i++;
          break;
        default: {
          if (next && /[0-7]/.test(next)) {
            let oct = next;
            if (raw[i + 1] && /[0-7]/.test(raw[i + 1]!)) oct += raw[++i];
            if (raw[i + 1] && /[0-7]/.test(raw[i + 1]!)) oct += raw[++i];
            out += String.fromCharCode(Number.parseInt(oct, 8));
          } else if (next) {
            out += next;
          }
        }
      }
    } else {
      out += ch;
    }
  }
  return out;
}

function decodePdfHexString(hex: string): string {
  const cleaned = hex.replace(/\s+/g, "");
  const padded = cleaned.length % 2 === 1 ? `${cleaned}0` : cleaned;
  const bytes = Buffer.from(padded, "hex");
  // UTF-16BE BOM check
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const chars: string[] = [];
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      chars.push(String.fromCharCode((bytes[i]! << 8) | bytes[i + 1]!));
    }
    return chars.join("");
  }
  return bytes.toString("latin1");
}

function extractTextFromPdfContentStream(content: string): string[] {
  const lines: string[] = [];
  const btRe = /BT\b([\s\S]*?)ET\b/g;

  for (const blockMatch of content.matchAll(btRe)) {
    const block = blockMatch[1] ?? "";
    const pieces: string[] = [];
    let i = 0;

    while (i < block.length) {
      const ch = block[i];
      if (ch === "(") {
        let depth = 1;
        let j = i + 1;
        while (j < block.length && depth > 0) {
          if (block[j] === "\\") {
            j += 2;
            continue;
          }
          if (block[j] === "(") depth++;
          else if (block[j] === ")") depth--;
          j++;
        }
        const literal = block.slice(i + 1, j - 1);
        pieces.push(unescapePdfLiteral(literal));
        i = j;
      } else if (ch === "<" && block[i + 1] !== "<") {
        const end = block.indexOf(">", i + 1);
        if (end === -1) break;
        pieces.push(decodePdfHexString(block.slice(i + 1, end)));
        i = end + 1;
      } else {
        i++;
      }
    }

    const joined = pieces
      .join("")
      .replace(/[ \t]+/g, " ")
      .trim();
    if (joined) lines.push(joined);
  }
  return lines;
}

/**
 * Pure-TS PDF text extractor handling uncompressed and FlateDecode content
 * streams. Throws a clear DocumentParseError for encrypted or image-only PDFs.
 */
export function extractPdfToText(buf: Buffer): string {
  const header = buf.subarray(0, 16).toString("latin1");
  if (!header.includes("%PDF-")) {
    throw new DocumentParseError("Invalid PDF file: missing %PDF- header");
  }
  const rawLatin1 = buf.toString("latin1");
  if (/\/Encrypt\b/.test(rawLatin1)) {
    throw new DocumentParseError(
      "Encrypted PDF files are not supported; please export an unencrypted PDF or Markdown",
    );
  }

  const allLines: string[] = [];
  const streamToken = Buffer.from("stream");
  const endstreamToken = Buffer.from("endstream");

  let cursor = 0;
  while (cursor < buf.length) {
    const sIdx = buf.indexOf(streamToken, cursor);
    if (sIdx === -1) break;
    const eIdx = buf.indexOf(endstreamToken, sIdx + streamToken.length);
    if (eIdx === -1) break;

    // Look back up to 256 bytes for dictionary header (FlateDecode check)
    const dictStart = Math.max(0, sIdx - 256);
    const dictText = buf.subarray(dictStart, sIdx).toString("latin1");
    const isFlate = /\/FlateDecode\b/.test(dictText);

    let dataStart = sIdx + streamToken.length;
    if (buf[dataStart] === 0x0d && buf[dataStart + 1] === 0x0a) dataStart += 2;
    else if (buf[dataStart] === 0x0a || buf[dataStart] === 0x0d) dataStart += 1;

    let dataEnd = eIdx;
    while (dataEnd > dataStart && (buf[dataEnd - 1] === 0x0a || buf[dataEnd - 1] === 0x0d)) {
      dataEnd--;
    }

    const rawStream = buf.subarray(dataStart, dataEnd);
    let decodedText: string | null = null;
    if (isFlate) {
      try {
        decodedText = inflateSync(rawStream).toString("latin1");
      } catch {
        decodedText = null;
      }
    } else {
      decodedText = rawStream.toString("latin1");
    }

    if (decodedText && decodedText.includes("BT")) {
      allLines.push(...extractTextFromPdfContentStream(decodedText));
    }

    cursor = eIdx + endstreamToken.length;
  }

  const out = cleanText(allLines.join("\n\n"));
  if (!out) {
    throw new DocumentParseError(
      "PDF contained no extractable text (scanned/image-only PDFs require OCR first)",
    );
  }
  return out;
}

export function parseDocumentBuffer(
  buffer: Buffer,
  filename: string,
  mimeType?: string,
): ParsedDocument {
  if (buffer.byteLength === 0) {
    throw new DocumentParseError("Uploaded file is empty");
  }
  if (buffer.byteLength > MAX_IMPORT_FILE_BYTES) {
    throw new DocumentParseError(
      `File exceeds maximum allowed size of ${MAX_IMPORT_FILE_BYTES} bytes`,
    );
  }

  const format = detectDocumentFormat(filename, mimeType);
  const fileHash = createHash("sha256").update(buffer).digest("hex");
  const resolvedMime = mimeType?.trim() || defaultMimeForFormat(format);

  let text: string;
  switch (format) {
    case "markdown":
    case "txt":
      text = cleanText(buffer.toString("utf8"));
      break;
    case "html":
      text = extractHtmlToMarkdown(buffer.toString("utf8"));
      break;
    case "docx":
      text = extractDocxToMarkdown(buffer);
      break;
    case "pdf":
      text = extractPdfToText(buffer);
      break;
  }

  if (!text) {
    throw new DocumentParseError(`Document "${filename}" contained no readable text`);
  }

  return {
    format,
    filename,
    mimeType: resolvedMime,
    fileHash,
    byteSize: buffer.byteLength,
    text,
  };
}

export interface ChunkOptions {
  maxChunkChars?: number;
}

function splitLongSection(heading: string, body: string, maxChars: number): string[] {
  if (body.length <= maxChars) return [body];
  const paragraphs = body
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  const chunks: string[] = [];
  let current = "";
  for (const para of paragraphs) {
    if (current && current.length + para.length + 2 > maxChars) {
      chunks.push(current);
      current = para;
    } else {
      current = current ? `${current}\n\n${para}` : para;
    }
  }
  if (current) chunks.push(current);
  // If a single paragraph exceeded maxChars, hard-slice it cleanly
  const finalChunks: string[] = [];
  for (const c of chunks) {
    if (c.length <= maxChars) {
      finalChunks.push(c);
    } else {
      for (let i = 0; i < c.length; i += maxChars) {
        const slice = c.slice(i, i + maxChars).trim();
        if (slice) finalChunks.push(slice);
      }
    }
  }
  return finalChunks.length > 0 ? finalChunks : [`# ${heading}`];
}

/**
 * Chunks a parsed document by Markdown ATX headings (`#` .. `######`) or Setext
 * headings (`===` / `---`), splitting oversized sections along paragraph bounds.
 * Each chunk gets a deterministic `externalRefId` (`doc:<file-slug>#<section-slug>`)
 * so re-uploading updates existing notes in place.
 */
export function chunkDocumentByHeading(
  filename: string,
  text: string,
  opts: ChunkOptions = {},
): DocumentChunk[] {
  const maxChars = opts.maxChunkChars ?? DEFAULT_MAX_CHUNK_CHARS;
  const normalized = cleanText(text);
  if (!normalized) return [];

  const fileTitle = filename.replace(/\.[^.]+$/, "").trim() || filename;
  const fileSlug = slugifyImportRef(filename, "document");
  const lines = normalized.split("\n");
  const atxRe = /^(#{1,6})\s+(.+?)\s*#*$/;
  const setextRe = /^(=+|-+)\s*$/;

  const rawSections: { heading: string; lines: string[] }[] = [];
  let currentHeading: string | null = null;
  let currentLines: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const nextLine = lines[i + 1] ?? "";
    const atx = atxRe.exec(line);

    if (atx) {
      if (currentLines.join("\n").trim().length > 0) {
        rawSections.push({
          heading: currentHeading ?? fileTitle,
          lines: currentLines,
        });
      }
      currentHeading = (atx[2] ?? fileTitle).trim();
      currentLines = [line];
    } else if (
      line.trim().length > 0 &&
      line.trim().length <= 120 &&
      setextRe.test(nextLine) &&
      !line.startsWith("-") &&
      !line.startsWith("*")
    ) {
      if (currentLines.join("\n").trim().length > 0) {
        rawSections.push({
          heading: currentHeading ?? fileTitle,
          lines: currentLines,
        });
      }
      currentHeading = line.trim();
      currentLines = [`# ${currentHeading}`];
      i++; // consume underline
    } else {
      currentLines.push(line);
    }
  }

  if (currentLines.join("\n").trim().length > 0) {
    rawSections.push({
      heading: currentHeading ?? fileTitle,
      lines: currentLines,
    });
  }

  const slugCounts = new Map<string, number>();
  const result: DocumentChunk[] = [];

  for (const sec of rawSections) {
    const fullBody = sec.lines.join("\n").trim();
    const parts = splitLongSection(sec.heading, fullBody, maxChars);
    for (const part of parts) {
      const baseSlug = slugifyImportRef(sec.heading, "section");
      const seen = (slugCounts.get(baseSlug) ?? 0) + 1;
      slugCounts.set(baseSlug, seen);
      const sectionSlug = seen === 1 ? baseSlug : `${baseSlug}-${seen}`;
      const contentHash = computeContentHash(part);
      result.push({
        index: result.length,
        heading: sec.heading,
        sectionSlug,
        content: part,
        contentHash,
        externalRefId: `doc:${fileSlug}#${sectionSlug}`,
      });
    }
  }

  return result;
}

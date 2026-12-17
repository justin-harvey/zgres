import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deflateRawSync, deflateSync } from "node:zlib";
import {
  chunkDocumentByHeading,
  computeContentHash,
  DocumentParseError,
  detectDocumentFormat,
  parseDocumentBuffer,
} from "../src/document-import.ts";

/** Builds a minimal valid ZIP archive containing one entry (method 8 deflate or 0 stored). */
function buildMinimalZip(entryName: string, data: Buffer, deflate = true): Buffer {
  const nameBuf = Buffer.from(entryName, "utf8");
  const payload = deflate ? deflateRawSync(data) : data;
  const method = deflate ? 8 : 0;

  // Local file header (30 bytes + name + payload)
  const local = Buffer.alloc(30 + nameBuf.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0, 6);
  local.writeUInt16LE(method, 8);
  local.writeUInt32LE(payload.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  local.writeUInt16LE(0, 28);
  nameBuf.copy(local, 30);

  const cdOffset = local.length + payload.length;

  // Central directory header (46 bytes + name)
  const cd = Buffer.alloc(46 + nameBuf.length);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(0, 8);
  cd.writeUInt16LE(method, 10);
  cd.writeUInt32LE(payload.length, 20);
  cd.writeUInt32LE(data.length, 24);
  cd.writeUInt16LE(nameBuf.length, 28);
  cd.writeUInt16LE(0, 30);
  cd.writeUInt16LE(0, 32);
  cd.writeUInt32LE(0, 42); // local header offset
  nameBuf.copy(cd, 46);

  // End of central directory (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([local, payload, cd, eocd]);
}

function buildMinimalPdf(textLines: string[], flate = false): Buffer {
  const ops = textLines.map((line) => `BT /F1 12 Tf (${line}) Tj ET`).join("\n");
  const rawStream = Buffer.from(ops, "latin1");
  const payload = flate ? deflateSync(rawStream) : rawStream;
  const filter = flate ? "/Filter /FlateDecode " : "";
  return Buffer.concat([
    Buffer.from(`%PDF-1.4\n1 0 obj\n<< ${filter}/Length ${payload.length} >>\nstream\n`, "latin1"),
    payload,
    Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
  ]);
}

describe("CC-3 document parser and heading chunker", () => {
  it("detects supported formats and rejects unsupported ones", () => {
    assert.equal(detectDocumentFormat("handbook.md"), "markdown");
    assert.equal(detectDocumentFormat("notes.txt"), "txt");
    assert.equal(detectDocumentFormat("policy.html"), "html");
    assert.equal(detectDocumentFormat("sop.docx"), "docx");
    assert.equal(detectDocumentFormat("manual.pdf"), "pdf");
    assert.throws(() => detectDocumentFormat("archive.tar.gz"), DocumentParseError);
  });

  it("parses and chunks Markdown by ATX and Setext headings with deterministic refs", () => {
    const md = `# Refunds\nRefunds are accepted up to 30 days after delivery.\n\nShipping\n--------\nOrders ship within 2 business days.\n`;
    const parsed = parseDocumentBuffer(Buffer.from(md, "utf8"), "handbook.md");
    assert.equal(parsed.format, "markdown");
    const chunks = chunkDocumentByHeading("handbook.md", parsed.text);
    assert.equal(chunks.length, 2);
    assert.equal(chunks[0]?.heading, "Refunds");
    assert.equal(chunks[0]?.externalRefId, "doc:handbook-md#refunds");
    assert.equal(chunks[1]?.heading, "Shipping");
    assert.equal(chunks[1]?.externalRefId, "doc:handbook-md#shipping");
    assert.equal(chunks[0]?.contentHash, computeContentHash(chunks[0]!.content));
  });

  it("extracts HTML headings and strips scripts/styles", () => {
    const html = `<html><head><style>body{color:red}</style><script>alert(1)</script></head>
      <body><h1>SLA Policy</h1><p>Enterprise tickets receive a response in &lt; 2 hours &amp; 24/7 paging.</p></body></html>`;
    const parsed = parseDocumentBuffer(Buffer.from(html, "utf8"), "sla.html");
    assert.equal(parsed.format, "html");
    assert.ok(!parsed.text.includes("alert(1)"));
    assert.ok(parsed.text.includes("# SLA Policy"));
    assert.ok(parsed.text.includes("< 2 hours & 24/7 paging."));
    const chunks = chunkDocumentByHeading("sla.html", parsed.text);
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0]?.heading, "SLA Policy");
  });

  it("extracts headings and paragraphs from a deflated DOCX archive", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:body>
          <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>EU Data Residency</w:t></w:r></w:p>
          <w:p><w:r><w:t>All EU customer data stays in Frankfurt (eu-central-1).</w:t></w:r></w:p>
        </w:body>
      </w:document>`;
    const docx = buildMinimalZip("word/document.xml", Buffer.from(xml, "utf8"), true);
    const parsed = parseDocumentBuffer(docx, "security.docx");
    assert.equal(parsed.format, "docx");
    assert.ok(parsed.text.includes("# EU Data Residency"));
    assert.ok(parsed.text.includes("Frankfurt (eu-central-1)"));
  });

  it("extracts text from uncompressed and FlateDecode PDFs and rejects encrypted PDFs", () => {
    const pdfPlain = buildMinimalPdf(["Refunds are processed within 5 business days."], false);
    const p1 = parseDocumentBuffer(pdfPlain, "plain.pdf");
    assert.ok(p1.text.includes("Refunds are processed within 5 business days."));

    const pdfFlate = buildMinimalPdf(["Escalations go to #ops-triage on Slack."], true);
    const p2 = parseDocumentBuffer(pdfFlate, "flate.pdf");
    assert.ok(p2.text.includes("Escalations go to #ops-triage on Slack."));

    const encrypted = Buffer.from("%PDF-1.4\n<< /Encrypt 1 0 R >>\n%%EOF", "latin1");
    assert.throws(() => parseDocumentBuffer(encrypted, "locked.pdf"), DocumentParseError);
  });
});

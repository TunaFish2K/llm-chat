import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strToU8, zipSync } from "fflate";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "./app";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

/** Builds a valid 1-page PDF containing searchable text "Hello PDFium Preview". */
function makeMinimalPdf(text = "Hello PDFium Preview"): Uint8Array {
  const stream = `BT /F1 18 Tf 72 720 Td (${text}) Tj ET`;
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n",
    "4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    `5 0 obj\n<< /Length ${Buffer.byteLength(stream, "utf8")} >>\nstream\n${stream}\nendstream\nendobj\n`
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, "utf8"));
    body += obj;
  }
  const xrefOffset = Buffer.byteLength(body, "utf8");
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) {
    body += `${String(offsets[i]!).padStart(10, "0")} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(body, "utf8");
}

function makeMinimalXlsx(): Uint8Array {
  return zipSync({
    "[Content_Types].xml": strToU8(
      '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>'
    ),
    "xl/workbook.xml": strToU8(
      '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sales" sheetId="1" r:id="rId1"/></sheets></workbook>'
    ),
    "xl/_rels/workbook.xml.rels": strToU8(
      '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>'
    ),
    "xl/sharedStrings.xml": strToU8(
      '<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>Item</t></si><si><t>Ratio</t></si><si><t>Widget</t></si></sst>'
    ),
    "xl/styles.xml": strToU8(
      '<?xml version="1.0" encoding="UTF-8"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="10"/></cellXfs></styleSheet>'
    ),
    "xl/worksheets/sheet1.xml": strToU8(
      '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2" s="1"><f>1/4</f><v>0.25</v></c></row></sheetData></worksheet>'
    )
  });
}

function makeMinimalDocx(): Uint8Array {
  return zipSync({
    "[Content_Types].xml": strToU8(
      '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'
    ),
    "_rels/.rels": strToU8(
      '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'
    ),
    "word/document.xml": strToU8(
      '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Project Summary</w:t></w:r></w:p><w:p><w:r><w:t>Hello from DOCX preview.</w:t></w:r></w:p></w:body></w:document>'
    )
  });
}

function makeMinimalPptx(pngBytes: Uint8Array): Uint8Array {
  return zipSync({
    "ppt/presentation.xml": strToU8(
      '<?xml version="1.0" encoding="UTF-8"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>'
    ),
    "ppt/_rels/presentation.xml.rels": strToU8(
      '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="slides/slide1.xml"/></Relationships>'
    ),
    "ppt/slides/slide1.xml": strToU8(
      '<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Q4 Roadmap</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:txBody><a:p><a:r><a:t>Ship preview</a:t></a:r></a:p></p:txBody></p:sp><p:pic><p:nvPicPr><p:cNvPr id="3" name="Logo"/></p:nvPicPr><p:blipFill><a:blip r:embed="rIdImg"/></p:blipFill></p:pic></p:spTree></p:cSld></p:sld>'
    ),
    "ppt/slides/_rels/slide1.xml.rels": strToU8(
      '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdImg" Target="../media/image1.png"/></Relationships>'
    ),
    "ppt/media/image1.png": pngBytes
  });
}

describe("file preview API & engines", () => {
  it("previews code, markdown, html safety, tiff transcode, media Range + tickets, pdf, xlsx/csv/jsonl, docx, pptx, zip nested entries, and binary", async () => {
    const dir = await makeTempDir("llm-chat-preview-");
    const ws = join(dir, "workspace");
    await mkdir(ws, { recursive: true });

    const pngBytes = new Uint8Array(
      await sharp({ create: { width: 16, height: 12, channels: 4, background: { r: 255, g: 120, b: 80, alpha: 1 } } })
        .png()
        .toBuffer()
    );
    const tiffBytes = new Uint8Array(await sharp(pngBytes).tiff().toBuffer());

    await writeFile(join(ws, "app.ts"), "export const answer: number = 42;\nconsole.log(answer);\n");
    await writeFile(join(ws, "guide.md"), "---\ntitle: Guide\ntags: [a, b]\n---\n\n# Heading\n\nBody text.\n");
    await writeFile(join(ws, "demo.html"), "<html><body><h1>Hi</h1><script>alert(1)</script></body></html>");
    await writeFile(join(ws, "scan.tiff"), tiffBytes);
    await writeFile(join(ws, "clip.mp4"), Buffer.from("0123456789abcdefghij"));
    await writeFile(join(ws, "doc.pdf"), makeMinimalPdf("Hello PDFium Preview"));
    await writeFile(join(ws, "sheet.xlsx"), makeMinimalXlsx());
    await writeFile(join(ws, "data.csv"), 'name,score\n"Alice, A.",98\nBob,87\n');
    await writeFile(join(ws, "events.jsonl"), '{"id":1,"meta":{"env":"prod"}}\n{"id":2,"meta":{"env":"dev"}}\n');
    await writeFile(join(ws, "memo.docx"), makeMinimalDocx());
    await writeFile(join(ws, "deck.pptx"), makeMinimalPptx(pngBytes));
    await writeFile(join(ws, "bundle.zip"), zipSync({ "nested/hello.ts": strToU8("export const z = 1;\n") }));
    await writeFile(join(ws, "legacy.doc"), Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0x00, 0x01]));
    await writeFile(join(ws, "raw.bin"), Buffer.from([0x00, 0x01, 0x02, 0x41, 0x42, 0x43]));

    let password = "";
    const app = await buildApp({
      dataFile: join(dir, "preview.sqlite"),
      logger: false,
      authAnnounce: (msg) => { password = msg.match(/\d{8}/)?.[0] ?? ""; },
      skillDiscoveryRoot: join(dir, "skills")
    });

    try {
      const login = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        headers: { "x-llm-chat-request": "1" },
        payload: { password }
      });
      const cookie = login.headers["set-cookie"];
      const cookieHeader = Array.isArray(cookie) ? cookie[0]!.split(";")[0]! : String(cookie).split(";")[0]!;
      const authHeaders = { cookie: cookieHeader, "x-llm-chat-request": "1" };

      const agent = app.store.listAgents()[0]!;
      const conv = app.store.createConversation({
        title: "Preview test",
        agentId: agent.id,
        workspacePath: ws
      });

      const wsQuery = (filePath: string, extra = "") =>
        `kind=workspace&conversationId=${conv.id}&scope=project&path=${encodeURIComponent(filePath)}${extra}`;

      // 1. Workspace tree & search
      const treeRes = await app.inject({
        method: "GET",
        url: `/api/conversations/${conv.id}/files/tree`,
        headers: authHeaders
      });
      expect(treeRes.statusCode).toBe(200);
      expect(treeRes.json().entries.length).toBe(14);

      const searchRes = await app.inject({
        method: "GET",
        url: `/api/conversations/${conv.id}/files/search?q=sheet`,
        headers: authHeaders
      });
      expect(searchRes.statusCode).toBe(200);
      expect(searchRes.json().entries.map((e: { path: string }) => e.path)).toEqual(["sheet.xlsx"]);

      // 2. Shiki dual-theme TypeScript highlighting
      const tsText = await app.inject({
        method: "GET",
        url: `/api/preview/text?${wsQuery("app.ts")}`,
        headers: authHeaders
      });
      expect(tsText.statusCode).toBe(200);
      expect(tsText.json().mode).toBe("highlighted");
      expect(tsText.json().language).toBe("typescript");
      expect(tsText.json().tokens.length).toBeGreaterThanOrEqual(2);

      // 3. Markdown YAML frontmatter extraction
      const mdText = await app.inject({
        method: "GET",
        url: `/api/preview/text?${wsQuery("guide.md")}`,
        headers: authHeaders
      });
      expect(mdText.statusCode).toBe(200);
      expect(mdText.json().frontmatter).toEqual([
        { key: "title", value: "Guide" },
        { key: "tags", value: "a, b" }
      ]);
      expect(mdText.json().body).toContain("# Heading");

      // 4. HTML never served inline on same-origin raw endpoint (XSS guard)
      const htmlRaw = await app.inject({
        method: "GET",
        url: `/api/preview/raw?${wsQuery("demo.html")}`,
        headers: authHeaders
      });
      expect(htmlRaw.statusCode).toBe(200);
      expect(htmlRaw.headers["content-disposition"]).toContain("attachment");
      expect(htmlRaw.headers["content-type"]).toContain("application/octet-stream");

      // 5. TIFF transcoding via sharp
      const tiffMeta = await app.inject({
        method: "GET",
        url: `/api/preview/meta?${wsQuery("scan.tiff")}`,
        headers: authHeaders
      });
      expect(tiffMeta.statusCode).toBe(200);
      expect(tiffMeta.json().transcodedImage).toBe(true);
      expect(tiffMeta.json().imageDimensions).toEqual({ width: 16, height: 12 });

      const tiffConverted = await app.inject({
        method: "GET",
        url: `/api/preview/raw?${wsQuery("scan.tiff", "&transcode=image")}`,
        headers: authHeaders
      });
      expect(tiffConverted.statusCode).toBe(200);
      expect(tiffConverted.headers["content-type"]).toContain("image/webp");

      // 6. Media Range 206 + cross-site Media Ticket scoping
      const ticketRes = await app.inject({
        method: "POST",
        url: "/api/preview/media-ticket",
        headers: authHeaders,
        payload: { source: { kind: "workspace", conversationId: conv.id, scope: "project", path: "clip.mp4" } }
      });
      expect(ticketRes.statusCode).toBe(200);
      const { ticket } = ticketRes.json() as { ticket: string };

      // No cookie, only ticket + Range header -> 206 Partial Content!
      const ranged = await app.inject({
        method: "GET",
        url: `/api/preview/raw?${wsQuery("clip.mp4")}&ticket=${encodeURIComponent(ticket)}`,
        headers: { range: "bytes=0-4" }
      });
      expect(ranged.statusCode).toBe(206);
      expect(ranged.headers["content-type"]).toContain("video/mp4");
      expect(ranged.headers["content-range"]).toBe("bytes 0-4/20");
      expect(ranged.body).toBe("01234");

      // Ticket for clip.mp4 MUST NOT read app.ts!
      const wrongFile = await app.inject({
        method: "GET",
        url: `/api/preview/raw?${wsQuery("app.ts")}&ticket=${encodeURIComponent(ticket)}`
      });
      expect(wrongFile.statusCode).toBe(401);

      // 7. PDF info, page render (WebP), text extraction, and search
      const pdfSource = { kind: "workspace", conversationId: conv.id, scope: "project", path: "doc.pdf" };
      const pdfInfo = await app.inject({
        method: "POST",
        url: "/api/preview/pdf/info",
        headers: authHeaders,
        payload: { source: pdfSource }
      });
      expect(pdfInfo.statusCode).toBe(200);
      expect(pdfInfo.json().pageCount).toBe(1);

      const pdfRender = await app.inject({
        method: "POST",
        url: "/api/preview/pdf/render",
        headers: authHeaders,
        payload: { source: pdfSource, page: 1, scale: 1 }
      });
      expect(pdfRender.statusCode).toBe(200);
      expect(pdfRender.headers["content-type"]).toContain("image/webp");
      expect(pdfRender.rawPayload.byteLength).toBeGreaterThan(100);

      const pdfText = await app.inject({
        method: "POST",
        url: "/api/preview/pdf/text",
        headers: authHeaders,
        payload: { source: pdfSource, page: 1 }
      });
      expect(pdfText.statusCode).toBe(200);
      expect(pdfText.json().text).toContain("Hello PDFium Preview");

      const pdfSearch = await app.inject({
        method: "POST",
        url: "/api/preview/pdf/search",
        headers: authHeaders,
        payload: { source: pdfSource, query: "PDFium" }
      });
      expect(pdfSearch.statusCode).toBe(200);
      expect(pdfSearch.json().matches[0]?.page).toBe(1);

      // 8. Excel (.xlsx), CSV, and JSONL tables
      const xlsxTable = await app.inject({
        method: "GET",
        url: `/api/preview/table?${wsQuery("sheet.xlsx")}`,
        headers: authHeaders
      });
      expect(xlsxTable.statusCode).toBe(200);
      expect(xlsxTable.json().sheets).toEqual(["Sales"]);
      expect(xlsxTable.json().rows[1][0].display).toBe("Widget");
      expect(xlsxTable.json().rows[1][1].display).toBe("25.00%");
      expect(xlsxTable.json().rows[1][1].formula).toBe("1/4");

      const csvTable = await app.inject({
        method: "GET",
        url: `/api/preview/table?${wsQuery("data.csv")}`,
        headers: authHeaders
      });
      expect(csvTable.statusCode).toBe(200);
      expect(csvTable.json().rows[1][0].display).toBe("Alice, A.");

      const jsonlTable = await app.inject({
        method: "GET",
        url: `/api/preview/table?${wsQuery("events.jsonl")}`,
        headers: authHeaders
      });
      expect(jsonlTable.statusCode).toBe(200);
      expect(jsonlTable.json().headers).toEqual(["id", "meta.env"]);

      // 9. DOCX & PPTX (with embedded image endpoint)
      const docxDoc = await app.inject({
        method: "GET",
        url: `/api/preview/document?${wsQuery("memo.docx")}`,
        headers: authHeaders
      });
      expect(docxDoc.statusCode).toBe(200);
      expect(docxDoc.json().kind).toBe("docx");
      expect(docxDoc.json().html).toContain("Hello from DOCX preview.");
      expect(docxDoc.json().headings[0]?.text).toBe("Project Summary");

      const pptxDoc = await app.inject({
        method: "GET",
        url: `/api/preview/document?${wsQuery("deck.pptx")}`,
        headers: authHeaders
      });
      expect(pptxDoc.statusCode).toBe(200);
      expect(pptxDoc.json().slideCount).toBe(1);
      expect(pptxDoc.json().slides[0].title).toBe("Q4 Roadmap");
      const imgBlock = pptxDoc.json().slides[0].blocks.find((b: { type: string }) => b.type === "image");
      expect(imgBlock?.imageUrl).toMatch(/^\/api\/preview\/embedded\/[a-f0-9]{32}$/);
      const embRes = await app.inject({ method: "GET", url: imgBlock.imageUrl, headers: authHeaders });
      expect(embRes.statusCode).toBe(200);
      expect(embRes.headers["content-type"]).toContain("image/png");

      // 10. ZIP listing & nested entry recursive preview
      const zipDoc = await app.inject({
        method: "GET",
        url: `/api/preview/document?${wsQuery("bundle.zip")}`,
        headers: authHeaders
      });
      expect(zipDoc.statusCode).toBe(200);
      expect(zipDoc.json().entries[0]?.path).toBe("nested/hello.ts");

      const nestedText = await app.inject({
        method: "GET",
        url: `/api/preview/text?${wsQuery("bundle.zip", `&zipEntry=${encodeURIComponent("nested/hello.ts")}`)}`,
        headers: authHeaders
      });
      expect(nestedText.statusCode).toBe(200);
      expect(nestedText.json().mode).toBe("highlighted");
      expect(nestedText.json().lines[0]).toBe("export const z = 1;");

      // 11. Legacy Office & Binary Hexdump
      const legacyMeta = await app.inject({
        method: "GET",
        url: `/api/preview/meta?${wsQuery("legacy.doc")}`,
        headers: authHeaders
      });
      expect(legacyMeta.statusCode).toBe(200);
      expect(legacyMeta.json().legacyOfficeFormat).toBe(true);
      expect(legacyMeta.json().canPreview).toBe(false);

      const binDoc = await app.inject({
        method: "GET",
        url: `/api/preview/document?${wsQuery("raw.bin")}`,
        headers: authHeaders
      });
      expect(binDoc.statusCode).toBe(200);
      expect(binDoc.json().kind).toBe("binary");
      expect(binDoc.json().hexPreview[0]?.ascii).toBe("...ABC");
    } finally {
      await app.close();
    }
  });
});

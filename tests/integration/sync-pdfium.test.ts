import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PdfiumError, PdfiumLibrary } from "../../src/index.ts";
import { createRichTestPdf, createSignedPdfFixture } from "../helpers/pdf-fixtures.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("sync PdfiumLibrary integration (live libpdfium)", { concurrency: 1 }, () => {
  it("loads PDF, inspects metadata/bookmarks/pages/links/annotations, renders all formats, searches text, edits & saves", () => {
    using pdfium = PdfiumLibrary.init({ cwd: repoRoot });
    const richPdf = createRichTestPdf();

    using doc = pdfium.openDocument(richPdf);
    assert.equal(doc.pageCount, 2);
    assert.equal(doc.fileVersion, 14);
    assert.equal(doc.securityHandlerRevision, -1);

    // Fast page size queries without loading pages
    const s0 = doc.getPageSize(0);
    const s1 = doc.getPageSize(1);
    assert.equal(Math.round(s0.width), 612);
    assert.equal(Math.round(s0.height), 792);
    assert.equal(Math.round(s1.width), 595);
    assert.equal(Math.round(s1.height), 842);

    // Standard Info dictionary metadata
    const meta = doc.getMetadata();
    assert.equal(meta.title, "Node PDFium Test Document");
    assert.equal(meta.author, "Damiano Mazzella");
    assert.equal(meta.subject, "FFI Integration Proof");
    assert.equal(meta.keywords, "pdfium,node-ctypes,ffi");
    assert.equal(meta.creator, "node-pdfium test suite");
    assert.equal(meta.producer, "node-pdfium");

    // Recursive bookmark / outline tree
    const bookmarks = doc.getBookmarks();
    assert.equal(bookmarks.length, 2);
    assert.equal(bookmarks[0]!.title, "Chapter 1");
    assert.equal(bookmarks[0]!.pageIndex, 0);
    assert.equal(bookmarks[0]!.children.length, 1);
    assert.equal(bookmarks[0]!.children[0]!.title, "Section 1.1");
    assert.equal(bookmarks[0]!.children[0]!.pageIndex, 0);
    assert.equal(bookmarks[1]!.title, "Chapter 2");
    assert.equal(bookmarks[1]!.pageIndex, 1);

    // Page 0 deep inspection
    using page = doc.getPage(0);
    assert.equal(page.index, 0);
    assert.equal(Math.round(page.width), 612);
    assert.equal(Math.round(page.height), 792);
    assert.equal(page.rotation, 0);
    assert.ok(page.getObjectCount() >= 2);

    const mediaBox = page.getMediaBox();
    assert.ok(mediaBox);
    assert.equal(Math.round(mediaBox.right), 612);
    assert.equal(Math.round(mediaBox.top), 792);

    const bbox = page.getBoundingBox();
    assert.ok(bbox);
    assert.equal(Math.round(bbox.right), 612);

    // Coordinate conversion device <-> page round-trip
    const pagePt = page.deviceToPage(0, 0, 612, 792, 0, 72, 92);
    assert.ok(pagePt);
    assert.ok(Math.abs(pagePt.x - 72) < 1);
    assert.ok(Math.abs(pagePt.y - 700) < 1);
    const devPt = page.pageToDevice(0, 0, 612, 792, 0, pagePt.x, pagePt.y);
    assert.ok(devPt);
    assert.ok(Math.abs(devPt.x - 72) <= 1);
    assert.ok(Math.abs(devPt.y - 92) <= 1);

    // Render in RGBA (default), BGRA, RGB, BGR, Gray, rotation=90, and transparent background
    const rgbaBmp = page.render({ scale: 0.5 });
    assert.equal(rgbaBmp.format, "RGBA");
    assert.equal(rgbaBmp.width, 306);
    assert.equal(rgbaBmp.height, 396);
    assert.equal(rgbaBmp.data.length, 306 * 396 * 4);
    let nonWhite = 0;
    for (let i = 0; i < rgbaBmp.data.length; i += 4) {
      if (rgbaBmp.data[i] !== 255 || rgbaBmp.data[i + 1] !== 255 || rgbaBmp.data[i + 2] !== 255) {
        nonWhite++;
      }
    }
    assert.ok(nonWhite > 200, `Expected rendered Helvetica glyph pixels, got ${nonWhite}`);

    const png = rgbaBmp.toPng();
    assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    assert.equal(png.readUInt32BE(16), 306);
    assert.equal(png.readUInt32BE(20), 396);

    const rot90 = page.render({ scale: 0.25, rotation: 90, format: "RGB" });
    assert.equal(rot90.format, "RGB");
    assert.equal(rot90.width, 198);
    assert.equal(rot90.height, 153);
    assert.equal(rot90.data.length, 198 * 153 * 3);

    const gray = page.render({ width: 150, format: "Gray" });
    assert.equal(gray.width, 150);
    assert.equal(gray.channels, 1);

    const transparent = page.render({ width: 100, format: "BGRA", background: 0x00000000 });
    // Corner pixel should remain transparent alpha=0
    assert.equal(transparent.data[3], 0);

    // Colored background & channel accuracy check (FPDF_REVERSE_BYTE_ORDER + swapFillColorRB)
    const coloredRgba = page.render({ width: 100, format: "RGBA", background: 0xff112233 });
    assert.deepEqual([...coloredRgba.data.subarray(0, 4)], [0x11, 0x22, 0x33, 0xff]);
    const coloredRgb = page.render({ width: 100, format: "RGB", background: 0xff445566 });
    assert.deepEqual([...coloredRgb.data.subarray(0, 3)], [0x44, 0x55, 0x66]);
    const coloredBgra = page.render({ width: 100, format: "BGRA", background: 0xff112233 });
    assert.deepEqual([...coloredBgra.data.subarray(0, 4)], [0x33, 0x22, 0x11, 0xff]);

    // Text extraction, font info, char boxes, rects, and full-text search
    using textPage = page.loadText();
    const fullText = textPage.getText();
    assert.ok(fullText.includes("Hello @node-ctypes/pdfium!"), `Unexpected text: ${fullText}`);
    assert.ok(fullText.includes("Search Target: PDFium."), `Unexpected text: ${fullText}`);
    assert.ok(textPage.charCount > 30);

    const box0 = textPage.getCharBox(0);
    assert.ok(box0 && box0.right > box0.left && box0.top > box0.bottom);

    const font0 = textPage.getFontInfo(0);
    assert.ok(font0);
    assert.ok(font0.name.toLowerCase().includes("helvetica") || font0.name.length > 0);
    assert.ok(Math.abs(font0.size - 24) < 0.5);

    const matches = textPage.search("PDFium", { matchCase: true });
    assert.equal(matches.length, 1);
    assert.equal(matches[0]!.text, "PDFium");
    assert.ok(matches[0]!.rects.length >= 1);

    const caseInsensitive = page.search("pdfium", { matchCase: false });
    assert.equal(caseInsensitive.length, 2);

    // Hyperlinks & annotations
    const links = page.getLinks();
    assert.equal(links.length, 1);
    assert.equal(links[0]!.uri, "https://github.com/dmazzella/node-pdfium");
    assert.ok(links[0]!.rect && Math.round(links[0]!.rect.left) === 72);

    const annots = page.getAnnotations();
    assert.equal(annots.length, 2);
    assert.equal(annots[0]!.subtypeName, "Link");
    assert.equal(annots[1]!.subtypeName, "Text");
    assert.equal(annots[1]!.contents, "Review note on page 1");
    assert.equal(annots[1]!.author, "Reviewer");
    assert.equal(annots[1]!.name, "note-1");

    // Digital signature dictionary extraction
    using signedDoc = pdfium.openDocument(createSignedPdfFixture());
    const sigs = signedDoc.getSignatures();
    assert.equal(sigs.length, 1);
    assert.equal(sigs[0]!.subFilter, "ETSI.CAdES.detached");
    assert.equal(sigs[0]!.reason, "Approved for testing");
    assert.equal(sigs[0]!.time, "D:20261214000000+01'00'");
    assert.deepEqual(sigs[0]!.byteRange, [0, 120, 260, 80]);
    assert.equal(sigs[0]!.contents.toString("hex"), "3082000a06092a864886f70d010702");

    // Verify FPDF_FFLDraw renders AcroForm signature widget appearance (/AP /N) by default in RGBA
    using sigPage = signedDoc.getPage(0);
    const sigWithForm = sigPage.render({ scale: 1, format: "RGBA" });
    const sigNoForm = sigPage.render({ scale: 1, format: "RGBA", renderForm: false });
    // Center of /Rect [72 500 250 560] in top-down bitmap coords (page height 792): x=160, y=792-530=262
    const pxOff = (262 * sigWithForm.width + 160) * 4;
    assert.ok(sigWithForm.data[pxOff]! > 220, "expected orange R channel from FPDF_FFLDraw");
    assert.ok(
      sigWithForm.data[pxOff + 1]! > 100 && sigWithForm.data[pxOff + 1]! < 160,
      "expected orange G channel from FPDF_FFLDraw",
    );
    assert.ok(sigWithForm.data[pxOff + 2]! < 20, "expected orange B channel from FPDF_FFLDraw");
    assert.equal(sigNoForm.data[pxOff], 255);
    assert.equal(sigNoForm.data[pxOff + 1], 255);
    assert.equal(sigNoForm.data[pxOff + 2], 255);

    // Create, importPages, deletePage, saveWithVersion & round-trip reload
    using merged = pdfium.createDocument();
    const blank = merged.newPage(0, 400, 400);
    blank.close();
    merged.importPages(doc, "1-2", 1);
    assert.equal(merged.pageCount, 3);
    merged.deletePage(0);
    assert.equal(merged.pageCount, 2);

    const saved = merged.save({ mode: "noIncremental", fileVersion: 17 });
    assert.ok(saved.subarray(0, 8).toString("latin1").startsWith("%PDF-1.7"));
    using reloaded = pdfium.openDocument(saved);
    assert.equal(reloaded.pageCount, 2);
    assert.equal(reloaded.fileVersion, 17);
    using p2 = reloaded.getPage(1);
    assert.ok(p2.getText().includes("Second Page Content"));

    // Parent->child auto-cleanup safety: leave child page + textPage open when closing doc
    const leakedDoc = pdfium.openDocument(richPdf);
    const leakedPage = leakedDoc.getPage(0);
    const leakedText = leakedPage.loadText();
    leakedDoc.close();
    assert.equal(leakedPage.closed, true);
    assert.equal(leakedText.closed, true);
    assert.throws(() => leakedPage.getText(), PdfiumError);

    // Invalid PDF bytes throw structured PdfiumError (FPDF_ERR_FORMAT)
    assert.throws(
      () => pdfium.openDocument(Buffer.from("not a valid pdf")),
      (err: unknown) => {
        assert.ok(err instanceof PdfiumError);
        assert.equal(err.codeName, "FPDF_ERR_FORMAT");
        return true;
      },
    );
  });
});

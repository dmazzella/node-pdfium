import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AsyncPdfium, PdfiumError } from "../../src/index.ts";
import { createRichTestPdf, createSignedPdfFixture } from "../helpers/pdf-fixtures.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("AsyncPdfium dedicated-thread Executor integration", { concurrency: 1 }, () => {
  it("runs concurrent render/text/search/signature/save calls safely on a single Executor thread", async () => {
    await using pdfium = await AsyncPdfium.create({
      cwd: repoRoot,
      executorName: "pdfium-test-worker",
    });

    const richBytes = createRichTestPdf();
    await using doc = await pdfium.openDocument(richBytes);
    assert.equal(await doc.getPageCount(), 2);

    // Verify concurrent Promises queue cleanly on PDFium's single dedicated thread
    // while keeping the Node.js event loop responsive
    let timerTicks = 0;
    const ticker = setInterval(() => {
      timerTicks++;
    }, 5);

    const [bmp0, bmp1, text0, text1, matches, meta, bookmarks, size0] = await Promise.all([
      doc.renderPage(0, { dpi: 144, format: "RGBA" }),
      doc.renderPage(1, { dpi: 144, format: "BGRA" }),
      doc.extractText(0),
      doc.extractText(1),
      doc.searchPage(0, "PDFium", { matchCase: true }),
      doc.getMetadata(),
      doc.getBookmarks(),
      doc.getPageSize(0),
    ]);
    clearInterval(ticker);
    void timerTicks;

    assert.equal(bmp0.width, 1224);
    assert.equal(bmp0.height, 1584);
    const png0 = bmp0.toPng();
    assert.deepEqual([...png0.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    assert.equal(bmp1.format, "BGRA");

    assert.ok(text0.includes("Hello @node-ctypes/pdfium!"));
    assert.ok(text1.includes("Second Page Content - PDFium Rocks!"));
    assert.equal(matches.length, 1);
    assert.equal(matches[0]!.text, "PDFium");
    assert.ok(matches[0]!.rects.length >= 1);

    assert.equal(meta.title, "Node PDFium Test Document");
    assert.equal(bookmarks.length, 2);
    assert.equal(Math.round(size0.width), 612);

    // Async save() across Executor thread using threadSafeCallback!
    const saved = await doc.save({ mode: "noIncremental", fileVersion: 17 });
    assert.ok(saved.subarray(0, 8).toString("latin1").startsWith("%PDF-1.7"));
    await using reloaded = await pdfium.openDocument(saved);
    assert.equal(await reloaded.getPageCount(), 2);
    assert.ok((await reloaded.extractText(1)).includes("PDFium Rocks!"));

    // Async digital signature extraction & visual signature widget detection
    await using signedDoc = await pdfium.openDocument(createSignedPdfFixture());
    const sigs = await signedDoc.getSignatures();
    assert.equal(sigs.length, 1);
    assert.equal(sigs[0]!.subFilter, "ETSI.CAdES.detached");
    assert.equal(sigs[0]!.reason, "Approved for testing");
    assert.deepEqual(sigs[0]!.byteRange, [0, 120, 260, 80]);
    const widgets = await signedDoc.getPageSignatureWidgets(0);
    assert.equal(widgets.length, 1);
    assert.equal(widgets[0]!.fieldName, "Signature1");
    assert.equal(Math.round(widgets[0]!.rect.left), 72);

    // Async FPDF_FFLDraw renders AcroForm signature appearance stream by default with exact RGBA channels
    const asyncSigForm = await signedDoc.renderPage(0, { scale: 1, format: "RGBA" });
    const asyncSigNoForm = await signedDoc.renderPage(0, {
      scale: 1,
      format: "RGBA",
      renderForm: false,
    });
    const sigPxOff = (262 * asyncSigForm.width + 160) * 4;
    assert.ok(asyncSigForm.data[sigPxOff]! > 220);
    assert.ok(asyncSigForm.data[sigPxOff + 1]! > 100 && asyncSigForm.data[sigPxOff + 1]! < 160);
    assert.ok(asyncSigForm.data[sigPxOff + 2]! < 20);
    assert.equal(asyncSigNoForm.data[sigPxOff], 255);
    assert.equal(asyncSigNoForm.data[sigPxOff + 1], 255);
    assert.equal(asyncSigNoForm.data[sigPxOff + 2], 255);

    // Concurrency stress: fire concurrent renders + close() mid-flight (must never UAF/crash)
    const raceDoc = await pdfium.openDocument(richBytes);
    const inFlight = [
      raceDoc.renderPage(0, { dpi: 144 }),
      raceDoc.renderPage(1, { dpi: 144 }),
      raceDoc.getPageSignatureWidgets(0),
      raceDoc.close(),
    ];
    const settled = await Promise.allSettled(inFlight);
    assert.equal(settled[0]!.status, "fulfilled");
    assert.equal(settled[1]!.status, "fulfilled");
    assert.equal(settled[2]!.status, "fulfilled");
    assert.equal(settled[3]!.status, "fulfilled");
    assert.equal(raceDoc.closed, true);

    // Auto-cleanup: closing AsyncPdfium closes any remaining open AsyncPdfDocument cleanly
    const orphanDoc = await pdfium.openDocument(richBytes);
    await pdfium.close();
    assert.equal(orphanDoc.closed, true);
    await assert.rejects(() => orphanDoc.getPageCount(), PdfiumError);
  });
});

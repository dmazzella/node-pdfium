import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AsyncPdfium,
  PdfBitmap,
  PdfImage,
  PdfMatrix,
  PdfiumError,
  PdfiumLibrary,
  type PdfCustomSource,
} from "../../src/index.ts";
import {
  SAMPLE_JPEG_2X2,
  createFormImagePdfFixture,
  createQuadrantPdfFixture,
  createRichTestPdf,
  createSignedPdfFixture,
} from "../helpers/pdf-fixtures.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function sampleCenterRgb(bmp: PdfBitmap): [number, number, number] {
  const cx = Math.floor(bmp.width / 2);
  const cy = Math.floor(bmp.height / 2);
  const off = (cy * bmp.width + cx) * bmp.channels;
  return [bmp.data[off]!, bmp.data[off + 1]!, bmp.data[off + 2]!];
}

describe("v0.2 sync features: streaming, crop/colorScheme/matrix, page objects, images, attachments & N-up", { concurrency: 1 }, () => {
  it("streams PDFs via openCustom & openFileStream without loading whole file upfront", () => {
    using pdfium = PdfiumLibrary.init({ cwd: repoRoot });
    const pdfBytes = createRichTestPdf();

    let readCalls = 0;
    let sourceClosed = false;
    const customSource: PdfCustomSource = {
      length: pdfBytes.length,
      read(offset, size, target) {
        readCalls++;
        pdfBytes.copy(target, 0, offset, offset + size);
        return size;
      },
      close() {
        sourceClosed = true;
      },
    };

    const doc = pdfium.openCustom(customSource);
    assert.equal(doc.pageCount, 2);
    assert.ok(readCalls > 0);
    assert.equal(sourceClosed, false);
    using p0 = doc.getPage(0);
    assert.ok(p0.getText().includes("Hello @node-ctypes/pdfium!"));
    doc.close();
    assert.equal(sourceClosed, true);

    // openFileStream & openFile({ streaming: true }) on a temp file
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "node-pdfium-stream-"));
    const pdfPath = path.join(tmpDir, "rich.pdf");
    fs.writeFileSync(pdfPath, pdfBytes);
    try {
      using streamed = pdfium.openFile(pdfPath, { streaming: true });
      assert.equal(streamed.pageCount, 2);
      using page1 = streamed.getPage(1);
      assert.ok(page1.getText().includes("PDFium Rocks!"));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("renders cropped regions accurately across all 4 rotations, colorScheme, and axis-aligned matrix + FPDF_FFLDraw", () => {
    using pdfium = PdfiumLibrary.init({ cwd: repoRoot });
    using quadDoc = pdfium.openDocument(createQuadrantPdfFixture());
    using quadPage = quadDoc.getPage(0);

    // Isolate Top-Left quadrant [0..100, 50..100] (BLUE: 0,0,255) by cropping bottom=50, right=100
    // Center pixel MUST be BLUE at EVERY rotation (0, 90, 180, 270)!
    const blueCrop = { left: 0, bottom: 50, right: 100, top: 0 };
    for (const rotation of [0, 90, 180, 270] as const) {
      const bmp = quadPage.render({ scale: 1, rotation, crop: blueCrop, format: "RGBA" });
      if (rotation === 0 || rotation === 180) {
        assert.equal(bmp.width, 100);
        assert.equal(bmp.height, 50);
      } else {
        assert.equal(bmp.width, 50);
        assert.equal(bmp.height, 100);
      }
      const [r, g, b] = sampleCenterRgb(bmp);
      assert.ok(r < 10 && g < 10 && b > 245, `rotation=${rotation} expected BLUE, got [${r},${g},${b}]`);
    }

    // Isolate Bottom-Right quadrant [100..200, 0..50] (GREEN: 0,255,0) using tuple crop [100, 0, 0, 50]
    for (const rotation of [0, 90, 180, 270] as const) {
      const bmp = quadPage.render({ scale: 1, rotation, crop: [100, 0, 0, 50], format: "RGBA" });
      const [r, g, b] = sampleCenterRgb(bmp);
      assert.ok(r < 10 && g > 245 && b < 10, `rotation=${rotation} expected GREEN, got [${r},${g},${b}]`);
    }

    // colorScheme (dark mode: black background + pure red text)
    using richDoc = pdfium.openDocument(createRichTestPdf());
    using richPage = richDoc.getPage(0);
    const darkBmp = richPage.render({
      scale: 0.5,
      format: "RGBA",
      background: 0xff000000,
      colorScheme: {
        pathFill: 0xff00ff00,
        pathStroke: 0xff00ff00,
        textFill: 0xffff0000,
        textStroke: 0xffff0000,
      },
    });
    let redGlyphPixels = 0;
    for (let i = 0; i < darkBmp.data.length; i += 4) {
      if (darkBmp.data[i]! > 150 && darkBmp.data[i + 2]! < 20) redGlyphPixels++;
    }
    assert.ok(redGlyphPixels > 50, `Expected red colorScheme text pixels, got ${redGlyphPixels}`);

    // Reject colorScheme + matrix combination
    assert.throws(
      () =>
        richPage.render({
          matrix: PdfMatrix.identity(),
          colorScheme: {
            pathFill: 0xffffffff,
            pathStroke: 0xffffffff,
            textFill: 0xffffffff,
            textStroke: 0xffffffff,
          },
        }),
      PdfiumError,
    );

    // Axis-aligned matrix tile rendering ALSO renders AcroForm signature widget via FPDF_FFLDraw!
    using signedDoc = pdfium.openDocument(createSignedPdfFixture());
    const widgets = signedDoc.getPageSignatureWidgets(0);
    assert.equal(widgets.length, 1);
    assert.equal(widgets[0]!.fieldName, "Signature1");

    using sigPage = signedDoc.getPage(0);
    // Tile covering signature widget around x=160, y=262 at scale=1: shift (-100, -200) into 120x120 tile
    const tileMatrix = PdfMatrix.scale(1, 1).translate(-100, -200);
    const tileBmp = sigPage.render({ width: 120, height: 120, matrix: tileMatrix, format: "RGBA" });
    // Widget center (160, 262) lands at tile pixel (60, 62)
    const off = (62 * tileBmp.width + 60) * 4;
    assert.ok(tileBmp.data[off]! > 220, "expected orange R channel in matrix tile via FPDF_FFLDraw");
    assert.ok(tileBmp.data[off + 1]! > 100 && tileBmp.data[off + 1]! < 160);
    assert.ok(tileBmp.data[off + 2]! < 20);
  });

  it("inspects & extracts recursive Form XObject images, embeds JPEG & Bitmap images, edits boxes/rotation/attachments/N-up", () => {
    using pdfium = PdfiumLibrary.init({ cwd: repoRoot });

    // 1. Recursive Form XObject traversal & raw JPEG vs PNG extraction
    using imgDoc = pdfium.openDocument(createFormImagePdfFixture());
    using imgPage = imgDoc.getPage(0);
    assert.equal(imgPage.getImages({ maxDepth: 0 }).length, 1);
    const allImages = imgPage.getImages({ maxDepth: 2 });
    assert.equal(allImages.length, 2);
    assert.ok(allImages[0] instanceof PdfImage);
    assert.equal(allImages[0]!.depth, 0);
    assert.equal(allImages[1]!.depth, 1);

    const meta = allImages[0]!.getMetadata();
    assert.ok(meta && meta.width === 2 && meta.height === 2);
    assert.deepEqual(allImages[0]!.getFilters(), ["DCTDecode"]);
    const rawExtract = allImages[0]!.extract({ preferRaw: true });
    assert.equal(rawExtract.format, "jpg");
    assert.equal(rawExtract.data[0], 0xff);
    assert.equal(rawExtract.data[1], 0xd8);
    const pngExtract = allImages[0]!.extract({ preferRaw: false });
    assert.equal(pngExtract.format, "png");
    assert.equal(pngExtract.width, 2);
    assert.equal(pngExtract.height, 2);

    // 2. Create new PDF, embed JPEG image + raw PdfBitmap image, remove/re-insert, generateContent, save & reload
    using created = pdfium.createDocument();
    using p0 = created.newPage(0, 200, 200);

    const jpgObj = created.createImageObject();
    assert.equal(jpgObj.owned, true);
    jpgObj.loadJpeg(SAMPLE_JPEG_2X2);
    jpgObj.setImageMatrix(PdfMatrix.scale(50, 50).translate(10, 10));
    p0.insertObject(jpgObj);
    assert.equal(jpgObj.owned, false);

    // Build a 4x4 solid cyan RGBA bitmap and embed via setBitmap
    const cyanPixels = Buffer.alloc(4 * 4 * 4);
    for (let i = 0; i < cyanPixels.length; i += 4) {
      cyanPixels[i] = 0;
      cyanPixels[i + 1] = 255;
      cyanPixels[i + 2] = 255;
      cyanPixels[i + 3] = 255;
    }
    const cyanBmp = new PdfBitmap(4, 4, "RGBA", cyanPixels);
    const bmpObj = created.createImageObject();
    bmpObj.setBitmap(cyanBmp);
    bmpObj.setImageMatrix({ a: 80, b: 0, c: 0, d: 80, e: 100, f: 100 });
    p0.insertObject(bmpObj);

    // Verify removeObject returns ownership cleanly and re-insert works
    p0.removeObject(bmpObj);
    assert.equal(bmpObj.owned, true);
    p0.insertObject(bmpObj);
    assert.equal(bmpObj.owned, false);

    // Mutate rotation & cropBox
    p0.setRotation(90);
    assert.equal(p0.rotation, 90);
    p0.setRotation(0);
    p0.setCropBox({ left: 0, bottom: 0, right: 200, top: 200 });
    const boxes = p0.getBoxes();
    assert.ok(boxes.cropBox && Math.round(boxes.cropBox.right) === 200);

    p0.generateContent();

    // 3. Attachments add / read / delete round-trip
    created.addAttachment("hello.txt", Buffer.from("Hello Attachment!"), {
      description: "Greeting file",
    });
    created.addAttachment("temp.bin", Buffer.from([1, 2, 3]));
    assert.equal(created.getAttachments().length, 2);
    created.deleteAttachment(1);

    const saved = created.save({ fileVersion: 17 });
    using reloaded = pdfium.openDocument(saved);
    const atts = reloaded.getAttachments();
    assert.equal(atts.length, 1);
    assert.equal(atts[0]!.name, "hello.txt");
    assert.equal(atts[0]!.data.toString("utf8"), "Hello Attachment!");
    assert.equal(atts[0]!.description, "Greeting file");

    using rp0 = reloaded.getPage(0);
    assert.equal(rp0.getImages().length, 2);
    const rendered = rp0.render({ scale: 1, format: "RGBA" });
    // Center of cyan image [100..180, 100..180] in top-down coords on 200x200 page -> (140, 60)
    const cyanOff = (60 * rendered.width + 140) * 4;
    assert.ok(rendered.data[cyanOff]! < 20, "expected cyan R~0");
    assert.ok(rendered.data[cyanOff + 1]! > 235, "expected cyan G~255");
    assert.ok(rendered.data[cyanOff + 2]! > 235, "expected cyan B~255");

    // 4. importPagesByIndex & importNPagesToOne (independent lifetime!)
    using richDoc = pdfium.openDocument(createRichTestPdf());
    using reordered = pdfium.createDocument();
    reordered.importPagesByIndex(richDoc, [1, 0, 1]);
    assert.equal(reordered.pageCount, 3);
    using firstPage = reordered.getPage(0);
    assert.ok(firstPage.getText().includes("Second Page Content"));
    assert.equal(reordered.copyViewerPreferences(richDoc), true);
    using emptyDoc = pdfium.createDocument();
    assert.equal(reordered.copyViewerPreferences(emptyDoc), false);

    const nupDoc = richDoc.importNPagesToOne({
      outputWidth: 842,
      outputHeight: 595,
      cols: 2,
      rows: 1,
    });
    // Closing richDoc MUST NOT invalidate nupDoc
    richDoc.close();
    assert.equal(nupDoc.closed, false);
    assert.equal(nupDoc.pageCount, 1);
    const nupSize = nupDoc.getPageSize(0);
    assert.equal(Math.round(nupSize.width), 842);
    assert.equal(Math.round(nupSize.height), 595);
    nupDoc.close();
  });
});

describe("v0.2 AsyncPdfium full sync parity", { concurrency: 1 }, () => {
  it("supports streaming openCustom/openFileStream, crop/colorScheme, image extraction, attachments, boxes, links, annotations, flatten & N-up", async () => {
    await using pdfium = await AsyncPdfium.create({ cwd: repoRoot });

    // 1. Streaming via AsyncPdfium.openCustom & openFile({ streaming: true }) across Executor thread!
    const richBytes = createRichTestPdf();
    let asyncReads = 0;
    let asyncClosed = false;
    await using customDoc = await pdfium.openCustom({
      length: richBytes.length,
      read(offset, size, target) {
        asyncReads++;
        richBytes.copy(target, 0, offset, offset + size);
        return size;
      },
      close() {
        asyncClosed = true;
      },
    });
    assert.equal(await customDoc.getPageCount(), 2);
    assert.equal(await customDoc.getFileVersion(), 14);
    assert.equal(await customDoc.getSecurityHandlerRevision(), -1);
    assert.equal(typeof (await customDoc.getPermissions()), "number");
    assert.equal(await customDoc.isTagged(), false);
    assert.equal(await customDoc.getPageLabel(0), null);
    assert.ok(asyncReads > 0);

    const links = await customDoc.getPageLinks(0);
    assert.equal(links.length, 1);
    assert.equal(links[0]!.uri, "https://github.com/dmazzella/node-pdfium");

    const annots = await customDoc.getPageAnnotations(0);
    assert.equal(annots.length, 2);
    assert.equal(annots[1]!.contents, "Review note on page 1");
    assert.ok((await customDoc.getPageObjectCount(0)) >= 2);

    // Rotation & box mutators + flatten
    assert.equal(await customDoc.getPageRotation(0), 0);
    await customDoc.setPageRotation(0, 90);
    assert.equal(await customDoc.getPageRotation(0), 90);
    await customDoc.setPageRotation(0, 0);
    await customDoc.setPageBox(0, "crop", { left: 10, bottom: 10, right: 600, top: 780 });
    const boxes = await customDoc.getPageBoxes(0);
    assert.ok(boxes.cropBox && Math.round(boxes.cropBox.left) === 10);

    const flatRes = await customDoc.flattenPage(0);
    assert.ok(flatRes === "success" || flatRes === "nothingToDo");

    await customDoc.close();
    assert.equal(asyncClosed, true);

    // 2. Async crop + colorScheme
    await using quadDoc = await pdfium.openDocument(createQuadrantPdfFixture());
    const croppedAsync = await quadDoc.renderPage(0, {
      scale: 1,
      rotation: 90,
      crop: { left: 0, bottom: 50, right: 100, top: 0 },
    });
    const [r, g, b] = sampleCenterRgb(croppedAsync);
    assert.ok(r < 10 && g < 10 && b > 245, `Async cropped 90deg expected BLUE, got [${r},${g},${b}]`);

    await using richDoc = await pdfium.openDocument(richBytes);
    const darkAsync = await richDoc.renderPage(0, {
      scale: 0.5,
      background: 0xff000000,
      colorScheme: {
        pathFill: 0xff00ff00,
        pathStroke: 0xff00ff00,
        textFill: 0xffff0000,
        textStroke: 0xffff0000,
      },
    });
    let redPx = 0;
    for (let i = 0; i < darkAsync.data.length; i += 4) {
      if (darkAsync.data[i]! > 150 && darkAsync.data[i + 2]! < 20) redPx++;
    }
    assert.ok(redPx > 50);

    // 3. Async recursive image extraction
    await using formImgDoc = await pdfium.openDocument(createFormImagePdfFixture());
    const extractedAsync = await formImgDoc.extractPageImages(0, { maxDepth: 2 });
    assert.equal(extractedAsync.length, 2);
    assert.equal(extractedAsync[0]!.format, "jpg");
    assert.equal(extractedAsync[1]!.format, "jpg");

    // 4. Async attachments R/W + newPage + importPagesByIndex + importNPagesToOne
    await using draft = await pdfium.createDocument();
    await draft.newPage(0, 300, 300);
    await draft.importPagesByIndex(richDoc, [1, 0]);
    assert.equal(await draft.getPageCount(), 3);
    await draft.addAttachment("async.txt", Buffer.from("Async Payload"), {
      description: "From executor",
    });
    const saved = await draft.save();
    await using reloaded = await pdfium.openDocument(saved);
    const atts = await reloaded.getAttachments();
    assert.equal(atts.length, 1);
    assert.equal(atts[0]!.name, "async.txt");
    assert.equal(atts[0]!.data.toString("utf8"), "Async Payload");
    await reloaded.deleteAttachment(0);
    assert.equal((await reloaded.getAttachments()).length, 0);

    await using nupAsync = await richDoc.importNPagesToOne({
      outputWidth: 842,
      outputHeight: 595,
      cols: 2,
      rows: 1,
    });
    assert.equal(await nupAsync.getPageCount(), 1);
    assert.equal(await draft.copyViewerPreferences(richDoc), true);
    await using emptyAsync = await pdfium.createDocument();
    assert.equal(await draft.copyViewerPreferences(emptyAsync), false);
  });
});

# Dedicated-Thread Async Executor (`AsyncPdfium`)

## Why `AsyncPdfium` Exists

Google PDFium is **single-threaded**: calling PDFium simultaneously from multiple OS threads corrupts internal state. At the same time, rendering high-DPI PDF pages synchronously on the Node.js or Electron main thread blocks timers, network I/O, and UI painting.

`AsyncPdfium` solves both problems using [`node-ctypes`](https://github.com/dmazzella/node-ctypes)'s **`Executor`**:

1. A single persistent OS worker thread (`new Executor({ name: "pdfium" })`) is created when `AsyncPdfium.create()` runs.
2. `FPDF_InitLibraryWithConfig` runs on that dedicated thread.
3. Every `AsyncPdfDocument` call (`renderPage`, `extractText`, `searchPage`, `extractPageImages`, `getMetadata`, `getBookmarks`, `getAttachments`, `getPageLinks`, `getPageAnnotations`, `getSignatures`, `getPageSignatureWidgets`, `importPages`, `importPagesByIndex`, `importNPagesToOne`, `flattenPage`, `save`, `close`) executes through `raw.on(executor)` in strict FIFO order on **that same thread**.
4. Both streaming input (`openFileStream()` / `openCustom()` for `FPDF_FILEACCESS.m_GetBlock`) and `doc.save()` (`FPDF_FILEWRITE.WriteBlock`) use `node-ctypes`'s `threadSafeCallback`, marshaling random-access reads and written PDF chunks cleanly across the `Executor` boundary without blocking the event loop.
5. `FPDF_DestroyLibrary` runs on that same thread before the `Executor` is shut down.

## Usage Pattern

```ts
import { AsyncPdfium } from "@node-ctypes/pdfium";

await using pdfium = await AsyncPdfium.create({
  executorName: "pdfium-worker",
});

await using doc = await pdfium.openFile("large-report.pdf");
const pageCount = await doc.getPageCount();

// Safely fire concurrent requests from multiple HTTP routes or UI panels
const bitmaps = await Promise.all(
  Array.from({ length: Math.min(pageCount, 4) }, (_, i) =>
    doc.renderPage(i, { dpi: 150, format: "RGBA" }),
  ),
);

const pngs = bitmaps.map((b) => b.toPng());
const saved = await doc.save({ fileVersion: 17 });
```

## Electron Compatibility (Mirror Mode)

`AsyncPdfium` and `PdfiumLibrary` both run identically when `NODE_CTYPES_NO_EXTERNAL_BUFFERS=1` is enabled (required on Electron / V8 sandboxes where external `ArrayBuffer` backing stores are disallowed). Every rendered `PdfBitmap` copies pixels into a standard JS `Buffer` before releasing the native `FPDF_BITMAP`.

# Dedicated-Thread Async Executor (`AsyncPdfium`)

## Why `AsyncPdfium` Exists

Google PDFium is **single-threaded**: calling PDFium simultaneously from multiple OS threads corrupts internal state. At the same time, rendering high-DPI PDF pages synchronously on the Node.js or Electron main thread blocks timers, network I/O, and UI painting.

`AsyncPdfium` solves both problems using [`node-ctypes`](https://github.com/dmazzella/node-ctypes)'s **`Executor`**:

1. A single persistent OS worker thread (`new Executor({ name: "pdfium" })`) is created when `AsyncPdfium.create()` runs.
2. `FPDF_InitLibraryWithConfig` runs on that dedicated thread.
3. Every `AsyncPdfDocument` call (`renderPage`, `extractText`, `searchPage`, `extractPageImages`, `getMetadata`, `getBookmarks`, `getAttachments`, `getPageLinks`, `getPageAnnotations`, `getSignatures`, `getPageSignatureWidgets`, `importPages`, `importPagesByIndex`, `importNPagesToOne`, `flattenPage`, `save`, `close`) executes through `raw.on(executor)` in strict FIFO order on **that same thread**.
4. Disk streaming (`openFileStream()`) runs natively via `FPDF_LoadDocument` on the `Executor` thread with zero JS `fs.readSync` callbacks (and automatically falls back to `FPDF_LoadCustomDocument` for non-ASCII paths on Windows); custom JS streams (`openCustom()`) and `doc.save()` (`FPDF_FILEWRITE.WriteBlock`) marshal cleanly across the `Executor` boundary via `node-ctypes`'s `threadSafeCallback`.
5. `FPDF_DestroyLibrary` runs on that same thread before the `Executor` is shut down.

## Usage Pattern

```ts
import { AsyncPdfium } from "@node-ctypes/pdfium";

await using pdfium = await AsyncPdfium.create({
  executorName: "pdfium-worker",
  maxPendingRenderBytes: 128 * 1024 * 1024,
});

await using doc = await pdfium.openFileStream("large-report.pdf");
const pageCount = await doc.getPageCount();

// Safely fire concurrent requests from multiple HTTP routes or UI panels
const bitmaps = await Promise.all(
  Array.from({ length: Math.min(pageCount, 4) }, (_, i) =>
    doc.renderPage(i, {
      dpi: 150,
      format: "RGBA",
      priority: i === 0 ? "high" : "low",
    }),
  ),
);

const pngs = await Promise.all(bitmaps.map((b) => b.toPngAsync()));
const saved = await doc.save({ fileVersion: 17 });
```

## Single Runtime Per Process

Because PDFium maintains process-global state, `@node-ctypes/pdfium` actively enforces a single active runtime per OS process across `PdfiumLibrary.init()`, `AsyncPdfium.create()`, multiple JS realms, and `worker_threads` — attempting to initialize a second concurrent runtime throws `PdfiumError` (`PDFIUM_ERR_RUNTIME_ACTIVE`, code `-4`). Close the active runtime first, or isolate parallel PDFium runtimes into separate OS processes (such as Electron `utilityProcess` or `node:child_process`).

## Priority Queue, Cancellation & Backpressure

- **Priority buckets**: Pass `priority: "high" | "normal" | "low"` to `doc.renderPage()` (for example `"high"` for the active viewport page and `"low"` for background thumbnails). `"high"` tasks always dequeue ahead of queued `"normal"` and `"low"` work.
- **Cancellation**: Pass an `AbortSignal` via `renderPage(index, { signal })` to cancel queued or in-flight renders cleanly with `PdfiumError` (`PDFIUM_ERR_ABORTED`, code `-5`).
- **Memory backpressure**: Pass `maxPendingRenderBytes` to `AsyncPdfium.create()` to bound total uncompressed render bitmap bytes queued or in flight; excess calls fail immediately with `PDFIUM_ERR_QUEUE_LIMIT` (`-6`). Inspect live pressure via `pdfium.pendingCount` and `pdfium.pendingRenderBytes`.

## Non-Blocking PNG Encoding

`PdfBitmap.toPngAsync()` and `encodePngAsync()` prepare PNG scanlines and offload `zlib.deflate` compression onto Node.js's libuv threadpool (while `AsyncPdfDocument.extractPageImages()` compresses decoded PNGs off both PDFium's FIFO queue and the main JS event loop).

## Electron Compatibility (Mirror Mode)

`AsyncPdfium` and `PdfiumLibrary` both run identically when `NODE_CTYPES_NO_EXTERNAL_BUFFERS=1` is enabled (required on Electron / V8 sandboxes where external `ArrayBuffer` backing stores are disallowed). Every rendered `PdfBitmap` copies pixels into a standard JS `Buffer` before releasing the native `FPDF_BITMAP`.

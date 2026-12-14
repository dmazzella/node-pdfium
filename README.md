# `@node-ctypes/pdfium`

Typed, memory-safe **Google PDFium** bindings and dedicated-thread **Executor** API for Node.js, powered by [`node-ctypes`](https://github.com/dmazzella/node-ctypes) and auto-generated from all 22 official Chromium PDFium C headers via [`@node-ctypes/ctypesgen`](https://github.com/dmazzella/node-ctypesgen).

- **Full PDFium API surface (`@node-ctypes/pdfium/raw`)**: all **469+ C functions**, **429+ constants/macros**, and **51 structs/opaque handles** auto-generated from official `fpdf*.h` headers with full JSDoc — portable across Linux, macOS, and Windows via `c_ulong`/`c_long`/`c_size_t`.
- **Single-thread `Executor` isolation (`AsyncPdfium`)**: PDFium is not thread-safe. `AsyncPdfium` pins all native initialization, rendering, text extraction, signature inspection, and `FPDF_SaveAsCopy` (`threadSafeCallback`) calls onto one persistent `node-ctypes` `Executor` worker thread — keeping the Node.js / Electron event loop completely responsive without `worker_threads` IPC copies.
- **Deterministic lifetime safety**: parent → child ownership tree (`PdfiumLibrary` → `PdfDocument` → `PdfPage` → `PdfTextPage`) with `Symbol.dispose` / `Symbol.asyncDispose` (`using` / `await using`), strong source-buffer pinning for `FPDF_LoadMemDocument64`, and structured `PdfiumError` exceptions on closed handles.
- **Zero extra runtime dependencies**: only `node-ctypes`. Includes a built-in pure-Node PNG encoder (`bitmap.toPng()`) and a zero-dependency `bblanchon/pdfium-binaries` `.tgz` downloader (`pdfium-download` / `ensurePdfiumBinary()`).
- **Electron-safe**: verified in both default mode and mirror mode (`NODE_CTYPES_NO_EXTERNAL_BUFFERS=1`).

## Quick Start

### 1. Install & fetch the official PDFium binary

```bash
npm install @node-ctypes/pdfium node-ctypes
npx pdfium-download
```

Or let your app resolve/download automatically on first start with `PdfiumLibrary.initOrDownload()` / `AsyncPdfium.createOrDownload()`.

### 2. Synchronous API (CLI, scripts, worker threads)

```ts
import fs from "node:fs";
import { PdfiumLibrary } from "@node-ctypes/pdfium";

using pdfium = PdfiumLibrary.init();
using doc = pdfium.openFile("invoice.pdf");

console.log(`Pages: ${doc.pageCount}, Title: ${doc.getMetadata().title}`);

using page = doc.getPage(0);
const bitmap = page.render({ dpi: 150, format: "RGBA" });
fs.writeFileSync("page-1.png", bitmap.toPng());

const text = page.getText();
const matches = page.search("Total", { matchCase: false });
const signatures = doc.getSignatures();
```

### 3. Dedicated-Thread Async API (HTTP servers, Electron apps)

```ts
import { AsyncPdfium } from "@node-ctypes/pdfium";

await using pdfium = await AsyncPdfium.create();
await using doc = await pdfium.openFile("contract.pdf");

// Safe concurrent calls — serialized on PDFium's single dedicated OS thread,
// never blocking the Node.js or Electron event loop.
const [page0, page1, text0, signatures] = await Promise.all([
  doc.renderPage(0, { dpi: 150 }),
  doc.renderPage(1, { dpi: 150 }),
  doc.extractText(0),
  doc.getSignatures(),
]);

const pngBytes = page0.toPng();
const savedPdf = await doc.save({ fileVersion: 17 });
```

### 4. Raw low-level escape hatch (`@node-ctypes/pdfium/raw`)

```ts
import { raw } from "@node-ctypes/pdfium";
// or: import * as pdfiumRaw from "@node-ctypes/pdfium/raw";
```

Every high-level handle (`pdfium.raw`, `doc.rawHandle`, `page.rawHandle`, `textPage.rawHandle`) exposes the underlying typed handle for direct interop with all 469+ official PDFium C functions.

## Binary Resolution Order

1. Explicit `{ libraryPath }` option (rewriting `.asar` → `.asar.unpacked` when unpacked exists)
2. `PDFIUM_LIBRARY_PATH` environment variable
3. Caller `{ searchDirs }`
4. Electron packaged resources (`<process.resourcesPath>/pdfium/<platform>-<arch>/`, `<process.resourcesPath>/pdfium/`, and `<process.resourcesPath>/app.asar.unpacked/vendor/pdfium/...`)
5. Local `./vendor/pdfium/<platform>-<arch>/`
6. OS user cache (`~/.cache/node-pdfium/chromium-8206/<platform>-<arch>/` or `%LOCALAPPDATA%\node-pdfium\...`)
7. System library via `node-ctypes` `find_library("pdfium")`

Supported prebuilt targets from [`bblanchon/pdfium-binaries`](https://github.com/bblanchon/pdfium-binaries): `darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, `win32-x64`, `win32-arm64`. Cross-platform downloads are supported via `npx pdfium-download --platform <os> --arch <arch> --dest <dir>` or `ensurePdfiumBinary({ platform, arch, destDir })`.

## Guides

- [Getting Started](guides/getting-started.md)
- [Rendering, Text Extraction & Search](guides/rendering-and-text.md)
- [Digital Signatures, Merging & Saving](guides/signatures-and-saving.md)
- [Dedicated-Thread Async Executor](guides/async-executor.md)
- [Raw PDFium Bindings & Regeneration](guides/raw-bindings.md)

## License

MIT — see [LICENSE](LICENSE) and [NOTICE](NOTICE).

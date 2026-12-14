# `@node-ctypes/pdfium`

[![npm version](https://img.shields.io/npm/v/@node-ctypes/pdfium.svg)](https://www.npmjs.com/package/@node-ctypes/pdfium)
[![npm downloads](https://img.shields.io/npm/dm/@node-ctypes/pdfium.svg)](https://www.npmjs.com/package/@node-ctypes/pdfium)
[![CI](https://github.com/dmazzella/node-pdfium/actions/workflows/ci.yml/badge.svg)](https://github.com/dmazzella/node-pdfium/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

Typed, memory-safe **Google PDFium** bindings and dedicated-thread **Executor** API for Node.js, powered by [`node-ctypes`](https://github.com/dmazzella/node-ctypes) and auto-generated from all 22 official Chromium PDFium C headers via [`@node-ctypes/ctypesgen`](https://github.com/dmazzella/node-ctypesgen).

- **Full PDFium API surface (`@node-ctypes/pdfium/raw`)**: all **469+ C functions**, **429+ constants/macros**, and **51 structs/opaque handles** auto-generated from official `fpdf*.h` headers with full JSDoc — portable across Linux, macOS, and Windows via `c_ulong`/`c_long`/`c_size_t`.
- **Single-thread `Executor` isolation (`AsyncPdfium`)**: PDFium is not thread-safe. `AsyncPdfium` pins all native initialization, rendering, text extraction, signature inspection, and `FPDF_SaveAsCopy` (`threadSafeCallback`) calls onto one persistent `node-ctypes` `Executor` worker thread — keeping the Node.js / Electron event loop completely responsive without `worker_threads` IPC copies.
- **AcroForm & visual digital signatures**: renders interactive form fields and `/Subtype /Widget` PAdES signature appearances by default (`FPDF_FFLDraw` / `renderForm`), inspects cryptographic `/Contents`/`/ByteRange` signatures (`doc.getSignatures()`), and locates visual signature rectangles (`doc.getPageSignatureWidgets(pageIndex)`).
- **Deterministic lifetime safety**: parent → child ownership tree (`PdfiumLibrary` → `PdfDocument` → `PdfPage` → `PdfTextPage`) with `Symbol.dispose` / `Symbol.asyncDispose` (`using` / `await using`), strong source-buffer pinning for `FPDF_LoadMemDocument64`, and structured `PdfiumError` exceptions on closed handles.
- **Zero extra runtime dependencies**: only `node-ctypes`. Includes a built-in pure-Node PNG encoder (`bitmap.toPng()`) and a zero-dependency `bblanchon/pdfium-binaries` `.tgz` downloader (`postinstall` / `pdfium-download` / `ensurePdfiumBinary()`).
- **Electron-ready**: verified in both default mode and mirror mode (`NODE_CTYPES_NO_EXTERNAL_BUFFERS=1`), with native `process.resourcesPath` and `.asar` → `.asar.unpacked` resolution.

## Quick Start

### 1. Install (auto-fetches PDFium for your OS/arch)

```bash
npm install @node-ctypes/pdfium
```

During `npm install`, `postinstall` automatically populates `@node-ctypes/pdfium`'s self-contained `vendor/pdfium/<platform>-<arch>/` directory (reusing the shared OS cache `~/.cache/node-pdfium` / `%LOCALAPPDATA%\node-pdfium` so repeated installs are instant).

- Set `PDFIUM_SKIP_DOWNLOAD=1` to skip the `postinstall` download (or use `npm install --ignore-scripts` and run `npx pdfium-download` / `PdfiumLibrary.initOrDownload()` / `AsyncPdfium.createOrDownload()` later).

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
const [page0, page1, text0, signatures, widgets] = await Promise.all([
  doc.renderPage(0, { dpi: 150 }), // renders AcroForm & signature appearances by default
  doc.renderPage(1, { dpi: 150 }),
  doc.extractText(0),
  doc.getSignatures(),
  doc.getPageSignatureWidgets(0),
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
5. Self-contained package vendor (`node_modules/@node-ctypes/pdfium/vendor/pdfium/<platform>-<arch>/`, rewriting `.asar` → `.asar.unpacked`)
6. Local `./vendor/pdfium/<platform>-<arch>/`
7. OS user cache (`~/.cache/node-pdfium/chromium-8206/<platform>-<arch>/` or `%LOCALAPPDATA%\node-pdfium\...`)
8. System library via `node-ctypes` `find_library("pdfium")`

Supported prebuilt targets from [`bblanchon/pdfium-binaries`](https://github.com/bblanchon/pdfium-binaries): `darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, `win32-x64`, `win32-arm64`. Cross-platform downloads are supported via `npx pdfium-download --platform <os> --arch <arch> --dest <dir>` or `ensurePdfiumBinary({ platform, arch, destDir })`.

## Electron Packaging

Shared libraries (`libpdfium.dylib`, `libpdfium.so`, `pdfium.dll`) and `node-ctypes`'s `.node` addon cannot be loaded from inside `app.asar`:

- **Same-platform builds (`asarUnpack`)**: add `**/*.node` and `**/vendor/pdfium/**` to `asarUnpack` in `electron-builder.yml` — `resolvePdfiumLibraryPath()` automatically rewrites `app.asar/...` to `app.asar.unpacked/...`.
- **Cross-platform / universal builds (`afterPack`)**: call `ensurePdfiumBinary({ platform, arch })` inside an `electron-builder` `afterPack` hook and copy the binary into `<resourcesDir>/pdfium/<platform>-<arch>/` (detected automatically via `process.resourcesPath`).

## Guides

- [Getting Started](https://github.com/dmazzella/node-pdfium/blob/main/guides/getting-started.md)
- [Rendering, Text Extraction & Search](https://github.com/dmazzella/node-pdfium/blob/main/guides/rendering-and-text.md)
- [Digital Signatures, Merging & Saving](https://github.com/dmazzella/node-pdfium/blob/main/guides/signatures-and-saving.md)
- [Dedicated-Thread Async Executor](https://github.com/dmazzella/node-pdfium/blob/main/guides/async-executor.md)
- [Raw PDFium Bindings & Regeneration](https://github.com/dmazzella/node-pdfium/blob/main/guides/raw-bindings.md)

## License

MIT — see [LICENSE](https://github.com/dmazzella/node-pdfium/blob/main/LICENSE) and [NOTICE](https://github.com/dmazzella/node-pdfium/blob/main/NOTICE).

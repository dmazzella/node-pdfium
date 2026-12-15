# `@node-ctypes/pdfium`

[![npm version](https://img.shields.io/npm/v/@node-ctypes/pdfium.svg)](https://www.npmjs.com/package/@node-ctypes/pdfium)
[![npm downloads](https://img.shields.io/npm/dm/@node-ctypes/pdfium.svg)](https://www.npmjs.com/package/@node-ctypes/pdfium)
[![CI](https://github.com/dmazzella/node-pdfium/actions/workflows/ci.yml/badge.svg)](https://github.com/dmazzella/node-pdfium/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

Typed, memory-safe **Google PDFium** bindings, dedicated-thread **Executor** API, and CLI for Node.js, powered by [`node-ctypes`](https://github.com/dmazzella/node-ctypes) and auto-generated from all 22 official Chromium PDFium C headers via [`@node-ctypes/ctypesgen`](https://github.com/dmazzella/node-ctypesgen).

- **Full PDFium API surface (`@node-ctypes/pdfium/raw`)**: all **469+ C functions**, **429+ constants/macros**, and **51 structs/opaque handles** auto-generated from official `fpdf*.h` headers with full JSDoc — portable across Linux, macOS, and Windows via `c_ulong`/`c_long`/`c_size_t`.
- **Single-thread `Executor` isolation (`AsyncPdfium`)**: PDFium is not thread-safe. `AsyncPdfium` enforces a single active runtime per process (`PDFIUM_ERR_RUNTIME_ACTIVE`) across sync/async and `worker_threads`, and pins initialization, native streaming reads, priority-scheduled rendering (`priority`), `AbortSignal` cancellation (`signal`), `maxPendingRenderBytes` backpressure, text extraction, image extraction, signature inspection, editing, and `FPDF_SaveAsCopy` onto one persistent `node-ctypes` `Executor` worker thread — keeping the Node.js / Electron event loop responsive without `worker_threads` IPC copies.
- **Advanced rendering & AcroForm/PAdES signatures**: supports `dpi`/`scale`/`width`/`height`, `rotation`, margin `crop` across all 4 rotations, `colorScheme` (dark mode / high contrast via `FPDF_COLORSCHEME`), fluent `PdfMatrix` transforms, AcroForm & `/Subtype /Widget` signature appearances via `FPDF_FFLDraw` by default, cryptographic signature inspection (`doc.getSignatures()`), and visual signature widget discovery (`doc.getPageSignatureWidgets(pageIndex)`).
- **Streaming random-access loading**: open huge PDFs without loading the entire file into RAM via `openFileStream(path)` / `openFile(path, { streaming: true })` (native `FPDF_LoadDocument` eliminating JS `readSync` callbacks, with automatic `FPDF_LoadCustomDocument` fallback for non-ASCII Windows paths) or `openCustom(source)` (`FPDF_LoadCustomDocument`), available in both Sync and Async runtimes.
- **Page objects, image extraction/embedding & document editing**: `PdfObject` and `PdfImage` (recursive Form XObject traversal, raw JPEG/JP2 & PNG extraction, `loadJpeg()`, `setBitmap()`, `PdfMatrix` transforms), attachment read/write (`getAttachments` / `addAttachment` / `deleteAttachment`), page mutators (`setRotation`, `setMediaBox`/`setCropBox`, `flatten`), `importPagesByIndex`, and N-up imposition (`importNPagesToOne`).
- **Deterministic lifetime safety**: parent → child ownership tree (`PdfiumLibrary` → `PdfDocument` → `PdfPage` → `PdfTextPage` / `PdfObject`) with `Symbol.dispose` / `Symbol.asyncDispose` (`using` / `await using`), strong buffer/callback pinning, and structured `PdfiumError` exceptions on closed handles.
- **Built-in CLI (`pdfium`) & zero extra runtime dependencies**: only `node-ctypes`. Includes a pure-Node PNG/PPM encoder (`bitmap.toPng()`, non-blocking `await bitmap.toPngAsync()` / `encodePngAsync()`, `bitmap.toPpm()`), a zero-dependency `bblanchon/pdfium-binaries` `.tgz` downloader, and a full `pdfium` CLI (`info`, `render`, `text`, `search`, `toc`, `signatures`, `extract-images`, `attachments`, `arrange`, `tile`, `download`).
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
import { PdfMatrix, PdfiumLibrary } from "@node-ctypes/pdfium";

using pdfium = PdfiumLibrary.init();
using doc = pdfium.openFile("invoice.pdf", { streaming: true });

console.log(`Pages: ${doc.pageCount}, Title: ${doc.getMetadata().title}`);

using page = doc.getPage(0);
const bitmap = page.render({
  dpi: 150,
  format: "RGBA",
  crop: { left: 20, bottom: 20, right: 20, top: 20 },
});
fs.writeFileSync("page-1.png", bitmap.toPng());

// Extract embedded images (lossless JPEG/JP2 or PNG fallback, recursing into Form XObjects)
for (const img of page.getImages()) {
  const extracted = img.extract();
  fs.writeFileSync(`img-${extracted.index}.${extracted.format}`, extracted.data);
}

// Embed an image, attach a file, or create a 2x1 N-up document
using draft = pdfium.createDocument();
using blank = draft.newPage(0, 595, 842);
const logo = draft.createImageObject();
logo.loadJpeg(fs.readFileSync("logo.jpg"));
logo.setImageMatrix(PdfMatrix.scale(120, 60).translate(40, 740));
blank.insertObject(logo);
blank.generateContent();
draft.addAttachment("audit.json", Buffer.from('{"ok":true}'), { description: "Metadata" });
draft.saveToFile("out.pdf", { fileVersion: 17 });
```

### 3. Dedicated-Thread Async API (HTTP servers, Electron apps)

```ts
import { AsyncPdfium } from "@node-ctypes/pdfium";

await using pdfium = await AsyncPdfium.create({
  maxPendingRenderBytes: 128 * 1024 * 1024,
});
await using doc = await pdfium.openFileStream("contract.pdf");

// Safe concurrent calls — serialized by priority on PDFium's single dedicated OS thread,
// never blocking the Node.js or Electron event loop.
const [page0, darkPage0, text0, images0, signatures, widgets] = await Promise.all([
  doc.renderPage(0, { dpi: 150, priority: "high" }), // renders AcroForm & signature appearances by default
  doc.renderPage(0, {
    dpi: 150,
    background: 0xff111827,
    colorScheme: {
      pathFill: 0xff38bdf8,
      pathStroke: 0xff38bdf8,
      textFill: 0xfff8fafc,
      textStroke: 0xfff8fafc,
    },
  }),
  doc.extractText(0),
  doc.extractPageImages(0),
  doc.getSignatures(),
  doc.getPageSignatureWidgets(0),
]);

const pngBytes = await page0.toPngAsync();
await using tiled = await doc.importNPagesToOne({
  outputWidth: 842,
  outputHeight: 595,
  cols: 2,
  rows: 1,
});
await tiled.saveToFile("2up.pdf", { fileVersion: 17 });
```

### 4. Built-in CLI (`pdfium`)

```bash
npx pdfium info invoice.pdf --json
npx pdfium render invoice.pdf -o ./pages --dpi 150 --pages 1-3 --crop 10,10,10,10
npx pdfium text invoice.pdf --pages 1-2
npx pdfium search invoice.pdf "Total" --case --json
npx pdfium toc invoice.pdf
npx pdfium signatures signed.pdf --json
npx pdfium extract-images catalog.pdf -o ./images
npx pdfium attachments report.pdf --extract ./files
npx pdfium arrange a.pdf b.pdf -o merged.pdf --pages 1,3-5
npx pdfium tile slides.pdf -o handout.pdf --cols 2 --rows 2 --paper a4 --landscape
npx pdfium download --platform win32 --arch x64 --dest ./vendor/win32-x64
```

### 5. Raw low-level escape hatch (`@node-ctypes/pdfium/raw`)

```ts
import { raw } from "@node-ctypes/pdfium";
// or: import * as pdfiumRaw from "@node-ctypes/pdfium/raw";
```

Every high-level handle (`pdfium.raw`, `doc.rawHandle`, `page.rawHandle`, `textPage.rawHandle`, `obj.rawHandle`) exposes the underlying typed handle for direct interop with all 469+ official PDFium C functions.

## Binary Resolution Order

1. Explicit `{ libraryPath }` option (rewriting `.asar` → `.asar.unpacked` when unpacked exists)
2. `PDFIUM_LIBRARY_PATH` environment variable
3. Caller `{ searchDirs }`
4. Electron packaged resources (`<process.resourcesPath>/pdfium/<platform>-<arch>/`, `<process.resourcesPath>/pdfium/`, and `<process.resourcesPath>/app.asar.unpacked/vendor/pdfium/...`)
5. Self-contained package vendor (`node_modules/@node-ctypes/pdfium/vendor/pdfium/<platform>-<arch>/`, rewriting `.asar` → `.asar.unpacked`)
6. Local `./vendor/pdfium/<platform>-<arch>/`
7. OS user cache (`~/.cache/node-pdfium/chromium-8206/<platform>-<arch>/` or `%LOCALAPPDATA%\node-pdfium\...`)
8. System library via `node-ctypes` `find_library("pdfium")`

Supported prebuilt targets from [`bblanchon/pdfium-binaries`](https://github.com/bblanchon/pdfium-binaries): `darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, `win32-x64`, `win32-arm64`. Cross-platform downloads are supported via `npx pdfium download --platform <os> --arch <arch> --dest <dir>` (or `npx pdfium-download`) or `ensurePdfiumBinary({ platform, arch, destDir })`.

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

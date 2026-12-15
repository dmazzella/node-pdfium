# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.3.0] - 2026-12-15

### Added
- **Process-wide single-runtime guard (`PDFIUM_ERR_RUNTIME_ACTIVE`, code `-4`)**:
  - Enforces one active PDFium runtime per OS process across `PdfiumLibrary.init()`, `AsyncPdfium.create()`, multiple JS realms, and `worker_threads` (coordinated via `SharedArrayBuffer` and PID lockfile fallback).
- **Non-blocking PNG encoding (`toPngAsync()` / `encodePngAsync()`)**:
  - Added `PdfBitmap.toPngAsync()` and `encodePngAsync()` offloading `zlib.deflate` compression onto Node.js's libuv threadpool, plus native `zlib.crc32` fast path when available.
- **Priority scheduling, cancellation & render-queue backpressure**:
  - Added `PdfTaskPriority` (`"high" | "normal" | "low"`) and `RenderPageOptions.priority` for `AsyncPdfium` priority-FIFO scheduling.
  - Added `AbortSignal` support (`RenderPageOptions.signal`) to cancel queued or in-flight renders cleanly with `PDFIUM_ERR_ABORTED` (`-5`).
  - Added `AsyncPdfiumOptions.maxPendingRenderBytes` (`PDFIUM_ERR_QUEUE_LIMIT`, `-6`) along with `AsyncPdfium.pendingCount` and `AsyncPdfium.pendingRenderBytes` getters.

### Changed
- **Native disk streaming in `openFileStream()` / `openFile(path, { streaming: true })`**:
  - Both `PdfiumLibrary` and `AsyncPdfium` now open disk files natively via `FPDF_LoadDocument` on native C++ I/O / PDFium's dedicated `Executor` thread, eliminating per-read JS `fs.readSync` callbacks while retaining an automatic `FPDF_LoadCustomDocument` fallback for non-ASCII paths on Windows.
- **Off-queue PNG compression**:
  - `AsyncPdfDocument.extractPageImages()` (`preferRaw: false`) and the `pdfium render` CLI now encode PNGs via `toPngAsync()`, keeping PDFium's FIFO queue and the main event loop free.

### Fixed
- `AsyncPdfDocument.renderPage()` now closes loaded `FPDF_PAGE` handles in `try/finally` even when option validation fails (`dpi <= 0`, negative `crop`, etc.).

## [0.2.0] - 2026-12-14

### Added
- **Streaming random-access PDF loading (`FPDF_LoadCustomDocument`)**:
  - Added `openCustom(source, options)`, `openFileStream(filePath, options)`,
    and `openFile(filePath, { streaming: true })` to both `PdfiumLibrary` (via
    native `callback`) and `AsyncPdfium` (via `threadSafeCallback` on the
    dedicated `Executor` thread), plus exported `createFileStreamSource()` and
    `createBufferSource()` helpers.
  - Native `FPDF_FILEACCESS` structs, callbacks, and file descriptors stay
    pinned until after `FPDF_CloseDocument` completes.
- **Advanced rendering (`crop`, `colorScheme`, `PdfMatrix`, tile `FPDF_FFLDraw`)**:
  - Added immutable fluent `PdfMatrix` class (`identity`, `from`, `translate`,
    `scale`, `rotate`, `skew`, `mirror`, `multiply`, `determinant`, `onPoint`,
    `onRect`, `toArray`, `toPlain`) and `PdfMatrixLike` interface.
  - Added `crop` margin trimming (object `{ left?, bottom?, right?, top? }` or
    4-tuple `[left, bottom, right, top]` in PDF points) across all 4 rotations
    (`0`, `90`, `180`, `270`) with aligned `FPDF_FFLDraw` form rendering.
  - Added `colorScheme` (`PdfColorScheme` / `FPDF_COLORSCHEME`) progressive
    rendering for dark mode and high-contrast themes via
    `FPDF_RenderPageBitmapWithColorScheme_Start` / `FPDF_RenderPage_Continue` /
    `FPDF_RenderPage_Close`.
  - Enabled pixel-aligned `FPDF_FFLDraw` form/signature rendering for
    axis-aligned `matrix` tile renders without sub-bitmap clipping.
- **Page objects, `PdfImage` extraction/embedding & document editing**:
  - Added `PdfObject` and `PdfImage` with deterministic ownership tracking
    (`OwnedHandle.reparent`), recursive Form XObject traversal
    (`page.getObjects({ filter, maxDepth })`, `page.getImages({ maxDepth })`),
    image metadata/filters/raw/decoded extraction, smart `img.extract()`
    (lossless JPEG/JP2 or PNG fallback), `doc.createImageObject()`,
    `img.loadJpeg({ inline })`, `img.setBitmap()`, `img.setImageMatrix()`,
    `page.insertObject()`, `page.removeObject()`, and `page.generateContent()`.
  - Added page mutators (`setRotation`, `setMediaBox`, `setCropBox`,
    `setBleedBox`, `setTrimBox`, `setArtBox`, `getBoxes`), attachment writing &
    deletion (`addAttachment`, `deleteAttachment`, plus optional `description`
    and `subtype` fields on `PdfAttachment`), `importPagesByIndex()`, N-up
    imposition (`importNPagesToOne()`), and `copyViewerPreferences()`.
- **Full Sync ↔ Async API parity**:
  - Added `getFileVersion`, `getPermissions`, `getSecurityHandlerRevision`,
    `isTagged`, `getPageLabel`, `getPageRotation`, `setPageRotation`,
    `getPageBoxes`, `setPageBox`, `getAttachments`, `addAttachment`,
    `deleteAttachment`, `getPageLinks`, `getPageAnnotations`,
    `getPageObjectCount`, `extractPageImages`, `flattenPage`, `newPage`,
    `importPagesByIndex`, `importNPagesToOne`, `copyViewerPreferences`, and
    `userFontPaths` support on `AsyncPdfium` / `AsyncPdfDocument`.
  - Added `page.getSignatureWidgets()` and `doc.getPageSignatureWidgets()` to
    the synchronous API.
- **Built-in `pdfium` CLI (`bin/pdfium.js`, exported `runCli` & `parsePageRange`)**:
  - Added 11 subcommands: `info`, `render`, `text`, `search`, `toc`,
    `signatures`, `extract-images`, `attachments`, `arrange` (alias `merge`),
    `tile`, and `download`.

### Fixed
- Added `FPDFBookmark_GetAction` → `FPDFAction_GetDest` destination fallback to
  `AsyncPdfDocument.getBookmarks()` (matching `PdfDocument.getBookmarks()`).
- Added bounds validation to `AsyncPdfDocument.deletePage()` matching
  `PdfDocument.deletePage()`.

## [0.1.2] - 2026-12-14

### Added
- Self-contained `postinstall` script (`bin/postinstall.js`) and exported
  `installVendorBinary()` / `getPackageVendorDir()` / `PDFIUM_SKIP_DOWNLOAD_ENV`:
  on `npm install`, automatically populates `<packageRoot>/vendor/pdfium/<platform>-<arch>/`
  using the shared OS download cache (opt-out via `PDFIUM_SKIP_DOWNLOAD=1` or an
  existing `PDFIUM_LIBRARY_PATH`; skips cleanly on fresh source clones before build).
- Package-local vendor discovery in `resolvePdfiumLibraryPath()` (supporting
  `options.packageRoot` and Electron `app.asar` → `app.asar.unpacked` rewriting).
- `--cache-only` flag in `pdfium-download` CLI (default now installs into the
  self-contained package vendor dir, falling back to OS cache if read-only).
- `publishConfig` (`access: "public"`) and npm Trusted Publishing (`OIDC` +
  `--provenance`) job on version tags in `.github/workflows/ci.yml`.

### Fixed
- Normalized `bin.pdfium-download` in `package.json` (`bin/pdfium-download.js`
  without leading `./`) to avoid `npm pkg fix` warnings during publish.

## [0.1.1] - 2026-12-14

### Added
- Native Electron packaged-app binary discovery in `resolvePdfiumLibraryPath()`:
  automatically probes `<process.resourcesPath>/pdfium/<platform>-<arch>`,
  `<process.resourcesPath>/pdfium`, and
  `<process.resourcesPath>/app.asar.unpacked/vendor/pdfium/...` (configurable
  via `options.resourcesPath`).
- Exported `normalizeAsarPath()` and automatic `.asar` → `.asar.unpacked`
  path rewriting in `resolvePdfiumLibraryPath()`, preventing dynamic loaders
  from attempting to `dlopen`/`LoadLibrary` binaries stored inside `.asar`
  archives.
- Added `--platform <darwin|linux|win32>` and `--arch <arm64|x64>` flags to the
  `pdfium-download` CLI for cross-platform packaging workflows.

### Changed
- Updated dev dependencies (`@types/node` to `^26.6.12`) and added Electron
  packaging guidance to `README.md` and `guides/getting-started.md`.

## [0.1.0] - 2026-12-14

### Added
- Auto-generated low-level bindings (`@node-ctypes/pdfium/raw`) produced by
  `@node-ctypes/ctypesgen v0.1.0` from all 22 official Google PDFium `fpdf*.h`
  headers (Chromium 161 / Build 8206), covering 469+ functions, 429+ constants,
  and 51 structs/handles with full JSDoc and portable C scalar types.
- Zero-dependency binary manager (`@node-ctypes/pdfium/binary` and
  `pdfium-download` CLI) with pure-Node `node:zlib` + ustar `.tgz` extraction,
  path-traversal validation, and official `bblanchon/pdfium-binaries` support
  for `darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, `win32-x64`,
  and `win32-arm64`.
- Deterministic parent-to-child native handle lifecycle (`OwnedHandle` with
  `Symbol.dispose`, source-buffer pinning for `FPDF_LoadMemDocument64`, and
  structured `PdfiumError` codes).
- High-level synchronous API (`PdfiumLibrary`, `PdfDocument`, `PdfPage`,
  `PdfTextPage`, `PdfBitmap`):
  - High-DPI page rendering (`RGBA`, `BGRA`, `RGB`, `BGR`, `Gray`, rotations,
    transparent backgrounds, affine matrices, form rendering) with a built-in
    zero-dependency PNG (`toPng()`) and PPM (`toPpm()`) encoder.
  - Full text extraction, bounded rect extraction, character bounding boxes,
    font inspection, text highlight rects, full-text search, link/URI
    extraction, annotation inspection, device-to-page coordinate mapping, and
    page flattening.
  - Metadata, recursive outline/bookmark tree, embedded attachments, digital
    signature inspection (`/Contents`, `/ByteRange`, `/SubFilter`, `/Reason`,
    `/M`, DocMDP), page creation/import/deletion, and `FPDF_SaveAsCopy` /
    `FPDF_SaveWithVersion` saving.
- Dedicated-thread asynchronous API (`AsyncPdfium`, `AsyncPdfDocument`) backed
  by a single persistent `node-ctypes` `Executor` worker thread, supporting
  concurrent non-blocking rendering, text/search, signatures, and async
  `save()` via `threadSafeCallback` with `Symbol.asyncDispose`.
- Unit tests, live integration tests (default and Electron-safe mirror mode),
  user guides, and cross-platform CI (Ubuntu, macOS, Windows).

[Unreleased]: https://github.com/dmazzella/node-pdfium/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/dmazzella/node-pdfium/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/dmazzella/node-pdfium/compare/v0.1.2...v0.2.0
[0.1.2]: https://github.com/dmazzella/node-pdfium/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/dmazzella/node-pdfium/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/dmazzella/node-pdfium/releases/tag/v0.1.0

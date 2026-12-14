# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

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

[Unreleased]: https://github.com/dmazzella/node-pdfium/compare/v0.1.2...HEAD
[0.1.2]: https://github.com/dmazzella/node-pdfium/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/dmazzella/node-pdfium/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/dmazzella/node-pdfium/releases/tag/v0.1.0

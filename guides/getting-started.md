# Getting Started with `@node-ctypes/pdfium`

## Requirements

- **Node.js `>= 24.0.0`** (ESM + `using` / `await using` explicit resource management)
- **`node-ctypes >= 2.18.2`**
- A prebuilt **PDFium** shared library (`libpdfium.dylib`, `libpdfium.so`, or `pdfium.dll`), which can be fetched automatically with `npx pdfium-download` or `ensurePdfiumBinary()`.

## Installing & Self-Contained Vendor Binary

```bash
npm install @node-ctypes/pdfium node-ctypes
```

During `npm install`, `postinstall` fetches the pinned Chromium PDFium release (`chromium/8206`) from [`bblanchon/pdfium-binaries`](https://github.com/bblanchon/pdfium-binaries) into your OS cache directory (`~/.cache/node-pdfium` on Linux/macOS, `%LOCALAPPDATA%\node-pdfium` on Windows) and copies the native library (`libpdfium.dylib`, `libpdfium.so`, or `pdfium.dll`) + `LICENSE` + `VERSION` into `@node-ctypes/pdfium`'s own `vendor/pdfium/<platform>-<arch>/` directory — using pure Node.js (`fetch` + `node:zlib`, no external `tar` or `curl` required).

- Pass `PDFIUM_SKIP_DOWNLOAD=1` (or `npm install --ignore-scripts`) to skip automatic downloading, e.g. in air-gapped CI or when supplying `PDFIUM_LIBRARY_PATH`.
- Run `npx pdfium-download` manually at any time to populate the package vendor directory (or `--cache-only` / `--dest <dir>`).

To bundle the binary for another OS/arch (cross-platform packaging):

```bash
npx pdfium-download --platform darwin --arch arm64 --dest ./vendor/pdfium/darwin-arm64
```

### Packaging in Electron (`electron-builder`)

Because OS dynamic loaders (`dlopen` / `LoadLibrary`) cannot load shared libraries from inside `app.asar`, keep the target PDFium binary outside the archive using either:

- **Same-platform builds (`asarUnpack`)**: add `**/vendor/pdfium/**` (alongside `**/*.node` for `node-ctypes`) to `asarUnpack` — `resolvePdfiumLibraryPath()` automatically rewrites `app.asar/node_modules/@node-ctypes/pdfium/vendor/...` to `app.asar.unpacked/...`.
- **Cross-platform / universal builds (`afterPack` / `extraResources`)**: call `ensurePdfiumBinary({ platform, arch })` in an `afterPack` hook and copy into `<resourcesDir>/pdfium/<platform>-<arch>/` (and exclude `node_modules/@node-ctypes/pdfium/vendor/**` from `app.asar`).

At runtime inside Electron, `resolvePdfiumLibraryPath()` automatically probes:

1. `process.resourcesPath/pdfium/<platform>-<arch>` and `process.resourcesPath/pdfium`
2. `process.resourcesPath/app.asar.unpacked/vendor/pdfium/<platform>-<arch>`
3. `node_modules/@node-ctypes/pdfium/vendor/pdfium/<platform>-<arch>` (automatically rewriting `.asar` → `.asar.unpacked`)

Or pass an explicit path or environment variable:

```ts
import { PdfiumLibrary } from "@node-ctypes/pdfium";

using pdfium = PdfiumLibrary.init({
  libraryPath: "/path/to/libpdfium.dylib",
});
```

## Choosing Sync vs Dedicated-Thread Async

| Mode | Entry Point | Threading | Best For |
| --- | --- | --- | --- |
| Synchronous | `PdfiumLibrary.init()` | Calling thread | CLI tools, scripts, batch jobs, `worker_threads` |
| Dedicated-Thread Async | `await AsyncPdfium.create()` | Single dedicated `Executor` OS thread | HTTP servers, Electron main process, concurrent APIs |

> **Important**: PDFium maintains process-global state and is not thread-safe. `@node-ctypes/pdfium` enforces a single active runtime per OS process across `PdfiumLibrary`, `AsyncPdfium`, and `worker_threads`, throwing `PdfiumError` (`PDFIUM_ERR_RUNTIME_ACTIVE`) if a second concurrent runtime is initialized — pick one runtime per process or isolate parallel runtimes in separate OS processes (such as Electron `utilityProcess` or `child_process`).

## Deterministic Lifetime Management

All native handles implement `Symbol.dispose` (sync) or `Symbol.asyncDispose` (async), and maintain a strict parent-to-child ownership tree:

- Closing `PdfDocument` automatically closes any still-open `PdfPage` and `PdfTextPage` children in reverse order before calling `FPDF_CloseDocument`.
- Closing `PdfiumLibrary` closes all open documents before calling `FPDF_DestroyLibrary`.
- `PdfDocument` retains a strong reference to the input `Buffer` passed to `FPDF_LoadMemDocument64` until `close()`, preventing GC use-after-free bugs.

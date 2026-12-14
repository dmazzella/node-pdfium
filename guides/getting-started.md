# Getting Started with `@node-ctypes/pdfium`

## Requirements

- **Node.js `>= 24.0.0`** (ESM + `using` / `await using` explicit resource management)
- **`node-ctypes >= 2.18.2`**
- A prebuilt **PDFium** shared library (`libpdfium.dylib`, `libpdfium.so`, or `pdfium.dll`), which can be fetched automatically with `npx pdfium-download` or `ensurePdfiumBinary()`.

## Installing & Fetching PDFium

```bash
npm install @node-ctypes/pdfium node-ctypes
npx pdfium-download
```

`pdfium-download` fetches the pinned Chromium PDFium release (`chromium/8206`) from [`bblanchon/pdfium-binaries`](https://github.com/bblanchon/pdfium-binaries) into your OS cache directory (`~/.cache/node-pdfium` on Linux/macOS, `%LOCALAPPDATA%\node-pdfium` on Windows) using pure Node.js (`fetch` + `node:zlib` — no external `tar` or `curl` required).

To bundle the binary inside a project or Electron app (including cross-platform packaging for another OS/arch):

```bash
npx pdfium-download --platform darwin --arch arm64 --dest ./vendor/pdfium/darwin-arm64
```

### Packaging in Electron (`electron-builder`)

Because OS dynamic loaders (`dlopen` / `LoadLibrary`) cannot load shared libraries from inside `app.asar`, bundle the target PDFium binary outside the archive — either via an `afterPack` hook calling `ensurePdfiumBinary({ platform, arch, destDir: path.join(resourcesDir, "pdfium", `${platform}-${arch}`) })` or via `extraResources` pointing to `pdfium/<platform>-<arch>`.

At runtime inside Electron, `resolvePdfiumLibraryPath()` automatically probes:

1. `process.resourcesPath/pdfium/<platform>-<arch>` and `process.resourcesPath/pdfium`
2. `process.resourcesPath/app.asar.unpacked/vendor/pdfium/<platform>-<arch>` (and rewrites `.asar` → `.asar.unpacked` for any `searchDirs` / `libraryPath`)

Also keep `asarUnpack: ["**/*.node"]` so `node-ctypes`'s native addon is unpacked on disk.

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

> **Important**: PDFium maintains process-global state and is not thread-safe. Do not mix concurrent calls from `PdfiumLibrary` and `AsyncPdfium` in the same process at the same time — pick one mode per process.

## Deterministic Lifetime Management

All native handles implement `Symbol.dispose` (sync) or `Symbol.asyncDispose` (async), and maintain a strict parent-to-child ownership tree:

- Closing `PdfDocument` automatically closes any still-open `PdfPage` and `PdfTextPage` children in reverse order before calling `FPDF_CloseDocument`.
- Closing `PdfiumLibrary` closes all open documents before calling `FPDF_DestroyLibrary`.
- `PdfDocument` retains a strong reference to the input `Buffer` passed to `FPDF_LoadMemDocument64` until `close()`, preventing GC use-after-free bugs.

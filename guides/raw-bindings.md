# Raw PDFium Bindings (`@node-ctypes/pdfium/raw`)

The `@node-ctypes/pdfium/raw` subpath exports the complete, strictly typed C API generated directly from all **22 official Google PDFium `fpdf*.h` headers** using [`@node-ctypes/ctypesgen`](https://github.com/dmazzella/node-ctypesgen).

## Direct Usage

```ts
import { byref } from "node-ctypes";
import * as pdfiumRaw from "@node-ctypes/pdfium/raw";
import { resolvePdfiumLibraryPath } from "@node-ctypes/pdfium/binary";

const libPath = resolvePdfiumLibraryPath();
const raw = pdfiumRaw.loadLibrary(libPath!);

const cfg = new pdfiumRaw.FPDF_LIBRARY_CONFIG();
cfg.version = 2;
raw.FPDF_InitLibraryWithConfig(byref(cfg));

// Call any of the 469+ official PDFium functions with full IntelliSense & JSDoc
const doc = raw.FPDF_CreateNewDocument();
console.log("Pages:", raw.FPDF_GetPageCount(doc));

raw.FPDF_CloseDocument(doc);
raw.FPDF_DestroyLibrary();
raw.close();
```

## Interoperating with High-Level Handles

When you need an advanced experimental PDFium API (such as structure trees, progressive rendering, page object paths, or custom font loaders) alongside the high-level wrapper:

```ts
import { PdfiumLibrary } from "@node-ctypes/pdfium";

using pdfium = PdfiumLibrary.init();
using doc = pdfium.openFile("tagged.pdf");
using page = doc.getPage(0);

// Escape hatches into raw handles
const tree = pdfium.raw.FPDF_StructTree_GetForPage(page.rawHandle);
if (tree) {
  const children = pdfium.raw.FPDF_StructTree_CountChildren(tree);
  console.log("Struct tree children:", children);
  pdfium.raw.FPDF_StructTree_Close(tree);
}
```

## Regenerating Bindings for Newer Chromium PDFium Builds

```bash
npm run codegen
```

`scripts/generate-bindings.ts` downloads the pinned Chromium PDFium headers and invokes `@node-ctypes/ctypesgen` with `--symbol-rule "if_needed:^_.*|.*_$|.*_t$"` to regenerate `src/raw/pdfium_raw.ts`.

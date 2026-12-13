# Rendering, Text Extraction & Search

## High-DPI Page Rendering

`page.render(options)` renders into a PDFium bitmap, immediately copies/swizzles pixels into a detached JS `Buffer`, and frees the native `FPDF_BITMAP` before returning a `PdfBitmap`.

```ts
import fs from "node:fs";
import { PdfiumLibrary } from "@node-ctypes/pdfium";

using pdfium = PdfiumLibrary.init();
using doc = pdfium.openFile("document.pdf");
using page = doc.getPage(0);

// 150 DPI RGBA with white background and annotations
const bmp = page.render({ dpi: 150, format: "RGBA" });
fs.writeFileSync("page-150dpi.png", bmp.toPng());

// Fixed width thumbnail (height preserves aspect ratio)
const thumb = page.render({ width: 320, format: "RGB" });

// Transparent background PNG (useful for signature overlay previews)
const transparent = page.render({ scale: 2, format: "RGBA", background: 0x00000000 });

// Rotated 90° clockwise in grayscale
const gray = page.render({ scale: 1, rotation: 90, format: "Gray", grayscale: true });
```

### Coordinate Mapping (`deviceToPage` / `pageToDevice`)

When building interactive PDF viewers (such as placing a visual signature box on a rendered canvas):

```ts
const pagePoint = page.deviceToPage(0, 0, bmp.width, bmp.height, 0, clickX, clickY);
const devicePoint = page.pageToDevice(0, 0, bmp.width, bmp.height, 0, 72, 700);
```

## Text Extraction, Fonts & Full-Text Search

```ts
using textPage = page.loadText();

const fullText = textPage.getText();
const charBox = textPage.getCharBox(0);
const fontInfo = textPage.getFontInfo(0); // { name, size, flags, weight }
const highlightRects = textPage.getTextRects(0, 20);

const matches = textPage.search("Confidential", {
  matchCase: false,
  matchWholeWord: true,
  includeRects: true,
});
for (const m of matches) {
  console.log(m.charIndex, m.text, m.rects);
}
```

## Links & Annotations

```ts
const links = page.getLinks();
// [{ rect, uri: "https://...", destPageIndex: null }, ...]

const annotations = page.getAnnotations();
// [{ index, subtype, subtypeName, rect, contents, author, name, flags }, ...]
```

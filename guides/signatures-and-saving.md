# Digital Signatures, Page Manipulation & Saving

## Extracting Digital Signatures (`/Type /Sig`)

PDFium exposes every PDF signature dictionary cleanly without parsing raw PDF cross-reference tables by hand:

```ts
import { PdfiumLibrary } from "@node-ctypes/pdfium";

using pdfium = PdfiumLibrary.init();
using doc = pdfium.openFile("signed.pdf");

for (const sig of doc.getSignatures()) {
  console.log({
    index: sig.index,
    subFilter: sig.subFilter,           // e.g. "ETSI.CAdES.detached"
    reason: sig.reason,
    time: sig.time,
    byteRange: sig.byteRange,           // [offset1, len1, offset2, len2]
    docMdpPermission: sig.docMdpPermission,
    cmsDerBytes: sig.contents.length,   // raw DER CMS/PKCS#7 Buffer
  });
}
```

The extracted `sig.contents` (`Buffer`) and `sig.byteRange` plug directly into cryptographic/eIDAS verification libraries such as `@node-ctypes/eidas`.

## Merging, Splitting & Editing Pages

```ts
using pdfium = PdfiumLibrary.init();
using srcA = pdfium.openFile("part-a.pdf");
using srcB = pdfium.openFile("part-b.pdf");
using out = pdfium.createDocument();

// Import pages 1-3 from srcA, specific 0-based indices, or all pages from srcB
out.importPages(srcA, "1-3");
out.importPagesByIndex(srcB, [1, 0]);

// Create a 2×1 N-up imposed document (independent lifetime from source)
using nup = out.importNPagesToOne({
  outputWidth: 842,
  outputHeight: 595,
  cols: 2,
  rows: 1,
});

// Add a blank A4 cover page at index 0 and embed a JPEG image
using cover = out.newPage(0, 595, 842);
const img = out.createImageObject();
img.loadJpeg(jpegBytes);
img.setImageMatrix({ a: 200, b: 0, c: 0, d: 100, e: 72, f: 700 });
cover.insertObject(img);
cover.generateContent();
cover.close();

// Remove page 2
out.deletePage(2);

// Serialize as PDF 1.7 in memory or directly to disk
const pdfBytes = out.save({ mode: "noIncremental", fileVersion: 17 });
out.saveToFile("merged.pdf", { mode: "noIncremental", fileVersion: 17 });
```

## Page Objects, Images, Bookmarks & Attachments

```ts
const outlines = doc.getBookmarks();

// Extract embedded images (including nested Form XObjects)
using page = doc.getPage(0);
for (const image of page.getImages({ maxDepth: 2 })) {
  const extracted = image.extract(); // lossless "jpg"/"jp2" or "png"
  console.log(extracted.format, extracted.width, extracted.height, extracted.filters);
}

// Read, add, and delete embedded file attachments
doc.addAttachment("report.json", Buffer.from('{"ok":true}'), { description: "Audit" });
const attachments = doc.getAttachments(); // [{ index, name, data, description?, subtype? }]
doc.deleteAttachment(0);
```

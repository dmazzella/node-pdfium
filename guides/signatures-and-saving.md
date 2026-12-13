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

// Import pages 1-3 from srcA, then all pages from srcB
out.importPages(srcA, "1-3");
out.importPages(srcB);

// Add a blank A4 cover page at index 0
using cover = out.newPage(0, 595, 842);
cover.close();

// Remove page 2
out.deletePage(2);

// Serialize as PDF 1.7 in memory or directly to disk
const pdfBytes = out.save({ mode: "noIncremental", fileVersion: 17 });
out.saveToFile("merged.pdf", { mode: "noIncremental", fileVersion: 17 });
```

## Bookmarks & Embedded Attachments

```ts
const outlines = doc.getBookmarks();
const attachments = doc.getAttachments(); // [{ index, name, data: Buffer }]
```

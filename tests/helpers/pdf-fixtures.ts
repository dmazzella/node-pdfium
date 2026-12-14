/**
 * Pure-JS PDF 1.4 builders used by integration tests to deterministically exercise
 * rendering, text extraction, search, metadata, outlines, links, annotations, and signatures.
 */
function buildPdfFromObjects(
  objects: readonly string[],
  rootObjNum: number,
  infoObjNum?: number,
): Buffer {
  let out = "%PDF-1.4\n%\xE2\xE3\xCF\xD3\n";
  const offsets: number[] = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(out, "latin1"));
    out += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefPos = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${objects.length + 1}\n`;
  out += "0000000000 65535 f \n";
  for (let i = 1; i < offsets.length; i++) {
    out += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  const infoEntry = infoObjNum !== undefined ? ` /Info ${infoObjNum} 0 R` : "";
  out += `trailer\n<< /Size ${objects.length + 1} /Root ${rootObjNum} 0 R${infoEntry} >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

/**
 * Create a 2-page PDF with metadata, nested bookmarks, Helvetica text, a URI link annotation,
 * and a sticky-note Text annotation.
 */
export function createRichTestPdf(): Buffer {
  const page1Stream = [
    "BT",
    "/F1 24 Tf",
    "72 700 Td",
    "(Hello @node-ctypes/pdfium!) Tj",
    "0 -36 Td",
    "/F1 14 Tf",
    "(Page One - Search Target: PDFium.) Tj",
    "ET",
  ].join("\n");

  const page2Stream = [
    "BT",
    "/F1 20 Tf",
    "72 720 Td",
    "(Second Page Content - PDFium Rocks!) Tj",
    "ET",
  ].join("\n");

  const objs = [
    // 1: Catalog
    "<< /Type /Catalog /Pages 2 0 R /Outlines 9 0 R >>",
    // 2: Pages
    "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    // 3: Page 1 (Letter 612x792) with Link & Text annotations
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R /Annots [13 0 R 14 0 R] >>",
    // 4: Page 2 (A4 595x842)
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>",
    // 5: Standard Type1 Helvetica font
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    // 6: Page 1 content stream
    `<< /Length ${Buffer.byteLength(page1Stream, "latin1")} >>\nstream\n${page1Stream}\nendstream`,
    // 7: Page 2 content stream
    `<< /Length ${Buffer.byteLength(page2Stream, "latin1")} >>\nstream\n${page2Stream}\nendstream`,
    // 8: Info dictionary
    "<< /Title (Node PDFium Test Document) /Author (Damiano Mazzella) /Subject (FFI Integration Proof) /Keywords (pdfium,node-ctypes,ffi) /Creator (node-pdfium test suite) /Producer (node-pdfium) >>",
    // 9: Outlines root
    "<< /Type /Outlines /First 10 0 R /Last 12 0 R /Count 3 >>",
    // 10: Chapter 1 -> Page 0, child Section 1.1
    "<< /Title (Chapter 1) /Parent 9 0 R /Next 12 0 R /First 11 0 R /Last 11 0 R /Count 1 /Dest [3 0 R /Fit] >>",
    // 11: Section 1.1 -> Page 0
    "<< /Title (Section 1.1) /Parent 10 0 R /Dest [3 0 R /Fit] >>",
    // 12: Chapter 2 -> Page 1
    "<< /Title (Chapter 2) /Parent 9 0 R /Prev 10 0 R /Dest [4 0 R /Fit] >>",
    // 13: Link annotation with URI action
    "<< /Type /Annot /Subtype /Link /Rect [72 600 300 630] /Border [0 0 0] /A << /Type /Action /S /URI /URI (https://github.com/dmazzella/node-pdfium) >> >>",
    // 14: Sticky note Text annotation
    "<< /Type /Annot /Subtype /Text /Rect [400 700 424 724] /Contents (Review note on page 1) /T (Reviewer) /NM (note-1) >>",
  ];

  return buildPdfFromObjects(objs, 1, 8);
}

/**
 * Create a PDF containing a valid `/Type /Sig` digital signature field & dictionary
 * so `FPDF_GetSignatureCount` / `FPDFSignatureObj_*` can be verified end-to-end.
 */
export function createSignedPdfFixture(): Buffer {
  const sigHex = "3082000a06092a864886f70d010702"; // DER prefix sample
  const stream = "BT /F1 18 Tf 72 720 Td (Signed Document) Tj ET";
  const apStream = "q 1 0.5 0 rg 0 0 178 60 re f Q";
  const objs = [
    // 1: Catalog with AcroForm referencing Signature field 6
    "<< /Type /Catalog /Pages 2 0 R /AcroForm << /SigFlags 3 /Fields [6 0 R] >> >>",
    // 2: Pages
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    // 3: Page 1 with widget annotation 6
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R /Annots [6 0 R] >>",
    // 4: Font
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    // 5: Stream
    `<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream`,
    // 6: Signature form field / Widget annotation with visible orange appearance stream
    "<< /Type /Annot /Subtype /Widget /FT /Sig /T (Signature1) /Rect [72 500 250 560] /P 3 0 R /V 7 0 R /AP << /N 8 0 R >> >>",
    // 7: Signature dictionary
    `<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /ETSI.CAdES.detached /ByteRange [0 120 260 80] /Contents <${sigHex}> /Reason (Approved for testing) /M (D:20261214000000+01'00') >>`,
    // 8: Normal appearance Form XObject (solid orange rectangle)
    `<< /Type /XObject /Subtype /Form /BBox [0 0 178 60] /Length ${Buffer.byteLength(apStream, "latin1")} >>\nstream\n${apStream}\nendstream`,
  ];

  return buildPdfFromObjects(objs, 1);
}

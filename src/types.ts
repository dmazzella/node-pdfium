import type { PdfBitmapFormat } from "./bitmap.ts";
import type { ResolveBinaryOptions } from "./binary.ts";

/** Page coordinate rectangle in PDF points (1/72 inch, origin at bottom-left). */
export interface PdfRect {
  readonly left: number;
  readonly bottom: number;
  readonly right: number;
  readonly top: number;
}

/** Width and height in PDF points (1/72 inch). */
export interface PdfSize {
  readonly width: number;
  readonly height: number;
}

/** 2D coordinate point. */
export interface PdfPoint {
  readonly x: number;
  readonly y: number;
}

/** Clockwise rotation angle in degrees. */
export type PdfRotation = 0 | 90 | 180 | 270;

/** 2D affine transformation matrix `[a, b, c, d, e, f]` matching `FS_MATRIX`. */
export interface PdfMatrix {
  readonly a: number;
  readonly b: number;
  readonly c: number;
  readonly d: number;
  readonly e: number;
  readonly f: number;
}

/** Options for initializing `PdfiumLibrary` or `AsyncPdfium`. */
export interface PdfiumInitOptions extends ResolveBinaryOptions {
  /** Optional array of custom user font search directories forwarded to `FPDF_LIBRARY_CONFIG`. */
  userFontPaths?: readonly string[];
  /** Custom renderer type (0 = AGG default, 1 = Skia when built with Skia). */
  rendererType?: number;
}

/** Options for opening an existing PDF document. */
export interface OpenDocumentOptions {
  /** Optional UTF-8 password for encrypted PDFs. */
  password?: string;
}

/** Options for rendering a PDF page to a bitmap. */
export interface RenderPageOptions {
  /** Uniform scale factor (`1.0` = 72 DPI, `2.0` = 144 DPI). Ignored if `dpi` is provided. */
  scale?: number;
  /** Target DPI (e.g. `150` or `300`). Equivalent to `scale = dpi / 72`. */
  dpi?: number;
  /** Explicit output pixel width. If only `width` is set, `height` preserves aspect ratio. */
  width?: number;
  /** Explicit output pixel height. If only `height` is set, `width` preserves aspect ratio. */
  height?: number;
  /** Clockwise rotation applied during rendering (default `0`). */
  rotation?: PdfRotation;
  /** Output pixel format (default `"RGBA"`). */
  format?: PdfBitmapFormat;
  /**
   * 32-bit ARGB fill color before rendering (`0xAARRGGBB`, default `0xFFFFFFFF` opaque white).
   * Pass `0x00000000` for a transparent background (requires `"RGBA"` or `"BGRA"`).
   */
  background?: number;
  /** Render annotations (default `true`). */
  annotations?: boolean;
  /**
   * Render interactive AcroForm fields and signature widget appearances via `FPDF_FFLDraw`
   * (default: matches `annotations`, i.e. `true` unless `annotations: false` or `renderForm: false`).
   */
  renderForm?: boolean;
  /** Render in grayscale (default `false`). */
  grayscale?: boolean;
  /** Enable LCD subpixel text antialiasing (default `false`). */
  lcdText?: boolean;
  /** Render using printing appearance (default `false`). */
  printing?: boolean;
  /** Disable native text rendering (default `false`). */
  noNativeText?: boolean;
  /** Disable text antialiasing (default `false`). */
  noSmoothText?: boolean;
  /** Disable image antialiasing (default `false`). */
  noSmoothImage?: boolean;
  /** Disable path antialiasing (default `false`). */
  noSmoothPath?: boolean;
  /** Additional raw `FPDF_*` render flag bits OR-ed with the boolean options above. */
  rawFlags?: number;
  /** Optional explicit 2D affine matrix (uses `FPDF_RenderPageBitmapWithMatrix` when provided). */
  matrix?: PdfMatrix;
  /** Optional clipping rect in device pixels (used with `matrix`). */
  clipRect?: PdfRect;
}

/** Options for full-text search on a page. */
export interface PdfTextSearchOptions {
  /** Match letter case (default `false`). */
  matchCase?: boolean;
  /** Match whole words only (default `false`). */
  matchWholeWord?: boolean;
  /** Find overlapping consecutive matches (default `false`). */
  consecutive?: boolean;
  /** Character index to start searching from (default `0`). */
  startIndex?: number;
  /** Populate bounding rectangles for each match (default `true`). */
  includeRects?: boolean;
}

/** A single text search match on a page. */
export interface PdfTextSearchMatch {
  readonly charIndex: number;
  readonly charCount: number;
  readonly text: string;
  readonly rects: readonly PdfRect[];
}

/** Font metadata for a character in a `PdfTextPage`. */
export interface PdfFontInfo {
  readonly name: string;
  readonly size: number;
  readonly flags: number;
  readonly weight: number;
}

/** Standard PDF Info dictionary metadata fields. */
export interface PdfMetadata {
  readonly title: string;
  readonly author: string;
  readonly subject: string;
  readonly keywords: string;
  readonly creator: string;
  readonly producer: string;
  readonly creationDate: string;
  readonly modDate: string;
}

/** Recursive PDF outline / bookmark node. */
export interface PdfBookmark {
  readonly title: string;
  /** Zero-based destination page index, or `null` if none / external action. */
  readonly pageIndex: number | null;
  readonly children: readonly PdfBookmark[];
}

/** Embedded file attachment inside a PDF document. */
export interface PdfAttachment {
  readonly index: number;
  readonly name: string;
  readonly data: Buffer;
}

/** PDF digital signature dictionary metadata & raw CMS/PKCS#7 payload. */
export interface PdfSignatureInfo {
  readonly index: number;
  /** Raw DER-encoded CMS/PKCS#7 signature bytes (`/Contents`). */
  readonly contents: Buffer;
  /** Signed byte ranges `[offset1, len1, offset2, len2, ...]` (`/ByteRange`). */
  readonly byteRange: readonly number[];
  /** Signature subfilter, e.g. `ETSI.CAdES.detached` or `adbe.pkcs7.detached`. */
  readonly subFilter: string | null;
  /** Signature reason (`/Reason`). */
  readonly reason: string | null;
  /** Claimed signing time string (`/M`, e.g. `D:20261214000000+01'00'`). */
  readonly time: string | null;
  /** DocMDP certification permission level (0 = none, 1 = no changes, 2 = fill/sign, 3 = fill/sign/annotate). */
  readonly docMdpPermission: number;
}

/** Extracted hyperlink / internal link annotation on a page. */
export interface PdfLink {
  readonly rect: PdfRect | null;
  readonly uri: string | null;
  readonly destPageIndex: number | null;
}

/** Extracted visual signature widget annotation on a page (`/Subtype /Widget`, `/FT /Sig`). */
export interface PdfSignatureWidgetInfo {
  readonly index: number;
  readonly fieldName: string;
  readonly pageIndex: number;
  readonly rect: PdfRect;
}

/** Extracted page annotation summary. */
export interface PdfAnnotationInfo {
  readonly index: number;
  readonly subtype: number;
  readonly subtypeName: string;
  readonly rect: PdfRect | null;
  readonly contents: string;
  readonly author: string;
  readonly name: string;
  readonly flags: number;
}

/** Result of `PdfPage.flatten()`. */
export type PdfFlattenResult = "fail" | "success" | "nothingToDo";

/** Options for saving a PDF document. */
export interface SaveDocumentOptions {
  /** Save mode: `"noIncremental"` (default), `"incremental"`, or `"removeSecurity"`. */
  mode?: "noIncremental" | "incremental" | "removeSecurity";
  /** Optional target PDF file version multiplied by 10 (e.g. `14` for PDF 1.4, `17` for PDF 1.7, `20` for PDF 2.0). */
  fileVersion?: number;
}

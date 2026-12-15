import type { PdfBitmapFormat } from "./bitmap.ts";
import type { ResolveBinaryOptions } from "./binary.ts";

/** Page coordinate rectangle in PDF points (1/72 inch, origin at bottom-left). */
export interface PdfRect {
  readonly left: number;
  readonly bottom: number;
  readonly right: number;
  readonly top: number;
}

/** Margins to crop from each edge of a page during rendering, in PDF points (1/72 inch). */
export interface PdfCrop {
  readonly left?: number;
  readonly bottom?: number;
  readonly right?: number;
  readonly top?: number;
}

/** All page boundary boxes queried on a PDF page. */
export interface PdfPageBoxes {
  readonly mediaBox: PdfRect | null;
  readonly cropBox: PdfRect | null;
  readonly bleedBox: PdfRect | null;
  readonly trimBox: PdfRect | null;
  readonly artBox: PdfRect | null;
  readonly boundingBox: PdfRect | null;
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

/** Plain 2D affine transformation matrix `[a, b, c, d, e, f]` matching `FS_MATRIX`. */
export interface PdfMatrixLike {
  readonly a: number;
  readonly b: number;
  readonly c: number;
  readonly d: number;
  readonly e: number;
  readonly f: number;
}

/** RGBA color tuple with 8-bit channels (`0..255`). */
export interface PdfRgbaColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

/**
 * Custom color substitution scheme for progressive rendering (`FPDF_COLORSCHEME`).
 *
 * Each value is a 32-bit ARGB color (`0xAARRGGBB`, e.g. `0xFFE8EAED` for light text on dark mode).
 */
export interface PdfColorScheme {
  /** Fill color for vector paths (`0xAARRGGBB`). */
  readonly pathFill: number;
  /** Stroke color for vector paths (`0xAARRGGBB`). */
  readonly pathStroke: number;
  /** Fill color for text glyphs (`0xAARRGGBB`). */
  readonly textFill: number;
  /** Stroke color for text glyphs (`0xAARRGGBB`). */
  readonly textStroke: number;
}

/**
 * Random-access byte source for streaming PDFs via `FPDF_LoadCustomDocument` without loading the
 * entire file into memory.
 */
export interface PdfCustomSource {
  /** Total byte length of the PDF stream. */
  readonly length: number;
  /**
   * Read `size` bytes starting at `offset`.
   *
   * Implementations may either:
   * - write into `target` (`target.length === size`) and return the byte count written (or `true`), OR
   * - return a `Buffer`/`Uint8Array` of at least `size` bytes.
   *
   * Returning `false` or a count `< size` signals a read error to PDFium.
   */
  read(offset: number, size: number, target: Buffer): number | Buffer | Uint8Array | boolean;
  /** Optional cleanup hook called after `FPDF_CloseDocument()` completes. */
  close?(): void;
}

/** Priority bucket for tasks scheduled on `AsyncPdfium`. */
export type PdfTaskPriority = "high" | "normal" | "low";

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
  /**
   * When used with `openFile()`, stream random-access chunks from disk via `FPDF_LoadCustomDocument`
   * instead of reading the entire file into a single `Buffer` upfront (default `false`).
   */
  streaming?: boolean;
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
  /**
   * Page margins to trim (in PDF points, in unrotated page coordinates) before scaling & rotation.
   * Accepts either `{ left?, bottom?, right?, top? }` or a 4-tuple `[left, bottom, right, top]`.
   */
  crop?: PdfCrop | readonly [left: number, bottom: number, right: number, top: number];
  /** Output pixel format (default `"RGBA"`). */
  format?: PdfBitmapFormat;
  /**
   * 32-bit ARGB fill color before rendering (`0xAARRGGBB`, default `0xFFFFFFFF` opaque white).
   * Pass `0x00000000` for a transparent background (requires `"RGBA"` or `"BGRA"`).
   */
  background?: number;
  /**
   * Optional color substitution scheme (e.g. dark mode / high-contrast rendering) using
   * `FPDF_RenderPageBitmapWithColorScheme_Start`. Incompatible with custom `matrix`.
   */
  colorScheme?: PdfColorScheme;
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
  matrix?: PdfMatrixLike;
  /** Optional clipping rect in device pixels (used with `matrix`). */
  clipRect?: PdfRect;
  /**
   * Optional scheduling priority when invoked on `AsyncPdfium` (`"high"` runs ahead of queued
   * `"normal"` and `"low"` tasks).
   */
  priority?: PdfTaskPriority;
  /**
   * Optional `AbortSignal` to cancel queued (or in-flight) `AsyncPdfium` render tasks cleanly
   * with `PdfiumError` (`PDFIUM_ERR_ABORTED`).
   */
  signal?: AbortSignal;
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
  readonly description?: string;
  readonly subtype?: string;
}

/** Options when adding a new embedded file attachment to a PDF document. */
export interface AddAttachmentOptions {
  /** Optional human-readable attachment description (`/Desc`). */
  description?: string;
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

/** High-level page object kind matching `FPDF_PAGEOBJ_*`. */
export type PdfPageObjectType = "unknown" | "text" | "path" | "image" | "shading" | "form";

/** Options for traversing objects on a `PdfPage`. */
export interface GetPageObjectsOptions {
  /** Only return objects matching these types. */
  filter?: readonly PdfPageObjectType[];
  /** Maximum Form XObject recursion depth (`0` = top-level only, default `2`). */
  maxDepth?: number;
}

/** Metadata returned by `PdfImage.getMetadata()` (`FPDF_IMAGEOBJ_METADATA`). */
export interface PdfImageMetadata {
  readonly width: number;
  readonly height: number;
  readonly horizontalDpi: number;
  readonly verticalDpi: number;
  readonly bitsPerPixel: number;
  readonly colorspace: number;
  readonly colorspaceName: string;
  readonly markedContentId: number;
}

/** Options for smart image extraction (`PdfImage.extract()` / `AsyncPdfDocument.extractPageImages()`). */
export interface ExtractImageOptions {
  /**
   * When `true` (default), return unmodified raw JPEG (`"jpg"`) or JPEG 2000 (`"jp2"`) bytes if the
   * image uses a single `DCTDecode` or `JPXDecode` filter; otherwise encode as PNG (`"png"`).
   */
  preferRaw?: boolean;
  /**
   * When `true`, extract the page-rendered image (applying masks, color spaces, and filters) via
   * `FPDFImageObj_GetRenderedBitmap` instead of the raw image bitmap. Implies PNG output.
   */
  rendered?: boolean;
  /** Maximum Form XObject recursion depth when extracting across a page (default `2`). */
  maxDepth?: number;
}

/** Self-contained extracted image payload. */
export interface PdfExtractedImage {
  /** Zero-based index among extracted images on the page. */
  readonly index: number;
  /** Output container format (`"jpg"` for raw DCTDecode, `"jp2"` for raw JPXDecode, `"png"` otherwise). */
  readonly format: "jpg" | "jp2" | "png";
  /** Encoded image bytes ready to write to disk. */
  readonly data: Buffer;
  /** Image width in pixels (when available). */
  readonly width: number;
  /** Image height in pixels (when available). */
  readonly height: number;
  /** PDF stream filters attached to the image XObject (e.g. `["DCTDecode"]`, `["FlateDecode"]`). */
  readonly filters: readonly string[];
  /** Page-space bounding box of this image object, if available. */
  readonly bounds: PdfRect | null;
}

/** Options for N-up page imposition (`importNPagesToOne`). */
export interface NUpOptions {
  /** Output page width in PDF points (e.g. `595` for A4 portrait, `842` for A4 landscape). */
  outputWidth: number;
  /** Output page height in PDF points (e.g. `842` for A4 portrait, `595` for A4 landscape). */
  outputHeight: number;
  /** Number of input pages placed horizontally per output sheet (`>= 1`). */
  cols: number;
  /** Number of input pages placed vertically per output sheet (`>= 1`). */
  rows: number;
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

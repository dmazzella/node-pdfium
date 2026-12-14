import { byref, c_double, c_float, c_int32, memmove } from "node-ctypes";
import {
  FLATTEN_NOTHINGTODO,
  FLATTEN_SUCCESS,
  FLAT_NORMALDISPLAY,
  FLAT_PRINT,
  FPDFBitmap_BGR,
  FPDFBitmap_BGRA,
  FPDFBitmap_Gray,
  FPDF_ANNOT,
  FPDF_ANNOT_CARET,
  FPDF_ANNOT_CIRCLE,
  FPDF_ANNOT_FILEATTACHMENT,
  FPDF_ANNOT_FREETEXT,
  FPDF_ANNOT_HIGHLIGHT,
  FPDF_ANNOT_INK,
  FPDF_ANNOT_LINE,
  FPDF_ANNOT_LINK,
  FPDF_ANNOT_MOVIE,
  FPDF_ANNOT_POLYGON,
  FPDF_ANNOT_POLYLINE,
  FPDF_ANNOT_POPUP,
  FPDF_ANNOT_PRINTERMARK,
  FPDF_ANNOT_REDACT,
  FPDF_ANNOT_RICHMEDIA,
  FPDF_ANNOT_SCREEN,
  FPDF_ANNOT_SOUND,
  FPDF_ANNOT_SQUARE,
  FPDF_ANNOT_SQUIGGLY,
  FPDF_ANNOT_STAMP,
  FPDF_ANNOT_STRIKEOUT,
  FPDF_ANNOT_TEXT,
  FPDF_ANNOT_THREED,
  FPDF_ANNOT_TRAPNET,
  FPDF_ANNOT_UNDERLINE,
  FPDF_ANNOT_UNKNOWN,
  FPDF_ANNOT_WATERMARK,
  FPDF_ANNOT_WIDGET,
  FPDF_ANNOT_XFAWIDGET,
  FPDF_COLORSCHEME,
  FPDF_FORMFIELD_SIGNATURE,
  FPDF_GRAYSCALE,
  FPDF_LCD_TEXT,
  FPDF_LINK,
  FPDF_NO_NATIVETEXT,
  FPDF_PAGEOBJ_FORM,
  FPDF_PRINTING,
  FPDF_RENDER_FAILED,
  FPDF_RENDER_NO_SMOOTHIMAGE,
  FPDF_RENDER_NO_SMOOTHPATH,
  FPDF_RENDER_NO_SMOOTHTEXT,
  FPDF_RENDER_TOBECONTINUED,
  FPDF_REVERSE_BYTE_ORDER,
  FS_MATRIX,
  FS_RECTF,
  IFSDK_PAUSE,
  type FPDF_DOCUMENT,
  type FPDF_FORMHANDLE,
  type FPDF_PAGE,
  type LibraryBindings,
} from "./raw/pdfium_raw.ts";
import { PdfBitmap, type PdfBitmapFormat } from "./bitmap.ts";
import { createArgumentError, createPdfiumError } from "./errors.ts";
import { OwnedHandle, readByteStringBuffer, readUtf16Buffer } from "./lifetime.ts";
import { PAGE_OBJECT_TYPE_NAMES, PdfImage, PdfObject, wrapPageObject } from "./page-object.ts";
import { convertBgrToRgb, convertBgraToRgba, copyTightRows, type PixelSource } from "./png.ts";
import { PdfTextPage } from "./text-page.ts";
import type {
  GetPageObjectsOptions,
  PdfAnnotationInfo,
  PdfCrop,
  PdfFlattenResult,
  PdfLink,
  PdfMatrixLike,
  PdfPageBoxes,
  PdfPageObjectType,
  PdfPoint,
  PdfRect,
  PdfRotation,
  PdfSignatureWidgetInfo,
  PdfTextSearchMatch,
  PdfTextSearchOptions,
  RenderPageOptions,
} from "./types.ts";

export const ANNOT_SUBTYPE_NAMES: Readonly<Record<number, string>> = Object.freeze({
  [FPDF_ANNOT_UNKNOWN]: "Unknown",
  [FPDF_ANNOT_TEXT]: "Text",
  [FPDF_ANNOT_LINK]: "Link",
  [FPDF_ANNOT_FREETEXT]: "FreeText",
  [FPDF_ANNOT_LINE]: "Line",
  [FPDF_ANNOT_SQUARE]: "Square",
  [FPDF_ANNOT_CIRCLE]: "Circle",
  [FPDF_ANNOT_POLYGON]: "Polygon",
  [FPDF_ANNOT_POLYLINE]: "PolyLine",
  [FPDF_ANNOT_HIGHLIGHT]: "Highlight",
  [FPDF_ANNOT_UNDERLINE]: "Underline",
  [FPDF_ANNOT_SQUIGGLY]: "Squiggly",
  [FPDF_ANNOT_STRIKEOUT]: "StrikeOut",
  [FPDF_ANNOT_STAMP]: "Stamp",
  [FPDF_ANNOT_CARET]: "Caret",
  [FPDF_ANNOT_INK]: "Ink",
  [FPDF_ANNOT_POPUP]: "Popup",
  [FPDF_ANNOT_FILEATTACHMENT]: "FileAttachment",
  [FPDF_ANNOT_SOUND]: "Sound",
  [FPDF_ANNOT_MOVIE]: "Movie",
  [FPDF_ANNOT_WIDGET]: "Widget",
  [FPDF_ANNOT_SCREEN]: "Screen",
  [FPDF_ANNOT_PRINTERMARK]: "PrinterMark",
  [FPDF_ANNOT_TRAPNET]: "TrapNet",
  [FPDF_ANNOT_WATERMARK]: "Watermark",
  [FPDF_ANNOT_THREED]: "3D",
  [FPDF_ANNOT_RICHMEDIA]: "RichMedia",
  [FPDF_ANNOT_XFAWIDGET]: "XFAWidget",
  [FPDF_ANNOT_REDACT]: "Redact",
});

export function rotationToPdfiumCode(rotation: PdfRotation = 0): number {
  switch (rotation) {
    case 0:
      return 0;
    case 90:
      return 1;
    case 180:
      return 2;
    case 270:
      return 3;
    default:
      throw createArgumentError(
        `Invalid rotation ${String(rotation)}; expected 0, 90, 180, or 270`,
        "render",
      );
  }
}

export function pdfiumCodeToRotation(code: number): PdfRotation {
  switch (code) {
    case 1:
      return 90;
    case 2:
      return 180;
    case 3:
      return 270;
    default:
      return 0;
  }
}

export function buildRenderFlags(options: RenderPageOptions): number {
  let flags = options.rawFlags ?? 0;
  if (options.annotations ?? true) flags |= FPDF_ANNOT;
  if (options.grayscale) flags |= FPDF_GRAYSCALE;
  if (options.lcdText) flags |= FPDF_LCD_TEXT;
  if (options.printing) flags |= FPDF_PRINTING;
  if (options.noNativeText) flags |= FPDF_NO_NATIVETEXT;
  if (options.noSmoothText) flags |= FPDF_RENDER_NO_SMOOTHTEXT;
  if (options.noSmoothImage) flags |= FPDF_RENDER_NO_SMOOTHIMAGE;
  if (options.noSmoothPath) flags |= FPDF_RENDER_NO_SMOOTHPATH;
  return flags;
}

export interface NormalizedCrop {
  readonly left: number;
  readonly bottom: number;
  readonly right: number;
  readonly top: number;
}

export function normalizeCrop(
  crop: PdfCrop | readonly [number, number, number, number] | undefined,
): NormalizedCrop {
  if (!crop) return { left: 0, bottom: 0, right: 0, top: 0 };
  const left = Array.isArray(crop) ? crop[0] : ((crop as PdfCrop).left ?? 0);
  const bottom = Array.isArray(crop) ? crop[1] : ((crop as PdfCrop).bottom ?? 0);
  const right = Array.isArray(crop) ? crop[2] : ((crop as PdfCrop).right ?? 0);
  const top = Array.isArray(crop) ? crop[3] : ((crop as PdfCrop).top ?? 0);
  for (const [name, val] of [
    ["left", left],
    ["bottom", bottom],
    ["right", right],
    ["top", top],
  ] as const) {
    if (!Number.isFinite(val) || val < 0) {
      throw createArgumentError(`Invalid crop.${name}: ${val} (must be finite and >= 0)`, "render");
    }
  }
  return { left, bottom, right, top };
}

export interface RenderGeometry {
  readonly width: number;
  readonly height: number;
  readonly startX: number;
  readonly startY: number;
  readonly sizeX: number;
  readonly sizeY: number;
  readonly rotateCode: number;
}

/**
 * Compute bitmap pixel dimensions and PDFium `(startX, startY, sizeX, sizeY, rotateCode)`
 * display rectangle accounting for `crop`, `rotation`, and `scale`/`dpi`/`width`/`height`.
 */
export function computeRenderGeometry(
  pageWidthPt: number,
  pageHeightPt: number,
  options: RenderPageOptions,
): RenderGeometry {
  const rotateCode = rotationToPdfiumCode(options.rotation ?? 0);
  const crop = normalizeCrop(options.crop);
  const effW = pageWidthPt - crop.left - crop.right;
  const effH = pageHeightPt - crop.bottom - crop.top;
  if (effW <= 0 || effH <= 0) {
    throw createArgumentError(
      `Crop margins exceed page dimensions (${pageWidthPt}x${pageHeightPt}pt)`,
      "render",
    );
  }

  const swap = rotateCode === 1 || rotateCode === 3;
  const baseW = swap ? effH : effW;
  const baseH = swap ? effW : effH;

  let width: number;
  let height: number;
  if (options.width !== undefined && options.height !== undefined) {
    width = Math.max(1, Math.round(options.width));
    height = Math.max(1, Math.round(options.height));
  } else if (options.width !== undefined) {
    width = Math.max(1, Math.round(options.width));
    height = Math.max(1, Math.round((width / Math.max(baseW, 1e-6)) * baseH));
  } else if (options.height !== undefined) {
    height = Math.max(1, Math.round(options.height));
    width = Math.max(1, Math.round((height / Math.max(baseH, 1e-6)) * baseW));
  } else {
    const scale = options.dpi !== undefined ? options.dpi / 72 : (options.scale ?? 1);
    if (!Number.isFinite(scale) || scale <= 0) {
      throw createArgumentError(`Invalid render scale/dpi: ${scale}`, "render");
    }
    width = Math.max(1, Math.round(baseW * scale));
    height = Math.max(1, Math.round(baseH * scale));
  }

  const hasCrop = crop.left > 0 || crop.bottom > 0 || crop.right > 0 || crop.top > 0;
  if (!hasCrop) {
    return { width, height, startX: 0, startY: 0, sizeX: width, sizeY: height, rotateCode };
  }

  const scaleX = width / baseW;
  const scaleY = height / baseH;
  const fullRotW = swap ? pageHeightPt : pageWidthPt;
  const fullRotH = swap ? pageWidthPt : pageHeightPt;
  const sizeX = Math.max(1, Math.round(fullRotW * scaleX));
  const sizeY = Math.max(1, Math.round(fullRotH * scaleY));

  let startX: number;
  let startY: number;
  switch (rotateCode) {
    case 0:
      startX = -Math.round(crop.left * scaleX);
      startY = -Math.round(crop.top * scaleY);
      break;
    case 1: // 90 deg CW: bottom -> left, left -> top
      startX = -Math.round(crop.bottom * scaleX);
      startY = -Math.round(crop.left * scaleY);
      break;
    case 2: // 180 deg: right -> left, bottom -> top
      startX = -Math.round(crop.right * scaleX);
      startY = -Math.round(crop.bottom * scaleY);
      break;
    default: // 270 deg CW: top -> left, right -> top
      startX = -Math.round(crop.top * scaleX);
      startY = -Math.round(crop.right * scaleY);
      break;
  }

  return { width, height, startX, startY, sizeX, sizeY, rotateCode };
}

export function computeTargetDimensions(
  pageWidthPt: number,
  pageHeightPt: number,
  options: RenderPageOptions,
): { width: number; height: number; rotateCode: number } {
  const { width, height, rotateCode } = computeRenderGeometry(pageWidthPt, pageHeightPt, options);
  return { width, height, rotateCode };
}

/**
 * When `FPDF_RenderPageBitmapWithMatrix` uses an axis-aligned positive scale+translate matrix
 * (the common tile-rendering case) without a sub-bitmap clip rect, derive the exact pixel rect
 * so `FPDF_FFLDraw` can also render AcroForm / signature appearances aligned pixel-for-pixel.
 */
export function extractAxisAlignedFormRect(
  matrix: PdfMatrixLike,
  clipRect: PdfRect | undefined,
  bmpWidth: number,
  bmpHeight: number,
  pageWidthPt: number,
  pageHeightPt: number,
): { startX: number; startY: number; sizeX: number; sizeY: number; rotateCode: number } | null {
  if (Math.abs(matrix.b) > 1e-6 || Math.abs(matrix.c) > 1e-6 || matrix.a <= 0 || matrix.d <= 0) {
    return null;
  }
  if (clipRect) {
    const minX = Math.min(clipRect.left, clipRect.right);
    const maxX = Math.max(clipRect.left, clipRect.right);
    const minY = Math.min(clipRect.top, clipRect.bottom);
    const maxY = Math.max(clipRect.top, clipRect.bottom);
    if (minX > 0.5 || minY > 0.5 || maxX < bmpWidth - 0.5 || maxY < bmpHeight - 0.5) {
      return null;
    }
  }
  return {
    startX: Math.round(matrix.e),
    startY: Math.round(matrix.f),
    sizeX: Math.max(1, Math.round(pageWidthPt * matrix.a)),
    sizeY: Math.max(1, Math.round(pageHeightPt * matrix.d)),
    rotateCode: 0,
  };
}

export function swapFillColorRB(argb: number): number {
  const u = argb >>> 0;
  return (((u & 0xff00ff00) | ((u & 0x00ff0000) >>> 16) | ((u & 0x000000ff) << 16)) >>> 0);
}

export function pdfiumBitmapSpec(format: PdfBitmapFormat): {
  fpdfFormat: number;
  channels: 1 | 3 | 4;
  useReverseByteOrder: boolean;
  swizzle: "none" | "bgra2rgba" | "bgr2rgb";
} {
  switch (format) {
    case "RGBA":
      // Native C++ RGBA output via FPDF_REVERSE_BYTE_ORDER — zero JS byte swizzling!
      return { fpdfFormat: FPDFBitmap_BGRA, channels: 4, useReverseByteOrder: true, swizzle: "none" };
    case "BGRA":
      return { fpdfFormat: FPDFBitmap_BGRA, channels: 4, useReverseByteOrder: false, swizzle: "none" };
    case "RGB":
      // Native C++ RGB output via FPDF_REVERSE_BYTE_ORDER — zero JS byte swizzling!
      return { fpdfFormat: FPDFBitmap_BGR, channels: 3, useReverseByteOrder: true, swizzle: "none" };
    case "BGR":
      return { fpdfFormat: FPDFBitmap_BGR, channels: 3, useReverseByteOrder: false, swizzle: "none" };
    case "Gray":
      return { fpdfFormat: FPDFBitmap_Gray, channels: 1, useReverseByteOrder: false, swizzle: "none" };
    default:
      throw createArgumentError(`Unsupported bitmap format: ${String(format)}`, "render");
  }
}

export function copyNativeBitmapPixels(
  bufPtr: bigint,
  width: number,
  height: number,
  stride: number,
  format: PdfBitmapFormat,
  swizzle: "none" | "bgra2rgba" | "bgr2rgb",
  channels: 1 | 3 | 4,
): PdfBitmap {
  const totalBytes = stride * height;
  const rawBuf = Buffer.allocUnsafe(totalBytes);
  memmove(rawBuf, bufPtr, totalBytes);
  return extractBitmapPixels(rawBuf, width, height, stride, format, swizzle, channels);
}

export function extractBitmapPixels(
  src: PixelSource,
  width: number,
  height: number,
  stride: number,
  format: PdfBitmapFormat,
  swizzle: "none" | "bgra2rgba" | "bgr2rgb",
  channels: 1 | 3 | 4,
): PdfBitmap {
  let data: Buffer;
  if (swizzle === "bgra2rgba") {
    data = convertBgraToRgba(src, width, height, stride);
  } else if (swizzle === "bgr2rgb") {
    data = convertBgrToRgb(src, width, height, stride);
  } else {
    data = copyTightRows(src, width, height, stride, channels);
  }
  return new PdfBitmap(width, height, format, data);
}

/**
 * Managed wrapper around a PDFium `FPDF_PAGE` handle.
 * Automatically closes child `PdfTextPage` and `PdfObject` handles when closed
 * (or when its parent `PdfDocument` closes).
 */
export class PdfPage extends OwnedHandle {
  private readonly _raw: LibraryBindings;
  private readonly _docHandle: FPDF_DOCUMENT;
  private readonly _docOwner: OwnedHandle;
  private readonly _handle: FPDF_PAGE;
  private readonly _getFormHandle: () => FPDF_FORMHANDLE | null;
  private _formLoadedHandle: FPDF_FORMHANDLE | null = null;
  readonly index: number;

  constructor(
    raw: LibraryBindings,
    docHandle: FPDF_DOCUMENT,
    handle: FPDF_PAGE,
    index: number,
    parent: OwnedHandle,
    getFormHandle: () => FPDF_FORMHANDLE | null,
  ) {
    super(parent);
    this._raw = raw;
    this._docHandle = docHandle;
    this._docOwner = parent;
    this._handle = handle;
    this.index = index;
    this._getFormHandle = getFormHandle;
  }

  /** Escape hatch to the underlying `FPDF_PAGE` handle for `@node-ctypes/pdfium/raw`. */
  get rawHandle(): FPDF_PAGE {
    this.assertOpen("rawHandle");
    return this._handle;
  }

  /** Page width in PDF points (1/72 inch). */
  get width(): number {
    this.assertOpen("width");
    return this._raw.FPDF_GetPageWidthF(this._handle);
  }

  /** Page height in PDF points (1/72 inch). */
  get height(): number {
    this.assertOpen("height");
    return this._raw.FPDF_GetPageHeightF(this._handle);
  }

  /** Intrinsic page rotation in clockwise degrees (`0`, `90`, `180`, `270`). */
  get rotation(): PdfRotation {
    this.assertOpen("rotation");
    return pdfiumCodeToRotation(this._raw.FPDFPage_GetRotation(this._handle));
  }

  /** Set the intrinsic clockwise page rotation (`0`, `90`, `180`, `270`). */
  setRotation(rotation: PdfRotation): void {
    this.assertOpen("setRotation");
    this._raw.FPDFPage_SetRotation(this._handle, rotationToPdfiumCode(rotation));
  }

  /** Return the page bounding box in PDF points. */
  getBoundingBox(): PdfRect | null {
    this.assertOpen("getBoundingBox");
    const rect = new FS_RECTF();
    if (!this._raw.FPDF_GetPageBoundingBox(this._handle, byref(rect))) {
      return null;
    }
    return { left: rect.left, bottom: rect.bottom, right: rect.right, top: rect.top };
  }

  private _readBox(
    fn: (
      page: FPDF_PAGE,
      left: ReturnType<typeof byref>,
      bottom: ReturnType<typeof byref>,
      right: ReturnType<typeof byref>,
      top: ReturnType<typeof byref>,
    ) => number,
  ): PdfRect | null {
    const l = new c_float(0);
    const b = new c_float(0);
    const r = new c_float(0);
    const t = new c_float(0);
    if (!fn(this._handle, byref(l), byref(b), byref(r), byref(t))) return null;
    return { left: l.value, bottom: b.value, right: r.value, top: t.value };
  }

  getMediaBox(): PdfRect | null {
    this.assertOpen("getMediaBox");
    return this._readBox((p, l, b, r, t) => this._raw.FPDFPage_GetMediaBox(p, l, b, r, t));
  }

  getCropBox(): PdfRect | null {
    this.assertOpen("getCropBox");
    return this._readBox((p, l, b, r, t) => this._raw.FPDFPage_GetCropBox(p, l, b, r, t));
  }

  getBleedBox(): PdfRect | null {
    this.assertOpen("getBleedBox");
    return this._readBox((p, l, b, r, t) => this._raw.FPDFPage_GetBleedBox(p, l, b, r, t));
  }

  getTrimBox(): PdfRect | null {
    this.assertOpen("getTrimBox");
    return this._readBox((p, l, b, r, t) => this._raw.FPDFPage_GetTrimBox(p, l, b, r, t));
  }

  getArtBox(): PdfRect | null {
    this.assertOpen("getArtBox");
    return this._readBox((p, l, b, r, t) => this._raw.FPDFPage_GetArtBox(p, l, b, r, t));
  }

  /** Return all page boundary boxes in a single call. */
  getBoxes(): PdfPageBoxes {
    this.assertOpen("getBoxes");
    return {
      mediaBox: this.getMediaBox(),
      cropBox: this.getCropBox(),
      bleedBox: this.getBleedBox(),
      trimBox: this.getTrimBox(),
      artBox: this.getArtBox(),
      boundingBox: this.getBoundingBox(),
    };
  }

  setMediaBox(rect: PdfRect): void {
    this.assertOpen("setMediaBox");
    this._raw.FPDFPage_SetMediaBox(this._handle, rect.left, rect.bottom, rect.right, rect.top);
  }

  setCropBox(rect: PdfRect): void {
    this.assertOpen("setCropBox");
    this._raw.FPDFPage_SetCropBox(this._handle, rect.left, rect.bottom, rect.right, rect.top);
  }

  setBleedBox(rect: PdfRect): void {
    this.assertOpen("setBleedBox");
    this._raw.FPDFPage_SetBleedBox(this._handle, rect.left, rect.bottom, rect.right, rect.top);
  }

  setTrimBox(rect: PdfRect): void {
    this.assertOpen("setTrimBox");
    this._raw.FPDFPage_SetTrimBox(this._handle, rect.left, rect.bottom, rect.right, rect.top);
  }

  setArtBox(rect: PdfRect): void {
    this.assertOpen("setArtBox");
    this._raw.FPDFPage_SetArtBox(this._handle, rect.left, rect.bottom, rect.right, rect.top);
  }

  /** Convert device pixel coordinates into PDF page point coordinates. */
  deviceToPage(
    startX: number,
    startY: number,
    sizeX: number,
    sizeY: number,
    rotation: PdfRotation,
    deviceX: number,
    deviceY: number,
  ): PdfPoint | null {
    this.assertOpen("deviceToPage");
    const px = new c_double(0);
    const py = new c_double(0);
    const ok = this._raw.FPDF_DeviceToPage(
      this._handle,
      startX,
      startY,
      sizeX,
      sizeY,
      rotationToPdfiumCode(rotation),
      deviceX,
      deviceY,
      byref(px),
      byref(py),
    );
    return ok ? { x: px.value, y: py.value } : null;
  }

  /** Convert PDF page point coordinates into device pixel coordinates. */
  pageToDevice(
    startX: number,
    startY: number,
    sizeX: number,
    sizeY: number,
    rotation: PdfRotation,
    pageX: number,
    pageY: number,
  ): PdfPoint | null {
    this.assertOpen("pageToDevice");
    const dx = new c_int32(0);
    const dy = new c_int32(0);
    const ok = this._raw.FPDF_PageToDevice(
      this._handle,
      startX,
      startY,
      sizeX,
      sizeY,
      rotationToPdfiumCode(rotation),
      pageX,
      pageY,
      byref(dx),
      byref(dy),
    );
    return ok ? { x: dx.value, y: dy.value } : null;
  }

  /**
   * Render this page to a detached, memory-safe `PdfBitmap`.
   * Defaults to `"RGBA"` at `scale = 1` (72 DPI) with white background and annotations enabled.
   * Supports `crop`, `colorScheme` (dark mode / high contrast), and custom `matrix`/`clipRect`.
   */
  render(options: RenderPageOptions = {}): PdfBitmap {
    this.assertOpen("render");
    if (options.colorScheme && options.matrix) {
      throw createArgumentError("colorScheme cannot be combined with a custom matrix", "render");
    }

    const pageW = this.width;
    const pageH = this.height;
    const format: PdfBitmapFormat = options.format ?? "RGBA";
    const geom = computeRenderGeometry(pageW, pageH, options);
    const { width, height, startX, startY, sizeX, sizeY, rotateCode } = geom;
    const spec = pdfiumBitmapSpec(format);
    let flags = buildRenderFlags(options);
    if (spec.useReverseByteOrder) flags |= FPDF_REVERSE_BYTE_ORDER;

    const bmp = this._raw.FPDFBitmap_CreateEx(width, height, spec.fpdfFormat, null, 0);
    if (!bmp) {
      throw createPdfiumError(this._raw.FPDF_GetLastError(), "FPDFBitmap_CreateEx");
    }

    try {
      const rawBg = options.background ?? 0xffffffff;
      const fillBg = spec.useReverseByteOrder ? swapFillColorRB(rawBg) : rawBg >>> 0;
      this._raw.FPDFBitmap_FillRect(bmp, 0, 0, width, height, BigInt(fillBg));

      if (options.matrix) {
        const m = new FS_MATRIX();
        m.a = options.matrix.a;
        m.b = options.matrix.b;
        m.c = options.matrix.c;
        m.d = options.matrix.d;
        m.e = options.matrix.e;
        m.f = options.matrix.f;
        const clip = new FS_RECTF();
        clip.left = options.clipRect?.left ?? 0;
        clip.top = options.clipRect?.top ?? 0;
        clip.right = options.clipRect?.right ?? width;
        clip.bottom = options.clipRect?.bottom ?? height;
        this._raw.FPDF_RenderPageBitmapWithMatrix(bmp, this._handle, byref(m), byref(clip), flags);
      } else if (options.colorScheme) {
        const cs = new FPDF_COLORSCHEME();
        cs.path_fill_color = BigInt(options.colorScheme.pathFill >>> 0);
        cs.path_stroke_color = BigInt(options.colorScheme.pathStroke >>> 0);
        cs.text_fill_color = BigInt(options.colorScheme.textFill >>> 0);
        cs.text_stroke_color = BigInt(options.colorScheme.textStroke >>> 0);
        const pause = new IFSDK_PAUSE();
        pause.version = 1;
        try {
          let status = this._raw.FPDF_RenderPageBitmapWithColorScheme_Start(
            bmp,
            this._handle,
            startX,
            startY,
            sizeX,
            sizeY,
            rotateCode,
            flags,
            byref(cs),
            byref(pause),
          );
          while (status === FPDF_RENDER_TOBECONTINUED) {
            status = this._raw.FPDF_RenderPage_Continue(this._handle, byref(pause));
          }
          if (status === FPDF_RENDER_FAILED) {
            throw createPdfiumError(
              this._raw.FPDF_GetLastError(),
              "FPDF_RenderPageBitmapWithColorScheme_Start",
            );
          }
        } finally {
          this._raw.FPDF_RenderPage_Close(this._handle);
        }
      } else {
        this._raw.FPDF_RenderPageBitmap(
          bmp,
          this._handle,
          startX,
          startY,
          sizeX,
          sizeY,
          rotateCode,
          flags,
        );
      }

      const shouldRenderForm = options.renderForm ?? (options.annotations ?? true);
      if (shouldRenderForm) {
        const formRect = options.matrix
          ? extractAxisAlignedFormRect(options.matrix, options.clipRect, width, height, pageW, pageH)
          : { startX, startY, sizeX, sizeY, rotateCode };
        if (formRect) {
          const formHandle = this._getFormHandle();
          if (formHandle) {
            if (!this._formLoadedHandle) {
              this._raw.FORM_OnAfterLoadPage(this._handle, formHandle);
              this._formLoadedHandle = formHandle;
            }
            this._raw.FPDF_FFLDraw(
              formHandle,
              bmp,
              this._handle,
              formRect.startX,
              formRect.startY,
              formRect.sizeX,
              formRect.sizeY,
              formRect.rotateCode,
              flags,
            );
          }
        }
      }

      const stride = this._raw.FPDFBitmap_GetStride(bmp);
      const bufPtr = this._raw.FPDFBitmap_GetBuffer(bmp);
      if (!bufPtr) {
        throw createPdfiumError(this._raw.FPDF_GetLastError(), "FPDFBitmap_GetBuffer");
      }
      return copyNativeBitmapPixels(bufPtr, width, height, stride, format, spec.swizzle, spec.channels);
    } finally {
      this._raw.FPDFBitmap_Destroy(bmp);
    }
  }

  /** Load a `PdfTextPage` handle owned by this page for fine-grained text/font/rect queries. */
  loadText(): PdfTextPage {
    this.assertOpen("loadText");
    const textHandle = this._raw.FPDFText_LoadPage(this._handle);
    if (!textHandle) {
      throw createPdfiumError(this._raw.FPDF_GetLastError(), "FPDFText_LoadPage");
    }
    return new PdfTextPage(this._raw, textHandle, this);
  }

  /** Convenience helper: extract all text on this page and immediately release the text handle. */
  getText(): string {
    this.assertOpen("getText");
    using textPage = this.loadText();
    return textPage.getText();
  }

  /** Convenience helper: search for all occurrences of `query` on this page. */
  search(query: string, options?: PdfTextSearchOptions): PdfTextSearchMatch[] {
    this.assertOpen("search");
    using textPage = this.loadText();
    return textPage.search(query, options);
  }

  /** Extract all hyperlinks and internal page links on this page. */
  getLinks(): PdfLink[] {
    this.assertOpen("getLinks");
    const links: PdfLink[] = [];
    const startPos = new c_int32(0);
    const linkPtr = new FPDF_LINK();
    // Runtime byref() accepts PointerInstance (whose backing storage is `_buffer`).
    const linkOut = byref(linkPtr as unknown as { _buffer: Buffer });

    while (this._raw.FPDFLink_Enumerate(this._handle, byref(startPos), linkOut)) {
      if (linkPtr.address === 0n) continue;
      const link = linkPtr;
      const fsRect = new FS_RECTF();
      const hasRect = this._raw.FPDFLink_GetAnnotRect(link, byref(fsRect));
      const rect: PdfRect | null = hasRect
        ? { left: fsRect.left, bottom: fsRect.bottom, right: fsRect.right, top: fsRect.top }
        : null;

      let uri: string | null = null;
      let destPageIndex: number | null = null;

      const action = this._raw.FPDFLink_GetAction(link);
      if (action) {
        uri = readByteStringBuffer((buf, len) =>
          this._raw.FPDFAction_GetURIPath(this._docHandle, action, buf, len),
        );
        const actionDest = this._raw.FPDFAction_GetDest(this._docHandle, action);
        if (actionDest) {
          const idx = this._raw.FPDFDest_GetDestPageIndex(this._docHandle, actionDest);
          if (idx >= 0) destPageIndex = idx;
        }
      }
      if (destPageIndex === null) {
        const dest = this._raw.FPDFLink_GetDest(this._docHandle, link);
        if (dest) {
          const idx = this._raw.FPDFDest_GetDestPageIndex(this._docHandle, dest);
          if (idx >= 0) destPageIndex = idx;
        }
      }
      links.push({ rect, uri, destPageIndex });
    }
    return links;
  }

  /** Extract metadata for all annotations on this page. */
  getAnnotations(): PdfAnnotationInfo[] {
    this.assertOpen("getAnnotations");
    const count = this._raw.FPDFPage_GetAnnotCount(this._handle);
    if (count <= 0) return [];
    const result: PdfAnnotationInfo[] = [];
    for (let i = 0; i < count; i++) {
      const annot = this._raw.FPDFPage_GetAnnot(this._handle, i);
      if (!annot) continue;
      try {
        const subtype = this._raw.FPDFAnnot_GetSubtype(annot);
        const fsRect = new FS_RECTF();
        const hasRect = this._raw.FPDFAnnot_GetRect(annot, byref(fsRect));
        const rect: PdfRect | null = hasRect
          ? { left: fsRect.left, bottom: fsRect.bottom, right: fsRect.right, top: fsRect.top }
          : null;
        const contents = readUtf16Buffer((buf, len) =>
          this._raw.FPDFAnnot_GetStringValue(annot, "Contents", buf, len),
        );
        const author = readUtf16Buffer((buf, len) =>
          this._raw.FPDFAnnot_GetStringValue(annot, "T", buf, len),
        );
        const name = readUtf16Buffer((buf, len) =>
          this._raw.FPDFAnnot_GetStringValue(annot, "NM", buf, len),
        );
        const flags = this._raw.FPDFAnnot_GetFlags(annot);
        result.push({
          index: i,
          subtype,
          subtypeName: ANNOT_SUBTYPE_NAMES[subtype] ?? `Subtype(${subtype})`,
          rect,
          contents,
          author,
          name,
          flags,
        });
      } finally {
        this._raw.FPDFPage_CloseAnnot(annot);
      }
    }
    return result;
  }

  /**
   * Extract visual signature widget annotations (`/Subtype /Widget`, `/FT /Sig`) on this page.
   */
  getSignatureWidgets(): PdfSignatureWidgetInfo[] {
    this.assertOpen("getSignatureWidgets");
    const count = this._raw.FPDFPage_GetAnnotCount(this._handle);
    if (count <= 0) return [];
    const formHandle = this._getFormHandle();
    const widgets: PdfSignatureWidgetInfo[] = [];
    for (let i = 0; i < count; i++) {
      const annot = this._raw.FPDFPage_GetAnnot(this._handle, i);
      if (!annot) continue;
      try {
        const subtype = this._raw.FPDFAnnot_GetSubtype(annot);
        if (subtype !== FPDF_ANNOT_WIDGET) continue;
        const fieldType = formHandle
          ? this._raw.FPDFAnnot_GetFormFieldType(formHandle, annot)
          : -1;
        if (fieldType !== FPDF_FORMFIELD_SIGNATURE) continue;

        const rect = new FS_RECTF();
        if (!this._raw.FPDFAnnot_GetRect(annot, byref(rect))) continue;
        const left = Math.min(rect.left, rect.right);
        const right = Math.max(rect.left, rect.right);
        const bottom = Math.min(rect.bottom, rect.top);
        const top = Math.max(rect.bottom, rect.top);
        if (right - left <= 4 || top - bottom <= 4) continue;

        const fieldName =
          readUtf16Buffer((buf, len) =>
            this._raw.FPDFAnnot_GetStringValue(annot, "T", buf, len),
          ) || "Digital Signature";
        widgets.push({
          index: i,
          fieldName,
          pageIndex: this.index,
          rect: { left, bottom, right, top },
        });
      } finally {
        this._raw.FPDFPage_CloseAnnot(annot);
      }
    }
    return widgets;
  }

  /** Number of top-level page objects (text, path, image, shading, form XObjects) on this page. */
  getObjectCount(): number {
    this.assertOpen("getObjectCount");
    return Math.max(0, this._raw.FPDFPage_CountObjects(this._handle));
  }

  /**
   * Traverse page objects on this page, optionally filtering by type and recursing into Form XObjects
   * up to `maxDepth` (default `2`). Image objects are returned as {@link PdfImage} instances.
   */
  getObjects(options: GetPageObjectsOptions = {}): PdfObject[] {
    this.assertOpen("getObjects");
    const maxDepth = options.maxDepth ?? 2;
    const filterSet: ReadonlySet<PdfPageObjectType> | null = options.filter
      ? new Set(options.filter)
      : null;

    const results: PdfObject[] = [];
    const visit = (handle: ReturnType<LibraryBindings["FPDFPage_GetObject"]>, depth: number) => {
      if (!handle) return;
      const rawType = this._raw.FPDFPageObj_GetType(handle);
      const typeName = PAGE_OBJECT_TYPE_NAMES[rawType] ?? "unknown";
      if (!filterSet || filterSet.has(typeName)) {
        results.push(
          wrapPageObject(this._raw, this._docHandle, this._handle, handle, this, false, depth),
        );
      }
      if (rawType === FPDF_PAGEOBJ_FORM && depth < maxDepth) {
        const subCount = this._raw.FPDFFormObj_CountObjects(handle);
        for (let j = 0; j < subCount; j++) {
          visit(this._raw.FPDFFormObj_GetObject(handle, j), depth + 1);
        }
      }
    };

    const count = this.getObjectCount();
    for (let i = 0; i < count; i++) {
      visit(this._raw.FPDFPage_GetObject(this._handle, i), 0);
    }
    return results;
  }

  /** Convenience helper: return all {@link PdfImage} objects on this page (including inside Form XObjects). */
  getImages(options: { maxDepth?: number } = {}): PdfImage[] {
    return this.getObjects({ filter: ["image"], maxDepth: options.maxDepth }) as PdfImage[];
  }

  /**
   * Insert a caller-owned {@link PdfObject} (e.g. from `doc.createImageObject()`) into this page.
   * Ownership of the native `FPDF_PAGEOBJECT` transfers to the page. Remember to call
   * {@link generateContent} before saving the document.
   */
  insertObject(obj: PdfObject, index?: number): void {
    this.assertOpen("insertObject");
    const rawObj = obj.rawHandle;
    if (!obj.owned) {
      throw createArgumentError(
        "PdfObject is already owned by a page; remove it before inserting",
        "insertObject",
      );
    }
    const ok =
      index !== undefined
        ? this._raw.FPDFPage_InsertObjectAtIndex(this._handle, rawObj, index)
        : this._raw.FPDFPage_InsertObject(this._handle, rawObj);
    if (!ok) {
      // FPDFPage_InsertObject frees the page_object on failure; avoid double-destroy
      if (index === undefined) {
        obj._markDestroyedByFailedInsert();
      }
      throw createPdfiumError(
        this._raw.FPDF_GetLastError(),
        index !== undefined ? "FPDFPage_InsertObjectAtIndex" : "FPDFPage_InsertObject",
      );
    }
    obj._attachToPage(this._handle, this);
  }

  /**
   * Remove a top-level {@link PdfObject} from this page (`FPDFPage_RemoveObject`).
   * Ownership returns to `obj`, so it will be destroyed on `obj.close()` (or when `doc.close()` runs)
   * unless re-inserted. Remember to call {@link generateContent} before saving.
   */
  removeObject(obj: PdfObject): void {
    this.assertOpen("removeObject");
    const ok = this._raw.FPDFPage_RemoveObject(this._handle, obj.rawHandle);
    if (!ok) {
      throw createPdfiumError(this._raw.FPDF_GetLastError(), "FPDFPage_RemoveObject");
    }
    obj._detachFromPage(this._docOwner);
  }

  /**
   * Regenerate the PDF content stream for this page (`FPDFPage_GenerateContent`).
   * Must be called after inserting, removing, or modifying page objects before saving.
   */
  generateContent(): void {
    this.assertOpen("generateContent");
    if (!this._raw.FPDFPage_GenerateContent(this._handle)) {
      throw createPdfiumError(this._raw.FPDF_GetLastError(), "FPDFPage_GenerateContent");
    }
  }

  /** Flatten annotations and form fields into page contents. */
  flatten(usage: "flat" | "print" = "flat"): PdfFlattenResult {
    this.assertOpen("flatten");
    const code = this._raw.FPDFPage_Flatten(
      this._handle,
      usage === "print" ? FLAT_PRINT : FLAT_NORMALDISPLAY,
    );
    if (code === FLATTEN_SUCCESS) return "success";
    if (code === FLATTEN_NOTHINGTODO) return "nothingToDo";
    return "fail";
  }

  protected release(): void {
    if (this._formLoadedHandle) {
      this._raw.FORM_OnBeforeClosePage(this._handle, this._formLoadedHandle);
      this._formLoadedHandle = null;
    }
    this._raw.FPDF_ClosePage(this._handle);
  }
}

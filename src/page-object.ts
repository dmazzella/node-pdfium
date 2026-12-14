import { byref, c_float, c_uint32, memmove } from "node-ctypes";
import {
  FPDFBitmap_BGR,
  FPDFBitmap_BGRA,
  FPDFBitmap_BGRA_Premul,
  FPDFBitmap_BGRx,
  FPDFBitmap_Gray,
  FPDF_COLORSPACE_CALGRAY,
  FPDF_COLORSPACE_CALRGB,
  FPDF_COLORSPACE_DEVICECMYK,
  FPDF_COLORSPACE_DEVICEGRAY,
  FPDF_COLORSPACE_DEVICEN,
  FPDF_COLORSPACE_DEVICERGB,
  FPDF_COLORSPACE_ICCBASED,
  FPDF_COLORSPACE_INDEXED,
  FPDF_COLORSPACE_LAB,
  FPDF_COLORSPACE_PATTERN,
  FPDF_COLORSPACE_SEPARATION,
  FPDF_COLORSPACE_UNKNOWN,
  FPDF_IMAGEOBJ_METADATA,
  FPDF_PAGEOBJ_FORM,
  FPDF_PAGEOBJ_IMAGE,
  FPDF_PAGEOBJ_PATH,
  FPDF_PAGEOBJ_SHADING,
  FPDF_PAGEOBJ_TEXT,
  FPDF_PAGEOBJ_UNKNOWN,
  FS_MATRIX,
  type FPDF_BITMAP,
  type FPDF_DOCUMENT,
  type FPDF_PAGE,
  type FPDF_PAGEOBJECT,
  type LibraryBindings,
} from "./raw/pdfium_raw.ts";
import { PdfBitmap } from "./bitmap.ts";
import { createArgumentError, createLifecycleError, createPdfiumError } from "./errors.ts";
import { createBufferSource, createManagedFileAccess } from "./file-access.ts";
import { OwnedHandle, readBinaryBuffer, readByteStringBuffer } from "./lifetime.ts";
import { PdfMatrix } from "./matrix.ts";
import { convertBgrToRgb, convertBgraToRgba, convertBgrxToRgb, copyTightRows } from "./png.ts";
import type {
  ExtractImageOptions,
  PdfExtractedImage,
  PdfImageMetadata,
  PdfMatrixLike,
  PdfPageObjectType,
  PdfRect,
  PdfRgbaColor,
} from "./types.ts";

export const PAGE_OBJECT_TYPE_NAMES: Readonly<Record<number, PdfPageObjectType>> = Object.freeze({
  [FPDF_PAGEOBJ_UNKNOWN]: "unknown",
  [FPDF_PAGEOBJ_TEXT]: "text",
  [FPDF_PAGEOBJ_PATH]: "path",
  [FPDF_PAGEOBJ_IMAGE]: "image",
  [FPDF_PAGEOBJ_SHADING]: "shading",
  [FPDF_PAGEOBJ_FORM]: "form",
});

export const COLORSPACE_NAMES: Readonly<Record<number, string>> = Object.freeze({
  [FPDF_COLORSPACE_UNKNOWN]: "Unknown",
  [FPDF_COLORSPACE_DEVICEGRAY]: "DeviceGray",
  [FPDF_COLORSPACE_DEVICERGB]: "DeviceRGB",
  [FPDF_COLORSPACE_DEVICECMYK]: "DeviceCMYK",
  [FPDF_COLORSPACE_CALGRAY]: "CalGray",
  [FPDF_COLORSPACE_CALRGB]: "CalRGB",
  [FPDF_COLORSPACE_LAB]: "Lab",
  [FPDF_COLORSPACE_ICCBASED]: "ICCBased",
  [FPDF_COLORSPACE_SEPARATION]: "Separation",
  [FPDF_COLORSPACE_DEVICEN]: "DeviceN",
  [FPDF_COLORSPACE_INDEXED]: "Indexed",
  [FPDF_COLORSPACE_PATTERN]: "Pattern",
});

/**
 * Convert a native PDFium `FPDF_BITMAP` into a detached, tightly packed {@link PdfBitmap}
 * (`"Gray"`, `"RGB"`, or `"RGBA"`). Caller remains responsible for calling `FPDFBitmap_Destroy`.
 */
export function readNativePdfiumBitmap(
  raw: LibraryBindings,
  bmp: FPDF_BITMAP,
): PdfBitmap {
  const width = raw.FPDFBitmap_GetWidth(bmp);
  const height = raw.FPDFBitmap_GetHeight(bmp);
  const stride = raw.FPDFBitmap_GetStride(bmp);
  const fpdfFormat = raw.FPDFBitmap_GetFormat(bmp);
  const bufPtr = raw.FPDFBitmap_GetBuffer(bmp);
  if (!bufPtr || width <= 0 || height <= 0 || stride <= 0) {
    throw createPdfiumError(raw.FPDF_GetLastError(), "FPDFBitmap_GetBuffer");
  }
  const rawBytes = Buffer.allocUnsafe(stride * height);
  memmove(rawBytes, bufPtr, rawBytes.length);
  return decodeNativePdfiumBitmapBuffer(rawBytes, width, height, stride, fpdfFormat);
}

/**
 * Decode already-copied native `FPDF_BITMAP` bytes into a detached {@link PdfBitmap}.
 */
export function decodeNativePdfiumBitmapBuffer(
  rawBytes: Buffer,
  width: number,
  height: number,
  stride: number,
  fpdfFormat: number,
): PdfBitmap {
  switch (fpdfFormat) {
    case FPDFBitmap_Gray:
      return new PdfBitmap(width, height, "Gray", copyTightRows(rawBytes, width, height, stride, 1));
    case FPDFBitmap_BGR:
      return new PdfBitmap(width, height, "RGB", convertBgrToRgb(rawBytes, width, height, stride));
    case FPDFBitmap_BGRx:
      return new PdfBitmap(width, height, "RGB", convertBgrxToRgb(rawBytes, width, height, stride));
    case FPDFBitmap_BGRA:
    case FPDFBitmap_BGRA_Premul:
      return new PdfBitmap(width, height, "RGBA", convertBgraToRgba(rawBytes, width, height, stride));
    default:
      throw createArgumentError(`Unsupported native PDFium bitmap format: ${fpdfFormat}`, "getBitmap");
  }
}

/**
 * Managed wrapper around a PDFium `FPDF_PAGEOBJECT` handle (text, path, image, shading, or form).
 *
 * Ownership tracking:
 * - Objects retrieved from a `PdfPage` or Form XObject are **borrowed** (`owned === false`): closing
 *   them invalidates the JS wrapper without destroying the page-owned C++ object.
 * - Newly created standalone objects (e.g. `doc.createImageObject()`) or objects removed via
 *   `page.removeObject(obj)` are **caller-owned** (`owned === true`): closing them calls
 *   `FPDFPageObj_Destroy`. Calling `page.insertObject(obj)` transfers ownership to the page.
 */
export class PdfObject extends OwnedHandle {
  protected readonly _raw: LibraryBindings;
  protected readonly _docHandle: FPDF_DOCUMENT;
  protected _pageHandle: FPDF_PAGE | null;
  protected readonly _handle: FPDF_PAGEOBJECT;
  private _owned: boolean;
  readonly rawType: number;
  readonly type: PdfPageObjectType;
  readonly depth: number;

  constructor(
    raw: LibraryBindings,
    docHandle: FPDF_DOCUMENT,
    pageHandle: FPDF_PAGE | null,
    handle: FPDF_PAGEOBJECT,
    parent: OwnedHandle,
    owned: boolean,
    depth: number = 0,
    rawType?: number,
  ) {
    super(parent);
    this._raw = raw;
    this._docHandle = docHandle;
    this._pageHandle = pageHandle;
    this._handle = handle;
    this._owned = owned;
    this.depth = depth;
    this.rawType = rawType ?? raw.FPDFPageObj_GetType(handle);
    this.type = PAGE_OBJECT_TYPE_NAMES[this.rawType] ?? "unknown";
  }

  /** Escape hatch to the underlying `FPDF_PAGEOBJECT` handle for `@node-ctypes/pdfium/raw`. */
  get rawHandle(): FPDF_PAGEOBJECT {
    this.assertOpen("rawHandle");
    return this._handle;
  }

  /** Whether this JS wrapper owns the native `FPDF_PAGEOBJECT` and will destroy it on `close()`. */
  get owned(): boolean {
    return this._owned;
  }

  /** @internal Transfer ownership of a detached object into a `PdfPage`. */
  _attachToPage(pageHandle: FPDF_PAGE, pageOwner: OwnedHandle): void {
    this.assertOpen("insertObject");
    if (!this._owned) {
      throw createLifecycleError(
        "PdfObject is already owned by a page; remove it first before re-inserting",
        "insertObject",
      );
    }
    this._owned = false;
    this._pageHandle = pageHandle;
    this.reparent(pageOwner);
  }

  /** @internal Mark object destroyed if `FPDFPage_InsertObject` failed (PDFium frees on failure). */
  _markDestroyedByFailedInsert(): void {
    this._owned = false;
    this.close();
  }

  /** @internal Transfer ownership out of a `PdfPage` back to the caller after `FPDFPage_RemoveObject`. */
  _detachFromPage(docOwner: OwnedHandle): void {
    this.assertOpen("removeObject");
    this._owned = true;
    this._pageHandle = null;
    this.reparent(docOwner);
  }

  /** Return the object's bounding box in PDF page points, or `null`. */
  getBounds(): PdfRect | null {
    this.assertOpen("getBounds");
    const l = new c_float(0);
    const b = new c_float(0);
    const r = new c_float(0);
    const t = new c_float(0);
    if (!this._raw.FPDFPageObj_GetBounds(this._handle, byref(l), byref(b), byref(r), byref(t))) {
      return null;
    }
    return { left: l.value, bottom: b.value, right: r.value, top: t.value };
  }

  /** Return the object's current 2D transformation matrix, or `null`. */
  getMatrix(): PdfMatrix | null {
    this.assertOpen("getMatrix");
    const m = new FS_MATRIX();
    if (!this._raw.FPDFPageObj_GetMatrix(this._handle, byref(m))) {
      return null;
    }
    return new PdfMatrix(m.a, m.b, m.c, m.d, m.e, m.f);
  }

  /** Replace the object's 2D transformation matrix (`FPDFPageObj_SetMatrix`). */
  setMatrix(matrix: PdfMatrixLike): void {
    this.assertOpen("setMatrix");
    const m = new FS_MATRIX();
    m.a = matrix.a;
    m.b = matrix.b;
    m.c = matrix.c;
    m.d = matrix.d;
    m.e = matrix.e;
    m.f = matrix.f;
    if (!this._raw.FPDFPageObj_SetMatrix(this._handle, byref(m))) {
      throw createPdfiumError(this._raw.FPDF_GetLastError(), "FPDFPageObj_SetMatrix");
    }
  }

  /** Post-multiply the object's transformation matrix by `matrix` (`FPDFPageObj_Transform`). */
  transform(matrix: PdfMatrixLike): void {
    this.assertOpen("transform");
    this._raw.FPDFPageObj_Transform(
      this._handle,
      matrix.a,
      matrix.b,
      matrix.c,
      matrix.d,
      matrix.e,
      matrix.f,
    );
  }

  /** Whether this object uses transparency (`FPDFPageObj_HasTransparency`). */
  hasTransparency(): boolean {
    this.assertOpen("hasTransparency");
    return this._raw.FPDFPageObj_HasTransparency(this._handle) !== 0;
  }

  /** Return the object's RGBA fill color (`0..255`), or `null` if not applicable. */
  getFillColor(): PdfRgbaColor | null {
    this.assertOpen("getFillColor");
    const r = new c_uint32(0);
    const g = new c_uint32(0);
    const b = new c_uint32(0);
    const a = new c_uint32(0);
    if (!this._raw.FPDFPageObj_GetFillColor(this._handle, byref(r), byref(g), byref(b), byref(a))) {
      return null;
    }
    return { r: r.value, g: g.value, b: b.value, a: a.value };
  }

  /** Set the object's RGBA fill color (`0..255`). */
  setFillColor(r: number, g: number, b: number, a: number = 255): void {
    this.assertOpen("setFillColor");
    if (!this._raw.FPDFPageObj_SetFillColor(this._handle, r, g, b, a)) {
      throw createPdfiumError(this._raw.FPDF_GetLastError(), "FPDFPageObj_SetFillColor");
    }
  }

  /** Return the object's RGBA stroke color (`0..255`), or `null` if not applicable. */
  getStrokeColor(): PdfRgbaColor | null {
    this.assertOpen("getStrokeColor");
    const r = new c_uint32(0);
    const g = new c_uint32(0);
    const b = new c_uint32(0);
    const a = new c_uint32(0);
    if (!this._raw.FPDFPageObj_GetStrokeColor(this._handle, byref(r), byref(g), byref(b), byref(a))) {
      return null;
    }
    return { r: r.value, g: g.value, b: b.value, a: a.value };
  }

  /** Set the object's RGBA stroke color (`0..255`). */
  setStrokeColor(r: number, g: number, b: number, a: number = 255): void {
    this.assertOpen("setStrokeColor");
    if (!this._raw.FPDFPageObj_SetStrokeColor(this._handle, r, g, b, a)) {
      throw createPdfiumError(this._raw.FPDF_GetLastError(), "FPDFPageObj_SetStrokeColor");
    }
  }

  /**
   * If this object is a Form XObject (`type === "form"`), return its immediate child objects.
   * Returns an empty array for non-form objects.
   */
  getFormObjects(): PdfObject[] {
    this.assertOpen("getFormObjects");
    if (this.rawType !== FPDF_PAGEOBJ_FORM) return [];
    const count = this._raw.FPDFFormObj_CountObjects(this._handle);
    if (count <= 0) return [];
    const out: PdfObject[] = [];
    for (let i = 0; i < count; i++) {
      const child = this._raw.FPDFFormObj_GetObject(this._handle, i);
      if (!child) continue;
      out.push(
        wrapPageObject(this._raw, this._docHandle, this._pageHandle, child, this, false, this.depth + 1),
      );
    }
    return out;
  }

  protected release(): void {
    if (this._owned) {
      this._raw.FPDFPageObj_Destroy(this._handle);
      this._owned = false;
    }
  }
}

/**
 * Specialized {@link PdfObject} wrapper for PDF image objects (`FPDF_PAGEOBJ_IMAGE`).
 *
 * Supports inspecting image metadata and filters, extracting raw/decoded stream data or bitmaps,
 * smart format extraction (`extract()`), and creating/populating new images via `loadJpeg()` or
 * `setBitmap()`.
 */
export class PdfImage extends PdfObject {
  constructor(
    raw: LibraryBindings,
    docHandle: FPDF_DOCUMENT,
    pageHandle: FPDF_PAGE | null,
    handle: FPDF_PAGEOBJECT,
    parent: OwnedHandle,
    owned: boolean,
    depth: number = 0,
  ) {
    super(raw, docHandle, pageHandle, handle, parent, owned, depth, FPDF_PAGEOBJ_IMAGE);
  }

  /** Return image pixel dimensions, DPI, bit depth, and colorspace (`FPDFImageObj_GetImageMetadata`). */
  getMetadata(): PdfImageMetadata | null {
    this.assertOpen("getMetadata");
    const meta = new FPDF_IMAGEOBJ_METADATA();
    const ok = this._raw.FPDFImageObj_GetImageMetadata(this._handle, this._pageHandle, byref(meta));
    if (!ok) return null;
    return {
      width: meta.width,
      height: meta.height,
      horizontalDpi: meta.horizontal_dpi,
      verticalDpi: meta.vertical_dpi,
      bitsPerPixel: meta.bits_per_pixel,
      colorspace: meta.colorspace,
      colorspaceName: COLORSPACE_NAMES[meta.colorspace] ?? `Colorspace(${meta.colorspace})`,
      markedContentId: meta.marked_content_id,
    };
  }

  /** Return the PDF stream filter names applied to this image (e.g. `["DCTDecode"]`, `["FlateDecode"]`). */
  getFilters(): string[] {
    this.assertOpen("getFilters");
    const count = this._raw.FPDFImageObj_GetImageFilterCount(this._handle);
    if (count <= 0) return [];
    const filters: string[] = [];
    for (let i = 0; i < count; i++) {
      const name = readByteStringBuffer((buf, len) =>
        this._raw.FPDFImageObj_GetImageFilter(this._handle, i, buf, len),
      );
      if (name) filters.push(name);
    }
    return filters;
  }

  /** Return the unmodified raw encoded image stream bytes (`FPDFImageObj_GetImageDataRaw`). */
  getDataRaw(): Buffer {
    this.assertOpen("getDataRaw");
    return readBinaryBuffer((buf, len) =>
      this._raw.FPDFImageObj_GetImageDataRaw(this._handle, buf, len),
    );
  }

  /** Return the filter-decoded image sample bytes (`FPDFImageObj_GetImageDataDecoded`). */
  getDataDecoded(): Buffer {
    this.assertOpen("getDataDecoded");
    return readBinaryBuffer((buf, len) =>
      this._raw.FPDFImageObj_GetImageDataDecoded(this._handle, buf, len),
    );
  }

  /**
   * Extract this image as a detached {@link PdfBitmap}.
   *
   * - `rendered: false` (default): calls `FPDFImageObj_GetBitmap` (raw image pixels without page masks).
   * - `rendered: true`: calls `FPDFImageObj_GetRenderedBitmap` (applies masks, colorspaces, and page context).
   */
  getBitmap(options: { rendered?: boolean } = {}): PdfBitmap {
    this.assertOpen("getBitmap");
    const bmp = options.rendered
      ? this._raw.FPDFImageObj_GetRenderedBitmap(this._docHandle, this._pageHandle, this._handle)
      : this._raw.FPDFImageObj_GetBitmap(this._handle);
    if (!bmp) {
      throw createPdfiumError(
        this._raw.FPDF_GetLastError(),
        options.rendered ? "FPDFImageObj_GetRenderedBitmap" : "FPDFImageObj_GetBitmap",
      );
    }
    try {
      return readNativePdfiumBitmap(this._raw, bmp);
    } finally {
      this._raw.FPDFBitmap_Destroy(bmp);
    }
  }

  /**
   * Smart image extraction modeled after `pypdfium2`:
   *
   * - If `preferRaw !== false` and `rendered !== true` and the image has a single `DCTDecode` or
   *   `JPXDecode` filter, returns raw `"jpg"` or `"jp2"` bytes losslessly without re-encoding.
   * - Otherwise extracts the bitmap and encodes it to `"png"`.
   */
  extract(options: ExtractImageOptions = {}, index: number = 0): PdfExtractedImage {
    this.assertOpen("extract");
    const filters = this.getFilters();
    const meta = this.getMetadata();
    const bounds = this.getBounds();
    const preferRaw = options.preferRaw ?? true;

    if (preferRaw && !options.rendered && filters.length === 1) {
      const f = filters[0]!;
      if (f === "DCTDecode" || f === "JPXDecode") {
        const rawData = this.getDataRaw();
        if (rawData.length > 0) {
          return {
            index,
            format: f === "DCTDecode" ? "jpg" : "jp2",
            data: rawData,
            width: meta?.width ?? 0,
            height: meta?.height ?? 0,
            filters,
            bounds,
          };
        }
      }
    }

    const bitmap = this.getBitmap({ rendered: options.rendered });
    return {
      index,
      format: "png",
      data: bitmap.toPng(),
      width: bitmap.width,
      height: bitmap.height,
      filters,
      bounds,
    };
  }

  /**
   * Populate this image object from JPEG bytes via `FPDFImageObj_LoadJpegFile` (or
   * `FPDFImageObj_LoadJpegFileInline` when `inline: true`).
   */
  loadJpeg(jpegBytes: Buffer | Uint8Array, options: { inline?: boolean } = {}): void {
    this.assertOpen("loadJpeg");
    const fa = createManagedFileAccess(createBufferSource(jpegBytes), {
      threadSafe: false,
      operation: "loadJpeg",
    });
    try {
      const ok = options.inline
        ? this._raw.FPDFImageObj_LoadJpegFileInline(null, 0, this._handle, byref(fa.struct))
        : this._raw.FPDFImageObj_LoadJpegFile(null, 0, this._handle, byref(fa.struct));
      if (!ok) {
        throw createPdfiumError(
          this._raw.FPDF_GetLastError(),
          options.inline ? "FPDFImageObj_LoadJpegFileInline" : "FPDFImageObj_LoadJpegFile",
        );
      }
    } finally {
      fa.release();
    }
  }

  /**
   * Populate this image object from a {@link PdfBitmap} (`FPDFImageObj_SetBitmap`).
   */
  setBitmap(bitmap: PdfBitmap): void {
    this.assertOpen("setBitmap");
    const { width, height, format } = bitmap;
    const fpdfFormat =
      format === "Gray"
        ? FPDFBitmap_Gray
        : format === "RGB" || format === "BGR"
          ? FPDFBitmap_BGR
          : FPDFBitmap_BGRA;

    const bmp = this._raw.FPDFBitmap_CreateEx(width, height, fpdfFormat, null, 0);
    if (!bmp) {
      throw createPdfiumError(this._raw.FPDF_GetLastError(), "FPDFBitmap_CreateEx");
    }
    try {
      const stride = this._raw.FPDFBitmap_GetStride(bmp);
      const bufPtr = this._raw.FPDFBitmap_GetBuffer(bmp);
      if (!bufPtr) {
        throw createPdfiumError(this._raw.FPDF_GetLastError(), "FPDFBitmap_GetBuffer");
      }

      const dstBytes = Buffer.allocUnsafe(stride * height);
      if (format === "Gray" || format === "BGR" || format === "BGRA") {
        const rowBytes = width * bitmap.channels;
        for (let y = 0; y < height; y++) {
          bitmap.data.copy(dstBytes, y * stride, y * rowBytes, (y + 1) * rowBytes);
        }
      } else if (format === "RGB") {
        for (let y = 0; y < height; y++) {
          const sRow = y * width * 3;
          const dRow = y * stride;
          for (let x = 0; x < width; x++) {
            const si = sRow + x * 3;
            const di = dRow + x * 3;
            dstBytes[di] = bitmap.data[si + 2]!;
            dstBytes[di + 1] = bitmap.data[si + 1]!;
            dstBytes[di + 2] = bitmap.data[si]!;
          }
        }
      } else {
        // RGBA -> BGRA
        for (let y = 0; y < height; y++) {
          const sRow = y * width * 4;
          const dRow = y * stride;
          for (let x = 0; x < width; x++) {
            const si = sRow + x * 4;
            const di = dRow + x * 4;
            dstBytes[di] = bitmap.data[si + 2]!;
            dstBytes[di + 1] = bitmap.data[si + 1]!;
            dstBytes[di + 2] = bitmap.data[si]!;
            dstBytes[di + 3] = bitmap.data[si + 3]!;
          }
        }
      }

      memmove(bufPtr, dstBytes, dstBytes.length);
      const ok = this._raw.FPDFImageObj_SetBitmap(null, 0, this._handle, bmp);
      if (!ok) {
        throw createPdfiumError(this._raw.FPDF_GetLastError(), "FPDFImageObj_SetBitmap");
      }
    } finally {
      this._raw.FPDFBitmap_Destroy(bmp);
    }
  }

  /**
   * Set the image object's placement matrix (`FPDFImageObj_SetMatrix`).
   * Typically `{ a: widthPt, b: 0, c: 0, d: heightPt, e: xPt, f: yPt }`.
   */
  setImageMatrix(matrix: PdfMatrixLike): void {
    this.assertOpen("setImageMatrix");
    const ok = this._raw.FPDFImageObj_SetMatrix(
      this._handle,
      matrix.a,
      matrix.b,
      matrix.c,
      matrix.d,
      matrix.e,
      matrix.f,
    );
    if (!ok) {
      throw createPdfiumError(this._raw.FPDF_GetLastError(), "FPDFImageObj_SetMatrix");
    }
  }
}

export function wrapPageObject(
  raw: LibraryBindings,
  docHandle: FPDF_DOCUMENT,
  pageHandle: FPDF_PAGE | null,
  handle: FPDF_PAGEOBJECT,
  parent: OwnedHandle,
  owned: boolean,
  depth: number = 0,
): PdfObject {
  const rawType = raw.FPDFPageObj_GetType(handle);
  if (rawType === FPDF_PAGEOBJ_IMAGE) {
    return new PdfImage(raw, docHandle, pageHandle, handle, parent, owned, depth);
  }
  return new PdfObject(raw, docHandle, pageHandle, handle, parent, owned, depth, rawType);
}

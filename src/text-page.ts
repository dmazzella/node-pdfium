import { byref, c_double, c_int32 } from "node-ctypes";
import {
  FPDF_CONSECUTIVE,
  FPDF_MATCHCASE,
  FPDF_MATCHWHOLEWORD,
  type FPDF_TEXTPAGE,
  type LibraryBindings,
} from "./raw/pdfium_raw.ts";
import {
  OwnedHandle,
  decodeUtf16LeZ,
  encodeUtf16LeZ,
  readByteStringBuffer,
} from "./lifetime.ts";
import type {
  PdfFontInfo,
  PdfRect,
  PdfTextSearchMatch,
  PdfTextSearchOptions,
} from "./types.ts";

/**
 * Managed wrapper around a PDFium `FPDF_TEXTPAGE` handle.
 * Automatically closed when its parent `PdfPage` or `PdfDocument` is closed.
 */
export class PdfTextPage extends OwnedHandle {
  private readonly _raw: LibraryBindings;
  private readonly _handle: FPDF_TEXTPAGE;

  constructor(raw: LibraryBindings, handle: FPDF_TEXTPAGE, parent: OwnedHandle) {
    super(parent);
    this._raw = raw;
    this._handle = handle;
  }

  /** Escape hatch to the underlying `FPDF_TEXTPAGE` handle for `@node-ctypes/pdfium/raw`. */
  get rawHandle(): FPDF_TEXTPAGE {
    this.assertOpen("rawHandle");
    return this._handle;
  }

  /** Total number of characters on this page (including generated whitespace/newlines). */
  get charCount(): number {
    this.assertOpen("charCount");
    const n = this._raw.FPDFText_CountChars(this._handle);
    return n < 0 ? 0 : n;
  }

  /**
   * Extract text from this page (`startIndex` defaults to `0`, `count` defaults to remaining chars).
   */
  getText(startIndex: number = 0, count?: number): string {
    this.assertOpen("getText");
    const total = this.charCount;
    if (total === 0 || startIndex >= total) return "";
    const safeStart = Math.max(0, Math.trunc(startIndex));
    const maxLen = total - safeStart;
    const len = count === undefined ? maxLen : Math.min(Math.max(0, Math.trunc(count)), maxLen);
    if (len === 0) return "";
    const buf = Buffer.alloc((len + 1) * 2);
    const writtenChars = this._raw.FPDFText_GetText(this._handle, safeStart, len, buf);
    if (writtenChars <= 1) return "";
    return decodeUtf16LeZ(buf, writtenChars * 2);
  }

  /** Extract all text falling inside a PDF-coordinate rectangle. */
  getTextInRect(rect: PdfRect): string {
    this.assertOpen("getTextInRect");
    const requiredChars = this._raw.FPDFText_GetBoundedText(
      this._handle,
      rect.left,
      rect.top,
      rect.right,
      rect.bottom,
      null,
      0,
    );
    if (requiredChars <= 0) return "";
    const buf = Buffer.alloc((requiredChars + 1) * 2);
    const writtenChars = this._raw.FPDFText_GetBoundedText(
      this._handle,
      rect.left,
      rect.top,
      rect.right,
      rect.bottom,
      buf,
      requiredChars + 1,
    );
    if (writtenChars <= 0) return "";
    return decodeUtf16LeZ(buf, writtenChars * 2);
  }

  /** Return the tight bounding box (in PDF points) of the character at `index`, or `null`. */
  getCharBox(index: number): PdfRect | null {
    this.assertOpen("getCharBox");
    const left = new c_double(0);
    const right = new c_double(0);
    const bottom = new c_double(0);
    const top = new c_double(0);
    const ok = this._raw.FPDFText_GetCharBox(
      this._handle,
      index,
      byref(left),
      byref(right),
      byref(bottom),
      byref(top),
    );
    if (!ok) return null;
    return {
      left: left.value,
      bottom: bottom.value,
      right: right.value,
      top: top.value,
    };
  }

  /** Return the character index near `(x, y)` in PDF page coordinates, or `-1` if none. */
  getCharIndexAtPos(
    x: number,
    y: number,
    xTolerance: number = 4,
    yTolerance: number = 4,
  ): number {
    this.assertOpen("getCharIndexAtPos");
    return this._raw.FPDFText_GetCharIndexAtPos(this._handle, x, y, xTolerance, yTolerance);
  }

  /** Return font name, size, flags, and weight for the character at `index`. */
  getFontInfo(index: number): PdfFontInfo | null {
    this.assertOpen("getFontInfo");
    const flags = new c_int32(0);
    const name = readByteStringBuffer((buf, len) =>
      this._raw.FPDFText_GetFontInfo(this._handle, index, buf, len, byref(flags)),
    );
    if (name === null) return null;
    const size = this._raw.FPDFText_GetFontSize(this._handle, index);
    const weight = this._raw.FPDFText_GetFontWeight(this._handle, index);
    return {
      name,
      size,
      flags: flags.value,
      weight,
    };
  }

  /** Return merged bounding rectangles for a character range (useful for text selection highlights). */
  getTextRects(startIndex: number = 0, count: number = -1): PdfRect[] {
    this.assertOpen("getTextRects");
    const rectCount = this._raw.FPDFText_CountRects(this._handle, startIndex, count);
    if (rectCount <= 0) return [];
    const rects: PdfRect[] = [];
    const left = new c_double(0);
    const top = new c_double(0);
    const right = new c_double(0);
    const bottom = new c_double(0);
    for (let i = 0; i < rectCount; i++) {
      const ok = this._raw.FPDFText_GetRect(
        this._handle,
        i,
        byref(left),
        byref(top),
        byref(right),
        byref(bottom),
      );
      if (ok) {
        rects.push({
          left: left.value,
          bottom: bottom.value,
          right: right.value,
          top: top.value,
        });
      }
    }
    return rects;
  }

  /** Search for all occurrences of `query` on this page. */
  search(query: string, options: PdfTextSearchOptions = {}): PdfTextSearchMatch[] {
    this.assertOpen("search");
    if (query.length === 0) return [];
    let flags = 0;
    if (options.matchCase) flags |= FPDF_MATCHCASE;
    if (options.matchWholeWord) flags |= FPDF_MATCHWHOLEWORD;
    if (options.consecutive) flags |= FPDF_CONSECUTIVE;

    const queryBuf = encodeUtf16LeZ(query);
    const searchHandle = this._raw.FPDFText_FindStart(
      this._handle,
      queryBuf,
      flags,
      options.startIndex ?? 0,
    );
    if (!searchHandle) return [];

    const includeRects = options.includeRects ?? true;
    const matches: PdfTextSearchMatch[] = [];
    try {
      while (this._raw.FPDFText_FindNext(searchHandle)) {
        const charIndex = this._raw.FPDFText_GetSchResultIndex(searchHandle);
        const charCount = this._raw.FPDFText_GetSchCount(searchHandle);
        matches.push({
          charIndex,
          charCount,
          text: this.getText(charIndex, charCount),
          rects: includeRects ? this.getTextRects(charIndex, charCount) : [],
        });
      }
    } finally {
      this._raw.FPDFText_FindClose(searchHandle);
    }
    return matches;
  }

  protected release(): void {
    this._raw.FPDFText_ClosePage(this._handle);
  }
}

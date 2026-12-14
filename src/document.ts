import fs from "node:fs";
import {
  POINTER,
  byref,
  c_int32,
  c_ulong,
  c_void_p,
  callback,
  memmove,
} from "node-ctypes";
import {
  FPDF_FILEWRITE,
  FPDF_FORMFILLINFO,
  FPDF_INCREMENTAL,
  FPDF_NO_INCREMENTAL,
  FPDF_REMOVE_SECURITY,
  FS_SIZEF,
  type FPDF_BOOKMARK,
  type FPDF_DOCUMENT,
  type FPDF_FORMHANDLE,
  type LibraryBindings,
} from "./raw/pdfium_raw.ts";
import { createArgumentError, createPdfiumError } from "./errors.ts";
import {
  OwnedHandle,
  encodeUtf16LeZ,
  readBinaryBuffer,
  readByteStringBuffer,
  readUtf16Buffer,
} from "./lifetime.ts";
import { PdfPage } from "./page.ts";
import { PdfImage } from "./page-object.ts";
import type {
  AddAttachmentOptions,
  NUpOptions,
  PdfAttachment,
  PdfBookmark,
  PdfMetadata,
  PdfSignatureInfo,
  PdfSignatureWidgetInfo,
  PdfSize,
  SaveDocumentOptions,
} from "./types.ts";

/**
 * Managed wrapper around a PDFium `FPDF_DOCUMENT` handle.
 *
 * - Keeps any backing source `Buffer` or streaming `FPDF_FILEACCESS` callback alive until
 *   **after** `FPDF_CloseDocument` completes so GC can never cause a use-after-free.
 * - Automatically closes all child `PdfPage` / `PdfTextPage` / `PdfObject` handles and any
 *   initialized `FPDF_FORMHANDLE` before calling `FPDF_CloseDocument`.
 */
export class PdfDocument extends OwnedHandle {
  private readonly _raw: LibraryBindings;
  private readonly _handle: FPDF_DOCUMENT;
  private readonly _libraryParent: OwnedHandle;
  // Strong references kept alive for the native lifetime of FPDF_LoadMemDocument64 / FPDF_FORMFILLINFO / FPDF_FILEACCESS.
  private readonly _pinned = new Set<unknown>();
  private readonly _onRelease?: () => void;
  private _formHandle: FPDF_FORMHANDLE | null = null;

  constructor(
    raw: LibraryBindings,
    handle: FPDF_DOCUMENT,
    sourceBuffer: Buffer | null,
    parent: OwnedHandle,
    pinnedExtra?: readonly unknown[],
    onRelease?: () => void,
  ) {
    super(parent);
    this._raw = raw;
    this._handle = handle;
    this._libraryParent = parent;
    if (sourceBuffer !== null) this._pinned.add(sourceBuffer);
    if (pinnedExtra) {
      for (const item of pinnedExtra) this._pinned.add(item);
    }
    this._onRelease = onRelease;
  }

  /** Escape hatch to the underlying `FPDF_DOCUMENT` handle for `@node-ctypes/pdfium/raw`. */
  get rawHandle(): FPDF_DOCUMENT {
    this.assertOpen("rawHandle");
    return this._handle;
  }

  /** Total number of pages in this document. */
  get pageCount(): number {
    this.assertOpen("pageCount");
    return Math.max(0, this._raw.FPDF_GetPageCount(this._handle));
  }

  /**
   * PDF file version multiplied by 10 (e.g. `14` for PDF 1.4, `17` for PDF 1.7, `20` for PDF 2.0),
   * or `null` for newly created in-memory documents without a header version yet.
   */
  get fileVersion(): number | null {
    this.assertOpen("fileVersion");
    const ver = new c_int32(0);
    return this._raw.FPDF_GetFileVersion(this._handle, byref(ver)) ? ver.value : null;
  }

  /** Document permissions bitmask (`FPDF_GetDocPermissions`). */
  get permissions(): number {
    this.assertOpen("permissions");
    return Number(this._raw.FPDF_GetDocPermissions(this._handle));
  }

  /** Security handler revision (`-1` if unencrypted). */
  get securityHandlerRevision(): number {
    this.assertOpen("securityHandlerRevision");
    return this._raw.FPDF_GetSecurityHandlerRevision(this._handle);
  }

  /** Whether the document catalog marks this PDF as Tagged PDF (PDF/UA / PDF/A-1a). */
  get isTagged(): boolean {
    this.assertOpen("isTagged");
    return this._raw.FPDFCatalog_IsTagged(this._handle) !== 0;
  }

  /**
   * Initialize PDFium's interactive form-fill environment (`FPDF_FORMHANDLE`) lazily,
   * enabling form-field appearance rendering when `render({ renderForm: true })` is used.
   */
  initFormFill(): void {
    this.assertOpen("initFormFill");
    if (this._formHandle) return;
    const info = new FPDF_FORMFILLINFO();
    info.version = 1;
    const fh = this._raw.FPDFDOC_InitFormFillEnvironment(this._handle, byref(info));
    if (fh) {
      this._pinned.add(info);
      this._formHandle = fh;
    }
  }

  private _getFormHandle = (): FPDF_FORMHANDLE | null => {
    if (!this._formHandle) {
      this.initFormFill();
    }
    return this._formHandle;
  };

  /**
   * Load page `index` (0-based). The returned `PdfPage` is registered as a child handle
   * and should be closed via `page.close()` or `using page = doc.getPage(0)`.
   */
  getPage(index: number): PdfPage {
    this.assertOpen("getPage");
    const count = this.pageCount;
    if (!Number.isInteger(index) || index < 0 || index >= count) {
      throw createArgumentError(
        `Page index ${index} out of bounds (pageCount=${count})`,
        "getPage",
      );
    }
    const pageHandle = this._raw.FPDF_LoadPage(this._handle, index);
    if (!pageHandle) {
      throw createPdfiumError(this._raw.FPDF_GetLastError(), `FPDF_LoadPage(${index})`);
    }
    return new PdfPage(this._raw, this._handle, pageHandle, index, this, this._getFormHandle);
  }

  /**
   * Query page dimensions in PDF points without loading the full page object graph.
   */
  getPageSize(index: number): PdfSize {
    this.assertOpen("getPageSize");
    const size = new FS_SIZEF();
    const ok = this._raw.FPDF_GetPageSizeByIndexF(this._handle, index, byref(size));
    if (!ok) {
      throw createArgumentError(`Invalid page index ${index} for getPageSize`, "getPageSize");
    }
    return { width: size.width, height: size.height };
  }

  /** Return the display label for page `index` (e.g. `"iv"`, `"A-1"`), or `null`. */
  getPageLabel(index: number): string | null {
    this.assertOpen("getPageLabel");
    const label = readUtf16Buffer((buf, len) =>
      this._raw.FPDF_GetPageLabel(this._handle, index, buf, len),
    );
    return label.length > 0 ? label : null;
  }

  /** Read a single standard PDF Info dictionary entry (e.g. `"Title"`, `"Author"`). */
  getMetaText(tag: string): string {
    this.assertOpen("getMetaText");
    return readUtf16Buffer((buf, len) =>
      this._raw.FPDF_GetMetaText(this._handle, tag, buf, len),
    );
  }

  /** Read all standard PDF Info dictionary metadata fields. */
  getMetadata(): PdfMetadata {
    this.assertOpen("getMetadata");
    return {
      title: this.getMetaText("Title"),
      author: this.getMetaText("Author"),
      subject: this.getMetaText("Subject"),
      keywords: this.getMetaText("Keywords"),
      creator: this.getMetaText("Creator"),
      producer: this.getMetaText("Producer"),
      creationDate: this.getMetaText("CreationDate"),
      modDate: this.getMetaText("ModDate"),
    };
  }

  /** Traverse and return the document outline / bookmark tree (with cycle guard). */
  getBookmarks(): PdfBookmark[] {
    this.assertOpen("getBookmarks");
    const visited = new Set<bigint>();
    const walk = (parent: FPDF_BOOKMARK | null, depth: number): PdfBookmark[] => {
      if (depth > 64) return [];
      const items: PdfBookmark[] = [];
      let current = this._raw.FPDFBookmark_GetFirstChild(this._handle, parent);
      while (current) {
        const addr = current.address;
        if (addr === 0n || visited.has(addr)) break;
        visited.add(addr);

        const title = readUtf16Buffer((buf, len) =>
          this._raw.FPDFBookmark_GetTitle(current, buf, len),
        );
        let pageIndex: number | null = null;
        const dest = this._raw.FPDFBookmark_GetDest(this._handle, current);
        if (dest) {
          const idx = this._raw.FPDFDest_GetDestPageIndex(this._handle, dest);
          if (idx >= 0) pageIndex = idx;
        } else {
          const action = this._raw.FPDFBookmark_GetAction(current);
          if (action) {
            const actionDest = this._raw.FPDFAction_GetDest(this._handle, action);
            if (actionDest) {
              const idx = this._raw.FPDFDest_GetDestPageIndex(this._handle, actionDest);
              if (idx >= 0) pageIndex = idx;
            }
          }
        }
        const children = walk(current, depth + 1);
        items.push({ title, pageIndex, children });
        current = this._raw.FPDFBookmark_GetNextSibling(this._handle, current);
      }
      return items;
    };
    return walk(null, 0);
  }

  /** Extract all embedded file attachments in this PDF. */
  getAttachments(): PdfAttachment[] {
    this.assertOpen("getAttachments");
    const count = this._raw.FPDFDoc_GetAttachmentCount(this._handle);
    if (count <= 0) return [];
    const attachments: PdfAttachment[] = [];
    for (let i = 0; i < count; i++) {
      const att = this._raw.FPDFDoc_GetAttachment(this._handle, i);
      if (!att) continue;
      const name = readUtf16Buffer((buf, len) =>
        this._raw.FPDFAttachment_GetName(att, buf, len),
      );
      const description = readUtf16Buffer((buf, len) =>
        this._raw.FPDFAttachment_GetDescription(att, buf, len),
      );
      const subtype = readUtf16Buffer((buf, len) =>
        this._raw.FPDFAttachment_GetSubtype(att, buf, len),
      );
      const outLen = new c_ulong(0n);
      let data = Buffer.alloc(0);
      if (this._raw.FPDFAttachment_GetFile(att, null, 0, byref(outLen)) && outLen.value > 0n) {
        const lenNum = Number(outLen.value);
        const buf = Buffer.alloc(lenNum);
        const outLen2 = new c_ulong(0n);
        if (this._raw.FPDFAttachment_GetFile(att, buf, lenNum, byref(outLen2))) {
          data = buf.subarray(0, Math.min(Number(outLen2.value), lenNum));
        }
      }
      attachments.push({
        index: i,
        name,
        data,
        ...(description ? { description } : {}),
        ...(subtype ? { subtype } : {}),
      });
    }
    return attachments;
  }

  /** Embed a new file attachment into this PDF document. */
  addAttachment(
    name: string,
    data: Buffer | Uint8Array,
    options: AddAttachmentOptions = {},
  ): void {
    this.assertOpen("addAttachment");
    if (!name) {
      throw createArgumentError("Attachment name must not be empty", "addAttachment");
    }
    const nameBuf = encodeUtf16LeZ(name);
    const att = this._raw.FPDFDoc_AddAttachment(this._handle, nameBuf);
    if (!att) {
      throw createPdfiumError(this._raw.FPDF_GetLastError(), "FPDFDoc_AddAttachment");
    }
    const payload = Buffer.isBuffer(data)
      ? data
      : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    const ok = this._raw.FPDFAttachment_SetFile(att, this._handle, payload, payload.length);
    if (!ok) {
      throw createPdfiumError(this._raw.FPDF_GetLastError(), "FPDFAttachment_SetFile");
    }
    if (options.description !== undefined) {
      const descBuf = encodeUtf16LeZ(options.description);
      this._raw.FPDFAttachment_SetDescription(att, descBuf);
    }
  }

  /** Delete embedded file attachment at 0-based `index`. */
  deleteAttachment(index: number): void {
    this.assertOpen("deleteAttachment");
    const count = this._raw.FPDFDoc_GetAttachmentCount(this._handle);
    if (!Number.isInteger(index) || index < 0 || index >= count) {
      throw createArgumentError(
        `Attachment index ${index} out of bounds (count=${count})`,
        "deleteAttachment",
      );
    }
    if (!this._raw.FPDFDoc_DeleteAttachment(this._handle, index)) {
      throw createPdfiumError(this._raw.FPDF_GetLastError(), "FPDFDoc_DeleteAttachment");
    }
  }

  /**
   * Extract all digital signature dictionaries (`/Type /Sig`), including raw DER CMS/PKCS#7
   * `/Contents`, `/ByteRange`, `/SubFilter`, `/Reason`, `/M` signing time, and DocMDP permissions.
   */
  getSignatures(): PdfSignatureInfo[] {
    this.assertOpen("getSignatures");
    const count = this._raw.FPDF_GetSignatureCount(this._handle);
    if (count <= 0) return [];
    const sigs: PdfSignatureInfo[] = [];
    for (let i = 0; i < count; i++) {
      const sig = this._raw.FPDF_GetSignatureObject(this._handle, i);
      if (!sig) continue;

      const contents = readBinaryBuffer((buf, len) =>
        this._raw.FPDFSignatureObj_GetContents(sig, buf, len),
      );

      const brCount = Number(this._raw.FPDFSignatureObj_GetByteRange(sig, null, 0));
      const byteRange: number[] = [];
      if (brCount > 0) {
        const brBuf = Buffer.alloc(brCount * 4);
        const written = Number(this._raw.FPDFSignatureObj_GetByteRange(sig, brBuf, brCount));
        for (let j = 0; j < Math.min(written, brCount); j++) {
          byteRange.push(brBuf.readInt32LE(j * 4));
        }
      }

      const subFilter = readByteStringBuffer((buf, len) =>
        this._raw.FPDFSignatureObj_GetSubFilter(sig, buf, len),
      );
      const reasonRaw = readUtf16Buffer((buf, len) =>
        this._raw.FPDFSignatureObj_GetReason(sig, buf, len),
      );
      const reason = reasonRaw.length > 0 ? reasonRaw : null;
      const time = readByteStringBuffer((buf, len) =>
        this._raw.FPDFSignatureObj_GetTime(sig, buf, len),
      );
      const docMdpPermission = this._raw.FPDFSignatureObj_GetDocMDPPermission(sig);

      sigs.push({
        index: i,
        contents,
        byteRange,
        subFilter,
        reason,
        time,
        docMdpPermission,
      });
    }
    return sigs;
  }

  /**
   * Convenience helper (matching `AsyncPdfDocument.getPageSignatureWidgets`):
   * extract visual signature widgets on page `index` without keeping a `PdfPage` open.
   */
  getPageSignatureWidgets(index: number): PdfSignatureWidgetInfo[] {
    this.assertOpen("getPageSignatureWidgets");
    using page = this.getPage(index);
    return page.getSignatureWidgets();
  }

  /**
   * Create a new detached {@link PdfImage} object associated with this document.
   * Populate it via `loadJpeg()` / `setBitmap()`, set its matrix, insert into a page via
   * `page.insertObject(img)`, and call `page.generateContent()`.
   */
  createImageObject(): PdfImage {
    this.assertOpen("createImageObject");
    const objHandle = this._raw.FPDFPageObj_NewImageObj(this._handle);
    if (!objHandle) {
      throw createPdfiumError(this._raw.FPDF_GetLastError(), "FPDFPageObj_NewImageObj");
    }
    return new PdfImage(this._raw, this._handle, null, objHandle, this, true, 0);
  }

  /**
   * Import pages from `source` document into this document.
   * `pageRange` follows PDFium syntax (1-based, e.g. `"1,3,5-7"`), or `undefined` to import all pages.
   */
  importPages(source: PdfDocument, pageRange?: string, insertIndex?: number): void {
    this.assertOpen("importPages");
    source.assertOpen("importPages(source)");
    const idx = insertIndex ?? this.pageCount;
    const ok = this._raw.FPDF_ImportPages(this._handle, source.rawHandle, pageRange ?? null, idx);
    if (!ok) {
      throw createPdfiumError(this._raw.FPDF_GetLastError(), "FPDF_ImportPages");
    }
  }

  /**
   * Import pages from `source` by explicit 0-based `pageIndices` array (`FPDF_ImportPagesByIndex`).
   */
  importPagesByIndex(
    source: PdfDocument,
    pageIndices: readonly number[],
    insertIndex?: number,
  ): void {
    this.assertOpen("importPagesByIndex");
    source.assertOpen("importPagesByIndex(source)");
    if (pageIndices.length === 0) return;
    const srcCount = source.pageCount;
    const idxBuf = Buffer.allocUnsafe(pageIndices.length * 4);
    for (let i = 0; i < pageIndices.length; i++) {
      const p = pageIndices[i]!;
      if (!Number.isInteger(p) || p < 0 || p >= srcCount) {
        throw createArgumentError(
          `Source page index ${p} out of bounds (pageCount=${srcCount})`,
          "importPagesByIndex",
        );
      }
      idxBuf.writeInt32LE(p, i * 4);
    }
    const destIdx = insertIndex ?? this.pageCount;
    const ok = this._raw.FPDF_ImportPagesByIndex(
      this._handle,
      source.rawHandle,
      idxBuf,
      pageIndices.length,
      destIdx,
    );
    if (!ok) {
      throw createPdfiumError(this._raw.FPDF_GetLastError(), "FPDF_ImportPagesByIndex");
    }
  }

  /**
   * Create a new N-up imposed {@link PdfDocument} placing `cols × rows` pages from this document
   * onto each output sheet (`FPDF_ImportNPagesToOne`).
   *
   * The returned document is owned by the parent `PdfiumLibrary` (not this document), so closing
   * this source document leaves the returned document valid.
   */
  importNPagesToOne(options: NUpOptions): PdfDocument {
    this.assertOpen("importNPagesToOne");
    const { outputWidth, outputHeight, cols, rows } = options;
    if (!Number.isFinite(outputWidth) || outputWidth <= 0 || !Number.isFinite(outputHeight) || outputHeight <= 0) {
      throw createArgumentError(
        `Invalid N-up output dimensions: ${outputWidth}x${outputHeight}`,
        "importNPagesToOne",
      );
    }
    if (!Number.isInteger(cols) || cols < 1 || !Number.isInteger(rows) || rows < 1) {
      throw createArgumentError(`Invalid N-up grid: ${cols}x${rows}`, "importNPagesToOne");
    }
    const newHandle = this._raw.FPDF_ImportNPagesToOne(
      this._handle,
      outputWidth,
      outputHeight,
      cols,
      rows,
    );
    if (!newHandle) {
      throw createPdfiumError(this._raw.FPDF_GetLastError(), "FPDF_ImportNPagesToOne");
    }
    return new PdfDocument(this._raw, newHandle, null, this._libraryParent);
  }

  /** Copy PDF viewer preferences dictionary from `source` into this document. */
  copyViewerPreferences(source: PdfDocument): boolean {
    this.assertOpen("copyViewerPreferences");
    source.assertOpen("copyViewerPreferences(source)");
    return this._raw.FPDF_CopyViewerPreferences(this._handle, source.rawHandle) !== 0;
  }

  /** Create and insert a new blank page (`width` × `height` in PDF points) at `index`. */
  newPage(index: number, width: number, height: number): PdfPage {
    this.assertOpen("newPage");
    const handle = this._raw.FPDFPage_New(this._handle, index, width, height);
    if (!handle) {
      throw createPdfiumError(this._raw.FPDF_GetLastError(), "FPDFPage_New");
    }
    return new PdfPage(this._raw, this._handle, handle, index, this, this._getFormHandle);
  }

  /** Delete page at 0-based `index`. */
  deletePage(index: number): void {
    this.assertOpen("deletePage");
    const count = this.pageCount;
    if (!Number.isInteger(index) || index < 0 || index >= count) {
      throw createArgumentError(
        `Page index ${index} out of bounds for deletePage (pageCount=${count})`,
        "deletePage",
      );
    }
    this._raw.FPDFPage_Delete(this._handle, index);
  }

  /**
   * Serialize this PDF document to a `Buffer` via `FPDF_SaveAsCopy` / `FPDF_SaveWithVersion`.
   */
  save(options: SaveDocumentOptions = {}): Buffer {
    this.assertOpen("save");
    const flags =
      options.mode === "incremental"
        ? FPDF_INCREMENTAL
        : options.mode === "removeSecurity"
          ? FPDF_REMOVE_SECURITY
          : FPDF_NO_INCREMENTAL;

    const chunks: Buffer[] = [];
    const writeCb = callback(
      (_pThis, pData, size) => {
        const n = Number(size);
        if (n > 0 && pData) {
          const chunk = Buffer.allocUnsafe(n);
          memmove(chunk, pData, n);
          chunks.push(chunk);
        }
        return 1;
      },
      c_int32,
      [POINTER(FPDF_FILEWRITE), c_void_p, c_ulong],
    );

    const fileWrite = new FPDF_FILEWRITE();
    fileWrite.version = 1;
    fileWrite.WriteBlock = writeCb;

    try {
      const ok =
        options.fileVersion !== undefined
          ? this._raw.FPDF_SaveWithVersion(
              this._handle,
              byref(fileWrite),
              flags,
              options.fileVersion,
            )
          : this._raw.FPDF_SaveAsCopy(this._handle, byref(fileWrite), flags);
      if (!ok) {
        throw createPdfiumError(this._raw.FPDF_GetLastError(), "FPDF_SaveAsCopy");
      }
      return Buffer.concat(chunks);
    } finally {
      writeCb.release();
    }
  }

  /** Serialize this PDF document directly to `filePath`. */
  saveToFile(filePath: string, options?: SaveDocumentOptions): void {
    const bytes = this.save(options);
    fs.writeFileSync(filePath, bytes);
  }

  protected release(): void {
    try {
      if (this._formHandle) {
        this._raw.FPDFDOC_ExitFormFillEnvironment(this._formHandle);
        this._formHandle = null;
      }
      this._raw.FPDF_CloseDocument(this._handle);
    } finally {
      // Release backing buffer, form info, and any FPDF_FILEACCESS callback/fd AFTER FPDF_CloseDocument completes
      this._onRelease?.();
      this._pinned.clear();
    }
  }
}

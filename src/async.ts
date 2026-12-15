import fs from "node:fs/promises";
import {
  ARRAY,
  Executor,
  POINTER,
  byref,
  c_char_p,
  c_float,
  c_int32,
  c_ulong,
  c_void_p,
  memmove,
  threadSafeCallback,
} from "node-ctypes";
import {
  FLATTEN_NOTHINGTODO,
  FLATTEN_SUCCESS,
  FLAT_NORMALDISPLAY,
  FLAT_PRINT,
  FPDF_ANNOT_WIDGET,
  FPDF_COLORSCHEME,
  FPDF_CONSECUTIVE,
  FPDF_ERR_FILE,
  FPDF_FILEWRITE,
  FPDF_FORMFIELD_SIGNATURE,
  FPDF_FORMFILLINFO,
  FPDF_IMAGEOBJ_METADATA,
  FPDF_INCREMENTAL,
  FPDF_LIBRARY_CONFIG,
  FPDF_LINK,
  FPDF_MATCHCASE,
  FPDF_MATCHWHOLEWORD,
  FPDF_NO_INCREMENTAL,
  FPDF_PAGEOBJ_FORM,
  FPDF_PAGEOBJ_IMAGE,
  FPDF_REMOVE_SECURITY,
  FPDF_RENDER_FAILED,
  FPDF_RENDER_TOBECONTINUED,
  FPDF_REVERSE_BYTE_ORDER,
  FS_MATRIX,
  FS_RECTF,
  FS_SIZEF,
  IFSDK_PAUSE,
  loadLibrary,
  type ExecutorBindings,
  type FPDF_BOOKMARK,
  type FPDF_DOCUMENT,
  type FPDF_FORMHANDLE,
  type FPDF_PAGE,
  type FPDF_PAGEOBJECT,
  type LibraryBindings,
} from "./raw/pdfium_raw.ts";
import {
  ensurePdfiumBinary,
  resolvePdfiumLibraryPath,
  type DownloadPdfiumOptions,
} from "./binary.ts";
import type { PdfBitmap, PdfBitmapFormat } from "./bitmap.ts";
import {
  createAbortedError,
  createArgumentError,
  createBinaryNotFoundError,
  createLifecycleError,
  createPdfiumError,
  createQueueLimitError,
} from "./errors.ts";
import { createFileStreamSource, createManagedFileAccess } from "./file-access.ts";
import { decodeUtf16LeZ, encodeUtf16LeZ } from "./lifetime.ts";
import { acquirePdfiumRuntime, releasePdfiumRuntime } from "./runtime-guard.ts";
import {
  ANNOT_SUBTYPE_NAMES,
  buildRenderFlags,
  computeRenderGeometry,
  copyNativeBitmapPixels,
  extractAxisAlignedFormRect,
  pdfiumBitmapSpec,
  pdfiumCodeToRotation,
  rotationToPdfiumCode,
  swapFillColorRB,
} from "./page.ts";
import { decodeNativePdfiumBitmapBuffer } from "./page-object.ts";
import type {
  AddAttachmentOptions,
  ExtractImageOptions,
  NUpOptions,
  OpenDocumentOptions,
  PdfAnnotationInfo,
  PdfAttachment,
  PdfBookmark,
  PdfCustomSource,
  PdfExtractedImage,
  PdfFlattenResult,
  PdfLink,
  PdfMetadata,
  PdfPageBoxes,
  PdfRect,
  PdfRotation,
  PdfSignatureInfo,
  PdfSignatureWidgetInfo,
  PdfSize,
  PdfTaskPriority,
  PdfTextSearchMatch,
  PdfTextSearchOptions,
  PdfiumInitOptions,
  RenderPageOptions,
  SaveDocumentOptions,
} from "./types.ts";

export interface AsyncPdfiumOptions extends PdfiumInitOptions {
  /** Custom OS thread name for the dedicated `node-ctypes` `Executor` (default `"pdfium"`). */
  executorName?: string;
  /**
   * Optional cap on total uncompressed render bitmap bytes queued or in flight concurrently.
   * Calls to `renderPage` that exceed this limit fail immediately with `PdfiumError`
   * (`PDFIUM_ERR_QUEUE_LIMIT`).
   */
  maxPendingRenderBytes?: number;
}

interface RunExclusiveOptions {
  readonly op?: string;
  readonly priority?: PdfTaskPriority;
  readonly signal?: AbortSignal;
  readonly reserveBytes?: number;
  readonly reserveBytesIsEstimate?: boolean;
}

interface QueuedRuntimeTask<T> {
  readonly op: string;
  readonly priority: PdfTaskPriority;
  readonly signal?: AbortSignal;
  reservedBytes: number;
  readonly task: (adjustReservedBytes: (actualBytes: number) => void) => Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (err: unknown) => void;
  removed: boolean;
  onAbort?: () => void;
}

async function readUtf16Async(
  query: (buf: Buffer | null, len: number) => Promise<number | bigint>,
): Promise<string> {
  const required = Number(await query(null, 0));
  if (required <= 2) return "";
  const buf = Buffer.alloc(required);
  const written = Number(await query(buf, required));
  return decodeUtf16LeZ(buf, written);
}

async function readByteStringAsync(
  query: (buf: Buffer | null, len: number) => Promise<number | bigint>,
): Promise<string | null> {
  const required = Number(await query(null, 0));
  if (required <= 0) return null;
  const buf = Buffer.alloc(required);
  const written = Number(await query(buf, required));
  if (written <= 0) return null;
  let end = Math.min(written, buf.length);
  while (end > 0 && buf[end - 1] === 0) end--;
  return buf.subarray(0, end).toString("utf8");
}

async function readBinaryAsync(
  query: (buf: Buffer | null, len: number) => Promise<number | bigint>,
): Promise<Buffer> {
  const required = Number(await query(null, 0));
  if (required <= 0) return Buffer.alloc(0);
  const buf = Buffer.alloc(required);
  const written = Number(await query(buf, required));
  return buf.subarray(0, Math.min(Math.max(0, written), buf.length));
}

/**
 * Asynchronous PDF document backed by {@link AsyncPdfium}'s single dedicated `Executor` thread.
 *
 * Every method executes off the Node.js / Electron event loop on PDFium's dedicated worker thread,
 * guaranteeing both non-blocking concurrency and PDFium thread safety.
 */
export class AsyncPdfDocument implements AsyncDisposable {
  private readonly _fn: ExecutorBindings;
  private readonly _handle: FPDF_DOCUMENT;
  private readonly _runExclusive: <T>(
    task: (adjustReservedBytes: (actualBytes: number) => void) => Promise<T>,
    options?: RunExclusiveOptions,
  ) => Promise<T>;
  private readonly _onClose: (doc: AsyncPdfDocument) => void;
  private readonly _registerDoc: (handle: FPDF_DOCUMENT) => AsyncPdfDocument;
  // Retained strongly for the native lifetime of FPDF_LoadMemDocument64 / FPDF_FORMFILLINFO / FPDF_FILEACCESS
  private readonly _pinned = new Set<unknown>();
  private readonly _pageSizes = new Map<number, PdfSize>();
  private readonly _onRelease?: () => void;
  private _formHandle: FPDF_FORMHANDLE | null = null;
  private _closing = false;
  private _closed = false;

  /** @internal */
  constructor(
    fn: ExecutorBindings,
    handle: FPDF_DOCUMENT,
    sourceBuffer: Buffer | null,
    runExclusive: <T>(
      task: (adjustReservedBytes: (actualBytes: number) => void) => Promise<T>,
      options?: RunExclusiveOptions,
    ) => Promise<T>,
    onClose: (doc: AsyncPdfDocument) => void,
    registerDoc: (handle: FPDF_DOCUMENT) => AsyncPdfDocument,
    pinnedExtra?: readonly unknown[],
    onRelease?: () => void,
  ) {
    this._fn = fn;
    this._handle = handle;
    if (sourceBuffer !== null) this._pinned.add(sourceBuffer);
    if (pinnedExtra) {
      for (const item of pinnedExtra) this._pinned.add(item);
    }
    this._runExclusive = runExclusive;
    this._onClose = onClose;
    this._registerDoc = registerDoc;
    this._onRelease = onRelease;
  }

  get closed(): boolean {
    return this._closed;
  }

  /** Escape hatch to the underlying `FPDF_DOCUMENT` handle. */
  get rawHandle(): FPDF_DOCUMENT {
    this._assertOpen("rawHandle");
    return this._handle;
  }

  private _assertOpen(op: string): void {
    if (this._closed || this._closing) {
      throw createLifecycleError("AsyncPdfDocument has already been closed", op);
    }
  }

  private _runDocOp<T>(
    op: string,
    task: (adjustReservedBytes: (actualBytes: number) => void) => Promise<T>,
    options?: Omit<RunExclusiveOptions, "op">,
  ): Promise<T> {
    this._assertOpen(op);
    return this._runExclusive(
      async (adjustReservedBytes) => {
        if (this._closed) {
          throw createLifecycleError("AsyncPdfDocument has already been closed", op);
        }
        return task(adjustReservedBytes);
      },
      { ...options, op },
    );
  }

  /** Lazily initialize PDFium's form-fill environment once per document (caller must hold `_runExclusive`). */
  private async _ensureFormHandleUnlocked(): Promise<FPDF_FORMHANDLE | null> {
    if (this._formHandle) return this._formHandle;
    const info = new FPDF_FORMFILLINFO();
    info.version = 1;
    const fh = await this._fn.FPDFDOC_InitFormFillEnvironment(this._handle, byref(info));
    if (fh) {
      this._pinned.add(info);
      this._formHandle = fh;
    }
    return this._formHandle;
  }

  private async _loadPageUnlocked(index: number, op: string): Promise<FPDF_PAGE> {
    const count = Math.max(0, await this._fn.FPDF_GetPageCount(this._handle));
    if (!Number.isInteger(index) || index < 0 || index >= count) {
      throw createArgumentError(`Page index ${index} out of bounds (pageCount=${count})`, op);
    }
    const page = await this._fn.FPDF_LoadPage(this._handle, index);
    if (!page) {
      throw createPdfiumError(await this._fn.FPDF_GetLastError(), `FPDF_LoadPage(${index})`);
    }
    return page;
  }

  async getPageCount(): Promise<number> {
    return this._runDocOp("getPageCount", async () =>
      Math.max(0, await this._fn.FPDF_GetPageCount(this._handle)),
    );
  }

  async getFileVersion(): Promise<number | null> {
    return this._runDocOp("getFileVersion", async () => {
      const ver = new c_int32(0);
      return (await this._fn.FPDF_GetFileVersion(this._handle, byref(ver))) ? ver.value : null;
    });
  }

  async getPermissions(): Promise<number> {
    return this._runDocOp("getPermissions", async () =>
      Number(await this._fn.FPDF_GetDocPermissions(this._handle)),
    );
  }

  async getSecurityHandlerRevision(): Promise<number> {
    return this._runDocOp("getSecurityHandlerRevision", async () =>
      await this._fn.FPDF_GetSecurityHandlerRevision(this._handle),
    );
  }

  async isTagged(): Promise<boolean> {
    return this._runDocOp("isTagged", async () =>
      (await this._fn.FPDFCatalog_IsTagged(this._handle)) !== 0,
    );
  }

  async getPageSize(index: number): Promise<PdfSize> {
    return this._runDocOp("getPageSize", async () => {
      const size = new FS_SIZEF();
      const ok = await this._fn.FPDF_GetPageSizeByIndexF(this._handle, index, byref(size));
      if (!ok) {
        throw createArgumentError(`Invalid page index ${index} for getPageSize`, "getPageSize");
      }
      const dims = { width: size.width, height: size.height };
      this._pageSizes.set(index, dims);
      return dims;
    });
  }

  async getPageLabel(index: number): Promise<string | null> {
    return this._runDocOp("getPageLabel", async () => {
      const label = await readUtf16Async((buf, len) =>
        this._fn.FPDF_GetPageLabel(this._handle, index, buf, len),
      );
      return label.length > 0 ? label : null;
    });
  }

  async getPageRotation(index: number): Promise<PdfRotation> {
    return this._runDocOp("getPageRotation", async () => {
      const page = await this._loadPageUnlocked(index, "getPageRotation");
      try {
        return pdfiumCodeToRotation(await this._fn.FPDFPage_GetRotation(page));
      } finally {
        await this._fn.FPDF_ClosePage(page);
      }
    });
  }

  async setPageRotation(index: number, rotation: PdfRotation): Promise<void> {
    return this._runDocOp("setPageRotation", async () => {
      const code = rotationToPdfiumCode(rotation);
      const page = await this._loadPageUnlocked(index, "setPageRotation");
      try {
        await this._fn.FPDFPage_SetRotation(page, code);
      } finally {
        await this._fn.FPDF_ClosePage(page);
      }
    });
  }

  async getPageBoxes(index: number): Promise<PdfPageBoxes> {
    return this._runDocOp("getPageBoxes", async () => {
      const page = await this._loadPageUnlocked(index, "getPageBoxes");
      try {
        const readBox = async (
          fn: (
            p: FPDF_PAGE,
            l: ReturnType<typeof byref>,
            b: ReturnType<typeof byref>,
            r: ReturnType<typeof byref>,
            t: ReturnType<typeof byref>,
          ) => Promise<number>,
        ): Promise<PdfRect | null> => {
          const l = new c_float(0);
          const b = new c_float(0);
          const r = new c_float(0);
          const t = new c_float(0);
          if (!(await fn(page, byref(l), byref(b), byref(r), byref(t)))) return null;
          return { left: l.value, bottom: b.value, right: r.value, top: t.value };
        };

        const mediaBox = await readBox((p, l, b, r, t) => this._fn.FPDFPage_GetMediaBox(p, l, b, r, t));
        const cropBox = await readBox((p, l, b, r, t) => this._fn.FPDFPage_GetCropBox(p, l, b, r, t));
        const bleedBox = await readBox((p, l, b, r, t) => this._fn.FPDFPage_GetBleedBox(p, l, b, r, t));
        const trimBox = await readBox((p, l, b, r, t) => this._fn.FPDFPage_GetTrimBox(p, l, b, r, t));
        const artBox = await readBox((p, l, b, r, t) => this._fn.FPDFPage_GetArtBox(p, l, b, r, t));
        const bboxRect = new FS_RECTF();
        const boundingBox = (await this._fn.FPDF_GetPageBoundingBox(page, byref(bboxRect)))
          ? {
              left: bboxRect.left,
              bottom: bboxRect.bottom,
              right: bboxRect.right,
              top: bboxRect.top,
            }
          : null;
        return { mediaBox, cropBox, bleedBox, trimBox, artBox, boundingBox };
      } finally {
        await this._fn.FPDF_ClosePage(page);
      }
    });
  }

  async setPageBox(
    index: number,
    box: "media" | "crop" | "bleed" | "trim" | "art",
    rect: PdfRect,
  ): Promise<void> {
    return this._runDocOp("setPageBox", async () => {
      const page = await this._loadPageUnlocked(index, "setPageBox");
      try {
        switch (box) {
          case "media":
            await this._fn.FPDFPage_SetMediaBox(page, rect.left, rect.bottom, rect.right, rect.top);
            break;
          case "crop":
            await this._fn.FPDFPage_SetCropBox(page, rect.left, rect.bottom, rect.right, rect.top);
            break;
          case "bleed":
            await this._fn.FPDFPage_SetBleedBox(page, rect.left, rect.bottom, rect.right, rect.top);
            break;
          case "trim":
            await this._fn.FPDFPage_SetTrimBox(page, rect.left, rect.bottom, rect.right, rect.top);
            break;
          case "art":
            await this._fn.FPDFPage_SetArtBox(page, rect.left, rect.bottom, rect.right, rect.top);
            break;
        }
      } finally {
        await this._fn.FPDF_ClosePage(page);
      }
    });
  }

  async getMetaText(tag: string): Promise<string> {
    return this._runDocOp("getMetaText", () =>
      readUtf16Async((buf, len) => this._fn.FPDF_GetMetaText(this._handle, tag, buf, len)),
    );
  }

  async getMetadata(): Promise<PdfMetadata> {
    return this._runDocOp("getMetadata", async () => {
      const read = (tag: string) =>
        readUtf16Async((buf, len) => this._fn.FPDF_GetMetaText(this._handle, tag, buf, len));
      const title = await read("Title");
      const author = await read("Author");
      const subject = await read("Subject");
      const keywords = await read("Keywords");
      const creator = await read("Creator");
      const producer = await read("Producer");
      const creationDate = await read("CreationDate");
      const modDate = await read("ModDate");
      return { title, author, subject, keywords, creator, producer, creationDate, modDate };
    });
  }

  async getBookmarks(): Promise<PdfBookmark[]> {
    return this._runDocOp("getBookmarks", async () => {
      const visited = new Set<bigint>();
      const walk = async (parent: FPDF_BOOKMARK | null, depth: number): Promise<PdfBookmark[]> => {
        if (depth > 64) return [];
        const items: PdfBookmark[] = [];
        let current = await this._fn.FPDFBookmark_GetFirstChild(this._handle, parent);
        while (current) {
          const addr = current.address;
          if (addr === 0n || visited.has(addr)) break;
          visited.add(addr);
          const cur = current;
          const title = await readUtf16Async((buf, len) =>
            this._fn.FPDFBookmark_GetTitle(cur, buf, len),
          );
          let pageIndex: number | null = null;
          const dest = await this._fn.FPDFBookmark_GetDest(this._handle, cur);
          if (dest) {
            const idx = await this._fn.FPDFDest_GetDestPageIndex(this._handle, dest);
            if (idx >= 0) pageIndex = idx;
          } else {
            const action = await this._fn.FPDFBookmark_GetAction(cur);
            if (action) {
              const actionDest = await this._fn.FPDFAction_GetDest(this._handle, action);
              if (actionDest) {
                const idx = await this._fn.FPDFDest_GetDestPageIndex(this._handle, actionDest);
                if (idx >= 0) pageIndex = idx;
              }
            }
          }
          const children = await walk(cur, depth + 1);
          items.push({ title, pageIndex, children });
          current = await this._fn.FPDFBookmark_GetNextSibling(this._handle, cur);
        }
        return items;
      };
      return walk(null, 0);
    });
  }

  async getAttachments(): Promise<PdfAttachment[]> {
    return this._runDocOp("getAttachments", async () => {
      const count = await this._fn.FPDFDoc_GetAttachmentCount(this._handle);
      if (count <= 0) return [];
      const attachments: PdfAttachment[] = [];
      for (let i = 0; i < count; i++) {
        const att = await this._fn.FPDFDoc_GetAttachment(this._handle, i);
        if (!att) continue;
        const name = await readUtf16Async((buf, len) =>
          this._fn.FPDFAttachment_GetName(att, buf, len),
        );
        const description = await readUtf16Async((buf, len) =>
          this._fn.FPDFAttachment_GetDescription(att, buf, len),
        );
        const subtype = await readUtf16Async((buf, len) =>
          this._fn.FPDFAttachment_GetSubtype(att, buf, len),
        );
        const outLen = new c_ulong(0n);
        let data = Buffer.alloc(0);
        if (
          (await this._fn.FPDFAttachment_GetFile(att, null, 0, byref(outLen))) &&
          outLen.value > 0n
        ) {
          const lenNum = Number(outLen.value);
          const buf = Buffer.alloc(lenNum);
          const outLen2 = new c_ulong(0n);
          if (await this._fn.FPDFAttachment_GetFile(att, buf, lenNum, byref(outLen2))) {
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
    });
  }

  async addAttachment(
    name: string,
    data: Buffer | Uint8Array,
    options: AddAttachmentOptions = {},
  ): Promise<void> {
    return this._runDocOp("addAttachment", async () => {
      if (!name) {
        throw createArgumentError("Attachment name must not be empty", "addAttachment");
      }
      const nameBuf = encodeUtf16LeZ(name);
      const att = await this._fn.FPDFDoc_AddAttachment(this._handle, nameBuf);
      if (!att) {
        throw createPdfiumError(await this._fn.FPDF_GetLastError(), "FPDFDoc_AddAttachment");
      }
      const payload = Buffer.isBuffer(data)
        ? data
        : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
      const ok = await this._fn.FPDFAttachment_SetFile(att, this._handle, payload, payload.length);
      if (!ok) {
        throw createPdfiumError(await this._fn.FPDF_GetLastError(), "FPDFAttachment_SetFile");
      }
      if (options.description !== undefined) {
        const descBuf = encodeUtf16LeZ(options.description);
        await this._fn.FPDFAttachment_SetDescription(att, descBuf);
      }
    });
  }

  async deleteAttachment(index: number): Promise<void> {
    return this._runDocOp("deleteAttachment", async () => {
      const count = await this._fn.FPDFDoc_GetAttachmentCount(this._handle);
      if (!Number.isInteger(index) || index < 0 || index >= count) {
        throw createArgumentError(
          `Attachment index ${index} out of bounds (count=${count})`,
          "deleteAttachment",
        );
      }
      const ok = await this._fn.FPDFDoc_DeleteAttachment(this._handle, index);
      if (!ok) {
        throw createPdfiumError(await this._fn.FPDF_GetLastError(), "FPDFDoc_DeleteAttachment");
      }
    });
  }

  async getSignatures(): Promise<PdfSignatureInfo[]> {
    return this._runDocOp("getSignatures", async () => {
      const count = await this._fn.FPDF_GetSignatureCount(this._handle);
      if (count <= 0) return [];
      const sigs: PdfSignatureInfo[] = [];
      for (let i = 0; i < count; i++) {
        const sig = await this._fn.FPDF_GetSignatureObject(this._handle, i);
        if (!sig) continue;
        const contents = await readBinaryAsync((buf, len) =>
          this._fn.FPDFSignatureObj_GetContents(sig, buf, len),
        );
        const brCount = Number(await this._fn.FPDFSignatureObj_GetByteRange(sig, null, 0));
        const byteRange: number[] = [];
        if (brCount > 0) {
          const brBuf = Buffer.alloc(brCount * 4);
          const written = Number(await this._fn.FPDFSignatureObj_GetByteRange(sig, brBuf, brCount));
          for (let j = 0; j < Math.min(written, brCount); j++) {
            byteRange.push(brBuf.readInt32LE(j * 4));
          }
        }
        const subFilter = await readByteStringAsync((buf, len) =>
          this._fn.FPDFSignatureObj_GetSubFilter(sig, buf, len),
        );
        const reasonRaw = await readUtf16Async((buf, len) =>
          this._fn.FPDFSignatureObj_GetReason(sig, buf, len),
        );
        const time = await readByteStringAsync((buf, len) =>
          this._fn.FPDFSignatureObj_GetTime(sig, buf, len),
        );
        const docMdpPermission = await this._fn.FPDFSignatureObj_GetDocMDPPermission(sig);
        sigs.push({
          index: i,
          contents,
          byteRange,
          subFilter,
          reason: reasonRaw.length > 0 ? reasonRaw : null,
          time,
          docMdpPermission,
        });
      }
      return sigs;
    });
  }

  /**
   * Extract visual signature widget annotations (`/Subtype /Widget`, `/FT /Sig`) on page `index`
   * on the dedicated `Executor` thread.
   */
  async getPageSignatureWidgets(index: number): Promise<PdfSignatureWidgetInfo[]> {
    return this._runDocOp("getPageSignatureWidgets", async () => {
      const widgets: PdfSignatureWidgetInfo[] = [];
      const page = await this._fn.FPDF_LoadPage(this._handle, index);
      if (!page) return widgets;
      try {
        const count = await this._fn.FPDFPage_GetAnnotCount(page);
        if (count <= 0) return widgets;

        const formHandle = await this._ensureFormHandleUnlocked();
        for (let i = 0; i < count; i++) {
          const annot = await this._fn.FPDFPage_GetAnnot(page, i);
          if (!annot) continue;
          try {
            const subtype = await this._fn.FPDFAnnot_GetSubtype(annot);
            if (subtype !== FPDF_ANNOT_WIDGET) continue;
            const fieldType = formHandle
              ? await this._fn.FPDFAnnot_GetFormFieldType(formHandle, annot)
              : -1;
            if (fieldType !== FPDF_FORMFIELD_SIGNATURE) continue;

            const rect = new FS_RECTF();
            if (!(await this._fn.FPDFAnnot_GetRect(annot, byref(rect)))) continue;
            const left = Math.min(rect.left, rect.right);
            const right = Math.max(rect.left, rect.right);
            const bottom = Math.min(rect.bottom, rect.top);
            const top = Math.max(rect.bottom, rect.top);
            if (right - left <= 4 || top - bottom <= 4) continue;

            const fieldName =
              (await readUtf16Async((buf, len) =>
                this._fn.FPDFAnnot_GetStringValue(annot, "T", buf, len),
              )) || "Digital Signature";
            widgets.push({
              index: i,
              fieldName,
              pageIndex: index,
              rect: { left, bottom, right, top },
            });
          } finally {
            await this._fn.FPDFPage_CloseAnnot(annot);
          }
        }
      } finally {
        await this._fn.FPDF_ClosePage(page);
      }
      return widgets;
    });
  }

  /** Extract all hyperlinks and internal page links on page `index`. */
  async getPageLinks(index: number): Promise<PdfLink[]> {
    return this._runDocOp("getPageLinks", async () => {
      const page = await this._loadPageUnlocked(index, "getPageLinks");
      try {
        const links: PdfLink[] = [];
        const startPos = new c_int32(0);
        const linkPtr = new FPDF_LINK();
        const linkOut = byref(linkPtr as unknown as { _buffer: Buffer });

        while (await this._fn.FPDFLink_Enumerate(page, byref(startPos), linkOut)) {
          if (linkPtr.address === 0n) continue;
          const link = linkPtr;
          const fsRect = new FS_RECTF();
          const hasRect = await this._fn.FPDFLink_GetAnnotRect(link, byref(fsRect));
          const rect: PdfRect | null = hasRect
            ? { left: fsRect.left, bottom: fsRect.bottom, right: fsRect.right, top: fsRect.top }
            : null;

          let uri: string | null = null;
          let destPageIndex: number | null = null;

          const action = await this._fn.FPDFLink_GetAction(link);
          if (action) {
            uri = await readByteStringAsync((buf, len) =>
              this._fn.FPDFAction_GetURIPath(this._handle, action, buf, len),
            );
            const actionDest = await this._fn.FPDFAction_GetDest(this._handle, action);
            if (actionDest) {
              const idx = await this._fn.FPDFDest_GetDestPageIndex(this._handle, actionDest);
              if (idx >= 0) destPageIndex = idx;
            }
          }
          if (destPageIndex === null) {
            const dest = await this._fn.FPDFLink_GetDest(this._handle, link);
            if (dest) {
              const idx = await this._fn.FPDFDest_GetDestPageIndex(this._handle, dest);
              if (idx >= 0) destPageIndex = idx;
            }
          }
          links.push({ rect, uri, destPageIndex });
        }
        return links;
      } finally {
        await this._fn.FPDF_ClosePage(page);
      }
    });
  }

  /** Extract metadata for all annotations on page `index`. */
  async getPageAnnotations(index: number): Promise<PdfAnnotationInfo[]> {
    return this._runDocOp("getPageAnnotations", async () => {
      const page = await this._loadPageUnlocked(index, "getPageAnnotations");
      try {
        const count = await this._fn.FPDFPage_GetAnnotCount(page);
        if (count <= 0) return [];
        const result: PdfAnnotationInfo[] = [];
        for (let i = 0; i < count; i++) {
          const annot = await this._fn.FPDFPage_GetAnnot(page, i);
          if (!annot) continue;
          try {
            const subtype = await this._fn.FPDFAnnot_GetSubtype(annot);
            const fsRect = new FS_RECTF();
            const hasRect = await this._fn.FPDFAnnot_GetRect(annot, byref(fsRect));
            const rect: PdfRect | null = hasRect
              ? { left: fsRect.left, bottom: fsRect.bottom, right: fsRect.right, top: fsRect.top }
              : null;
            const contents = await readUtf16Async((buf, len) =>
              this._fn.FPDFAnnot_GetStringValue(annot, "Contents", buf, len),
            );
            const author = await readUtf16Async((buf, len) =>
              this._fn.FPDFAnnot_GetStringValue(annot, "T", buf, len),
            );
            const name = await readUtf16Async((buf, len) =>
              this._fn.FPDFAnnot_GetStringValue(annot, "NM", buf, len),
            );
            const flags = await this._fn.FPDFAnnot_GetFlags(annot);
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
            await this._fn.FPDFPage_CloseAnnot(annot);
          }
        }
        return result;
      } finally {
        await this._fn.FPDF_ClosePage(page);
      }
    });
  }

  /** Count top-level page objects on page `index`. */
  async getPageObjectCount(index: number): Promise<number> {
    return this._runDocOp("getPageObjectCount", async () => {
      const page = await this._loadPageUnlocked(index, "getPageObjectCount");
      try {
        return Math.max(0, await this._fn.FPDFPage_CountObjects(page));
      } finally {
        await this._fn.FPDF_ClosePage(page);
      }
    });
  }

  /**
   * Extract all embedded images on page `index` (recursing into Form XObjects up to `maxDepth`,
   * default `2`) on PDFium's dedicated `Executor` thread, encoding decoded bitmaps to PNG off
   * both PDFium's queue and the Node.js event loop.
   */
  async extractPageImages(
    index: number,
    options: ExtractImageOptions = {},
  ): Promise<PdfExtractedImage[]> {
    type PendingExtracted =
      | { readonly kind: "raw"; readonly item: PdfExtractedImage }
      | {
          readonly kind: "bitmap";
          readonly index: number;
          readonly bitmap: PdfBitmap;
          readonly filters: readonly string[];
          readonly bounds: PdfRect | null;
        };

    const collected = await this._runDocOp("extractPageImages", async () => {
      const page = await this._loadPageUnlocked(index, "extractPageImages");
      const maxDepth = options.maxDepth ?? 2;
      const preferRaw = options.preferRaw ?? true;
      const rendered = options.rendered ?? false;
      const pending: PendingExtracted[] = [];

      const visit = async (obj: FPDF_PAGEOBJECT | null, depth: number): Promise<void> => {
        if (!obj) return;
        const type = await this._fn.FPDFPageObj_GetType(obj);
        if (type === FPDF_PAGEOBJ_IMAGE) {
          const filterCount = await this._fn.FPDFImageObj_GetImageFilterCount(obj);
          const filters: string[] = [];
          for (let f = 0; f < filterCount; f++) {
            const fname = await readByteStringAsync((buf, len) =>
              this._fn.FPDFImageObj_GetImageFilter(obj, f, buf, len),
            );
            if (fname) filters.push(fname);
          }

          const meta = new FPDF_IMAGEOBJ_METADATA();
          const hasMeta = await this._fn.FPDFImageObj_GetImageMetadata(obj, page, byref(meta));
          const l = new c_float(0);
          const b = new c_float(0);
          const r = new c_float(0);
          const t = new c_float(0);
          const hasBounds = await this._fn.FPDFPageObj_GetBounds(
            obj,
            byref(l),
            byref(b),
            byref(r),
            byref(t),
          );
          const bounds: PdfRect | null = hasBounds
            ? { left: l.value, bottom: b.value, right: r.value, top: t.value }
            : null;

          if (preferRaw && !rendered && filters.length === 1) {
            const singleFilter = filters[0]!;
            if (singleFilter === "DCTDecode" || singleFilter === "JPXDecode") {
              const rawData = await readBinaryAsync((buf, len) =>
                this._fn.FPDFImageObj_GetImageDataRaw(obj, buf, len),
              );
              if (rawData.length > 0) {
                pending.push({
                  kind: "raw",
                  item: {
                    index: pending.length,
                    format: singleFilter === "DCTDecode" ? "jpg" : "jp2",
                    data: rawData,
                    width: hasMeta ? meta.width : 0,
                    height: hasMeta ? meta.height : 0,
                    filters,
                    bounds,
                  },
                });
                return;
              }
            }
          }

          const bmp = rendered
            ? await this._fn.FPDFImageObj_GetRenderedBitmap(this._handle, page, obj)
            : await this._fn.FPDFImageObj_GetBitmap(obj);
          if (!bmp) return;
          try {
            const w = await this._fn.FPDFBitmap_GetWidth(bmp);
            const h = await this._fn.FPDFBitmap_GetHeight(bmp);
            const stride = await this._fn.FPDFBitmap_GetStride(bmp);
            const fmt = await this._fn.FPDFBitmap_GetFormat(bmp);
            const ptr = await this._fn.FPDFBitmap_GetBuffer(bmp);
            if (ptr && w > 0 && h > 0 && stride > 0) {
              const rawBytes = Buffer.allocUnsafe(stride * h);
              memmove(rawBytes, ptr, rawBytes.length);
              const decoded = decodeNativePdfiumBitmapBuffer(rawBytes, w, h, stride, fmt);
              pending.push({
                kind: "bitmap",
                index: pending.length,
                bitmap: decoded,
                filters,
                bounds,
              });
            }
          } finally {
            await this._fn.FPDFBitmap_Destroy(bmp);
          }
          return;
        }
        if (type === FPDF_PAGEOBJ_FORM && depth < maxDepth) {
          const subCount = await this._fn.FPDFFormObj_CountObjects(obj);
          for (let j = 0; j < subCount; j++) {
            await visit(await this._fn.FPDFFormObj_GetObject(obj, j), depth + 1);
          }
        }
      };

      try {
        const count = Math.max(0, await this._fn.FPDFPage_CountObjects(page));
        for (let i = 0; i < count; i++) {
          await visit(await this._fn.FPDFPage_GetObject(page, i), 0);
        }
        return pending;
      } finally {
        await this._fn.FPDF_ClosePage(page);
      }
    });

    // Compress decoded bitmaps to PNG off PDFium's FIFO queue and off the main JS thread
    return Promise.all(
      collected.map(async (entry): Promise<PdfExtractedImage> => {
        if (entry.kind === "raw") {
          return entry.item;
        }
        return {
          index: entry.index,
          format: "png",
          data: await entry.bitmap.toPngAsync(),
          width: entry.bitmap.width,
          height: entry.bitmap.height,
          filters: entry.filters,
          bounds: entry.bounds,
        };
      }),
    );
  }

  /** Flatten annotations and form fields on page `index` into page contents. */
  async flattenPage(
    index: number,
    usage: "flat" | "print" = "flat",
  ): Promise<PdfFlattenResult> {
    return this._runDocOp("flattenPage", async () => {
      const page = await this._loadPageUnlocked(index, "flattenPage");
      try {
        const code = await this._fn.FPDFPage_Flatten(
          page,
          usage === "print" ? FLAT_PRINT : FLAT_NORMALDISPLAY,
        );
        if (code === FLATTEN_SUCCESS) return "success";
        if (code === FLATTEN_NOTHINGTODO) return "nothingToDo";
        return "fail";
      } finally {
        await this._fn.FPDF_ClosePage(page);
      }
    });
  }

  /**
   * Render page `index` off the event loop on PDFium's dedicated `Executor` thread,
   * returning a detached `PdfBitmap`. Supports `crop`, `colorScheme`, `matrix`/`clipRect`,
   * `priority`, and `signal` cancellation.
   */
  async renderPage(index: number, options: RenderPageOptions = {}): Promise<PdfBitmap> {
    if (options.colorScheme && options.matrix) {
      throw createArgumentError("colorScheme cannot be combined with a custom matrix", "renderPage");
    }
    const format: PdfBitmapFormat = options.format ?? "RGBA";
    const spec = pdfiumBitmapSpec(format);

    const cachedSize = this._pageSizes.get(index);
    const reserveBytesIsEstimate =
      !cachedSize && !(options.width !== undefined && options.height !== undefined);
    let reserveBytes = 0;
    try {
      const estGeom = computeRenderGeometry(
        cachedSize?.width ?? 612,
        cachedSize?.height ?? 792,
        options,
      );
      const estBytes = estGeom.width * estGeom.height * spec.channels;
      if (Number.isFinite(estBytes) && estBytes > 0) {
        reserveBytes = estBytes;
      }
    } catch {
      // Invalid geometry options are reported deterministically inside renderPage() below
    }

    return this._runDocOp(
      "renderPage",
      async (adjustReservedBytes) => {
        if (options.signal?.aborted) {
          throw createAbortedError("renderPage was aborted before execution", "renderPage");
        }
        const page = await this._fn.FPDF_LoadPage(this._handle, index);
        if (!page) {
          throw createPdfiumError(await this._fn.FPDF_GetLastError(), `FPDF_LoadPage(${index})`);
        }
        let formHandle: FPDF_FORMHANDLE | null = null;
        try {
          const pageW = await this._fn.FPDF_GetPageWidthF(page);
          const pageH = await this._fn.FPDF_GetPageHeightF(page);
          this._pageSizes.set(index, { width: pageW, height: pageH });

          const geom = computeRenderGeometry(pageW, pageH, options);
          const { width, height, startX, startY, sizeX, sizeY, rotateCode } = geom;
          adjustReservedBytes(width * height * spec.channels);

          let flags = buildRenderFlags(options);
          if (spec.useReverseByteOrder) flags |= FPDF_REVERSE_BYTE_ORDER;

          const shouldRenderForm = options.renderForm ?? (options.annotations ?? true);
          const formRect = shouldRenderForm
            ? options.matrix
              ? extractAxisAlignedFormRect(options.matrix, options.clipRect, width, height, pageW, pageH)
              : { startX, startY, sizeX, sizeY, rotateCode }
            : null;

          if (formRect) {
            formHandle = await this._ensureFormHandleUnlocked();
            if (formHandle) {
              await this._fn.FORM_OnAfterLoadPage(page, formHandle);
            }
          }

          if (options.signal?.aborted) {
            throw createAbortedError("renderPage was aborted before bitmap allocation", "renderPage");
          }

          const bmp = await this._fn.FPDFBitmap_CreateEx(width, height, spec.fpdfFormat, null, 0);
          if (!bmp) {
            throw createPdfiumError(await this._fn.FPDF_GetLastError(), "FPDFBitmap_CreateEx");
          }
          try {
            const rawBg = options.background ?? 0xffffffff;
            const fillBg = spec.useReverseByteOrder ? swapFillColorRB(rawBg) : rawBg >>> 0;
            await this._fn.FPDFBitmap_FillRect(bmp, 0, 0, width, height, BigInt(fillBg));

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
              await this._fn.FPDF_RenderPageBitmapWithMatrix(bmp, page, byref(m), byref(clip), flags);
            } else if (options.colorScheme) {
              const cs = new FPDF_COLORSCHEME();
              cs.path_fill_color = BigInt(options.colorScheme.pathFill >>> 0);
              cs.path_stroke_color = BigInt(options.colorScheme.pathStroke >>> 0);
              cs.text_fill_color = BigInt(options.colorScheme.textFill >>> 0);
              cs.text_stroke_color = BigInt(options.colorScheme.textStroke >>> 0);
              const pause = new IFSDK_PAUSE();
              pause.version = 1;
              try {
                let status = await this._fn.FPDF_RenderPageBitmapWithColorScheme_Start(
                  bmp,
                  page,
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
                  status = await this._fn.FPDF_RenderPage_Continue(page, byref(pause));
                }
                if (status === FPDF_RENDER_FAILED) {
                  throw createPdfiumError(
                    await this._fn.FPDF_GetLastError(),
                    "FPDF_RenderPageBitmapWithColorScheme_Start",
                  );
                }
              } finally {
                await this._fn.FPDF_RenderPage_Close(page);
              }
            } else {
              await this._fn.FPDF_RenderPageBitmap(
                bmp,
                page,
                startX,
                startY,
                sizeX,
                sizeY,
                rotateCode,
                flags,
              );
            }

            if (formHandle && formRect) {
              await this._fn.FPDF_FFLDraw(
                formHandle,
                bmp,
                page,
                formRect.startX,
                formRect.startY,
                formRect.sizeX,
                formRect.sizeY,
                formRect.rotateCode,
                flags,
              );
            }

            if (options.signal?.aborted) {
              throw createAbortedError("renderPage was aborted", "renderPage");
            }

            const stride = await this._fn.FPDFBitmap_GetStride(bmp);
            const bufPtr = await this._fn.FPDFBitmap_GetBuffer(bmp);
            if (!bufPtr) {
              throw createPdfiumError(await this._fn.FPDF_GetLastError(), "FPDFBitmap_GetBuffer");
            }
            return copyNativeBitmapPixels(bufPtr, width, height, stride, format, spec.swizzle, spec.channels);
          } finally {
            await this._fn.FPDFBitmap_Destroy(bmp);
          }
        } finally {
          if (formHandle) {
            await this._fn.FORM_OnBeforeClosePage(page, formHandle);
          }
          await this._fn.FPDF_ClosePage(page);
        }
      },
      {
        priority: options.priority,
        signal: options.signal,
        reserveBytes,
        reserveBytesIsEstimate,
      },
    );
  }

  /** Extract all text from page `index` on the dedicated `Executor` thread. */
  async extractText(index: number): Promise<string> {
    return this._runDocOp("extractText", async () => {
      const page = await this._fn.FPDF_LoadPage(this._handle, index);
      if (!page) {
        throw createPdfiumError(await this._fn.FPDF_GetLastError(), `FPDF_LoadPage(${index})`);
      }
      try {
        const textPage = await this._fn.FPDFText_LoadPage(page);
        if (!textPage) return "";
        try {
          const count = await this._fn.FPDFText_CountChars(textPage);
          if (count <= 0) return "";
          const buf = Buffer.alloc((count + 1) * 2);
          const written = await this._fn.FPDFText_GetText(textPage, 0, count, buf);
          if (written <= 1) return "";
          return decodeUtf16LeZ(buf, written * 2);
        } finally {
          await this._fn.FPDFText_ClosePage(textPage);
        }
      } finally {
        await this._fn.FPDF_ClosePage(page);
      }
    });
  }

  /** Search for all occurrences of `query` on page `index` on the dedicated `Executor` thread. */
  async searchPage(
    index: number,
    query: string,
    options: PdfTextSearchOptions = {},
  ): Promise<PdfTextSearchMatch[]> {
    return this._runDocOp("searchPage", async () => {
      if (query.length === 0) return [];
      const page = await this._fn.FPDF_LoadPage(this._handle, index);
      if (!page) {
        throw createPdfiumError(await this._fn.FPDF_GetLastError(), `FPDF_LoadPage(${index})`);
      }
      try {
        const textPage = await this._fn.FPDFText_LoadPage(page);
        if (!textPage) return [];
        try {
          let flags = 0;
          if (options.matchCase) flags |= FPDF_MATCHCASE;
          if (options.matchWholeWord) flags |= FPDF_MATCHWHOLEWORD;
          if (options.consecutive) flags |= FPDF_CONSECUTIVE;

          const queryBuf = encodeUtf16LeZ(query);
          const sch = await this._fn.FPDFText_FindStart(
            textPage,
            queryBuf,
            flags,
            options.startIndex ?? 0,
          );
          if (!sch) return [];
          const matches: PdfTextSearchMatch[] = [];
          try {
            while (await this._fn.FPDFText_FindNext(sch)) {
              const charIndex = await this._fn.FPDFText_GetSchResultIndex(sch);
              const charCount = await this._fn.FPDFText_GetSchCount(sch);
              const textBuf = Buffer.alloc((charCount + 1) * 2);
              const written = await this._fn.FPDFText_GetText(textPage, charIndex, charCount, textBuf);
              const text = written > 1 ? decodeUtf16LeZ(textBuf, written * 2) : "";
              const rects: PdfRect[] = [];
              if (options.includeRects ?? true) {
                const rc = await this._fn.FPDFText_CountRects(textPage, charIndex, charCount);
                for (let r = 0; r < rc; r++) {
                  const buf = Buffer.alloc(32);
                  const ok = await this._fn.FPDFText_GetRect(
                    textPage,
                    r,
                    buf.subarray(0, 8),
                    buf.subarray(8, 16),
                    buf.subarray(16, 24),
                    buf.subarray(24, 32),
                  );
                  if (ok) {
                    rects.push({
                      left: buf.readDoubleLE(0),
                      top: buf.readDoubleLE(8),
                      right: buf.readDoubleLE(16),
                      bottom: buf.readDoubleLE(24),
                    });
                  }
                }
              }
              matches.push({ charIndex, charCount, text, rects });
            }
          } finally {
            await this._fn.FPDFText_FindClose(sch);
          }
          return matches;
        } finally {
          await this._fn.FPDFText_ClosePage(textPage);
        }
      } finally {
        await this._fn.FPDF_ClosePage(page);
      }
    });
  }

  /** Create and insert a new blank page (`width` × `height` in PDF points) at `index`. */
  async newPage(index: number, width: number, height: number): Promise<void> {
    return this._runDocOp("newPage", async () => {
      const page = await this._fn.FPDFPage_New(this._handle, index, width, height);
      if (!page) {
        throw createPdfiumError(await this._fn.FPDF_GetLastError(), "FPDFPage_New");
      }
      await this._fn.FPDF_ClosePage(page);
    });
  }

  /**
   * Import pages from another `AsyncPdfDocument` belonging to the same `AsyncPdfium` runtime.
   */
  async importPages(source: AsyncPdfDocument, pageRange?: string, insertIndex?: number): Promise<void> {
    return this._runDocOp("importPages", async () => {
      source._assertOpen("importPages(source)");
      const idx = insertIndex ?? Math.max(0, await this._fn.FPDF_GetPageCount(this._handle));
      const ok = await this._fn.FPDF_ImportPages(this._handle, source.rawHandle, pageRange ?? null, idx);
      if (!ok) {
        throw createPdfiumError(await this._fn.FPDF_GetLastError(), "FPDF_ImportPages");
      }
    });
  }

  /** Import pages from `source` by explicit 0-based `pageIndices` array (`FPDF_ImportPagesByIndex`). */
  async importPagesByIndex(
    source: AsyncPdfDocument,
    pageIndices: readonly number[],
    insertIndex?: number,
  ): Promise<void> {
    return this._runDocOp("importPagesByIndex", async () => {
      source._assertOpen("importPagesByIndex(source)");
      if (pageIndices.length === 0) return;
      const srcCount = Math.max(0, await this._fn.FPDF_GetPageCount(source.rawHandle));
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
      const destIdx = insertIndex ?? Math.max(0, await this._fn.FPDF_GetPageCount(this._handle));
      const ok = await this._fn.FPDF_ImportPagesByIndex(
        this._handle,
        source.rawHandle,
        idxBuf,
        pageIndices.length,
        destIdx,
      );
      if (!ok) {
        throw createPdfiumError(await this._fn.FPDF_GetLastError(), "FPDF_ImportPagesByIndex");
      }
    });
  }

  /**
   * Create a new N-up imposed `AsyncPdfDocument` placing `cols × rows` pages from this document
   * onto each output sheet (`FPDF_ImportNPagesToOne`).
   */
  async importNPagesToOne(options: NUpOptions): Promise<AsyncPdfDocument> {
    return this._runDocOp("importNPagesToOne", async () => {
      const { outputWidth, outputHeight, cols, rows } = options;
      if (
        !Number.isFinite(outputWidth) ||
        outputWidth <= 0 ||
        !Number.isFinite(outputHeight) ||
        outputHeight <= 0
      ) {
        throw createArgumentError(
          `Invalid N-up output dimensions: ${outputWidth}x${outputHeight}`,
          "importNPagesToOne",
        );
      }
      if (!Number.isInteger(cols) || cols < 1 || !Number.isInteger(rows) || rows < 1) {
        throw createArgumentError(`Invalid N-up grid: ${cols}x${rows}`, "importNPagesToOne");
      }
      const newHandle = await this._fn.FPDF_ImportNPagesToOne(
        this._handle,
        outputWidth,
        outputHeight,
        cols,
        rows,
      );
      if (!newHandle) {
        throw createPdfiumError(await this._fn.FPDF_GetLastError(), "FPDF_ImportNPagesToOne");
      }
      return this._registerDoc(newHandle);
    });
  }

  /** Copy PDF viewer preferences dictionary from `source` into this document. */
  async copyViewerPreferences(source: AsyncPdfDocument): Promise<boolean> {
    return this._runDocOp("copyViewerPreferences", async () => {
      source._assertOpen("copyViewerPreferences(source)");
      return (await this._fn.FPDF_CopyViewerPreferences(this._handle, source.rawHandle)) !== 0;
    });
  }

  /** Delete page at 0-based `index` on the dedicated `Executor` thread. */
  async deletePage(index: number): Promise<void> {
    return this._runDocOp("deletePage", async () => {
      const count = Math.max(0, await this._fn.FPDF_GetPageCount(this._handle));
      if (!Number.isInteger(index) || index < 0 || index >= count) {
        throw createArgumentError(
          `Page index ${index} out of bounds for deletePage (pageCount=${count})`,
          "deletePage",
        );
      }
      await this._fn.FPDFPage_Delete(this._handle, index);
    });
  }

  /**
   * Serialize this PDF document asynchronously on the dedicated `Executor` thread
   * using a `node-ctypes` `threadSafeCallback` for `FPDF_FILEWRITE.WriteBlock`.
   */
  async save(options: SaveDocumentOptions = {}): Promise<Buffer> {
    return this._runDocOp("save", async () => {
      const flags =
        options.mode === "incremental"
          ? FPDF_INCREMENTAL
          : options.mode === "removeSecurity"
            ? FPDF_REMOVE_SECURITY
            : FPDF_NO_INCREMENTAL;

      const chunks: Buffer[] = [];
      const writeCb = threadSafeCallback(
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
            ? await this._fn.FPDF_SaveWithVersion(
                this._handle,
                byref(fileWrite),
                flags,
                options.fileVersion,
              )
            : await this._fn.FPDF_SaveAsCopy(this._handle, byref(fileWrite), flags);
        if (!ok) {
          throw createPdfiumError(await this._fn.FPDF_GetLastError(), "FPDF_SaveAsCopy");
        }
        return Buffer.concat(chunks);
      } finally {
        writeCb.release();
      }
    });
  }

  async saveToFile(filePath: string, options?: SaveDocumentOptions): Promise<void> {
    const bytes = await this.save(options);
    await fs.writeFile(filePath, bytes);
  }

  /** @internal Close without re-entering the runtime queue (called by `AsyncPdfium.close()`). */
  async _closeUnlocked(): Promise<void> {
    if (this._closed) return;
    this._closed = true;
    this._onClose(this);
    try {
      if (this._formHandle) {
        const fh = this._formHandle;
        this._formHandle = null;
        await this._fn.FPDFDOC_ExitFormFillEnvironment(fh);
      }
      await this._fn.FPDF_CloseDocument(this._handle);
    } finally {
      this._onRelease?.();
      this._pinned.clear();
    }
  }

  async close(): Promise<void> {
    if (this._closed || this._closing) return;
    this._closing = true;
    await this._runExclusive(() => this._closeUnlocked(), { op: "close", priority: "low" });
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}

/**
 * Dedicated-thread asynchronous PDFium runtime powered by `node-ctypes`'s `Executor`.
 *
 * Isolates **all** PDFium initialization, rendering, text extraction, signature inspection,
 * image extraction, streaming reads, saving, and teardown onto a single persistent OS worker thread —
 * eliminating event-loop stalls in HTTP servers and Electron apps while upholding PDFium's
 * single-thread invariant.
 */
export class AsyncPdfium implements AsyncDisposable {
  private readonly _raw: LibraryBindings;
  private readonly _executor: Executor;
  private readonly _fn: ExecutorBindings;
  private readonly _runtimeToken: symbol;
  private readonly _maxPendingRenderBytes?: number;
  private readonly _docs = new Set<AsyncPdfDocument>();
  private readonly _pinned = new Set<unknown>();
  // Priority FIFO queues serializing multi-step native transactions on this PDFium runtime
  private readonly _highQueue: QueuedRuntimeTask<unknown>[] = [];
  private readonly _normalQueue: QueuedRuntimeTask<unknown>[] = [];
  private readonly _lowQueue: QueuedRuntimeTask<unknown>[] = [];
  private _running = false;
  private _pendingRenderBytes = 0;
  readonly libraryPath: string | null;
  private _closed = false;
  private _closePromise: Promise<void> | null = null;

  private constructor(
    raw: LibraryBindings,
    executor: Executor,
    fn: ExecutorBindings,
    libraryPath: string | null,
    runtimeToken: symbol,
    maxPendingRenderBytes?: number,
    pinnedExtra?: readonly unknown[],
  ) {
    this._raw = raw;
    this._executor = executor;
    this._fn = fn;
    this._runtimeToken = runtimeToken;
    this._maxPendingRenderBytes = maxPendingRenderBytes;
    this.libraryPath = libraryPath;
    if (pinnedExtra) {
      for (const item of pinnedExtra) this._pinned.add(item);
    }
  }

  private _bucketFor(priority: PdfTaskPriority): QueuedRuntimeTask<unknown>[] {
    if (priority === "high") return this._highQueue;
    if (priority === "low") return this._lowQueue;
    return this._normalQueue;
  }

  private readonly _runExclusive = <T>(
    task: (adjustReservedBytes: (actualBytes: number) => void) => Promise<T>,
    options: RunExclusiveOptions = {},
  ): Promise<T> => {
    const op = options.op ?? "pdfiumOp";
    const priority = options.priority ?? "normal";
    const signal = options.signal;
    if (signal?.aborted) {
      return Promise.reject(createAbortedError(`${op} aborted before queueing`, op));
    }

    let reserveBytes = options.reserveBytes ?? 0;
    if (
      reserveBytes > 0 &&
      this._maxPendingRenderBytes !== undefined &&
      this._pendingRenderBytes + reserveBytes > this._maxPendingRenderBytes
    ) {
      if (options.reserveBytesIsEstimate && this._pendingRenderBytes === 0) {
        // Uncached page size: let the idle queue measure true page dimensions first,
        // then adjustReservedBytes(actualBytes) enforces maxPendingRenderBytes before allocation.
        reserveBytes = this._maxPendingRenderBytes;
      } else {
        return Promise.reject(
          createQueueLimitError(
            `Pending PDFium render bitmap bytes (${this._pendingRenderBytes} + ${reserveBytes}) exceed maxPendingRenderBytes (${this._maxPendingRenderBytes})`,
            op,
          ),
        );
      }
    }
    this._pendingRenderBytes += reserveBytes;

    return new Promise<T>((resolve, reject) => {
      const entry: QueuedRuntimeTask<T> = {
        op,
        priority,
        signal,
        reservedBytes: reserveBytes,
        task,
        resolve,
        reject,
        removed: false,
      };
      const bucket = this._bucketFor(priority);
      bucket.push(entry as QueuedRuntimeTask<unknown>);

      if (signal) {
        const onAbort = () => {
          if (entry.removed) return;
          entry.removed = true;
          const idx = bucket.indexOf(entry as QueuedRuntimeTask<unknown>);
          if (idx >= 0) {
            bucket.splice(idx, 1);
          }
          if (entry.reservedBytes > 0) {
            this._pendingRenderBytes -= entry.reservedBytes;
            entry.reservedBytes = 0;
          }
          entry.reject(createAbortedError(`${op} aborted while queued`, op));
        };
        entry.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }

      void this._pumpQueue();
    });
  };

  private async _pumpQueue(): Promise<void> {
    if (this._running) return;
    this._running = true;
    try {
      while (true) {
        const next =
          this._highQueue.shift() ?? this._normalQueue.shift() ?? this._lowQueue.shift();
        if (!next) break;
        if (next.removed) continue;
        next.removed = true;

        if (next.signal && next.onAbort) {
          next.signal.removeEventListener("abort", next.onAbort);
          next.onAbort = undefined;
        }
        if (next.signal?.aborted) {
          if (next.reservedBytes > 0) {
            this._pendingRenderBytes -= next.reservedBytes;
            next.reservedBytes = 0;
          }
          next.reject(createAbortedError(`${next.op} aborted before execution`, next.op));
          continue;
        }

        const adjustReservedBytes = (actualBytes: number): void => {
          if (actualBytes === next.reservedBytes) return;
          const delta = actualBytes - next.reservedBytes;
          if (
            delta > 0 &&
            this._maxPendingRenderBytes !== undefined &&
            this._pendingRenderBytes + delta > this._maxPendingRenderBytes
          ) {
            throw createQueueLimitError(
              `Render bitmap (${actualBytes} bytes) would exceed maxPendingRenderBytes (${this._maxPendingRenderBytes})`,
              next.op,
            );
          }
          this._pendingRenderBytes += delta;
          next.reservedBytes = actualBytes;
        };

        try {
          const result = await next.task(adjustReservedBytes);
          next.resolve(result);
        } catch (err) {
          next.reject(err);
        } finally {
          if (next.reservedBytes > 0) {
            this._pendingRenderBytes -= next.reservedBytes;
            next.reservedBytes = 0;
          }
        }
      }
    } finally {
      this._running = false;
    }
  }

  private readonly _registerDoc = (
    handle: FPDF_DOCUMENT,
    sourceBuffer: Buffer | null = null,
    pinnedExtra?: readonly unknown[],
    onRelease?: () => void,
  ): AsyncPdfDocument => {
    const doc = new AsyncPdfDocument(
      this._fn,
      handle,
      sourceBuffer,
      this._runExclusive,
      (d) => this._docs.delete(d),
      (h) => this._registerDoc(h),
      pinnedExtra,
      onRelease,
    );
    this._docs.add(doc);
    return doc;
  };

  get closed(): boolean {
    return this._closed;
  }

  /** Number of operations currently waiting in the priority queue. */
  get pendingCount(): number {
    return this._highQueue.length + this._normalQueue.length + this._lowQueue.length;
  }

  /** Estimated/reserved uncompressed bitmap bytes currently queued or actively rendering. */
  get pendingRenderBytes(): number {
    return this._pendingRenderBytes;
  }

  /** Escape hatch to the executor-bound raw PDFium functions (`raw.on(executor)`). */
  get rawAsync(): ExecutorBindings {
    this._assertOpen("rawAsync");
    return this._fn;
  }

  /** Underlying single-thread `node-ctypes` `Executor`. */
  get executor(): Executor {
    this._assertOpen("executor");
    return this._executor;
  }

  private _assertOpen(op: string): void {
    if (this._closed || this._closePromise !== null) {
      throw createLifecycleError("AsyncPdfium has already been closed", op);
    }
  }

  /**
   * Create an `AsyncPdfium` runtime backed by a dedicated `Executor` thread and
   * initialize PDFium on that thread.
   */
  static async create(options: AsyncPdfiumOptions = {}): Promise<AsyncPdfium> {
    if (
      options.maxPendingRenderBytes !== undefined &&
      (!Number.isSafeInteger(options.maxPendingRenderBytes) || options.maxPendingRenderBytes <= 0)
    ) {
      throw createArgumentError(
        `Invalid maxPendingRenderBytes: ${options.maxPendingRenderBytes} (must be a positive safe integer)`,
        "AsyncPdfium.create",
      );
    }
    const resolved = resolvePdfiumLibraryPath(options);
    if (!resolved) {
      throw createBinaryNotFoundError(
        `Could not locate native PDFium library. Run "npx pdfium-download" (or call AsyncPdfium.createOrDownload()), set PDFIUM_LIBRARY_PATH, or pass { libraryPath }.`,
      );
    }
    const runtimeToken = acquirePdfiumRuntime("async", "AsyncPdfium.create");
    let raw: LibraryBindings | undefined;
    let executor: Executor | undefined;

    const pinnedExtra: unknown[] = [];
    try {
      raw = loadLibrary(resolved);
      executor = new Executor({ name: options.executorName ?? "pdfium" });
      const fn = raw.on(executor);

      const config = new FPDF_LIBRARY_CONFIG();
      config.version = options.rendererType !== undefined ? 4 : 2;
      if (options.userFontPaths && options.userFontPaths.length > 0) {
        const ArrType = ARRAY(c_char_p, options.userFontPaths.length + 1);
        const arr = new ArrType();
        for (let i = 0; i < options.userFontPaths.length; i++) {
          arr[i] = options.userFontPaths[i]!;
        }
        arr[options.userFontPaths.length] = null;
        pinnedExtra.push(arr);
        config.m_pUserFontPaths = arr;
      } else {
        config.m_pUserFontPaths = null;
      }
      config.m_pIsolate = null;
      config.m_v8EmbedderSlot = 0;
      if (options.rendererType !== undefined) {
        config.m_pPlatform = null;
        config.m_RendererType = options.rendererType;
      }
      await fn.FPDF_InitLibraryWithConfig(byref(config));
      return new AsyncPdfium(
        raw,
        executor,
        fn,
        resolved,
        runtimeToken,
        options.maxPendingRenderBytes,
        pinnedExtra,
      );
    } catch (err) {
      try {
        executor?.close();
      } catch {
        // Ignore teardown error on init failure
      }
      raw?.close();
      releasePdfiumRuntime(runtimeToken);
      throw err;
    }
  }

  /**
   * Resolve a local PDFium binary or automatically download the pinned official release,
   * then start an `AsyncPdfium` dedicated-thread runtime.
   */
  static async createOrDownload(
    options: AsyncPdfiumOptions & DownloadPdfiumOptions = {},
  ): Promise<AsyncPdfium> {
    let resolved = resolvePdfiumLibraryPath(options);
    if (!resolved) {
      const dl = await ensurePdfiumBinary(options);
      resolved = dl.libraryPath;
    }
    return AsyncPdfium.create({ ...options, libraryPath: resolved });
  }

  async openDocument(
    data: Buffer | Uint8Array,
    options: OpenDocumentOptions = {},
  ): Promise<AsyncPdfDocument> {
    this._assertOpen("openDocument");
    const buf =
      Buffer.isBuffer(data) && data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
        ? data
        : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    return this._runExclusive(async () => {
      if (this._closed) {
        throw createLifecycleError("AsyncPdfium has already been closed", "openDocument");
      }
      const handle = await this._fn.FPDF_LoadMemDocument64(buf, buf.length, options.password ?? null);
      if (!handle) {
        throw createPdfiumError(await this._fn.FPDF_GetLastError(), "FPDF_LoadMemDocument64");
      }
      return this._registerDoc(handle, buf);
    }, { op: "openDocument" });
  }

  private async _openCustomUnlocked(
    source: PdfCustomSource,
    options: OpenDocumentOptions = {},
  ): Promise<AsyncPdfDocument> {
    const fileAccess = createManagedFileAccess(source, {
      threadSafe: true,
      operation: "openCustom",
    });
    let handle: FPDF_DOCUMENT | null;
    try {
      handle = await this._fn.FPDF_LoadCustomDocument(
        byref(fileAccess.struct),
        options.password ?? null,
      );
    } catch (err) {
      fileAccess.release();
      throw err;
    }
    if (!handle) {
      const err = createPdfiumError(await this._fn.FPDF_GetLastError(), "FPDF_LoadCustomDocument");
      fileAccess.release();
      throw err;
    }
    return this._registerDoc(handle, null, [fileAccess.struct], () => fileAccess.release());
  }

  /**
   * Open a PDF document using a random-access {@link PdfCustomSource} (`FPDF_LoadCustomDocument`)
   * bridged safely across the dedicated `Executor` thread via `threadSafeCallback`.
   */
  async openCustom(
    source: PdfCustomSource,
    options: OpenDocumentOptions = {},
  ): Promise<AsyncPdfDocument> {
    this._assertOpen("openCustom");
    return this._runExclusive(async () => {
      if (this._closed) {
        throw createLifecycleError("AsyncPdfium has already been closed", "openCustom");
      }
      return this._openCustomUnlocked(source, options);
    }, { op: "openCustom" });
  }

  /**
   * Open a PDF file from disk in random-access streaming mode (`FPDF_LoadDocument` natively on
   * PDFium's dedicated `Executor` thread, with `FPDF_LoadCustomDocument` fallback for non-ASCII
   * Windows paths), avoiding loading huge PDFs into memory and eliminating JS read callbacks.
   */
  async openFileStream(
    filePath: string,
    options: OpenDocumentOptions = {},
  ): Promise<AsyncPdfDocument> {
    this._assertOpen("openFileStream");
    return this._runExclusive(async () => {
      if (this._closed) {
        throw createLifecycleError("AsyncPdfium has already been closed", "openFileStream");
      }
      const password = options.password ?? null;
      const handle = await this._fn.FPDF_LoadDocument(filePath, password);
      if (handle) {
        return this._registerDoc(handle, null);
      }
      const lastErr = Number(await this._fn.FPDF_GetLastError());
      if (
        lastErr === FPDF_ERR_FILE &&
        process.platform === "win32" &&
        /[^\x00-\x7f]/.test(filePath) &&
        (await fs.access(filePath).then(
          () => true,
          () => false,
        ))
      ) {
        const source = createFileStreamSource(filePath);
        try {
          return await this._openCustomUnlocked(source, options);
        } catch (err) {
          source.close?.();
          throw err;
        }
      }
      throw createPdfiumError(lastErr, "FPDF_LoadDocument");
    }, { op: "openFileStream" });
  }

  /**
   * Open a PDF file from disk. Pass `{ streaming: true }` to use {@link openFileStream}.
   */
  async openFile(filePath: string, options: OpenDocumentOptions = {}): Promise<AsyncPdfDocument> {
    this._assertOpen("openFile");
    if (options.streaming) {
      return this.openFileStream(filePath, options);
    }
    const buf = await fs.readFile(filePath);
    return this.openDocument(buf, options);
  }

  async createDocument(): Promise<AsyncPdfDocument> {
    this._assertOpen("createDocument");
    return this._runExclusive(async () => {
      if (this._closed) {
        throw createLifecycleError("AsyncPdfium has already been closed", "createDocument");
      }
      const handle = await this._fn.FPDF_CreateNewDocument();
      if (!handle) {
        throw createPdfiumError(await this._fn.FPDF_GetLastError(), "FPDF_CreateNewDocument");
      }
      return this._registerDoc(handle, null);
    }, { op: "createDocument" });
  }

  async close(): Promise<void> {
    if (this._closePromise) {
      return this._closePromise;
    }
    this._closePromise = this._runExclusive(
      async () => {
        if (this._closed) return;
        const docs = [...this._docs].reverse();
        this._docs.clear();
        for (const doc of docs) {
          try {
            await doc._closeUnlocked();
          } catch {
            // Best-effort teardown of remaining documents
          }
        }
        this._closed = true;
        try {
          await this._fn.FPDF_DestroyLibrary();
        } finally {
          this._pinned.clear();
          this._executor.close();
          this._raw.close();
          releasePdfiumRuntime(this._runtimeToken);
        }
      },
      { op: "close", priority: "low" },
    );
    return this._closePromise;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}

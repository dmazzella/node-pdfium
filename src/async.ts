import fs from "node:fs/promises";
import {
  Executor,
  POINTER,
  byref,
  c_int32,
  c_ulong,
  c_void_p,
  memmove,
  threadSafeCallback,
} from "node-ctypes";
import {
  FPDF_ANNOT_WIDGET,
  FPDF_CONSECUTIVE,
  FPDF_FILEWRITE,
  FPDF_FORMFIELD_SIGNATURE,
  FPDF_FORMFILLINFO,
  FPDF_INCREMENTAL,
  FPDF_LIBRARY_CONFIG,
  FPDF_MATCHCASE,
  FPDF_MATCHWHOLEWORD,
  FPDF_NO_INCREMENTAL,
  FPDF_REMOVE_SECURITY,
  FPDF_REVERSE_BYTE_ORDER,
  FS_MATRIX,
  FS_RECTF,
  FS_SIZEF,
  loadLibrary,
  type ExecutorBindings,
  type FPDF_BOOKMARK,
  type FPDF_DOCUMENT,
  type FPDF_FORMHANDLE,
  type LibraryBindings,
} from "./raw/pdfium_raw.ts";
import {
  ensurePdfiumBinary,
  resolvePdfiumLibraryPath,
  type DownloadPdfiumOptions,
} from "./binary.ts";
import type { PdfBitmap, PdfBitmapFormat } from "./bitmap.ts";
import {
  createArgumentError,
  createBinaryNotFoundError,
  createLifecycleError,
  createPdfiumError,
} from "./errors.ts";
import { decodeUtf16LeZ, encodeUtf16LeZ } from "./lifetime.ts";
import {
  buildRenderFlags,
  computeTargetDimensions,
  copyNativeBitmapPixels,
  pdfiumBitmapSpec,
  swapFillColorRB,
} from "./page.ts";
import type {
  OpenDocumentOptions,
  PdfBookmark,
  PdfMetadata,
  PdfRect,
  PdfSignatureInfo,
  PdfSignatureWidgetInfo,
  PdfSize,
  PdfTextSearchMatch,
  PdfTextSearchOptions,
  PdfiumInitOptions,
  RenderPageOptions,
  SaveDocumentOptions,
} from "./types.ts";

export interface AsyncPdfiumOptions extends PdfiumInitOptions {
  /** Custom OS thread name for the dedicated `node-ctypes` `Executor` (default `"pdfium"`). */
  executorName?: string;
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
  private readonly _runExclusive: <T>(task: () => Promise<T>) => Promise<T>;
  private readonly _onClose: (doc: AsyncPdfDocument) => void;
  // Retained strongly for the native lifetime of FPDF_LoadMemDocument64 and FPDF_FORMFILLINFO
  private readonly _pinned = new Set<unknown>();
  private _formHandle: FPDF_FORMHANDLE | null = null;
  private _closed = false;

  constructor(
    fn: ExecutorBindings,
    handle: FPDF_DOCUMENT,
    sourceBuffer: Buffer | null,
    runExclusive: <T>(task: () => Promise<T>) => Promise<T>,
    onClose: (doc: AsyncPdfDocument) => void,
  ) {
    this._fn = fn;
    this._handle = handle;
    if (sourceBuffer !== null) this._pinned.add(sourceBuffer);
    this._runExclusive = runExclusive;
    this._onClose = onClose;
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
    if (this._closed) {
      throw createLifecycleError("AsyncPdfDocument has already been closed", op);
    }
  }

  private _runDocOp<T>(op: string, task: () => Promise<T>): Promise<T> {
    this._assertOpen(op);
    return this._runExclusive(async () => {
      this._assertOpen(op);
      return task();
    });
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

  async getPageCount(): Promise<number> {
    return this._runDocOp("getPageCount", async () =>
      Math.max(0, await this._fn.FPDF_GetPageCount(this._handle)),
    );
  }

  async getPageSize(index: number): Promise<PdfSize> {
    return this._runDocOp("getPageSize", async () => {
      const size = new FS_SIZEF();
      const ok = await this._fn.FPDF_GetPageSizeByIndexF(this._handle, index, byref(size));
      if (!ok) {
        throw createArgumentError(`Invalid page index ${index} for getPageSize`, "getPageSize");
      }
      return { width: size.width, height: size.height };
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

  /**
   * Render page `index` off the event loop on PDFium's dedicated `Executor` thread,
   * returning a detached `PdfBitmap`.
   */
  async renderPage(index: number, options: RenderPageOptions = {}): Promise<PdfBitmap> {
    return this._runDocOp("renderPage", async () => {
      const page = await this._fn.FPDF_LoadPage(this._handle, index);
      if (!page) {
        throw createPdfiumError(await this._fn.FPDF_GetLastError(), `FPDF_LoadPage(${index})`);
      }
      const shouldRenderForm = options.renderForm ?? (options.annotations ?? true);
      let formHandle: FPDF_FORMHANDLE | null = null;
      try {
        if (shouldRenderForm && !options.matrix) {
          formHandle = await this._ensureFormHandleUnlocked();
          if (formHandle) {
            await this._fn.FORM_OnAfterLoadPage(page, formHandle);
          }
        }
        const pageW = await this._fn.FPDF_GetPageWidthF(page);
        const pageH = await this._fn.FPDF_GetPageHeightF(page);
        const format: PdfBitmapFormat = options.format ?? "RGBA";
        const { width, height, rotateCode } = computeTargetDimensions(pageW, pageH, options);
        const spec = pdfiumBitmapSpec(format);
        let flags = buildRenderFlags(options);
        if (spec.useReverseByteOrder) flags |= FPDF_REVERSE_BYTE_ORDER;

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
          } else {
            await this._fn.FPDF_RenderPageBitmap(bmp, page, 0, 0, width, height, rotateCode, flags);
            if (formHandle) {
              await this._fn.FPDF_FFLDraw(formHandle, bmp, page, 0, 0, width, height, rotateCode, flags);
            }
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
    });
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

  /** Delete page at 0-based `index` on the dedicated `Executor` thread. */
  async deletePage(index: number): Promise<void> {
    return this._runDocOp("deletePage", async () => {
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
    if (this._formHandle) {
      const fh = this._formHandle;
      this._formHandle = null;
      await this._fn.FPDFDOC_ExitFormFillEnvironment(fh);
    }
    await this._fn.FPDF_CloseDocument(this._handle);
    this._pinned.clear();
  }

  async close(): Promise<void> {
    if (this._closed) return;
    await this._runExclusive(() => this._closeUnlocked());
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}

/**
 * Dedicated-thread asynchronous PDFium runtime powered by `node-ctypes`'s `Executor`.
 *
 * Isolates **all** PDFium initialization, rendering, text extraction, signature inspection,
 * saving, and teardown onto a single persistent OS worker thread — eliminating event-loop
 * stalls in HTTP servers and Electron apps while upholding PDFium's single-thread invariant.
 */
export class AsyncPdfium implements AsyncDisposable {
  private readonly _raw: LibraryBindings;
  private readonly _executor: Executor;
  private readonly _fn: ExecutorBindings;
  private readonly _docs = new Set<AsyncPdfDocument>();
  // FIFO promise chain serializing multi-step native transactions on this PDFium runtime
  private _opQueue: Promise<unknown> = Promise.resolve();
  readonly libraryPath: string | null;
  private _closed = false;

  private constructor(
    raw: LibraryBindings,
    executor: Executor,
    fn: ExecutorBindings,
    libraryPath: string | null,
  ) {
    this._raw = raw;
    this._executor = executor;
    this._fn = fn;
    this.libraryPath = libraryPath;
  }

  private readonly _runExclusive = <T>(task: () => Promise<T>): Promise<T> => {
    const next = this._opQueue.then(task, task);
    // Keep queue tail settled so one failing op never stalls subsequent operations
    this._opQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  get closed(): boolean {
    return this._closed;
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
    if (this._closed) {
      throw createLifecycleError("AsyncPdfium has already been closed", op);
    }
  }

  /**
   * Create an `AsyncPdfium` runtime backed by a dedicated `Executor` thread and
   * initialize PDFium on that thread.
   */
  static async create(options: AsyncPdfiumOptions = {}): Promise<AsyncPdfium> {
    const resolved = resolvePdfiumLibraryPath(options);
    if (!resolved) {
      throw createBinaryNotFoundError(
        `Could not locate native PDFium library. Run "npx pdfium-download" (or call AsyncPdfium.createOrDownload()), set PDFIUM_LIBRARY_PATH, or pass { libraryPath }.`,
      );
    }
    const raw = loadLibrary(resolved);
    const executor = new Executor({ name: options.executorName ?? "pdfium" });
    const fn = raw.on(executor);

    try {
      const config = new FPDF_LIBRARY_CONFIG();
      config.version = options.rendererType !== undefined ? 4 : 2;
      config.m_pUserFontPaths = null;
      config.m_pIsolate = null;
      config.m_v8EmbedderSlot = 0;
      if (options.rendererType !== undefined) {
        config.m_pPlatform = null;
        config.m_RendererType = options.rendererType;
      }
      await fn.FPDF_InitLibraryWithConfig(byref(config));
      return new AsyncPdfium(raw, executor, fn, resolved);
    } catch (err) {
      executor.close();
      raw.close();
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
      this._assertOpen("openDocument");
      const handle = await this._fn.FPDF_LoadMemDocument64(buf, buf.length, options.password ?? null);
      if (!handle) {
        throw createPdfiumError(await this._fn.FPDF_GetLastError(), "FPDF_LoadMemDocument64");
      }
      const doc = new AsyncPdfDocument(this._fn, handle, buf, this._runExclusive, (d) =>
        this._docs.delete(d),
      );
      this._docs.add(doc);
      return doc;
    });
  }

  async openFile(filePath: string, options: OpenDocumentOptions = {}): Promise<AsyncPdfDocument> {
    this._assertOpen("openFile");
    const buf = await fs.readFile(filePath);
    return this.openDocument(buf, options);
  }

  async createDocument(): Promise<AsyncPdfDocument> {
    this._assertOpen("createDocument");
    return this._runExclusive(async () => {
      this._assertOpen("createDocument");
      const handle = await this._fn.FPDF_CreateNewDocument();
      if (!handle) {
        throw createPdfiumError(await this._fn.FPDF_GetLastError(), "FPDF_CreateNewDocument");
      }
      const doc = new AsyncPdfDocument(this._fn, handle, null, this._runExclusive, (d) =>
        this._docs.delete(d),
      );
      this._docs.add(doc);
      return doc;
    });
  }

  async close(): Promise<void> {
    if (this._closed) return;
    await this._runExclusive(async () => {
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
        this._executor.close();
        this._raw.close();
      }
    });
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}

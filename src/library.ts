import fs from "node:fs";
import { ARRAY, byref, c_char_p } from "node-ctypes";
import {
  FPDF_LIBRARY_CONFIG,
  loadLibrary,
  type LibraryBindings,
} from "./raw/pdfium_raw.ts";
import {
  ensurePdfiumBinary,
  resolvePdfiumLibraryPath,
  type DownloadPdfiumOptions,
} from "./binary.ts";
import { createBinaryNotFoundError, createPdfiumError } from "./errors.ts";
import { createFileStreamSource, createManagedFileAccess } from "./file-access.ts";
import { OwnedHandle } from "./lifetime.ts";
import { PdfDocument } from "./document.ts";
import type { OpenDocumentOptions, PdfCustomSource, PdfiumInitOptions } from "./types.ts";

/**
 * Managed synchronous PDFium runtime.
 *
 * Loads the native PDFium library, initializes it once via `FPDF_InitLibraryWithConfig`,
 * tracks all open `PdfDocument` children, and cleanly tears down every document before
 * calling `FPDF_DestroyLibrary` and closing the shared library on `close()` / `Symbol.dispose`.
 *
 * For non-blocking HTTP servers or Electron main processes, prefer {@link AsyncPdfium}
 * which isolates all PDFium calls on a single dedicated `node-ctypes` `Executor` thread.
 */
export class PdfiumLibrary extends OwnedHandle {
  private readonly _raw: LibraryBindings;
  readonly libraryPath: string | null;
  // Kept alive if userFontPaths was passed to FPDF_LIBRARY_CONFIG
  private readonly _pinned = new Set<unknown>();

  private constructor(raw: LibraryBindings, libraryPath: string | null, options: PdfiumInitOptions) {
    super();
    this._raw = raw;
    this.libraryPath = libraryPath;

    const config = new FPDF_LIBRARY_CONFIG();
    config.version = options.rendererType !== undefined ? 4 : 2;
    config.m_pIsolate = null;
    config.m_v8EmbedderSlot = 0;

    if (options.userFontPaths && options.userFontPaths.length > 0) {
      const ArrType = ARRAY(c_char_p, options.userFontPaths.length + 1);
      const arr = new ArrType();
      for (let i = 0; i < options.userFontPaths.length; i++) {
        arr[i] = options.userFontPaths[i]!;
      }
      arr[options.userFontPaths.length] = null;
      this._pinned.add(arr);
      config.m_pUserFontPaths = arr;
    } else {
      config.m_pUserFontPaths = null;
    }

    if (options.rendererType !== undefined) {
      config.m_pPlatform = null;
      config.m_RendererType = options.rendererType;
    }

    this._raw.FPDF_InitLibraryWithConfig(byref(config));
  }

  /**
   * Synchronously load and initialize PDFium from an already-installed shared library.
   * Throws `PdfiumError` (`PDFIUM_ERR_BINARY_NOT_FOUND`) if no library binary is found.
   */
  static init(options: PdfiumInitOptions = {}): PdfiumLibrary {
    const resolved = resolvePdfiumLibraryPath(options);
    if (!resolved) {
      throw createBinaryNotFoundError(
        `Could not locate native PDFium library. Run "npx pdfium-download" (or call PdfiumLibrary.initOrDownload()), set PDFIUM_LIBRARY_PATH, or pass { libraryPath }.`,
      );
    }
    const raw = loadLibrary(resolved);
    return new PdfiumLibrary(raw, resolved, options);
  }

  /**
   * Resolve a local PDFium binary or download the official `bblanchon/pdfium-binaries` release
   * automatically if not yet cached, then initialize PDFium.
   */
  static async initOrDownload(
    options: PdfiumInitOptions & DownloadPdfiumOptions = {},
  ): Promise<PdfiumLibrary> {
    let resolved = resolvePdfiumLibraryPath(options);
    if (!resolved) {
      const dl = await ensurePdfiumBinary(options);
      resolved = dl.libraryPath;
    }
    return PdfiumLibrary.init({ ...options, libraryPath: resolved });
  }

  /** Escape hatch to all 469+ auto-generated `@node-ctypes/pdfium/raw` bindings. */
  get raw(): LibraryBindings {
    this.assertOpen("raw");
    return this._raw;
  }

  /** Return the last PDFium error code (`FPDF_GetLastError`). */
  getLastError(): number {
    this.assertOpen("getLastError");
    return Number(this._raw.FPDF_GetLastError());
  }

  /**
   * Open a PDF document from an in-memory `Buffer` or `Uint8Array`.
   * The buffer is retained strongly by the returned `PdfDocument` until `doc.close()`.
   */
  openDocument(data: Buffer | Uint8Array, options: OpenDocumentOptions = {}): PdfDocument {
    this.assertOpen("openDocument");
    // Ensure a dedicated Buffer view with offset 0 so FPDF_LoadMemDocument64 always sees exact bounds.
    const buf =
      Buffer.isBuffer(data) && data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
        ? data
        : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    const handle = this._raw.FPDF_LoadMemDocument64(buf, buf.length, options.password ?? null);
    if (!handle) {
      throw createPdfiumError(this._raw.FPDF_GetLastError(), "FPDF_LoadMemDocument64");
    }
    return new PdfDocument(this._raw, handle, buf, this);
  }

  /**
   * Open a PDF document using a random-access {@link PdfCustomSource} (`FPDF_LoadCustomDocument`),
   * reading only the byte ranges PDFium needs without loading the entire PDF into RAM.
   */
  openCustom(source: PdfCustomSource, options: OpenDocumentOptions = {}): PdfDocument {
    this.assertOpen("openCustom");
    const fileAccess = createManagedFileAccess(source, {
      threadSafe: false,
      operation: "openCustom",
    });
    const handle = this._raw.FPDF_LoadCustomDocument(
      byref(fileAccess.struct),
      options.password ?? null,
    );
    if (!handle) {
      const err = createPdfiumError(this._raw.FPDF_GetLastError(), "FPDF_LoadCustomDocument");
      fileAccess.release();
      throw err;
    }
    return new PdfDocument(this._raw, handle, null, this, [fileAccess.struct], () =>
      fileAccess.release(),
    );
  }

  /**
   * Open a PDF file from disk in random-access streaming mode (`FPDF_LoadCustomDocument` backed
   * by an OS file descriptor), avoiding loading huge PDFs into memory.
   */
  openFileStream(filePath: string, options: OpenDocumentOptions = {}): PdfDocument {
    this.assertOpen("openFileStream");
    const source = createFileStreamSource(filePath);
    try {
      return this.openCustom(source, options);
    } catch (err) {
      source.close?.();
      throw err;
    }
  }

  /**
   * Open a PDF file from disk.
   *
   * - By default (`streaming: false`), reads the file into memory for maximum speed and full Unicode
   *   path compatibility across OSes.
   * - Pass `{ streaming: true }` to delegate to {@link openFileStream} (`FPDF_LoadCustomDocument`).
   */
  openFile(filePath: string, options: OpenDocumentOptions = {}): PdfDocument {
    this.assertOpen("openFile");
    if (options.streaming) {
      return this.openFileStream(filePath, options);
    }
    const buf = fs.readFileSync(filePath);
    return this.openDocument(buf, options);
  }

  /** Create a new empty PDF document (`FPDF_CreateNewDocument`). */
  createDocument(): PdfDocument {
    this.assertOpen("createDocument");
    const handle = this._raw.FPDF_CreateNewDocument();
    if (!handle) {
      throw createPdfiumError(this._raw.FPDF_GetLastError(), "FPDF_CreateNewDocument");
    }
    return new PdfDocument(this._raw, handle, null, this);
  }

  protected release(): void {
    this._raw.FPDF_DestroyLibrary();
    this._pinned.clear();
    this._raw.close();
  }
}

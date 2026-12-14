import fs from "node:fs";
import {
  c_int32,
  c_ulong,
  c_void_p,
  callback,
  memmove,
  threadSafeCallback,
} from "node-ctypes";
import { FPDF_FILEACCESS } from "./raw/pdfium_raw.ts";
import { createArgumentError } from "./errors.ts";
import type { PdfCustomSource } from "./types.ts";

export interface ManagedFileAccess {
  readonly struct: FPDF_FILEACCESS;
  release(): void;
}

function validateFileLength(length: number, op: string): void {
  if (!Number.isSafeInteger(length) || length < 0) {
    throw createArgumentError(`Invalid PDF stream length: ${length}`, op);
  }
  // Windows uses 32-bit unsigned long for FPDF_FILEACCESS.m_FileLen
  if (process.platform === "win32" && length > 0xffffffff) {
    throw createArgumentError(
      `PDF stream length ${length} exceeds 32-bit unsigned long limit on Windows`,
      op,
    );
  }
}

/**
 * Create a random-access {@link PdfCustomSource} backed by an OS file descriptor (`fs.openSync` /
 * `fs.readSync`), streaming only the byte ranges PDFium requests without loading the entire PDF into RAM.
 */
export function createFileStreamSource(filePath: string): PdfCustomSource {
  const fd = fs.openSync(filePath, "r");
  let closed = false;
  try {
    const stat = fs.fstatSync(fd);
    return {
      length: stat.size,
      read(offset: number, size: number, target: Buffer): number {
        if (closed) return 0;
        let total = 0;
        while (total < size) {
          const n = fs.readSync(fd, target, total, size - total, offset + total);
          if (n <= 0) break;
          total += n;
        }
        return total;
      },
      close(): void {
        if (closed) return;
        closed = true;
        fs.closeSync(fd);
      },
    };
  } catch (err) {
    closed = true;
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close errors on failure path
    }
    throw err;
  }
}

/**
 * Create a {@link PdfCustomSource} wrapping an in-memory `Buffer` or `Uint8Array`
 * (useful for `FPDFImageObj_LoadJpegFile` and testing).
 */
export function createBufferSource(data: Buffer | Uint8Array): PdfCustomSource {
  const buf = Buffer.isBuffer(data)
    ? data
    : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return {
    length: buf.length,
    read(offset: number, size: number): Buffer | boolean {
      if (offset < 0 || size < 0 || offset + size > buf.length) return false;
      return buf.subarray(offset, offset + size);
    },
  };
}

/**
 * Wrap a {@link PdfCustomSource} in a native `FPDF_FILEACCESS` structure.
 *
 * - Pass `threadSafe: false` for synchronous PDFium calls (`callback`).
 * - Pass `threadSafe: true` for `AsyncPdfium`'s dedicated `Executor` thread (`threadSafeCallback`).
 *
 * The caller MUST keep the returned handle alive until AFTER `FPDF_CloseDocument` (or synchronous
 * `FPDFImageObj_LoadJpegFile`) finishes, then invoke `release()`.
 */
export function createManagedFileAccess(
  source: PdfCustomSource,
  options: { threadSafe: boolean; operation?: string },
): ManagedFileAccess {
  const op = options.operation ?? "openCustom";
  validateFileLength(source.length, op);

  let scratch = Buffer.allocUnsafe(0);
  const ensureScratch = (size: number): Buffer => {
    if (scratch.length < size) {
      scratch = Buffer.allocUnsafe(Math.max(size, 65536));
    }
    return scratch.subarray(0, size);
  };

  const handler = (
    _param: unknown,
    position: bigint | number,
    pBuf: unknown,
    size: bigint | number,
  ): number => {
    const pos = Number(position);
    const len = Number(size);
    if (!pBuf || len <= 0 || pos < 0 || pos + len > source.length) {
      return 0;
    }
    try {
      const target = ensureScratch(len);
      const res = source.read(pos, len, target);
      if (res === false) return 0;
      if (res === true) {
        memmove(pBuf as bigint, target, len);
        return 1;
      }
      if (typeof res === "number") {
        if (res < len) return 0;
        memmove(pBuf as bigint, target, len);
        return 1;
      }
      if (res.length < len) return 0;
      const chunk = Buffer.isBuffer(res)
        ? res.subarray(0, len)
        : Buffer.from(res.buffer, res.byteOffset, len);
      memmove(pBuf as bigint, chunk, len);
      return 1;
    } catch {
      return 0;
    }
  };

  const getBlockCb = options.threadSafe
    ? threadSafeCallback(handler, c_int32, [c_void_p, c_ulong, c_void_p, c_ulong])
    : callback(handler, c_int32, [c_void_p, c_ulong, c_void_p, c_ulong]);

  const fileAccess = new FPDF_FILEACCESS();
  fileAccess.m_FileLen = BigInt(source.length);
  fileAccess.m_GetBlock = getBlockCb;
  fileAccess.m_Param = null;

  let released = false;
  return {
    struct: fileAccess,
    release(): void {
      if (released) return;
      released = true;
      getBlockCb.release();
      scratch = Buffer.alloc(0);
      source.close?.();
    },
  };
}

import { createLifecycleError } from "./errors.ts";

/**
 * Base class for native PDFium resources implementing deterministic parent→child
 * lifetime teardown (`Symbol.dispose`) and use-after-close protection.
 *
 * Closing a parent handle (such as `PdfDocument` or `PdfiumLibrary`) automatically
 * closes all registered child handles in reverse dependency order before releasing
 * the parent's native handle, preventing PDFium use-after-free crashes.
 */
export abstract class OwnedHandle implements Disposable {
  private _closed = false;
  private _parent: OwnedHandle | undefined;
  private readonly _children = new Set<OwnedHandle>();

  constructor(parent?: OwnedHandle) {
    this._parent = parent;
    if (parent !== undefined) {
      parent._registerChild(this);
    }
  }

  /** @internal Re-associate this handle with a new parent in the ownership tree. */
  protected reparent(newParent: OwnedHandle | undefined): void {
    this.assertOpen("reparent");
    if (this._parent === newParent) return;
    this._parent?._unregisterChild(this);
    this._parent = newParent;
    if (newParent !== undefined) {
      newParent._registerChild(this);
    }
  }

  /** Whether this handle has already been closed. */
  get closed(): boolean {
    return this._closed;
  }

  protected assertOpen(operation?: string): void {
    if (this._closed) {
      throw createLifecycleError(`${this.constructor.name} has already been closed`, operation);
    }
  }

  private _registerChild(child: OwnedHandle): void {
    this.assertOpen("registerChild");
    this._children.add(child);
  }

  private _unregisterChild(child: OwnedHandle): void {
    this._children.delete(child);
  }

  /** Release the underlying native handle. Guaranteed to be called at most once. */
  protected abstract release(): void;

  /**
   * Deterministically close all open child handles (in reverse creation order)
   * and then release this handle. Idempotent on already-closed handles.
   */
  close(): void {
    if (this._closed) return;
    // Close children in reverse order before marking parent closed so children can still
    // access parent state if needed during teardown.
    const children = [...this._children].reverse();
    for (const child of children) {
      try {
        child.close();
      } catch {
        // Best-effort cleanup of remaining children
      }
    }
    this._children.clear();
    this._closed = true;
    this._parent?._unregisterChild(this);
    this.release();
  }

  [Symbol.dispose](): void {
    this.close();
  }
}

/**
 * Encode a JS string into a NUL-terminated UTF-16LE `Buffer` for PDFium `FPDF_WIDESTRING` APIs.
 */
export function encodeUtf16LeZ(text: string): Buffer {
  const byteLen = Buffer.byteLength(text, "utf16le");
  const buf = Buffer.alloc(byteLen + 2);
  buf.write(text, 0, "utf16le");
  return buf;
}

/**
 * Decode a NUL-terminated UTF-16LE buffer of `byteLength` bytes into a JS string.
 */
export function decodeUtf16LeZ(buf: Buffer, byteLength: number): string {
  const clamped = Math.min(Math.max(0, byteLength), buf.length);
  const evenLen = clamped - (clamped % 2);
  let end = evenLen;
  while (end >= 2 && buf[end - 2] === 0 && buf[end - 1] === 0) {
    end -= 2;
  }
  return buf.subarray(0, end).toString("utf16le");
}

/**
 * Execute PDFium's standard two-pass UTF-16LE byte-length query pattern:
 * pass 1 queries required bytes (`buf = null, buflen = 0`), pass 2 fills a `Buffer`.
 */
export function readUtf16Buffer(
  query: (buf: Buffer | null, byteLen: number) => number | bigint,
): string {
  const required = Number(query(null, 0));
  if (required <= 2) return "";
  const buf = Buffer.alloc(required);
  const written = Number(query(buf, required));
  return decodeUtf16LeZ(buf, written);
}

/**
 * Execute PDFium's standard two-pass ASCII/UTF-8 byte-string query pattern.
 */
export function readByteStringBuffer(
  query: (buf: Buffer | null, byteLen: number) => number | bigint,
): string | null {
  const required = Number(query(null, 0));
  if (required <= 0) return null;
  const buf = Buffer.alloc(required);
  const written = Number(query(buf, required));
  if (written <= 0) return null;
  let end = Math.min(written, buf.length);
  while (end > 0 && buf[end - 1] === 0) end--;
  return buf.subarray(0, end).toString("utf8");
}

/**
 * Execute PDFium's standard two-pass raw binary byte query pattern (e.g. signature DER contents).
 */
export function readBinaryBuffer(
  query: (buf: Buffer | null, byteLen: number) => number | bigint,
): Buffer {
  const required = Number(query(null, 0));
  if (required <= 0) return Buffer.alloc(0);
  const buf = Buffer.alloc(required);
  const written = Number(query(buf, required));
  return buf.subarray(0, Math.min(Math.max(0, written), buf.length));
}

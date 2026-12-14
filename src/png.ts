import zlib from "node:zlib";
import type { ReadonlyMemoryView } from "node-ctypes";

export type PixelSource = Uint8Array | ReadonlyMemoryView;

// Precomputed IEEE 802.3 CRC-32 lookup table for PNG chunk checksums
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(parts: readonly Uint8Array[]): number {
  let c = 0xffffffff;
  for (const part of parts) {
    for (let i = 0; i < part.length; i++) {
      c = CRC_TABLE[(c ^ part[i]!) & 0xff]! ^ (c >>> 8);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const header = Buffer.allocUnsafe(8);
  header.writeUInt32BE(data.length, 0);
  typeBytes.copy(header, 4);
  const crc = Buffer.allocUnsafe(4);
  crc.writeUInt32BE(crc32([typeBytes, data]), 0);
  return Buffer.concat([header, data, crc]);
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface EncodePngOptions {
  /** zlib deflate compression level (0 = store, 1 = fast, 6 = default, 9 = max). */
  compressionLevel?: number;
}

/**
 * Zero-dependency PNG encoder supporting Grayscale (1ch), RGB (3ch), and RGBA (4ch) buffers.
 */
export function encodePng(
  pixels: Uint8Array,
  width: number,
  height: number,
  channels: 1 | 3 | 4 = 4,
  options: EncodePngOptions = {},
): Buffer {
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new RangeError(`Invalid PNG dimensions: ${width}x${height}`);
  }
  const rowBytes = width * channels;
  const expected = rowBytes * height;
  if (pixels.length < expected) {
    throw new RangeError(
      `Pixel buffer too small for ${width}x${height}x${channels}: got ${pixels.length}, expected ${expected}`,
    );
  }

  const colorType = channels === 4 ? 6 : channels === 3 ? 2 : 0;
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  ihdr[10] = 0; // compression method (deflate)
  ihdr[11] = 0; // filter method
  ihdr[12] = 0; // interlace method (none)

  // Prepend PNG filter type 0 (None) to each scanline
  const rawScanlines = Buffer.allocUnsafe((rowBytes + 1) * height);
  const srcBuf = Buffer.isBuffer(pixels)
    ? pixels
    : Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength);
  for (let y = 0; y < height; y++) {
    const dstOffset = y * (rowBytes + 1);
    rawScanlines[dstOffset] = 0;
    const srcStart = y * rowBytes;
    srcBuf.copy(rawScanlines, dstOffset + 1, srcStart, srcStart + rowBytes);
  }

  const compressed = zlib.deflateSync(rawScanlines, {
    level: options.compressionLevel ?? zlib.constants.Z_DEFAULT_COMPRESSION,
  });

  return Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", compressed),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function toUint8Array(src: PixelSource): Uint8Array {
  return src instanceof Uint8Array ? src : Buffer.from(src);
}

/**
 * Copy a strided BGRA bitmap into tightly packed RGBA bytes (`width * height * 4`).
 */
export function convertBgraToRgba(
  src: PixelSource,
  width: number,
  height: number,
  srcStride: number,
): Buffer {
  const bytes = toUint8Array(src);
  const dst = Buffer.allocUnsafe(width * height * 4);
  for (let y = 0; y < height; y++) {
    const sRow = y * srcStride;
    const dRow = y * width * 4;
    for (let x = 0; x < width; x++) {
      const si = sRow + x * 4;
      const di = dRow + x * 4;
      dst[di] = bytes[si + 2]!;
      dst[di + 1] = bytes[si + 1]!;
      dst[di + 2] = bytes[si]!;
      dst[di + 3] = bytes[si + 3]!;
    }
  }
  return dst;
}

/**
 * Copy a strided BGR bitmap into tightly packed RGB bytes (`width * height * 3`).
 */
export function convertBgrToRgb(
  src: PixelSource,
  width: number,
  height: number,
  srcStride: number,
): Buffer {
  const bytes = toUint8Array(src);
  const dst = Buffer.allocUnsafe(width * height * 3);
  for (let y = 0; y < height; y++) {
    const sRow = y * srcStride;
    const dRow = y * width * 3;
    for (let x = 0; x < width; x++) {
      const si = sRow + x * 3;
      const di = dRow + x * 3;
      dst[di] = bytes[si + 2]!;
      dst[di + 1] = bytes[si + 1]!;
      dst[di + 2] = bytes[si]!;
    }
  }
  return dst;
}

/**
 * Copy a strided BGRx bitmap (4 bytes/pixel, unused 4th byte) into tightly packed RGB bytes (`width * height * 3`).
 */
export function convertBgrxToRgb(
  src: PixelSource,
  width: number,
  height: number,
  srcStride: number,
): Buffer {
  const bytes = toUint8Array(src);
  const dst = Buffer.allocUnsafe(width * height * 3);
  for (let y = 0; y < height; y++) {
    const sRow = y * srcStride;
    const dRow = y * width * 3;
    for (let x = 0; x < width; x++) {
      const si = sRow + x * 4;
      const di = dRow + x * 3;
      dst[di] = bytes[si + 2]!;
      dst[di + 1] = bytes[si + 1]!;
      dst[di + 2] = bytes[si]!;
    }
  }
  return dst;
}

/**
 * Copy a strided buffer into a tightly packed `Buffer` (`width * height * bytesPerPixel`).
 */
export function copyTightRows(
  src: PixelSource,
  width: number,
  height: number,
  srcStride: number,
  bytesPerPixel: number,
): Buffer {
  const bytes = toUint8Array(src);
  const rowBytes = width * bytesPerPixel;
  if (srcStride === rowBytes) {
    if (Buffer.isBuffer(bytes) && bytes.length === rowBytes * height) {
      return bytes;
    }
    return Buffer.from(bytes.subarray(0, rowBytes * height));
  }
  const dst = Buffer.allocUnsafe(rowBytes * height);
  const srcBuf = Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let y = 0; y < height; y++) {
    const sStart = y * srcStride;
    srcBuf.copy(dst, y * rowBytes, sStart, sStart + rowBytes);
  }
  return dst;
}

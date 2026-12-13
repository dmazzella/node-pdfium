import { convertBgrToRgb, convertBgraToRgba, encodePng, type EncodePngOptions } from "./png.ts";

/** Supported output pixel formats for rendered PDFium bitmaps. */
export type PdfBitmapFormat = "RGBA" | "BGRA" | "RGB" | "BGR" | "Gray";

/**
 * Self-contained rendered PDF bitmap holding a detached, tightly packed JS `Buffer`.
 *
 * Because pixel data is copied out of PDFium's heap immediately after rendering,
 * a `PdfBitmap` has no native handle lifetime constraints, is safe to pass across
 * async `Executor` boundaries or Electron IPC, and works identically in mirror mode.
 */
export class PdfBitmap {
  readonly width: number;
  readonly height: number;
  readonly format: PdfBitmapFormat;
  readonly channels: 1 | 3 | 4;
  readonly stride: number;
  readonly data: Buffer;

  constructor(
    width: number,
    height: number,
    format: PdfBitmapFormat,
    data: Buffer,
  ) {
    this.width = width;
    this.height = height;
    this.format = format;
    this.channels = format === "Gray" ? 1 : format === "RGB" || format === "BGR" ? 3 : 4;
    this.stride = width * this.channels;
    this.data = data;
  }

  /**
   * Return tightly packed RGBA bytes (`width * height * 4`), suitable for Canvas `ImageData` or PNG/WebP encoders.
   */
  toRgba(): Buffer {
    if (this.format === "RGBA") {
      return Buffer.from(this.data);
    }
    if (this.format === "BGRA") {
      return convertBgraToRgba(this.data, this.width, this.height, this.stride);
    }
    const out = Buffer.allocUnsafe(this.width * this.height * 4);
    if (this.format === "RGB") {
      for (let i = 0, j = 0; i < this.data.length; i += 3, j += 4) {
        out[j] = this.data[i]!;
        out[j + 1] = this.data[i + 1]!;
        out[j + 2] = this.data[i + 2]!;
        out[j + 3] = 255;
      }
    } else if (this.format === "BGR") {
      for (let i = 0, j = 0; i < this.data.length; i += 3, j += 4) {
        out[j] = this.data[i + 2]!;
        out[j + 1] = this.data[i + 1]!;
        out[j + 2] = this.data[i]!;
        out[j + 3] = 255;
      }
    } else {
      // Gray
      for (let i = 0, j = 0; i < this.data.length; i++, j += 4) {
        const g = this.data[i]!;
        out[j] = g;
        out[j + 1] = g;
        out[j + 2] = g;
        out[j + 3] = 255;
      }
    }
    return out;
  }

  /**
   * Encode this bitmap into a valid PNG `Buffer` using pure Node.js (`node:zlib`, zero external dependencies).
   */
  toPng(options?: EncodePngOptions): Buffer {
    if (this.format === "RGBA") {
      return encodePng(this.data, this.width, this.height, 4, options);
    }
    if (this.format === "RGB") {
      return encodePng(this.data, this.width, this.height, 3, options);
    }
    if (this.format === "Gray") {
      return encodePng(this.data, this.width, this.height, 1, options);
    }
    if (this.format === "BGRA") {
      const rgba = convertBgraToRgba(this.data, this.width, this.height, this.stride);
      return encodePng(rgba, this.width, this.height, 4, options);
    }
    // BGR -> RGB
    const rgb = convertBgrToRgb(this.data, this.width, this.height, this.stride);
    return encodePng(rgb, this.width, this.height, 3, options);
  }

  /**
   * Encode this bitmap as binary PPM (P6) for fast lossless debugging without compression overhead.
   */
  toPpm(): Buffer {
    const header = Buffer.from(`P6\n${this.width} ${this.height}\n255\n`, "ascii");
    let rgb: Buffer;
    if (this.format === "RGB") {
      rgb = this.data;
    } else if (this.format === "BGR") {
      rgb = convertBgrToRgb(this.data, this.width, this.height, this.stride);
    } else {
      const rgba = this.toRgba();
      rgb = Buffer.allocUnsafe(this.width * this.height * 3);
      for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
        rgb[j] = rgba[i]!;
        rgb[j + 1] = rgba[i + 1]!;
        rgb[j + 2] = rgba[i + 2]!;
      }
    }
    return Buffer.concat([header, rgb]);
  }
}

import type { PdfMatrixLike, PdfPoint, PdfRect } from "./types.ts";

const DEG_TO_RAD = Math.PI / 180;

/**
 * Immutable 2D affine transformation matrix `[a, b, c, d, e, f]` matching PDF / PDFium `FS_MATRIX`.
 *
 * Transforms a point `(x, y)` to:
 * - `x' = a * x + c * y + e`
 * - `y' = b * x + d * y + f`
 *
 * Every transform method returns a new `PdfMatrix` instance, enabling fluent composition
 * (e.g. `PdfMatrix.identity().scale(2).translate(10, 20)`).
 */
export class PdfMatrix implements PdfMatrixLike {
  readonly a: number;
  readonly b: number;
  readonly c: number;
  readonly d: number;
  readonly e: number;
  readonly f: number;

  constructor(
    a: number = 1,
    b: number = 0,
    c: number = 0,
    d: number = 1,
    e: number = 0,
    f: number = 0,
  ) {
    this.a = a;
    this.b = b;
    this.c = c;
    this.d = d;
    this.e = e;
    this.f = f;
  }

  /** Return the identity matrix `(1, 0, 0, 1, 0, 0)`. */
  static identity(): PdfMatrix {
    return new PdfMatrix(1, 0, 0, 1, 0, 0);
  }

  /** Construct a `PdfMatrix` from any `{ a, b, c, d, e, f }` object or 6-element tuple. */
  static from(
    source: PdfMatrixLike | readonly [number, number, number, number, number, number],
  ): PdfMatrix {
    if (Array.isArray(source)) {
      return new PdfMatrix(source[0], source[1], source[2], source[3], source[4], source[5]);
    }
    const m = source as PdfMatrixLike;
    return new PdfMatrix(m.a, m.b, m.c, m.d, m.e, m.f);
  }

  /** Create a translation matrix. */
  static translate(x: number, y: number): PdfMatrix {
    return new PdfMatrix(1, 0, 0, 1, x, y);
  }

  /** Create a scaling matrix (`sy` defaults to `sx` for uniform scaling). */
  static scale(sx: number, sy: number = sx): PdfMatrix {
    return new PdfMatrix(sx, 0, 0, sy, 0, 0);
  }

  /**
   * Create a rotation matrix for `angleDeg` degrees.
   * Matches `pypdfium2`: clockwise by default (`ccw = false`), or counter-clockwise when `ccw = true`.
   */
  static rotate(angleDeg: number, ccw: boolean = false): PdfMatrix {
    const rad = angleDeg * DEG_TO_RAD;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    // Clean exact values for common right angles to avoid ~1e-16 noise
    const c = Math.abs(cos) < 1e-12 ? 0 : cos;
    const s = Math.abs(sin) < 1e-12 ? 0 : sin;
    return ccw ? new PdfMatrix(c, s, -s, c, 0, 0) : new PdfMatrix(c, -s, s, c, 0, 0);
  }

  /** Create a skew/shear matrix given angles in degrees along the X and Y axes. */
  static skew(xDeg: number, yDeg: number): PdfMatrix {
    return new PdfMatrix(1, Math.tan(xDeg * DEG_TO_RAD), Math.tan(yDeg * DEG_TO_RAD), 1, 0, 0);
  }

  /** Create a reflection matrix inverting the X and/or Y axes. */
  static mirror(invertX: boolean, invertY: boolean): PdfMatrix {
    return new PdfMatrix(invertX ? -1 : 1, 0, 0, invertY ? -1 : 1, 0, 0);
  }

  /** Determinant `a * d - b * c` (zero means singular / non-invertible). */
  get determinant(): number {
    return this.a * this.d - this.b * this.c;
  }

  /**
   * Multiply this matrix by `other` (applying `this` first, then `other`, matching PDFium / `pypdfium2`
   * row-vector convention `[x y 1] * M1 * M2`).
   */
  multiply(other: PdfMatrixLike): PdfMatrix {
    return new PdfMatrix(
      this.a * other.a + this.b * other.c,
      this.a * other.b + this.b * other.d,
      this.c * other.a + this.d * other.c,
      this.c * other.b + this.d * other.d,
      this.e * other.a + this.f * other.c + other.e,
      this.e * other.b + this.f * other.d + other.f,
    );
  }

  /** Return a new matrix translated by `(x, y)`. */
  translate(x: number, y: number): PdfMatrix {
    return this.multiply(PdfMatrix.translate(x, y));
  }

  /** Return a new matrix scaled by `(sx, sy)`. */
  scale(sx: number, sy: number = sx): PdfMatrix {
    return this.multiply(PdfMatrix.scale(sx, sy));
  }

  /** Return a new matrix rotated by `angleDeg` degrees (clockwise by default, or CCW if `ccw = true`). */
  rotate(angleDeg: number, ccw: boolean = false): PdfMatrix {
    return this.multiply(PdfMatrix.rotate(angleDeg, ccw));
  }

  /** Return a new matrix skewed by `(xDeg, yDeg)` degrees. */
  skew(xDeg: number, yDeg: number): PdfMatrix {
    return this.multiply(PdfMatrix.skew(xDeg, yDeg));
  }

  /** Return a new matrix reflected across X and/or Y. */
  mirror(invertX: boolean, invertY: boolean): PdfMatrix {
    return this.multiply(PdfMatrix.mirror(invertX, invertY));
  }

  /** Transform a 2D point `(x, y)` through this matrix. */
  onPoint(x: number, y: number): PdfPoint {
    return {
      x: this.a * x + this.c * y + this.e,
      y: this.b * x + this.d * y + this.f,
    };
  }

  /** Transform the 4 corners of `rect` and return their axis-aligned bounding box. */
  onRect(rect: PdfRect): PdfRect {
    const p1 = this.onPoint(rect.left, rect.bottom);
    const p2 = this.onPoint(rect.left, rect.top);
    const p3 = this.onPoint(rect.right, rect.bottom);
    const p4 = this.onPoint(rect.right, rect.top);
    return {
      left: Math.min(p1.x, p2.x, p3.x, p4.x),
      bottom: Math.min(p1.y, p2.y, p3.y, p4.y),
      right: Math.max(p1.x, p2.x, p3.x, p4.x),
      top: Math.max(p1.y, p2.y, p3.y, p4.y),
    };
  }

  /** Return `[a, b, c, d, e, f]`. */
  toArray(): [number, number, number, number, number, number] {
    return [this.a, this.b, this.c, this.d, this.e, this.f];
  }

  /** Return a plain object `{ a, b, c, d, e, f }`. */
  toPlain(): PdfMatrixLike {
    return { a: this.a, b: this.b, c: this.c, d: this.d, e: this.e, f: this.f };
  }

  equals(other: PdfMatrixLike, epsilon: number = 1e-6): boolean {
    return (
      Math.abs(this.a - other.a) <= epsilon &&
      Math.abs(this.b - other.b) <= epsilon &&
      Math.abs(this.c - other.c) <= epsilon &&
      Math.abs(this.d - other.d) <= epsilon &&
      Math.abs(this.e - other.e) <= epsilon &&
      Math.abs(this.f - other.f) <= epsilon
    );
  }
}

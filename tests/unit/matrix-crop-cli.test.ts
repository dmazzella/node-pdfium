import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PdfMatrix, PdfiumError, parsePageRange } from "../../src/index.ts";
import { computeRenderGeometry } from "../../src/page.ts";

describe("PdfMatrix", () => {
  it("composes scale, translate, rotate, mirror, and transforms points/rects accurately", () => {
    const id = PdfMatrix.identity();
    assert.deepEqual(id.toArray(), [1, 0, 0, 1, 0, 0]);
    assert.equal(id.determinant, 1);

    // Scale by 2, then translate by (10, 20): p(3, 4) -> (6, 8) -> (16, 28)
    const m = PdfMatrix.scale(2, 2).translate(10, 20);
    assert.deepEqual(m.onPoint(3, 4), { x: 16, y: 28 });
    assert.deepEqual(m.onRect({ left: 1, bottom: 2, right: 5, top: 6 }), {
      left: 12,
      bottom: 24,
      right: 20,
      top: 32,
    });

    // Rotation 90 deg CCW: (1, 0) -> (0, 1)
    const rotCcw = PdfMatrix.rotate(90, true);
    assert.deepEqual(rotCcw.onPoint(1, 0), { x: 0, y: 1 });
    assert.deepEqual(rotCcw.onPoint(0, 1), { x: -1, y: 0 });

    // Rotation 90 deg CW (default): (1, 0) -> (0, -1)
    const rotCw = PdfMatrix.rotate(90);
    assert.deepEqual(rotCw.onPoint(1, 0), { x: 0, y: -1 });

    // Mirror X and Y
    const mirrored = PdfMatrix.mirror(true, false);
    assert.deepEqual(mirrored.onPoint(5, 7), { x: -5, y: 7 });

    // From tuple & plain object round-trip
    const fromTuple = PdfMatrix.from([2, 0, 0, 3, 4, 5]);
    assert.ok(fromTuple.equals(PdfMatrix.from(fromTuple.toPlain())));
  });
});

describe("computeRenderGeometry", () => {
  it("computes uncropped and cropped offsets across all 4 rotations", () => {
    // 200x100 page, crop 20 left, 10 bottom, 30 right, 15 top -> effW=150, effH=75
    const crop = { left: 20, bottom: 10, right: 30, top: 15 };

    const g0 = computeRenderGeometry(200, 100, { scale: 2, rotation: 0, crop });
    assert.deepEqual(g0, {
      width: 300,
      height: 150,
      startX: -40,
      startY: -30,
      sizeX: 400,
      sizeY: 200,
      rotateCode: 0,
    });

    const g90 = computeRenderGeometry(200, 100, { scale: 2, rotation: 90, crop });
    assert.deepEqual(g90, {
      width: 150,
      height: 300,
      startX: -20, // -bottom * 2
      startY: -40, // -left * 2
      sizeX: 200,
      sizeY: 400,
      rotateCode: 1,
    });

    const g180 = computeRenderGeometry(200, 100, { scale: 2, rotation: 180, crop });
    assert.deepEqual(g180, {
      width: 300,
      height: 150,
      startX: -60, // -right * 2
      startY: -20, // -bottom * 2
      sizeX: 400,
      sizeY: 200,
      rotateCode: 2,
    });

    const g270 = computeRenderGeometry(200, 100, { scale: 2, rotation: 270, crop });
    assert.deepEqual(g270, {
      width: 150,
      height: 300,
      startX: -30, // -top * 2
      startY: -60, // -right * 2
      sizeX: 200,
      sizeY: 400,
      rotateCode: 3,
    });

    // Tuple crop syntax matches object syntax
    const gTuple = computeRenderGeometry(200, 100, {
      scale: 2,
      rotation: 0,
      crop: [20, 10, 30, 15],
    });
    assert.deepEqual(gTuple, g0);

    // Rejects invalid / oversized crop
    assert.throws(
      () => computeRenderGeometry(200, 100, { crop: { left: 120, right: 90 } }),
      PdfiumError,
    );
    assert.throws(() => computeRenderGeometry(200, 100, { crop: { top: -5 } }), PdfiumError);
  });
});

describe("parsePageRange", () => {
  it("parses single pages, ranges, reverse ranges, open bounds, and rejects invalid specs", () => {
    assert.deepEqual(parsePageRange("", 4), [0, 1, 2, 3]);
    assert.deepEqual(parsePageRange("1,3-5,2", 5), [0, 2, 3, 4, 1]);
    assert.deepEqual(parsePageRange("3-1", 5), [2, 1, 0]);
    assert.deepEqual(parsePageRange("-2,4-", 5), [0, 1, 3, 4]);
    assert.deepEqual(parsePageRange("2,2,1", 3), [1, 1, 0]);

    assert.throws(() => parsePageRange("0", 3), PdfiumError);
    assert.throws(() => parsePageRange("4", 3), PdfiumError);
    assert.throws(() => parsePageRange("abc", 3), PdfiumError);
  });
});

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PdfBitmap, encodePng, encodePngAsync } from "../../src/index.ts";

describe("Async PNG encoding (encodePngAsync & PdfBitmap.toPngAsync)", () => {
  it("matches encodePng / toPng byte-for-byte across all pixel formats", async () => {
    const w = 17;
    const h = 13;

    const rgba = Buffer.alloc(w * h * 4);
    for (let i = 0; i < rgba.length; i++) rgba[i] = (i * 37) & 0xff;
    const bmpRgba = new PdfBitmap(w, h, "RGBA", rgba);
    assert.deepEqual(await bmpRgba.toPngAsync(), bmpRgba.toPng());
    assert.deepEqual(await encodePngAsync(rgba, w, h, 4, { compressionLevel: 1 }), encodePng(rgba, w, h, 4, { compressionLevel: 1 }));

    const bmpBgra = new PdfBitmap(w, h, "BGRA", Buffer.from(rgba));
    assert.deepEqual(await bmpBgra.toPngAsync(), bmpBgra.toPng());

    const rgb = Buffer.alloc(w * h * 3);
    for (let i = 0; i < rgb.length; i++) rgb[i] = (i * 53) & 0xff;
    const bmpRgb = new PdfBitmap(w, h, "RGB", rgb);
    assert.deepEqual(await bmpRgb.toPngAsync(), bmpRgb.toPng());

    const bmpBgr = new PdfBitmap(w, h, "BGR", Buffer.from(rgb));
    assert.deepEqual(await bmpBgr.toPngAsync(), bmpBgr.toPng());

    const gray = Buffer.alloc(w * h);
    for (let i = 0; i < gray.length; i++) gray[i] = (i * 19) & 0xff;
    const bmpGray = new PdfBitmap(w, h, "Gray", gray);
    assert.deepEqual(await bmpGray.toPngAsync(), bmpGray.toPng());
  });

  it("compresses a 2550x3300 RGBA bitmap (300 DPI Letter) off-thread while allowing timer ticks", async () => {
    const w = 2550;
    const h = 3300;
    const rgba = Buffer.alloc(w * h * 4);
    // Non-trivial gradient pattern so deflate does real compression work
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i] = (i * 13) & 0xff;
      rgba[i + 1] = (i * 29) & 0xff;
      rgba[i + 2] = (i * 47) & 0xff;
      rgba[i + 3] = 255;
    }
    const bmp = new PdfBitmap(w, h, "RGBA", rgba);

    let ticks = 0;
    const timer = setInterval(() => {
      ticks++;
    }, 5);
    try {
      const png = await bmp.toPngAsync();
      assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      assert.ok(ticks >= 1, `expected event loop timer ticks >= 1 during 300 DPI toPngAsync, got ${ticks}`);
    } finally {
      clearInterval(timer);
    }
  });
});

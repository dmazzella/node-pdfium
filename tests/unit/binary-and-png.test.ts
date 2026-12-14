import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import {
  DEFAULT_PDFIUM_BUILD,
  PDFIUM_ENV_VAR,
  extractTarGz,
  getPackageVendorDir,
  getPdfiumDownloadUrl,
  getPdfiumTarget,
  installVendorBinary,
  normalizeAsarPath,
  resolvePdfiumLibraryPath,
} from "../../src/binary.ts";
import { PdfBitmap } from "../../src/bitmap.ts";
import { PdfiumError } from "../../src/errors.ts";
import { OwnedHandle } from "../../src/lifetime.ts";
import { encodePng } from "../../src/png.ts";

/** Build a valid POSIX ustar `.tgz` archive buffer in memory for testing `extractTarGz`. */
function createTestTarGz(entries: ReadonlyArray<{ name: string; content: Buffer }>): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512);
    header.write(entry.name, 0, Math.min(entry.name.length, 100), "utf8");
    header.write("0000644\0", 100, "ascii");
    header.write("0000000\0", 108, "ascii");
    header.write("0000000\0", 116, "ascii");
    header.write(`${entry.content.length.toString(8).padStart(11, "0")}\0`, 124, "ascii");
    header.write("00000000000\0", 136, "ascii");
    header.write("        ", 148, "ascii");
    header[156] = 48; // '0' regular file
    header.write("ustar\0", 257, "ascii");
    header.write("00", 263, "ascii");
    let chksum = 0;
    for (let i = 0; i < 512; i++) chksum += header[i]!;
    header.write(`${chksum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
    blocks.push(header);
    if (entry.content.length > 0) {
      blocks.push(entry.content);
      const pad = (512 - (entry.content.length % 512)) % 512;
      if (pad > 0) blocks.push(Buffer.alloc(pad));
    }
  }
  blocks.push(Buffer.alloc(1024)); // EOF marker
  return zlib.gzipSync(Buffer.concat(blocks));
}

describe("binary target mapping, resolver & tar.gz extractor", () => {
  it("maps all 6 supported platform/arch targets and URLs accurately", () => {
    assert.equal(getPdfiumTarget("darwin", "arm64").libraryRelPath, "lib/libpdfium.dylib");
    assert.equal(getPdfiumTarget("darwin", "x64").assetName, "pdfium-mac-x64.tgz");
    assert.equal(getPdfiumTarget("linux", "x64").libraryRelPath, "lib/libpdfium.so");
    assert.equal(getPdfiumTarget("linux", "arm64").assetName, "pdfium-linux-arm64.tgz");
    assert.equal(getPdfiumTarget("win32", "x64").libraryRelPath, "bin/pdfium.dll");
    assert.equal(getPdfiumTarget("win32", "arm64").assetName, "pdfium-win-arm64.tgz");

    assert.throws(() => getPdfiumTarget("freebsd", "x64"), /Unsupported PDFium platform/);

    const target = getPdfiumTarget("linux", "x64");
    assert.equal(
      getPdfiumDownloadUrl(target, DEFAULT_PDFIUM_BUILD),
      `https://github.com/bblanchon/pdfium-binaries/releases/download/chromium%2F${DEFAULT_PDFIUM_BUILD}/pdfium-linux-x64.tgz`,
    );
    assert.equal(
      getPdfiumDownloadUrl(target, "latest"),
      "https://github.com/bblanchon/pdfium-binaries/releases/latest/download/pdfium-linux-x64.tgz",
    );
  });

  it("extracts valid .tgz archives with filtering and blocks path-traversal attacks", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "node-pdfium-tgz-"));
    try {
      const archive = createTestTarGz([
        { name: "lib/libpdfium.so", content: Buffer.from("ELF-FAKE-BINARY") },
        { name: "include/fpdfview.h", content: Buffer.from("// header") },
        { name: "VERSION", content: Buffer.from("BUILD=8206\n") },
      ]);
      const extracted = extractTarGz(archive, tmp, (p) => p === "lib/libpdfium.so" || p === "VERSION");
      assert.deepEqual(extracted.sort(), ["VERSION", "lib/libpdfium.so"]);
      assert.equal(fs.readFileSync(path.join(tmp, "lib", "libpdfium.so"), "utf8"), "ELF-FAKE-BINARY");
      assert.equal(fs.existsSync(path.join(tmp, "include", "fpdfview.h")), false);

      // Path traversal must be rejected
      const evilArchive = createTestTarGz([
        { name: "../escape.txt", content: Buffer.from("pwned") },
      ]);
      assert.throws(() => extractTarGz(evilArchive, tmp), /Unsafe tar entry path rejected/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("prioritizes explicit libraryPath > env var > searchDirs", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "node-pdfium-res-"));
    const prevEnv = process.env[PDFIUM_ENV_VAR];
    try {
      const libName =
        process.platform === "win32"
          ? "pdfium.dll"
          : process.platform === "darwin"
            ? "libpdfium.dylib"
            : "libpdfium.so";
      const subLibDir = path.join(tmp, "lib");
      fs.mkdirSync(subLibDir, { recursive: true });
      const fakeLib = path.join(subLibDir, libName);
      fs.writeFileSync(fakeLib, "fake");

      assert.equal(resolvePdfiumLibraryPath({ libraryPath: "/explicit/libpdfium.so" }), "/explicit/libpdfium.so");

      process.env[PDFIUM_ENV_VAR] = "/env/libpdfium.so";
      assert.equal(resolvePdfiumLibraryPath({ searchDirs: [tmp] }), "/env/libpdfium.so");

      delete process.env[PDFIUM_ENV_VAR];
      assert.equal(resolvePdfiumLibraryPath({ searchDirs: [tmp] }), fakeLib);
    } finally {
      if (prevEnv === undefined) delete process.env[PDFIUM_ENV_VAR];
      else process.env[PDFIUM_ENV_VAR] = prevEnv;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("supports Electron resourcesPath lookup and .asar -> .asar.unpacked rewriting", () => {
    assert.equal(
      normalizeAsarPath("/Applications/App.app/Contents/Resources/app.asar/vendor/pdfium/lib/libpdfium.dylib"),
      "/Applications/App.app/Contents/Resources/app.asar.unpacked/vendor/pdfium/lib/libpdfium.dylib",
    );
    assert.equal(
      normalizeAsarPath("C:\\App\\resources\\app.asar\\vendor\\pdfium\\bin\\pdfium.dll"),
      "C:\\App\\resources\\app.asar.unpacked\\vendor\\pdfium\\bin\\pdfium.dll",
    );
    assert.equal(
      normalizeAsarPath("/Applications/App.app/Contents/Resources/app.asar.unpacked/vendor/pdfium/lib/libpdfium.dylib"),
      "/Applications/App.app/Contents/Resources/app.asar.unpacked/vendor/pdfium/lib/libpdfium.dylib",
    );

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "node-pdfium-electron-"));
    const prevEnv = process.env[PDFIUM_ENV_VAR];
    try {
      delete process.env[PDFIUM_ENV_VAR];
      const platArch = `${process.platform}-${process.arch}`;
      const libName =
        process.platform === "win32"
          ? "pdfium.dll"
          : process.platform === "darwin"
            ? "libpdfium.dylib"
            : "libpdfium.so";

      // 1. Packaged resourcesPath wins over local cwd/vendor
      const resDir = path.join(tmp, "Resources");
      const cwdDir = path.join(tmp, "cwd");
      const resLib = path.join(resDir, "pdfium", platArch, "lib", libName);
      const cwdLib = path.join(cwdDir, "vendor", "pdfium", platArch, "lib", libName);
      fs.mkdirSync(path.dirname(resLib), { recursive: true });
      fs.mkdirSync(path.dirname(cwdLib), { recursive: true });
      fs.writeFileSync(resLib, "from-resources");
      fs.writeFileSync(cwdLib, "from-cwd");

      assert.equal(
        resolvePdfiumLibraryPath({ resourcesPath: resDir, cwd: cwdDir, cacheDir: path.join(tmp, "empty-cache") }),
        resLib,
      );

      // 2. Fallback to app.asar.unpacked/vendor/pdfium inside resourcesPath
      fs.rmSync(path.join(resDir, "pdfium"), { recursive: true, force: true });
      const unpackedVendorLib = path.join(resDir, "app.asar.unpacked", "vendor", "pdfium", platArch, "lib", libName);
      fs.mkdirSync(path.dirname(unpackedVendorLib), { recursive: true });
      fs.writeFileSync(unpackedVendorLib, "from-unpacked");

      assert.equal(
        resolvePdfiumLibraryPath({ resourcesPath: resDir, cwd: cwdDir, cacheDir: path.join(tmp, "empty-cache") }),
        unpackedVendorLib,
      );

      // 3. Probing a searchDir inside app.asar automatically resolves app.asar.unpacked
      const inAsarDir = path.join(resDir, "app.asar", "vendor", "pdfium", platArch);
      assert.equal(
        resolvePdfiumLibraryPath({ searchDirs: [inAsarDir], resourcesPath: "", cwd: cwdDir }),
        unpackedVendorLib,
      );

      // 4. Explicit libraryPath pointing inside app.asar rewrites to app.asar.unpacked when present
      const inAsarLib = path.join(resDir, "app.asar", "vendor", "pdfium", platArch, "lib", libName);
      assert.equal(resolvePdfiumLibraryPath({ libraryPath: inAsarLib }), unpackedVendorLib);

      // 5. A library present ONLY inside an un-unpacked .asar directory is never returned by searchDirs
      const onlyAsarDir = path.join(tmp, "only.asar", "pdfium");
      const onlyAsarLib = path.join(onlyAsarDir, "lib", libName);
      fs.mkdirSync(path.dirname(onlyAsarLib), { recursive: true });
      fs.writeFileSync(onlyAsarLib, "cannot-dlopen-in-asar");
      assert.equal(
        resolvePdfiumLibraryPath({
          searchDirs: [onlyAsarDir],
          resourcesPath: "",
          packageRoot: "",
          cwd: cwdDir,
        }),
        cwdLib,
      );

      // 6. Self-contained packageRoot vendor lookup wins over cwd/cache and rewrites .asar -> .asar.unpacked
      const fakePkgRoot = path.join(tmp, "app.asar", "node_modules", "@node-ctypes", "pdfium");
      const unpackedPkgVendorDir = getPackageVendorDir(
        process.platform,
        process.arch,
        normalizeAsarPath(fakePkgRoot),
      );
      const unpackedPkgLib = path.join(unpackedPkgVendorDir, "lib", libName);
      fs.mkdirSync(path.dirname(unpackedPkgLib), { recursive: true });
      fs.writeFileSync(unpackedPkgLib, "from-pkg-vendor");
      assert.equal(
        resolvePdfiumLibraryPath({
          resourcesPath: "",
          packageRoot: fakePkgRoot,
          cwd: cwdDir,
          cacheDir: path.join(tmp, "empty-cache"),
        }),
        unpackedPkgLib,
      );
    } finally {
      if (prevEnv === undefined) delete process.env[PDFIUM_ENV_VAR];
      else process.env[PDFIUM_ENV_VAR] = prevEnv;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("installVendorBinary populates self-contained vendor dir from local OS cache without network", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "node-pdfium-vendor-"));
    try {
      const target = getPdfiumTarget();
      const platArch = `${target.platform}-${target.arch}`;
      const cacheRoot = path.join(tmp, "cache");
      const cachedDir = path.join(cacheRoot, `chromium-${DEFAULT_PDFIUM_BUILD}`, platArch);
      const cachedLib = path.join(cachedDir, target.libraryRelPath);
      fs.mkdirSync(path.dirname(cachedLib), { recursive: true });
      fs.writeFileSync(cachedLib, "CACHED-PDFIUM-BYTES");
      fs.writeFileSync(path.join(cachedDir, "VERSION"), "BUILD=8206\n");
      fs.writeFileSync(path.join(cachedDir, "LICENSE"), "BSD-3-Clause\n");

      const vendorDest = path.join(tmp, "pkg-vendor", platArch);
      const res = await installVendorBinary({
        cacheDir: cacheRoot,
        destDir: vendorDest,
      });

      assert.equal(res.cached, true);
      assert.equal(res.destDir, vendorDest);
      assert.equal(fs.readFileSync(res.libraryPath, "utf8"), "CACHED-PDFIUM-BYTES");
      assert.equal(fs.readFileSync(path.join(vendorDest, "VERSION"), "utf8"), "BUILD=8206\n");
      assert.equal(fs.readFileSync(path.join(vendorDest, "LICENSE"), "utf8"), "BSD-3-Clause\n");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("PNG encoder, PdfBitmap conversions & OwnedHandle lifetime tree", () => {
  it("encodes valid PNG (RGBA, RGB, Gray) and PPM with pixel round-trip verification", () => {
    // 2x2 RGBA image: red, green, blue, white
    const rgba = Buffer.from([
      255, 0, 0, 255,   0, 255, 0, 255,
      0, 0, 255, 255,   255, 255, 255, 255,
    ]);
    const bmp = new PdfBitmap(2, 2, "RGBA", rgba);
    const png = bmp.toPng();
    assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    assert.equal(png.subarray(12, 16).toString("ascii"), "IHDR");
    assert.equal(png.readUInt32BE(16), 2); // width
    assert.equal(png.readUInt32BE(20), 2); // height
    assert.equal(png[24], 8); // bit depth
    assert.equal(png[25], 6); // RGBA color type

    // Extract IDAT payload and inflate to verify exact scanlines
    const idatLen = png.readUInt32BE(33);
    assert.equal(png.subarray(37, 41).toString("ascii"), "IDAT");
    const raw = zlib.inflateSync(png.subarray(41, 41 + idatLen));
    assert.equal(raw[0], 0); // filter 0 on row 0
    assert.deepEqual([...raw.subarray(1, 9)], [...rgba.subarray(0, 8)]);
    assert.equal(raw[9], 0); // filter 0 on row 1
    assert.deepEqual([...raw.subarray(10, 18)], [...rgba.subarray(8, 16)]);

    // BGRA -> RGBA conversion
    const bgra = Buffer.from([
      0, 0, 255, 255,   0, 255, 0, 255,
      255, 0, 0, 255,   255, 255, 255, 255,
    ]);
    const bmpBgra = new PdfBitmap(2, 2, "BGRA", bgra);
    assert.deepEqual(bmpBgra.toRgba(), rgba);
    assert.deepEqual(bmpBgra.toPng(), png);

    // Grayscale PNG (colorType 0) & RGB PNG (colorType 2)
    const grayPng = encodePng(Buffer.from([0, 128, 255, 64]), 2, 2, 1);
    assert.equal(grayPng[25], 0);
    const rgbPng = encodePng(Buffer.from([1, 2, 3, 4, 5, 6]), 2, 1, 3);
    assert.equal(rgbPng[25], 2);

    // PPM P6 header check
    const ppm = bmp.toPpm();
    assert.ok(ppm.toString("ascii", 0, 11).startsWith("P6\n2 2\n255\n"));
  });

  it("closes child handles in reverse dependency order and throws PdfiumError on use-after-close", () => {
    const order: string[] = [];
    class MockHandle extends OwnedHandle {
      readonly label: string;
      constructor(label: string, parent?: OwnedHandle) {
        super(parent);
        this.label = label;
      }
      use(): string {
        this.assertOpen("use");
        return this.label;
      }
      protected release(): void {
        order.push(this.label);
      }
    }

    const lib = new MockHandle("lib");
    const doc = new MockHandle("doc", lib);
    const page = new MockHandle("page", doc);
    const text = new MockHandle("text", page);

    assert.equal(text.use(), "text");
    lib.close();
    // Must tear down leaf -> parent -> root
    assert.deepEqual(order, ["text", "page", "doc", "lib"]);
    assert.equal(text.closed, true);
    assert.equal(page.closed, true);
    assert.equal(doc.closed, true);
    assert.equal(lib.closed, true);

    // Double close is idempotent
    lib.close();
    assert.deepEqual(order, ["text", "page", "doc", "lib"]);

    // Use-after-close throws structured PdfiumError
    assert.throws(() => page.use(), (err: unknown) => {
      assert.ok(err instanceof PdfiumError);
      assert.equal(err.codeName, "PDFIUM_ERR_LIFECYCLE");
      return true;
    });
  });
});

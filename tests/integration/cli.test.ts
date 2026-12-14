import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PdfiumLibrary, runCli } from "../../src/index.ts";
import {
  createFormImagePdfFixture,
  createRichTestPdf,
  createSignedPdfFixture,
} from "../helpers/pdf-fixtures.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

async function execCli(args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, {
    cwd,
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
  });
  return { code, stdout: out.join("\n"), stderr: err.join("\n") };
}

describe("pdfium CLI end-to-end integration", { concurrency: 1 }, () => {
  it("runs info, render, text, search, toc, signatures, extract-images, attachments, arrange, tile & bin/pdfium.js", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "node-pdfium-cli-"));
    try {
      const richPath = path.join(tmpDir, "rich.pdf");
      const signedPath = path.join(tmpDir, "signed.pdf");
      const imgPath = path.join(tmpDir, "images.pdf");
      const attPath = path.join(tmpDir, "with-attachment.pdf");

      fs.writeFileSync(richPath, createRichTestPdf());
      fs.writeFileSync(signedPath, createSignedPdfFixture());
      fs.writeFileSync(imgPath, createFormImagePdfFixture());

      // Create a PDF containing an embedded attachment for the `attachments` command
      {
        using pdfium = PdfiumLibrary.init({ cwd: repoRoot });
        using doc = pdfium.openDocument(createRichTestPdf());
        doc.addAttachment("notes.txt", Buffer.from("Attached note body"), {
          description: "Test note",
        });
        doc.saveToFile(attPath);
      }

      // 1. info --json (with --streaming)
      const infoRes = await execCli(["info", richPath, "--json", "--streaming"], repoRoot);
      assert.equal(infoRes.code, 0, infoRes.stderr);
      const info = JSON.parse(infoRes.stdout);
      assert.equal(info.pages, 2);
      assert.equal(info.metadata.title, "Node PDFium Test Document");

      // 2. render (PNG with --crop and --rotation)
      const renderDir = path.join(tmpDir, "rendered");
      const renderRes = await execCli(
        ["render", richPath, "-o", renderDir, "--pages", "1", "--dpi", "72", "--rotation", "90", "--crop", "10,10,10,10"],
        repoRoot,
      );
      assert.equal(renderRes.code, 0, renderRes.stderr);
      const pngPath = path.join(renderDir, "page-1.png");
      assert.ok(fs.existsSync(pngPath));
      const pngBytes = fs.readFileSync(pngPath);
      assert.equal(pngBytes[0], 0x89);
      assert.equal(pngBytes[1], 0x50);

      // 3. text
      const textRes = await execCli(["text", richPath, "--pages", "2"], repoRoot);
      assert.equal(textRes.code, 0, textRes.stderr);
      assert.ok(textRes.stdout.includes("Second Page Content"));

      // 4. search --json
      const searchRes = await execCli(["search", richPath, "PDFium", "--case", "--json"], repoRoot);
      assert.equal(searchRes.code, 0, searchRes.stderr);
      const hits = JSON.parse(searchRes.stdout);
      assert.equal(hits.length, 2);

      // 5. toc --json
      const tocRes = await execCli(["toc", richPath, "--json"], repoRoot);
      assert.equal(tocRes.code, 0, tocRes.stderr);
      const toc = JSON.parse(tocRes.stdout);
      assert.equal(toc.length, 2);
      assert.equal(toc[0].title, "Chapter 1");

      // 6. signatures --json
      const sigRes = await execCli(["signatures", signedPath, "--json"], repoRoot);
      assert.equal(sigRes.code, 0, sigRes.stderr);
      const sigJson = JSON.parse(sigRes.stdout);
      assert.equal(sigJson.signatures.length, 1);
      assert.equal(sigJson.widgets.length, 1);

      // 7. extract-images
      const extImgDir = path.join(tmpDir, "imgs");
      const imgRes = await execCli(["extract-images", imgPath, "-o", extImgDir], repoRoot);
      assert.equal(imgRes.code, 0, imgRes.stderr);
      assert.ok(fs.existsSync(path.join(extImgDir, "img-p1-1.jpg")));
      assert.ok(fs.existsSync(path.join(extImgDir, "img-p1-2.jpg")));

      // 8. attachments list + --extract
      const attListRes = await execCli(["attachments", attPath, "--json"], repoRoot);
      assert.equal(attListRes.code, 0, attListRes.stderr);
      const attList = JSON.parse(attListRes.stdout);
      assert.equal(attList.length, 1);
      assert.equal(attList[0].name, "notes.txt");

      const attOutDir = path.join(tmpDir, "atts");
      const attExtRes = await execCli(["attachments", attPath, "--extract", attOutDir], repoRoot);
      assert.equal(attExtRes.code, 0, attExtRes.stderr);
      assert.equal(fs.readFileSync(path.join(attOutDir, "notes.txt"), "utf8"), "Attached note body");

      // 9. arrange / merge
      const arrangedPath = path.join(tmpDir, "arranged.pdf");
      const arrRes = await execCli(
        ["arrange", richPath, "-o", arrangedPath, "--pages", "2,1,2", "--file-version", "17"],
        repoRoot,
      );
      assert.equal(arrRes.code, 0, arrRes.stderr);
      const arrInfo = await execCli(["info", arrangedPath, "--json"], repoRoot);
      assert.equal(JSON.parse(arrInfo.stdout).pages, 3);

      // 10. tile (2x1 landscape A4)
      const tiledPath = path.join(tmpDir, "tiled.pdf");
      const tileRes = await execCli(
        ["tile", richPath, "-o", tiledPath, "--cols", "2", "--rows", "1", "--paper", "a4", "--landscape"],
        repoRoot,
      );
      assert.equal(tileRes.code, 0, tileRes.stderr);
      const tileInfo = await execCli(["info", tiledPath, "--json"], repoRoot);
      const tileJson = JSON.parse(tileInfo.stdout);
      assert.equal(tileJson.pages, 1);
      assert.ok(tileJson.pageSizes[0].width > tileJson.pageSizes[0].height);

      // 11. Real subprocess execution of bin/pdfium.js
      const binRes = spawnSync(process.execPath, [path.join(repoRoot, "bin/pdfium.js"), "info", richPath, "--json"], {
        cwd: repoRoot,
        encoding: "utf8",
      });
      assert.equal(binRes.status, 0, binRes.stderr);
      assert.equal(JSON.parse(binRes.stdout).pages, 2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

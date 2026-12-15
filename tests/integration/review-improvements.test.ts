import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import {
  AsyncPdfium,
  PdfiumError,
  PdfiumLibrary,
} from "../../src/index.ts";
import {
  createFormImagePdfFixture,
  createRichTestPdf,
} from "../helpers/pdf-fixtures.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("node-pdfium review improvements (runtime guard, leak fix, native stream, PNG async, priority/abort/limits)", { concurrency: 1 }, () => {
  it("enforces a single active PDFium runtime per process across sync and async modes", async () => {
    // 1. Concurrent AsyncPdfium.create calls allow only one winner
    const concurrent = await Promise.allSettled([
      AsyncPdfium.create({ cwd: repoRoot }),
      AsyncPdfium.create({ cwd: repoRoot }),
    ]);
    const fulfilled = concurrent.filter((r) => r.status === "fulfilled");
    const rejected = concurrent.filter((r) => r.status === "rejected");
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.ok(
      rejected[0]!.reason instanceof PdfiumError &&
        rejected[0]!.reason.codeName === "PDFIUM_ERR_RUNTIME_ACTIVE",
    );

    const activeAsync = (fulfilled[0] as PromiseFulfilledResult<AsyncPdfium>).value;
    try {
      // 2. Sync init blocked while async is active
      assert.throws(
        () => PdfiumLibrary.init({ cwd: repoRoot }),
        (err: unknown) =>
          err instanceof PdfiumError && err.codeName === "PDFIUM_ERR_RUNTIME_ACTIVE",
      );
      // 3. Second async init blocked while async is active
      await assert.rejects(
        () => AsyncPdfium.create({ cwd: repoRoot }),
        (err: unknown) =>
          err instanceof PdfiumError && err.codeName === "PDFIUM_ERR_RUNTIME_ACTIVE",
      );
    } finally {
      await activeAsync.close();
    }

    // 4. Sync runtime works after async close, and blocks async while open
    const syncLib = PdfiumLibrary.init({ cwd: repoRoot });
    try {
      await assert.rejects(
        () => AsyncPdfium.create({ cwd: repoRoot }),
        (err: unknown) =>
          err instanceof PdfiumError && err.codeName === "PDFIUM_ERR_RUNTIME_ACTIVE",
      );
    } finally {
      syncLib.close();
    }
  });

  it("closes loaded FPDF_PAGE handles when renderPage() fails validation (dpi <= 0 / negative crop)", async () => {
    await using pdfium = await AsyncPdfium.create({ cwd: repoRoot });
    await using doc = await pdfium.openDocument(createRichTestPdf());

    // Spy on ExecutorBindings FPDF_LoadPage / FPDF_ClosePage via doc._fn Proxy
    const origFn = (doc as unknown as { _fn: Record<string, unknown> })._fn;
    let loadCount = 0;
    let closeCount = 0;
    const spiedFn = new Proxy(origFn, {
      get(target, prop, receiver) {
        if (prop === "FPDF_LoadPage") {
          const orig = Reflect.get(target, prop, receiver) as (
            d: unknown,
            idx: number,
          ) => Promise<unknown>;
          return async (d: unknown, idx: number) => {
            const page = await orig(d, idx);
            if (page) loadCount++;
            return page;
          };
        }
        if (prop === "FPDF_ClosePage") {
          const orig = Reflect.get(target, prop, receiver) as (p: unknown) => Promise<void>;
          return async (p: unknown) => {
            closeCount++;
            return orig(p);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    (doc as unknown as { _fn: Record<string, unknown> })._fn = spiedFn;

    try {
      await assert.rejects(() => doc.renderPage(0, { dpi: 0 }), PdfiumError);
      await assert.rejects(() => doc.renderPage(0, { crop: { left: -10 } }), PdfiumError);
      assert.equal(loadCount, 2);
      assert.equal(closeCount, 2, `FPDF_Page leaked: load=${loadCount}, close=${closeCount}`);
    } finally {
      (doc as unknown as { _fn: Record<string, unknown> })._fn = origFn;
    }
  });

  it("opens disk files natively in openFileStream() with Unicode paths and zero JS readSync callbacks", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pdfium-unicode-"));
    const pdfBytes = createRichTestPdf();
    const asciiPath = path.join(tmpDir, "native-stream.pdf");
    const unicodePath = path.join(tmpDir, "café-€-日本語.pdf");
    fs.writeFileSync(asciiPath, pdfBytes);
    fs.writeFileSync(unicodePath, pdfBytes);

    const origReadSync = fs.readSync;
    let readSyncCalls = 0;
    (fs as { readSync: typeof fs.readSync }).readSync = ((
      ...args: Parameters<typeof fs.readSync>
    ) => {
      readSyncCalls++;
      return origReadSync(...args);
    }) as typeof fs.readSync;

    try {
      await using pdfium = await AsyncPdfium.create({ cwd: repoRoot });

      // ASCII path uses native FPDF_LoadDocument with zero JS readSync callbacks on all OSes
      {
        await using asciiDoc = await pdfium.openFile(asciiPath, { streaming: true });
        assert.equal(await asciiDoc.getPageCount(), 2);
        const text = await asciiDoc.extractText(0);
        assert.ok(text.includes("Hello @node-ctypes/pdfium!"));
        const bmp = await asciiDoc.renderPage(0, { scale: 0.5 });
        assert.ok(bmp.width > 0 && bmp.height > 0);
        assert.equal(readSyncCalls, 0);
      }

      // Unicode path works on all OSes (with automatic FPDF_LoadCustomDocument fallback on Windows non-UTF-8 ANSI codepages)
      readSyncCalls = 0;
      await using unicodeDoc = await pdfium.openFile(unicodePath, { streaming: true });
      assert.equal(await unicodeDoc.getPageCount(), 2);
      const text = await unicodeDoc.extractText(0);
      assert.ok(text.includes("Hello @node-ctypes/pdfium!"));
      const bmp = await unicodeDoc.renderPage(0, { scale: 0.5 });
      assert.ok(bmp.width > 0 && bmp.height > 0);
      if (process.platform !== "win32") {
        assert.equal(readSyncCalls, 0);
      }
    } finally {
      (fs as { readSync: typeof fs.readSync }).readSync = origReadSync;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("schedules high-priority renders ahead of low-priority, supports AbortSignal cancellation, and enforces maxPendingRenderBytes", async () => {
    // 1. Priority & AbortSignal
    await using pdfium = await AsyncPdfium.create({ cwd: repoRoot });
    await using doc = await pdfium.openDocument(createRichTestPdf());

    // Pre-aborted render fails before queueing
    const preAc = new AbortController();
    preAc.abort();
    await assert.rejects(
      () => doc.renderPage(0, { signal: preAc.signal }),
      (err: unknown) => err instanceof PdfiumError && err.codeName === "PDFIUM_ERR_ABORTED",
    );

    const completionOrder: string[] = [];
    // Warm up and occupy executor with an initial high-res task
    const blocker = doc.renderPage(0, { dpi: 180 }).then(() => {
      completionOrder.push("blocker");
    });

    const lowAc = new AbortController();
    const low1 = doc
      .renderPage(0, { scale: 0.5, priority: "low" })
      .then(() => {
        completionOrder.push("low1");
      });
    const lowAborted = doc.renderPage(0, {
      scale: 0.5,
      priority: "low",
      signal: lowAc.signal,
    });
    const low2 = doc
      .renderPage(1, { scale: 0.5, priority: "low" })
      .then(() => {
        completionOrder.push("low2");
      });
    const high1 = doc
      .renderPage(0, { scale: 0.5, priority: "high" })
      .then(() => {
        completionOrder.push("high1");
      });

    // Abort lowAborted while queued
    lowAc.abort();
    await assert.rejects(
      () => lowAborted,
      (err: unknown) => err instanceof PdfiumError && err.codeName === "PDFIUM_ERR_ABORTED",
    );

    await Promise.all([blocker, low1, low2, high1]);
    assert.deepEqual(completionOrder, ["blocker", "high1", "low1", "low2"]);
    assert.equal(pdfium.pendingCount, 0);
    assert.equal(pdfium.pendingRenderBytes, 0);
    await pdfium.close();

    // 2. maxPendingRenderBytes backpressure (1 Letter @ 300 DPI RGBA = ~32.1 MiB)
    await using cappedPdfium = await AsyncPdfium.create({
      cwd: repoRoot,
      maxPendingRenderBytes: 40 * 1024 * 1024,
    });
    await using cappedDoc = await cappedPdfium.openDocument(createRichTestPdf());
    await cappedDoc.getPageSize(0); // populate page size cache

    const first = cappedDoc.renderPage(0, { dpi: 300, format: "RGBA" });
    await assert.rejects(
      () => cappedDoc.renderPage(0, { dpi: 300, format: "RGBA" }),
      (err: unknown) =>
        err instanceof PdfiumError && err.codeName === "PDFIUM_ERR_QUEUE_LIMIT",
    );
    const bmp = await first;
    assert.equal(bmp.width, 2550);
    assert.equal(bmp.height, 3300);
    assert.equal(cappedPdfium.pendingRenderBytes, 0);

    // Next render succeeds once bytes are released
    const second = await cappedDoc.renderPage(0, { dpi: 300, format: "RGBA" });
    assert.equal(second.width, 2550);
  });

  it("compresses decoded images in extractPageImages({ preferRaw: false }) off the PDFium queue", async () => {
    await using pdfium = await AsyncPdfium.create({ cwd: repoRoot });
    await using doc = await pdfium.openDocument(createFormImagePdfFixture());
    const extracted = await doc.extractPageImages(0, { preferRaw: false, maxDepth: 2 });
    assert.equal(extracted.length, 2);
    for (const img of extracted) {
      assert.equal(img.format, "png");
      assert.deepEqual(
        [...img.data.subarray(0, 8)],
        [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
      );
    }
  });

  it("enforces runtime guard across worker_threads (spawned before and after main import)", async () => {
    const guardHref = pathToFileURL(path.join(repoRoot, "src", "runtime-guard.ts")).href;
    const workerCode = `
      import { parentPort } from "node:worker_threads";
      import { acquirePdfiumRuntime, getActivePdfiumRuntimeKind, releasePdfiumRuntime } from ${JSON.stringify(guardHref)};
      parentPort.on("message", (msg) => {
        try {
          if (msg.cmd === "probe") {
            const kind = getActivePdfiumRuntimeKind();
            try {
              const tok = acquirePdfiumRuntime("async", "workerProbe");
              releasePdfiumRuntime(tok);
              parentPort.postMessage({ ok: true, acquired: true, activeKind: kind });
            } catch (err) {
              parentPort.postMessage({
                ok: true,
                acquired: false,
                activeKind: kind,
                codeName: err?.codeName ?? null,
              });
            }
          }
        } catch (err) {
          parentPort.postMessage({ ok: false, error: String(err) });
        }
      });
    `;

    // Spawn worker BEFORE AsyncPdfium.create()
    const preWorker = new Worker(workerCode, { eval: true });
    const askWorker = (w: Worker) =>
      new Promise<{ ok: boolean; acquired?: boolean; activeKind?: string | null; codeName?: string | null }>((resolve, reject) => {
        w.once("message", resolve);
        w.once("error", reject);
        w.postMessage({ cmd: "probe" });
      });

    try {
      await using pdfium = await AsyncPdfium.create({ cwd: repoRoot });
      const postWorker = new Worker(workerCode, { eval: true });
      try {
        const preRes = await askWorker(preWorker);
        assert.equal(preRes.ok, true);
        assert.equal(preRes.acquired, false);
        assert.equal(preRes.activeKind, "async");
        assert.equal(preRes.codeName, "PDFIUM_ERR_RUNTIME_ACTIVE");

        const postRes = await askWorker(postWorker);
        assert.equal(postRes.ok, true);
        assert.equal(postRes.acquired, false);
        assert.equal(postRes.activeKind, "async");
        assert.equal(postRes.codeName, "PDFIUM_ERR_RUNTIME_ACTIVE");
      } finally {
        await postWorker.terminate();
      }
      await pdfium.close();

      // Once main closes its runtime, worker can acquire and release cleanly
      const afterClose = await askWorker(preWorker);
      assert.equal(afterClose.ok, true);
      assert.equal(afterClose.activeKind, null);
      assert.equal(afterClose.acquired, true);
    } finally {
      await preWorker.terminate();
    }
  });

  it("allows cold-cache small thumbnail under tight maxPendingRenderBytes while still rejecting oversized cold-cache renders", async () => {
    await using pdfium = await AsyncPdfium.create({
      cwd: repoRoot,
      maxPendingRenderBytes: 100_000,
    });
    await using doc = await pdfium.openDocument(createRichTestPdf());

    // Cold page-size cache: width=80 thumbnail on Letter page is 80x104 RGBA = 33,280 bytes <= 100,000
    const thumb = await doc.renderPage(0, { width: 80, format: "RGBA" });
    assert.equal(thumb.width, 80);
    assert.equal(thumb.height, 104);
    assert.equal(pdfium.pendingRenderBytes, 0);

    // Cold page-size cache on page 1 at scale=1 (612x792x4 = 1,939,392 bytes > 100,000) must reject cleanly
    await assert.rejects(
      () => doc.renderPage(1, { scale: 1, format: "RGBA" }),
      (err: unknown) => err instanceof PdfiumError && err.codeName === "PDFIUM_ERR_QUEUE_LIMIT",
    );
    assert.equal(pdfium.pendingRenderBytes, 0);
  });
});

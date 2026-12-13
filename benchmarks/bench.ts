import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { AsyncPdfium, PdfiumLibrary } from "../src/index.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function createDense20PagePdf(): Buffer {
  const numPages = 20;
  const objects: string[] = [];
  const kidRefs = Array.from({ length: numPages }, (_, p) => `${4 + p * 2} 0 R`);
  objects.push("<< /Type /Catalog /Pages 2 0 R >>");
  objects.push(`<< /Type /Pages /Kids [${kidRefs.join(" ")}] /Count ${numPages} >>`);
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");

  for (let p = 0; p < numPages; p++) {
    const streamObjIdx = 5 + p * 2;
    const lines: string[] = [
      "q",
      "0.92 0.95 1.0 rg 36 740 540 36 re f",
      "0.1 0.3 0.7 RG 1.5 w 36 740 540 36 re S",
      "0.85 0.85 0.85 RG 0.5 w",
    ];
    for (let g = 0; g < 12; g++) {
      lines.push(`36 ${100 + g * 50} m 576 ${100 + g * 50} l S`);
    }
    lines.push("Q", "BT", "/F1 16 Tf 0 0 0 rg 48 752 Td");
    lines.push(`(Benchmark Report - Page ${p + 1} of ${numPages} - @node-ctypes/pdfium) Tj`);
    lines.push("/F1 10 Tf 0 -32 Td 14 TL");
    for (let l = 0; l < 42; l++) {
      lines.push(
        `(Line ${String(l + 1).padStart(2, "0")}: The quick brown fox jumps over the lazy dog. PDFium benchmark token #${p * 100 + l}.) Tj T*`,
      );
    }
    lines.push("ET");
    const stream = lines.join("\n");
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${streamObjIdx} 0 R >>`,
    );
    objects.push(`<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream`);
  }

  let out = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(out, "latin1"));
    out += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefPos = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    out += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

function summarize(name: string, times: number[]): void {
  const sorted = [...times].sort((a, b) => a - b);
  const med = sorted[Math.floor(sorted.length / 2)]!;
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]!;
  const ops = 1000 / med;
  console.log(
    `${name.padEnd(42)} | med ${med.toFixed(2).padStart(7)} ms | p95 ${p95.toFixed(2).padStart(7)} ms | ${ops.toFixed(1).padStart(7)} ops/s`,
  );
}

function benchSync(name: string, iters: number, warmup: number, fn: () => void): void {
  for (let i = 0; i < warmup; i++) fn();
  const times: number[] = [];
  for (let i = 0; i < iters; i++) {
    const t0 = performance.now();
    fn();
    times.push(performance.now() - t0);
  }
  summarize(name, times);
}

async function benchAsync(name: string, iters: number, warmup: number, fn: () => Promise<void>): Promise<void> {
  for (let i = 0; i < warmup; i++) await fn();
  const times: number[] = [];
  for (let i = 0; i < iters; i++) {
    const t0 = performance.now();
    await fn();
    times.push(performance.now() - t0);
  }
  summarize(name, times);
}

async function measureEventLoopStall(label: string, work: () => Promise<void>): Promise<void> {
  let maxGap = 0;
  let ticks = 0;
  let last = performance.now();
  const id = setInterval(() => {
    const now = performance.now();
    const gap = now - last;
    if (gap > maxGap) maxGap = gap;
    last = now;
    ticks++;
  }, 2);
  await new Promise((r) => setTimeout(r, 10));
  last = performance.now();
  maxGap = 0;
  ticks = 0;
  const t0 = performance.now();
  await work();
  await new Promise((r) => setTimeout(r, 5));
  const elapsed = performance.now() - t0 - 5;
  clearInterval(id);
  console.log(
    `${label.padEnd(32)} | total ${elapsed.toFixed(1).padStart(6)} ms | max stall ${maxGap.toFixed(1).padStart(6)} ms | 2ms ticks: ${ticks}`,
  );
}

const pdf = createDense20PagePdf();
console.log(
  `@node-ctypes/pdfium benchmark — Node ${process.version}, ${os.cpus()[0]?.model ?? "CPU"} (${os.cpus().length} cores), ${process.platform}-${process.arch}, mirror=${process.env.NODE_CTYPES_NO_EXTERNAL_BUFFERS === "1" ? "ON" : "OFF"}\n`,
);

// 1. Sync benchmarks
{
  using pdfium = PdfiumLibrary.init({ cwd: repoRoot });
  benchSync("Open + Metadata (20p)", 50, 5, () => {
    using d = pdfium.openDocument(pdf);
    void d.pageCount;
    void d.getMetadata();
  });

  using doc = pdfium.openDocument(pdf);
  using p0 = doc.getPage(0);

  benchSync("Render 72 DPI RGBA (612x792)", 25, 3, () => {
    p0.render({ dpi: 72, format: "RGBA" });
  });
  benchSync("Render 150 DPI RGBA (1275x1650)", 20, 3, () => {
    p0.render({ dpi: 150, format: "RGBA" });
  });
  benchSync("Render 150 DPI BGRA (1275x1650)", 20, 3, () => {
    p0.render({ dpi: 150, format: "BGRA" });
  });
  benchSync("Render 300 DPI RGBA (2550x3300)", 10, 2, () => {
    p0.render({ dpi: 300, format: "RGBA" });
  });
  benchSync("Render 150 DPI + PNG (level 1)", 15, 2, () => {
    p0.render({ dpi: 150, format: "RGBA" }).toPng({ compressionLevel: 1 });
  });
  benchSync("Text Extraction (20 pages)", 20, 3, () => {
    for (let i = 0; i < 20; i++) {
      using p = doc.getPage(i);
      p.getText();
    }
  });
  benchSync("Full-Text Search (20 pages)", 20, 3, () => {
    for (let i = 0; i < 20; i++) {
      using p = doc.getPage(i);
      p.search("PDFium", { matchCase: true });
    }
  });
  benchSync("Save 20-page PDF (sync)", 20, 3, () => {
    doc.save();
  });

  console.log("");
  await measureEventLoopStall("Sync 20p @ 150 DPI", async () => {
    for (let i = 0; i < 20; i++) {
      using p = doc.getPage(i);
      p.render({ dpi: 150, format: "RGBA" });
    }
  });
}

// 2. Dedicated-thread Executor benchmarks
{
  await using asyncPdfium = await AsyncPdfium.create({ cwd: repoRoot });
  await using doc = await asyncPdfium.openDocument(pdf);

  await measureEventLoopStall("AsyncPdfium Executor 20p @ 150", async () => {
    await Promise.all(Array.from({ length: 20 }, (_, i) => doc.renderPage(i, { dpi: 150, format: "RGBA" })));
  });

  console.log("");
  await benchAsync("Executor Render 150 DPI RGBA", 20, 3, async () => {
    await doc.renderPage(0, { dpi: 150, format: "RGBA" });
  });
  await benchAsync("Executor Text Extract (20p)", 15, 2, async () => {
    await Promise.all(Array.from({ length: 20 }, (_, i) => doc.extractText(i)));
  });
  await benchAsync("Executor Save 20-page PDF", 15, 2, async () => {
    await doc.save();
  });
}

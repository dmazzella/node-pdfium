#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const skipVal = (process.env.PDFIUM_SKIP_DOWNLOAD ?? "").trim().toLowerCase();
if (skipVal === "1" || skipVal === "true" || skipVal === "yes") {
  process.exit(0);
}

const explicitPath = (process.env.PDFIUM_LIBRARY_PATH ?? "").trim();
if (explicitPath) {
  try {
    if (fs.statSync(explicitPath).isFile()) {
      process.exit(0);
    }
  } catch {
    // Explicit path does not exist yet; continue to vendor install.
  }
}

const distBinaryPath = fileURLToPath(new URL("../dist/binary.js", import.meta.url));
if (!fs.existsSync(distBinaryPath)) {
  // Fresh git clone of the source repo before `npm run build` has run.
  process.exit(0);
}

const strict =
  (process.env.PDFIUM_STRICT_POSTINSTALL ?? "").trim().toLowerCase() === "1" ||
  (process.env.PDFIUM_STRICT_POSTINSTALL ?? "").trim().toLowerCase() === "true";

try {
  const { DEFAULT_PDFIUM_BUILD, installVendorBinary } = await import(
    new URL("../dist/binary.js", import.meta.url).href
  );
  const build = (process.env.PDFIUM_BUILD ?? DEFAULT_PDFIUM_BUILD).trim() || DEFAULT_PDFIUM_BUILD;
  const result = await installVendorBinary({ build });
  const rel = path.relative(process.cwd(), result.libraryPath);
  const display = rel && !rel.startsWith("..") ? rel : result.libraryPath;
  console.log(
    `[@node-ctypes/pdfium] ${result.cached ? "Using cached" : "Downloaded"} PDFium chromium/${result.build} (${result.target.platform}-${result.target.arch}) -> ${display}`,
  );
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  if (strict) {
    console.error(`[@node-ctypes/pdfium] postinstall failed: ${msg}`);
    process.exit(1);
  }
  console.warn(
    `[@node-ctypes/pdfium] Skipped automatic PDFium binary download (${msg}). Run "npx pdfium-download" or set PDFIUM_LIBRARY_PATH when ready.`,
  );
}

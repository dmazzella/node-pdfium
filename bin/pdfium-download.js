#!/usr/bin/env node
import { ensurePdfiumBinary, DEFAULT_PDFIUM_BUILD } from "../dist/binary.js";

const args = process.argv.slice(2);
let build = DEFAULT_PDFIUM_BUILD;
let platform;
let arch;
let destDir;
let includeHeaders = false;
let force = false;

for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--build" && args[i + 1]) {
    build = args[++i];
  } else if (a === "--platform" && args[i + 1]) {
    platform = args[++i];
  } else if (a === "--arch" && args[i + 1]) {
    arch = args[++i];
  } else if (a === "--dest" && args[i + 1]) {
    destDir = args[++i];
  } else if (a === "--headers") {
    includeHeaders = true;
  } else if (a === "--force") {
    force = true;
  } else if (a === "-h" || a === "--help") {
    console.log(
      [
        "Usage: pdfium-download [options]",
        "",
        "Options:",
        `  --build <ver>      PDFium Chromium build number or "latest" (default: ${DEFAULT_PDFIUM_BUILD})`,
        "  --platform <os>    Target OS: darwin, linux, or win32 (default: current OS)",
        "  --arch <arch>      Target CPU architecture: arm64 or x64 (default: current arch)",
        "  --dest <dir>       Custom extraction directory",
        "  --headers          Also extract include/fpdf*.h C headers",
        "  --force            Force re-download even if cached",
        "  -h, --help         Show help",
      ].join("\n"),
    );
    process.exit(0);
  }
}

const result = await ensurePdfiumBinary({ build, platform, arch, destDir, includeHeaders, force });
console.log(
  `${result.cached ? "Using cached" : "Downloaded"} PDFium chromium/${result.build} (${result.target.platform}-${result.target.arch}):`,
);
console.log(`  library: ${result.libraryPath}`);
if (includeHeaders) {
  console.log(`  headers: ${result.includeDir}`);
}

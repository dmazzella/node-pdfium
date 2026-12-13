import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_PDFIUM_BUILD, ensurePdfiumBinary } from "../src/binary.ts";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const includeHeaders = args.includes("--headers");
const force = args.includes("--force");
const buildIdx = args.indexOf("--build");
const build = buildIdx !== -1 && args[buildIdx + 1] ? args[buildIdx + 1]! : DEFAULT_PDFIUM_BUILD;

const platArch = `${process.platform}-${process.arch}`;
const destDir = path.join(rootDir, "vendor", "pdfium", platArch);

const res = await ensurePdfiumBinary({
  build,
  destDir,
  includeHeaders,
  force,
});

console.log(
  `[pdfium] ${res.cached ? "cached" : "downloaded"} chromium/${res.build} -> ${res.libraryPath}`,
);
if (includeHeaders) {
  console.log(`[pdfium] headers -> ${res.includeDir}`);
}

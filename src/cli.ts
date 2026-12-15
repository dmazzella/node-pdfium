import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_PDFIUM_BUILD,
  ensurePdfiumBinary,
  installVendorBinary,
  type SupportedArch,
  type SupportedPlatform,
} from "./binary.ts";
import { createArgumentError } from "./errors.ts";
import { PdfiumLibrary } from "./library.ts";
import type { PdfBookmark, PdfCrop, PdfRotation, RenderPageOptions } from "./types.ts";

export interface CliIo {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  cwd?: string;
}

const PAPER_SIZES: Readonly<Record<string, readonly [number, number]>> = Object.freeze({
  a4: [595.28, 841.89],
  letter: [612, 792],
  legal: [612, 1008],
  a3: [841.89, 1190.55],
  a5: [419.53, 595.28],
});

/**
 * Parse a 1-based human page specification (e.g. `"1,3-5,2"`, `"3-"`, `"-2"`) into 0-based
 * page indices validated against `totalPages`. Preserves requested order and duplicates (useful for
 * `arrange`).
 */
export function parsePageRange(spec: string, totalPages: number): number[] {
  const trimmed = spec.trim();
  if (!trimmed) {
    return Array.from({ length: totalPages }, (_, i) => i);
  }
  const indices: number[] = [];
  for (const rawPart of trimmed.split(",")) {
    const part = rawPart.trim();
    if (!part) continue;
    const dash = part.indexOf("-");
    if (dash === -1) {
      const n = Number(part);
      if (!Number.isInteger(n) || n < 1 || n > totalPages) {
        throw createArgumentError(
          `Invalid page number "${part}" (document has ${totalPages} pages)`,
          "parsePageRange",
        );
      }
      indices.push(n - 1);
    } else {
      const leftStr = part.slice(0, dash).trim();
      const rightStr = part.slice(dash + 1).trim();
      const start = leftStr === "" ? 1 : Number(leftStr);
      const end = rightStr === "" ? totalPages : Number(rightStr);
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < 1 ||
        end < 1 ||
        start > totalPages ||
        end > totalPages
      ) {
        throw createArgumentError(
          `Invalid page range "${part}" (document has ${totalPages} pages)`,
          "parsePageRange",
        );
      }
      const step = start <= end ? 1 : -1;
      for (let p = start; step > 0 ? p <= end : p >= end; p += step) {
        indices.push(p - 1);
      }
    }
  }
  return indices;
}

function parseCropFlag(value: string): PdfCrop {
  const parts = value.split(",").map((s) => Number(s.trim()));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n) || n < 0)) {
    throw createArgumentError(
      `Invalid --crop value "${value}"; expected "left,bottom,right,top" in PDF points`,
      "cli",
    );
  }
  return { left: parts[0]!, bottom: parts[1]!, right: parts[2]!, top: parts[3]! };
}

function parseHexArgb(value: string): number {
  const clean = value.replace(/^0x|^#/i, "");
  if (!/^[0-9a-f]{6,8}$/i.test(clean)) {
    throw createArgumentError(
      `Invalid --background color "${value}"; expected hex ARGB (e.g. FFFFFFFF or 00000000)`,
      "cli",
    );
  }
  const normalized = clean.length === 6 ? `ff${clean}` : clean;
  return parseInt(normalized, 16) >>> 0;
}

function parseRotationFlag(value: string): PdfRotation {
  const n = Number(value);
  if (n === 0 || n === 90 || n === 180 || n === 270) return n;
  throw createArgumentError(`Invalid --rotation "${value}"; expected 0, 90, 180, or 270`, "cli");
}

function formatBookmarksTree(nodes: readonly PdfBookmark[], indent: string = ""): string[] {
  const lines: string[] = [];
  for (const node of nodes) {
    const pageTag = node.pageIndex !== null ? ` (page ${node.pageIndex + 1})` : "";
    lines.push(`${indent}- ${node.title}${pageTag}`);
    if (node.children.length > 0) {
      lines.push(...formatBookmarksTree(node.children, `${indent}  `));
    }
  }
  return lines;
}

function parseFlags(
  argv: readonly string[],
  valueFlags: ReadonlySet<string>,
): { positional: string[]; flags: Map<string, string | boolean> } {
  const positional: string[] = [];
  const flags = new Map<string, string | boolean>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--") && arg.includes("=")) {
      const eq = arg.indexOf("=");
      flags.set(arg.slice(0, eq), arg.slice(eq + 1));
      continue;
    }
    if (valueFlags.has(arg)) {
      const val = argv[i + 1];
      if (val === undefined) {
        throw createArgumentError(`Missing value for option ${arg}`, "cli");
      }
      flags.set(arg, val);
      i++;
      continue;
    }
    if (arg.startsWith("-")) {
      flags.set(arg, true);
      continue;
    }
    positional.push(arg);
  }
  return { positional, flags };
}

function getStringFlag(flags: Map<string, string | boolean>, ...names: string[]): string | undefined {
  for (const name of names) {
    const v = flags.get(name);
    if (typeof v === "string") return v;
  }
  return undefined;
}

function hasBoolFlag(flags: Map<string, string | boolean>, ...names: string[]): boolean {
  return names.some((n) => flags.get(n) === true);
}

function mainHelp(): string {
  return [
    "Usage: pdfium <command> [options]",
    "",
    "Commands:",
    "  info <input.pdf>                     Inspect metadata, version, and page dimensions",
    "  render <input.pdf> -o <dir>          Render pages to PNG or PPM images",
    "  text <input.pdf>                     Extract text from pages",
    "  search <input.pdf> <query>           Search text across pages",
    "  toc <input.pdf>                      Print document outline / bookmarks",
    "  signatures <input.pdf>               Inspect digital signatures and signature widgets",
    "  extract-images <input.pdf> -o <dir>  Extract embedded images (raw JPEG/JP2 or PNG)",
    "  attachments <input.pdf>              List or extract embedded file attachments",
    "  arrange <in1> [in2...] -o <out.pdf>  Merge or reorder pages (alias: merge)",
    "  tile <input.pdf> -o <out.pdf>        Create N-up tiled PDF sheets",
    "  download [options]                   Download prebuilt native PDFium binary",
    "",
    'Run "pdfium <command> --help" for command-specific options.',
  ].join("\n");
}

function commandHelp(cmd: string): string {
  switch (cmd) {
    case "info":
      return "Usage: pdfium info <input.pdf> [--json] [--password <pw>] [--streaming]";
    case "render":
      return [
        "Usage: pdfium render <input.pdf> -o <dir> [options]",
        "Options:",
        "  -o, --output <dir>      Output directory (required)",
        "  --pages <spec>          1-based page list/ranges (e.g. 1,3-5)",
        "  --dpi <n>               Target DPI (default: 150)",
        "  --scale <n>             Uniform scale factor (overrides --dpi)",
        "  --width <px>            Target pixel width",
        "  --height <px>           Target pixel height",
        "  --format <png|ppm>      Output image format (default: png)",
        "  --rotation <deg>        Clockwise rotation: 0, 90, 180, 270",
        "  --crop <l,b,r,t>        Crop margins in PDF points",
        "  --background <argb>     Hex ARGB fill color (default: FFFFFFFF)",
        "  --grayscale             Render in grayscale",
        "  --no-annotations        Disable annotation rendering",
        "  --no-form               Disable AcroForm/signature widget rendering",
        "  --prefix <str>          Output filename prefix (default: page-)",
        "  --password <pw>         PDF password",
        "  --streaming             Open PDF via random-access file stream",
      ].join("\n");
    case "text":
      return "Usage: pdfium text <input.pdf> [--pages <spec>] [-o <file>] [--separator <str>] [--password <pw>] [--streaming]";
    case "search":
      return "Usage: pdfium search <input.pdf> <query> [--pages <spec>] [--case] [--whole-word] [--json] [--password <pw>] [--streaming]";
    case "toc":
      return "Usage: pdfium toc <input.pdf> [--json] [--password <pw>] [--streaming]";
    case "signatures":
      return "Usage: pdfium signatures <input.pdf> [--json] [--password <pw>] [--streaming]";
    case "extract-images":
      return "Usage: pdfium extract-images <input.pdf> -o <dir> [--pages <spec>] [--decoded] [--rendered] [--max-depth <n>] [--prefix <str>] [--password <pw>] [--streaming]";
    case "attachments":
      return "Usage: pdfium attachments <input.pdf> [--extract <dir>] [--json] [--password <pw>] [--streaming]";
    case "arrange":
    case "merge":
      return "Usage: pdfium arrange <in1.pdf> [in2.pdf ...] -o <out.pdf> [--pages <spec>] [--file-version <n>] [--password <pw>]";
    case "tile":
      return "Usage: pdfium tile <input.pdf> -o <out.pdf> [--cols <n>] [--rows <n>] [--paper a4|letter|legal|a3|a5] [--landscape] [--width <pt>] [--height <pt>] [--file-version <n>] [--password <pw>]";
    case "download":
      return `Usage: pdfium download [--build <ver=${DEFAULT_PDFIUM_BUILD}>] [--platform <os>] [--arch <arch>] [--dest <dir>] [--cache-only] [--headers] [--force]`;
    default:
      return mainHelp();
  }
}

/**
 * Execute the `@node-ctypes/pdfium` CLI programmatically and return a process exit code (`0` or `1`).
 */
export async function runCli(argv: readonly string[], io: CliIo = {}): Promise<number> {
  const out = io.stdout ?? ((s: string) => process.stdout.write(`${s}\n`));
  const errOut = io.stderr ?? ((s: string) => process.stderr.write(`${s}\n`));
  const cwd = io.cwd ?? process.cwd();

  const cmd = argv[0];
  if (!cmd || cmd === "-h" || cmd === "--help") {
    out(mainHelp());
    return 0;
  }

  const rest = argv.slice(1);
  if (rest.includes("-h") || rest.includes("--help")) {
    out(commandHelp(cmd));
    return 0;
  }

  try {
    if (cmd === "download") {
      const { flags } = parseFlags(
        rest,
        new Set(["--build", "--platform", "--arch", "--dest"]),
      );
      const build = getStringFlag(flags, "--build") ?? DEFAULT_PDFIUM_BUILD;
      const platform = getStringFlag(flags, "--platform") as SupportedPlatform | undefined;
      const arch = getStringFlag(flags, "--arch") as SupportedArch | undefined;
      const destDir = getStringFlag(flags, "--dest");
      const includeHeaders = hasBoolFlag(flags, "--headers");
      const force = hasBoolFlag(flags, "--force");
      const cacheOnly = hasBoolFlag(flags, "--cache-only");

      const result =
        destDir || cacheOnly
          ? await ensurePdfiumBinary({ build, platform, arch, destDir, includeHeaders, force })
          : await installVendorBinary({ build, platform, arch, includeHeaders, force });

      out(
        `${result.cached ? "Using cached" : "Downloaded"} PDFium chromium/${result.build} (${result.target.platform}-${result.target.arch}):`,
      );
      out(`  library: ${result.libraryPath}`);
      if (includeHeaders) out(`  headers: ${result.includeDir}`);
      return 0;
    }

    const commonValueFlags = new Set([
      "-o",
      "--output",
      "--pages",
      "--password",
      "--dpi",
      "--scale",
      "--width",
      "--height",
      "--format",
      "--rotation",
      "--crop",
      "--background",
      "--prefix",
      "--separator",
      "--max-depth",
      "--extract",
      "--file-version",
      "--cols",
      "--rows",
      "--paper",
      "--library-path",
    ]);

    const { positional, flags } = parseFlags(rest, commonValueFlags);
    const password = getStringFlag(flags, "--password");
    const streaming = hasBoolFlag(flags, "--streaming");
    const libraryPath = getStringFlag(flags, "--library-path");
    const jsonMode = hasBoolFlag(flags, "--json");

    using pdfium = PdfiumLibrary.init({ cwd, ...(libraryPath ? { libraryPath } : {}) });

    switch (cmd) {
      case "info": {
        const input = positional[0];
        if (!input) throw createArgumentError("Missing <input.pdf> argument", "info");
        using doc = pdfium.openFile(path.resolve(cwd, input), { password, streaming });
        const pageCount = doc.pageCount;
        const pageSizes = Array.from({ length: pageCount }, (_, i) => {
          const s = doc.getPageSize(i);
          return { page: i + 1, width: Number(s.width.toFixed(2)), height: Number(s.height.toFixed(2)) };
        });
        const info = {
          file: input,
          pages: pageCount,
          fileVersion: doc.fileVersion,
          tagged: doc.isTagged,
          securityHandlerRevision: doc.securityHandlerRevision,
          permissions: doc.permissions,
          metadata: doc.getMetadata(),
          attachments: doc.getAttachments().length,
          signatures: doc.getSignatures().length,
          pageSizes,
        };
        if (jsonMode) {
          out(JSON.stringify(info, null, 2));
        } else {
          out(`File:        ${info.file}`);
          out(`Pages:       ${info.pages}`);
          out(`PDF Version: ${info.fileVersion !== null ? (info.fileVersion / 10).toFixed(1) : "unknown"}`);
          out(`Tagged:      ${info.tagged ? "yes" : "no"}`);
          out(`Encrypted:   ${info.securityHandlerRevision >= 0 ? `yes (rev ${info.securityHandlerRevision})` : "no"}`);
          out(`Attachments: ${info.attachments}`);
          out(`Signatures:  ${info.signatures}`);
          for (const [k, v] of Object.entries(info.metadata)) {
            if (v) out(`${k.padEnd(12)} ${v}`);
          }
          if (pageSizes.length > 0) {
            const first = pageSizes[0]!;
            out(`Page 1 Size: ${first.width} x ${first.height} pt`);
          }
        }
        return 0;
      }

      case "render": {
        const input = positional[0];
        const outDir = getStringFlag(flags, "-o", "--output");
        if (!input) throw createArgumentError("Missing <input.pdf> argument", "render");
        if (!outDir) throw createArgumentError("Missing required -o/--output <dir> option", "render");

        const format = (getStringFlag(flags, "--format") ?? "png").toLowerCase();
        if (format !== "png" && format !== "ppm") {
          throw createArgumentError(`Unsupported render --format "${format}"; expected png or ppm`, "render");
        }
        const prefix = getStringFlag(flags, "--prefix") ?? "page-";
        const renderOpts: RenderPageOptions = {
          format: format === "ppm" ? "RGB" : "RGBA",
          grayscale: hasBoolFlag(flags, "--grayscale"),
          annotations: !hasBoolFlag(flags, "--no-annotations"),
          renderForm: !hasBoolFlag(flags, "--no-form"),
        };
        const scaleStr = getStringFlag(flags, "--scale");
        const dpiStr = getStringFlag(flags, "--dpi");
        const widthStr = getStringFlag(flags, "--width");
        const heightStr = getStringFlag(flags, "--height");
        if (widthStr !== undefined) renderOpts.width = Number(widthStr);
        if (heightStr !== undefined) renderOpts.height = Number(heightStr);
        if (scaleStr !== undefined) renderOpts.scale = Number(scaleStr);
        else if (dpiStr !== undefined) renderOpts.dpi = Number(dpiStr);
        else if (widthStr === undefined && heightStr === undefined) renderOpts.dpi = 150;

        const rotStr = getStringFlag(flags, "--rotation");
        if (rotStr !== undefined) renderOpts.rotation = parseRotationFlag(rotStr);
        const cropStr = getStringFlag(flags, "--crop");
        if (cropStr !== undefined) renderOpts.crop = parseCropFlag(cropStr);
        const bgStr = getStringFlag(flags, "--background");
        if (bgStr !== undefined) renderOpts.background = parseHexArgb(bgStr);

        const resolvedOut = path.resolve(cwd, outDir);
        fs.mkdirSync(resolvedOut, { recursive: true });

        using doc = pdfium.openFile(path.resolve(cwd, input), { password, streaming });
        const pages = parsePageRange(getStringFlag(flags, "--pages") ?? "", doc.pageCount);
        const pad = Math.max(1, String(doc.pageCount).length);
        for (const pageIndex of pages) {
          using page = doc.getPage(pageIndex);
          const bmp = page.render(renderOpts);
          const bytes = format === "ppm" ? bmp.toPpm() : await bmp.toPngAsync();
          const fileName = `${prefix}${String(pageIndex + 1).padStart(pad, "0")}.${format}`;
          const dest = path.join(resolvedOut, fileName);
          fs.writeFileSync(dest, bytes);
          out(dest);
        }
        return 0;
      }

      case "text": {
        const input = positional[0];
        if (!input) throw createArgumentError("Missing <input.pdf> argument", "text");
        const outFile = getStringFlag(flags, "-o", "--output");
        const sep = getStringFlag(flags, "--separator") ?? "\n\f\n";
        using doc = pdfium.openFile(path.resolve(cwd, input), { password, streaming });
        const pages = parsePageRange(getStringFlag(flags, "--pages") ?? "", doc.pageCount);
        const parts: string[] = [];
        for (const pageIndex of pages) {
          using page = doc.getPage(pageIndex);
          parts.push(page.getText());
        }
        const combined = parts.join(sep);
        if (outFile) {
          const dest = path.resolve(cwd, outFile);
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.writeFileSync(dest, combined, "utf8");
          out(dest);
        } else {
          out(combined);
        }
        return 0;
      }

      case "search": {
        const input = positional[0];
        const query = positional[1];
        if (!input || !query) {
          throw createArgumentError("Usage: pdfium search <input.pdf> <query>", "search");
        }
        const matchCase = hasBoolFlag(flags, "--case");
        const matchWholeWord = hasBoolFlag(flags, "--whole-word");
        using doc = pdfium.openFile(path.resolve(cwd, input), { password, streaming });
        const pages = parsePageRange(getStringFlag(flags, "--pages") ?? "", doc.pageCount);
        const hits: Array<{ page: number; charIndex: number; charCount: number; text: string; rects: readonly unknown[] }> = [];
        for (const pageIndex of pages) {
          using page = doc.getPage(pageIndex);
          for (const m of page.search(query, { matchCase, matchWholeWord })) {
            hits.push({
              page: pageIndex + 1,
              charIndex: m.charIndex,
              charCount: m.charCount,
              text: m.text,
              rects: m.rects,
            });
          }
        }
        if (jsonMode) {
          out(JSON.stringify(hits, null, 2));
        } else if (hits.length === 0) {
          out("No matches found.");
        } else {
          for (const h of hits) {
            out(`page ${h.page} @ char ${h.charIndex}: ${JSON.stringify(h.text)}`);
          }
        }
        return 0;
      }

      case "toc": {
        const input = positional[0];
        if (!input) throw createArgumentError("Missing <input.pdf> argument", "toc");
        using doc = pdfium.openFile(path.resolve(cwd, input), { password, streaming });
        const bookmarks = doc.getBookmarks();
        if (jsonMode) {
          out(JSON.stringify(bookmarks, null, 2));
        } else if (bookmarks.length === 0) {
          out("(no bookmarks)");
        } else {
          for (const line of formatBookmarksTree(bookmarks)) out(line);
        }
        return 0;
      }

      case "signatures": {
        const input = positional[0];
        if (!input) throw createArgumentError("Missing <input.pdf> argument", "signatures");
        using doc = pdfium.openFile(path.resolve(cwd, input), { password, streaming });
        const sigs = doc.getSignatures().map((s) => ({
          index: s.index,
          subFilter: s.subFilter,
          reason: s.reason,
          time: s.time,
          byteRange: s.byteRange,
          docMdpPermission: s.docMdpPermission,
          contentsBytes: s.contents.length,
        }));
        const widgets = [];
        for (let i = 0; i < doc.pageCount; i++) {
          widgets.push(...doc.getPageSignatureWidgets(i));
        }
        if (jsonMode) {
          out(JSON.stringify({ signatures: sigs, widgets }, null, 2));
        } else {
          out(`Signatures: ${sigs.length}`);
          for (const s of sigs) {
            out(
              `  #${s.index}: subFilter=${s.subFilter ?? "none"} bytes=${s.contentsBytes} time=${s.time ?? "-"} reason=${s.reason ?? "-"}`,
            );
          }
          out(`Visual widgets: ${widgets.length}`);
          for (const w of widgets) {
            out(
              `  page ${w.pageIndex + 1} "${w.fieldName}" [${w.rect.left.toFixed(1)}, ${w.rect.bottom.toFixed(1)}, ${w.rect.right.toFixed(1)}, ${w.rect.top.toFixed(1)}]`,
            );
          }
        }
        return 0;
      }

      case "extract-images": {
        const input = positional[0];
        const outDir = getStringFlag(flags, "-o", "--output");
        if (!input) throw createArgumentError("Missing <input.pdf> argument", "extract-images");
        if (!outDir) {
          throw createArgumentError("Missing required -o/--output <dir> option", "extract-images");
        }
        const preferRaw = !hasBoolFlag(flags, "--decoded");
        const rendered = hasBoolFlag(flags, "--rendered");
        const maxDepthStr = getStringFlag(flags, "--max-depth");
        const maxDepth = maxDepthStr !== undefined ? Number(maxDepthStr) : 2;
        const prefix = getStringFlag(flags, "--prefix") ?? "img-";
        const resolvedOut = path.resolve(cwd, outDir);
        fs.mkdirSync(resolvedOut, { recursive: true });

        using doc = pdfium.openFile(path.resolve(cwd, input), { password, streaming });
        const pages = parsePageRange(getStringFlag(flags, "--pages") ?? "", doc.pageCount);
        let total = 0;
        for (const pageIndex of pages) {
          using page = doc.getPage(pageIndex);
          const imgs = page.getImages({ maxDepth });
          for (let i = 0; i < imgs.length; i++) {
            const extracted = imgs[i]!.extract({ preferRaw, rendered }, i);
            const fileName = `${prefix}p${pageIndex + 1}-${i + 1}.${extracted.format}`;
            const dest = path.join(resolvedOut, fileName);
            fs.writeFileSync(dest, extracted.data);
            out(dest);
            total++;
          }
        }
        if (total === 0) out("No images found.");
        return 0;
      }

      case "attachments": {
        const input = positional[0];
        if (!input) throw createArgumentError("Missing <input.pdf> argument", "attachments");
        const extractDir = getStringFlag(flags, "--extract");
        using doc = pdfium.openFile(path.resolve(cwd, input), { password, streaming });
        const attachments = doc.getAttachments();

        if (extractDir) {
          const resolvedDir = path.resolve(cwd, extractDir);
          fs.mkdirSync(resolvedDir, { recursive: true });
          for (const att of attachments) {
            const safeName = path.basename(att.name || `attachment-${att.index}`);
            const dest = path.join(resolvedDir, safeName);
            fs.writeFileSync(dest, att.data);
            out(dest);
          }
          return 0;
        }

        const summary = attachments.map((a) => ({
          index: a.index,
          name: a.name,
          bytes: a.data.length,
          ...(a.description ? { description: a.description } : {}),
          ...(a.subtype ? { subtype: a.subtype } : {}),
        }));
        if (jsonMode) {
          out(JSON.stringify(summary, null, 2));
        } else if (summary.length === 0) {
          out("(no attachments)");
        } else {
          for (const a of summary) {
            out(`#${a.index}: ${a.name} (${a.bytes} bytes)${a.description ? ` — ${a.description}` : ""}`);
          }
        }
        return 0;
      }

      case "arrange":
      case "merge": {
        const outFile = getStringFlag(flags, "-o", "--output");
        if (positional.length === 0) {
          throw createArgumentError("Missing input PDF file(s)", cmd);
        }
        if (!outFile) {
          throw createArgumentError("Missing required -o/--output <out.pdf> option", cmd);
        }
        const pageSpec = getStringFlag(flags, "--pages");
        const fileVersionStr = getStringFlag(flags, "--file-version");
        const fileVersion = fileVersionStr !== undefined ? Number(fileVersionStr) : undefined;

        using merged = pdfium.createDocument();
        for (const input of positional) {
          using src = pdfium.openFile(path.resolve(cwd, input), { password, streaming });
          if (pageSpec) {
            const indices = parsePageRange(pageSpec, src.pageCount);
            merged.importPagesByIndex(src, indices);
          } else {
            merged.importPages(src);
          }
        }
        const dest = path.resolve(cwd, outFile);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        merged.saveToFile(dest, fileVersion !== undefined ? { fileVersion } : {});
        out(`Saved ${merged.pageCount} page(s) to ${dest}`);
        return 0;
      }

      case "tile": {
        const input = positional[0];
        const outFile = getStringFlag(flags, "-o", "--output");
        if (!input) throw createArgumentError("Missing <input.pdf> argument", "tile");
        if (!outFile) {
          throw createArgumentError("Missing required -o/--output <out.pdf> option", "tile");
        }
        const cols = Number(getStringFlag(flags, "--cols") ?? "2");
        const rows = Number(getStringFlag(flags, "--rows") ?? "2");
        const paperName = (getStringFlag(flags, "--paper") ?? "a4").toLowerCase();
        const paper = PAPER_SIZES[paperName];
        if (!paper) {
          throw createArgumentError(
            `Unknown --paper "${paperName}"; expected one of: ${Object.keys(PAPER_SIZES).join(", ")}`,
            "tile",
          );
        }
        let [w, h] = paper;
        if (hasBoolFlag(flags, "--landscape")) {
          [w, h] = [h, w];
        }
        const widthStr = getStringFlag(flags, "--width");
        const heightStr = getStringFlag(flags, "--height");
        if (widthStr !== undefined) w = Number(widthStr);
        if (heightStr !== undefined) h = Number(heightStr);
        const fileVersionStr = getStringFlag(flags, "--file-version");
        const fileVersion = fileVersionStr !== undefined ? Number(fileVersionStr) : undefined;

        using src = pdfium.openFile(path.resolve(cwd, input), { password, streaming });
        using tiled = src.importNPagesToOne({
          outputWidth: w,
          outputHeight: h,
          cols,
          rows,
        });
        const dest = path.resolve(cwd, outFile);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        tiled.saveToFile(dest, fileVersion !== undefined ? { fileVersion } : {});
        out(`Saved ${tiled.pageCount} tiled sheet(s) (${cols}x${rows}) to ${dest}`);
        return 0;
      }

      default:
        errOut(`Unknown command: ${cmd}\n`);
        errOut(mainHelp());
        return 1;
    }
  } catch (err) {
    errOut(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

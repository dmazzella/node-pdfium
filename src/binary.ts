import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { find_library } from "node-ctypes";

/**
 * Default pinned Chromium PDFium build from `bblanchon/pdfium-binaries`.
 * Matches the official headers used to generate `@node-ctypes/pdfium/raw`.
 */
export const DEFAULT_PDFIUM_BUILD = "8206";

/** Environment variable checked first when locating the PDFium shared library. */
export const PDFIUM_ENV_VAR = "PDFIUM_LIBRARY_PATH";

/** Environment variable to skip automatic binary download during `npm install` (`postinstall`). */
export const PDFIUM_SKIP_DOWNLOAD_ENV = "PDFIUM_SKIP_DOWNLOAD";

const PACKAGE_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

export type SupportedPlatform = "darwin" | "linux" | "win32";
export type SupportedArch = "arm64" | "x64";

export interface PdfiumTarget {
  readonly platform: SupportedPlatform;
  readonly arch: SupportedArch;
  /** Asset archive filename on `bblanchon/pdfium-binaries`. */
  readonly assetName: string;
  /** Relative path to the shared library inside the extracted archive. */
  readonly libraryRelPath: string;
  /** Basename of the shared library file on this platform. */
  readonly libraryFileName: string;
}

export interface ResolveBinaryOptions {
  /** Explicit shared library file path. */
  libraryPath?: string;
  /** Extra directories to probe (each checked directly and under `lib/` and `bin/`). */
  searchDirs?: readonly string[];
  /**
   * Override Electron's `process.resourcesPath` directory (default: `process.resourcesPath` when
   * running under Electron). Pass `""` to disable packaged-resources lookup.
   */
  resourcesPath?: string;
  /**
   * Override `@node-ctypes/pdfium`'s own package root directory used for self-contained
   * `<packageRoot>/vendor/pdfium/<platform>-<arch>` lookup. Pass `""` to disable package-local lookup.
   */
  packageRoot?: string;
  /** Override base cache directory (default: OS user cache dir + `node-pdfium`). */
  cacheDir?: string;
  /** PDFium build number to look up inside the cache directory (default: `DEFAULT_PDFIUM_BUILD`). */
  build?: string;
  /** Base directory for local `vendor/pdfium` lookup (default: `process.cwd()`). */
  cwd?: string;
}

export interface DownloadPdfiumOptions {
  /** PDFium build number (e.g. `"8206"`) or `"latest"` (default: `DEFAULT_PDFIUM_BUILD`). */
  build?: string;
  /** Target OS (default: `process.platform`). */
  platform?: SupportedPlatform;
  /** Target CPU architecture (default: `process.arch`). */
  arch?: SupportedArch;
  /** Destination directory for extraction (default: `<cacheDir>/chromium-<build>/<platform>-<arch>`). */
  destDir?: string;
  /** Override cache root directory when `destDir` is not provided. */
  cacheDir?: string;
  /** Include C header files (`include/fpdf*.h`) during extraction (default: `false`). */
  includeHeaders?: boolean;
  /** Force re-download even when the shared library already exists at `destDir`. */
  force?: boolean;
  /** Custom download URL override (primarily for mirrors and tests). */
  url?: string;
}

export interface DownloadPdfiumResult {
  readonly build: string;
  readonly target: PdfiumTarget;
  readonly destDir: string;
  readonly libraryPath: string;
  readonly includeDir: string;
  readonly cached: boolean;
}

/**
 * Resolve the official `bblanchon/pdfium-binaries` release metadata for `(platform, arch)`.
 */
export function getPdfiumTarget(
  platform: string = process.platform,
  arch: string = process.arch,
): PdfiumTarget {
  const key = `${platform}-${arch}`;
  switch (key) {
    case "darwin-arm64":
      return {
        platform: "darwin",
        arch: "arm64",
        assetName: "pdfium-mac-arm64.tgz",
        libraryRelPath: "lib/libpdfium.dylib",
        libraryFileName: "libpdfium.dylib",
      };
    case "darwin-x64":
      return {
        platform: "darwin",
        arch: "x64",
        assetName: "pdfium-mac-x64.tgz",
        libraryRelPath: "lib/libpdfium.dylib",
        libraryFileName: "libpdfium.dylib",
      };
    case "linux-x64":
      return {
        platform: "linux",
        arch: "x64",
        assetName: "pdfium-linux-x64.tgz",
        libraryRelPath: "lib/libpdfium.so",
        libraryFileName: "libpdfium.so",
      };
    case "linux-arm64":
      return {
        platform: "linux",
        arch: "arm64",
        assetName: "pdfium-linux-arm64.tgz",
        libraryRelPath: "lib/libpdfium.so",
        libraryFileName: "libpdfium.so",
      };
    case "win32-x64":
      return {
        platform: "win32",
        arch: "x64",
        assetName: "pdfium-win-x64.tgz",
        libraryRelPath: "bin/pdfium.dll",
        libraryFileName: "pdfium.dll",
      };
    case "win32-arm64":
      return {
        platform: "win32",
        arch: "arm64",
        assetName: "pdfium-win-arm64.tgz",
        libraryRelPath: "bin/pdfium.dll",
        libraryFileName: "pdfium.dll",
      };
    default:
      throw new Error(
        `Unsupported PDFium platform/architecture "${key}". Supported targets: darwin-arm64, darwin-x64, linux-x64, linux-arm64, win32-x64, win32-arm64.`,
      );
  }
}

/** Return the GitHub Releases download URL for a `bblanchon/pdfium-binaries` archive. */
export function getPdfiumDownloadUrl(target: PdfiumTarget, build: string = DEFAULT_PDFIUM_BUILD): string {
  if (build === "latest") {
    return `https://github.com/bblanchon/pdfium-binaries/releases/latest/download/${target.assetName}`;
  }
  const cleanBuild = build.replace(/^chromium\//, "");
  return `https://github.com/bblanchon/pdfium-binaries/releases/download/chromium%2F${encodeURIComponent(cleanBuild)}/${target.assetName}`;
}

/** Return the default OS-appropriate cache directory for downloaded PDFium binaries. */
export function getDefaultCacheDir(): string {
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
    return path.join(localAppData, "node-pdfium");
  }
  const xdg = process.env.XDG_CACHE_HOME;
  if (xdg && xdg.trim().length > 0) {
    return path.join(xdg.trim(), "node-pdfium");
  }
  return path.join(os.homedir(), ".cache", "node-pdfium");
}

/**
 * Return the self-contained package vendor directory (`<packageRoot>/vendor/pdfium/<platform>-<arch>`)
 * populated by `postinstall` and `pdfium-download`.
 */
export function getPackageVendorDir(
  platform: string = process.platform,
  arch: string = process.arch,
  packageRoot: string = PACKAGE_ROOT,
): string {
  return path.join(path.resolve(packageRoot), "vendor", "pdfium", `${platform}-${arch}`);
}

const IS_ASAR_SEGMENT_RE = /(^|[\\/])[^\\/]+\.asar(?=[\\/]|$)/i;
const ASAR_SEGMENT_REPLACE_RE = /(^|[\\/])([^\\/]+\.asar)(?=[\\/]|$)/gi;

/**
 * Rewrite an Electron `.asar` archive path (e.g. `.../app.asar/vendor/...`) to its
 * loadable `.asar.unpacked` sibling (`.../app.asar.unpacked/vendor/...`).
 * Paths that are already unpacked or outside an `.asar` archive are returned unchanged.
 */
export function normalizeAsarPath(filePath: string): string {
  return filePath.replace(ASAR_SEGMENT_REPLACE_RE, "$1$2.unpacked");
}

function isExistingFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function probeDirectory(dir: string, fileNames: readonly string[]): string | null {
  // OS dynamic loaders (dlopen / LoadLibrary) cannot load shared libraries stored inside
  // an Electron .asar archive even though Electron's patched fs.statSync reports them as files.
  // Always probe the unpacked sibling directory instead.
  const effectiveDir = IS_ASAR_SEGMENT_RE.test(dir) ? normalizeAsarPath(dir) : dir;
  const subdirs = ["", "lib", "bin"];
  for (const sub of subdirs) {
    const base = sub ? path.join(effectiveDir, sub) : effectiveDir;
    for (const file of fileNames) {
      const candidate = path.join(base, file);
      if (isExistingFile(candidate)) return candidate;
    }
  }
  return null;
}

function resolveExplicitFilePath(filePath: string): string {
  if (IS_ASAR_SEGMENT_RE.test(filePath)) {
    const unpacked = normalizeAsarPath(filePath);
    if (isExistingFile(unpacked)) return unpacked;
  }
  return filePath;
}

/**
 * Locate an existing PDFium shared library on disk without triggering any network downloads.
 *
 * Search order:
 * 1. Explicit `options.libraryPath` (rewriting `.asar` → `.asar.unpacked` if unpacked exists)
 * 2. `PDFIUM_LIBRARY_PATH` environment variable
 * 3. `options.searchDirs` (rewriting `.asar` → `.asar.unpacked`)
 * 4. Electron packaged resources (`<resourcesPath>/pdfium/<platform>-<arch>`,
 *    `<resourcesPath>/pdfium`, and `<resourcesPath>/app.asar.unpacked/vendor/pdfium/...`)
 * 5. Self-contained package vendor (`<packageRoot>/vendor/pdfium/<platform>-<arch>` and
 *    `<packageRoot>/vendor/pdfium`, rewriting `.asar` → `.asar.unpacked`)
 * 6. Local `<cwd>/vendor/pdfium/<platform>-<arch>` and `<cwd>/vendor/pdfium`
 * 7. Cache directory `<cacheDir>/chromium-<build>/<platform>-<arch>`
 * 8. System library search via `node-ctypes`'s `find_library("pdfium")`
 */
export function resolvePdfiumLibraryPath(options: ResolveBinaryOptions = {}): string | null {
  if (options.libraryPath) {
    return resolveExplicitFilePath(options.libraryPath);
  }

  const envPath = process.env[PDFIUM_ENV_VAR]?.trim();
  if (envPath) {
    return resolveExplicitFilePath(envPath);
  }

  const fileNames =
    process.platform === "win32"
      ? ["pdfium.dll", "libpdfium.dll"]
      : process.platform === "darwin"
        ? ["libpdfium.dylib", "pdfium.dylib"]
        : ["libpdfium.so", "pdfium.so"];

  for (const dir of options.searchDirs ?? []) {
    const found = probeDirectory(path.resolve(dir), fileNames);
    if (found) return found;
  }

  const platArch = `${process.platform}-${process.arch}`;

  const rawResourcesPath =
    options.resourcesPath !== undefined
      ? options.resourcesPath
      : (process as { resourcesPath?: unknown }).resourcesPath;
  if (typeof rawResourcesPath === "string" && rawResourcesPath.trim().length > 0) {
    const resRoot = path.resolve(rawResourcesPath.trim());
    const electronDirs = [
      path.join(resRoot, "pdfium", platArch),
      path.join(resRoot, "pdfium"),
      path.join(resRoot, "app.asar.unpacked", "vendor", "pdfium", platArch),
      path.join(resRoot, "app.asar.unpacked", "vendor", "pdfium"),
    ];
    for (const dir of electronDirs) {
      const found = probeDirectory(dir, fileNames);
      if (found) return found;
    }
  }

  const rawPkgRoot = options.packageRoot !== undefined ? options.packageRoot : PACKAGE_ROOT;
  if (rawPkgRoot.trim().length > 0) {
    const pkgRoot = path.resolve(rawPkgRoot.trim());
    const pkgVendorDirs = [
      path.join(pkgRoot, "vendor", "pdfium", platArch),
      path.join(pkgRoot, "vendor", "pdfium"),
    ];
    for (const dir of pkgVendorDirs) {
      const found = probeDirectory(dir, fileNames);
      if (found) return found;
    }
  }

  const cwd = options.cwd ?? process.cwd();
  const vendorDirs = [
    path.join(cwd, "vendor", "pdfium", platArch),
    path.join(cwd, "vendor", "pdfium"),
  ];
  for (const dir of vendorDirs) {
    const found = probeDirectory(dir, fileNames);
    if (found) return found;
  }

  const cacheRoot = options.cacheDir ?? getDefaultCacheDir();
  const build = (options.build ?? DEFAULT_PDFIUM_BUILD).replace(/^chromium\//, "");
  const cachedDir = path.join(cacheRoot, `chromium-${build}`, platArch);
  const foundCached = probeDirectory(cachedDir, fileNames);
  if (foundCached) return foundCached;

  const systemLib = find_library("pdfium");
  if (systemLib) return systemLib;

  return null;
}

function readTarString(buf: Buffer, start: number, length: number): string {
  const slice = buf.subarray(start, start + length);
  const nul = slice.indexOf(0);
  const end = nul === -1 ? length : nul;
  return slice.subarray(0, end).toString("utf8");
}

function readTarSize(buf: Buffer, offset: number): number {
  const first = buf[offset]!;
  // GNU base-256 binary size encoding when MSB is set
  if ((first & 0x80) !== 0) {
    let val = 0n;
    for (let i = 1; i < 12; i++) {
      val = (val << 8n) | BigInt(buf[offset + i]!);
    }
    return Number(val);
  }
  const str = readTarString(buf, offset, 12).trim();
  if (!str) return 0;
  return Number.parseInt(str, 8);
}

function parsePaxPath(data: Buffer): string | null {
  const text = data.toString("utf8");
  let pos = 0;
  while (pos < text.length) {
    const sp = text.indexOf(" ", pos);
    if (sp === -1) break;
    const len = Number.parseInt(text.slice(pos, sp), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const record = text.slice(sp + 1, pos + len);
    if (record.startsWith("path=")) {
      return record.slice(5).replace(/\n$/, "");
    }
    pos += len;
  }
  return null;
}

/**
 * Pure-Node zero-dependency `.tgz` (gzip + POSIX ustar/GNU tar) extractor with path-traversal protection.
 */
export function extractTarGz(
  tgzBuffer: Buffer,
  destDir: string,
  filter?: (entryPath: string) => boolean,
): string[] {
  const tar = zlib.gunzipSync(tgzBuffer);
  const resolvedRoot = path.resolve(destDir);
  fs.mkdirSync(resolvedRoot, { recursive: true });
  const rootPrefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`;

  const extracted: string[] = [];
  let offset = 0;
  let nextLongName: string | null = null;
  let nextPaxPath: string | null = null;

  while (offset + 512 <= tar.length) {
    // Two consecutive all-zero blocks mark end-of-archive
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (tar[offset + i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const rawName = readTarString(tar, offset, 100);
    const modeStr = readTarString(tar, offset + 100, 8).trim();
    const mode = modeStr ? Number.parseInt(modeStr, 8) : 0o644;
    const size = readTarSize(tar, offset + 124);
    const typeFlag = tar[offset + 156]!;
    const prefix = readTarString(tar, offset + 345, 155);

    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) {
      throw new Error(`Truncated tar entry "${rawName}" (expected ${size} bytes)`);
    }
    const data = tar.subarray(dataStart, dataEnd);
    const blocks = Math.ceil(size / 512);
    offset = dataStart + blocks * 512;

    // GNU LongLink ('L' = 76)
    if (typeFlag === 76) {
      nextLongName = data.toString("utf8").replace(/\0+$/, "");
      continue;
    }
    // PAX extended header ('x' = 120)
    if (typeFlag === 120) {
      nextPaxPath = parsePaxPath(data);
      continue;
    }
    // PAX global header ('g' = 103)
    if (typeFlag === 103) {
      continue;
    }

    const baseName = nextPaxPath ?? nextLongName ?? (prefix ? `${prefix}/${rawName}` : rawName);
    nextLongName = null;
    nextPaxPath = null;

    // Normalize relative POSIX path and reject traversal attempts
    const normalized = baseName.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
    if (!normalized || normalized === ".") continue;
    const segments = normalized.split("/");
    if (segments.some((seg) => seg === "..")) {
      throw new Error(`Unsafe tar entry path rejected: "${baseName}"`);
    }

    // Directory ('5' = 53) or regular file ('0' = 48, '\0' = 0)
    if (typeFlag === 53) {
      continue;
    }
    if (typeFlag !== 48 && typeFlag !== 0) {
      continue;
    }

    if (filter && !filter(normalized)) {
      continue;
    }

    const outPath = path.resolve(resolvedRoot, normalized);
    if (!outPath.startsWith(rootPrefix)) {
      throw new Error(`Tar entry escapes destination directory: "${baseName}"`);
    }
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, data);
    if (process.platform !== "win32" && Number.isFinite(mode) && mode > 0) {
      try {
        fs.chmodSync(outPath, mode & 0o777);
      } catch {
        // Ignore chmod restrictions on special filesystems
      }
    }
    extracted.push(normalized);
  }

  return extracted;
}

/**
 * Download and extract the official prebuilt PDFium binary for the target OS/arch.
 * Uses pure Node.js (`fetch` + `node:zlib` + pure-TS tar extractor) with zero external tools.
 */
export async function ensurePdfiumBinary(
  options: DownloadPdfiumOptions = {},
): Promise<DownloadPdfiumResult> {
  const build = (options.build ?? DEFAULT_PDFIUM_BUILD).replace(/^chromium\//, "");
  const target = getPdfiumTarget(options.platform, options.arch);
  const cacheRoot = options.cacheDir ?? getDefaultCacheDir();
  const destDir = path.resolve(
    options.destDir ?? path.join(cacheRoot, `chromium-${build}`, `${target.platform}-${target.arch}`),
  );
  const libraryPath = path.join(destDir, target.libraryRelPath);
  const includeDir = path.join(destDir, "include");

  const hasHeaders = !options.includeHeaders || isExistingFile(path.join(includeDir, "fpdfview.h"));
  if (!options.force && isExistingFile(libraryPath) && hasHeaders) {
    return {
      build,
      target,
      destDir,
      libraryPath,
      includeDir,
      cached: true,
    };
  }

  const url = options.url ?? getPdfiumDownloadUrl(target, build);
  const response = await fetch(url, {
    redirect: "follow",
    headers: {
      "User-Agent": "@node-ctypes/pdfium",
    },
  });
  if (!response.ok) {
    throw new Error(
      `Failed to download PDFium binary from ${url}: HTTP ${response.status} ${response.statusText}`,
    );
  }
  const archiveBuffer = Buffer.from(await response.arrayBuffer());

  // Extract into a sibling staging directory, then move files cleanly into destDir
  const includeHeaders = options.includeHeaders ?? false;
  extractTarGz(archiveBuffer, destDir, (entryPath) => {
    if (entryPath === target.libraryRelPath) return true;
    if (entryPath === "VERSION" || entryPath === "LICENSE" || entryPath === "args.gn") return true;
    if (includeHeaders && entryPath.startsWith("include/") && entryPath.endsWith(".h")) return true;
    return false;
  });

  if (!isExistingFile(libraryPath)) {
    throw new Error(
      `Downloaded PDFium archive from ${url} did not contain expected library "${target.libraryRelPath}".`,
    );
  }

  return {
    build,
    target,
    destDir,
    libraryPath,
    includeDir,
    cached: false,
  };
}

/**
 * Populate the self-contained vendor directory (`<packageRoot>/vendor/pdfium/<platform>-<arch>`
 * by default) using the OS download cache so repeated installs across projects reuse the cached
 * PDFium binary without hitting the network again.
 */
export async function installVendorBinary(
  options: DownloadPdfiumOptions = {},
): Promise<DownloadPdfiumResult> {
  const build = (options.build ?? DEFAULT_PDFIUM_BUILD).replace(/^chromium\//, "");
  const target = getPdfiumTarget(options.platform, options.arch);
  const vendorDir = path.resolve(
    options.destDir ?? getPackageVendorDir(target.platform, target.arch),
  );
  const vendorLibPath = path.join(vendorDir, target.libraryRelPath);
  const vendorIncludeDir = path.join(vendorDir, "include");

  const hasHeaders = !options.includeHeaders || isExistingFile(path.join(vendorIncludeDir, "fpdfview.h"));
  if (!options.force && isExistingFile(vendorLibPath) && hasHeaders) {
    return {
      build,
      target,
      destDir: vendorDir,
      libraryPath: vendorLibPath,
      includeDir: vendorIncludeDir,
      cached: true,
    };
  }

  // First ensure the binary is in the shared OS cache (reused across projects / offline installs)
  const cachedRes = await ensurePdfiumBinary({
    build,
    platform: target.platform,
    arch: target.arch,
    cacheDir: options.cacheDir,
    includeHeaders: options.includeHeaders,
    force: options.force,
    url: options.url,
  });

  // Atomically copy the shared library + metadata into vendorDir
  fs.mkdirSync(path.dirname(vendorLibPath), { recursive: true });
  const tmpLibPath = `${vendorLibPath}.tmp.${process.pid}`;
  fs.copyFileSync(cachedRes.libraryPath, tmpLibPath);
  if (target.platform !== "win32") {
    try {
      fs.chmodSync(tmpLibPath, 0o755);
    } catch {
      // Ignore chmod restrictions on special filesystems
    }
  }
  fs.renameSync(tmpLibPath, vendorLibPath);

  for (const metaFile of ["VERSION", "LICENSE", "args.gn"]) {
    const srcMeta = path.join(cachedRes.destDir, metaFile);
    if (isExistingFile(srcMeta)) {
      fs.copyFileSync(srcMeta, path.join(vendorDir, metaFile));
    }
  }

  if (options.includeHeaders && fs.existsSync(cachedRes.includeDir)) {
    fs.cpSync(cachedRes.includeDir, vendorIncludeDir, { recursive: true, force: true });
  }

  return {
    build,
    target,
    destDir: vendorDir,
    libraryPath: vendorLibPath,
    includeDir: vendorIncludeDir,
    cached: cachedRes.cached,
  };
}

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getEnvironmentData, isMainThread, setEnvironmentData } from "node:worker_threads";
import { createRuntimeActiveError } from "./errors.ts";

export type PdfiumRuntimeKind = "sync" | "async";

interface ActiveRuntime {
  readonly kind: PdfiumRuntimeKind;
  readonly token: symbol;
  readonly lockPath: string;
  readonly lockFileHeld: boolean;
  readonly onExit?: () => void;
}

interface GuardState {
  activeRuntime: ActiveRuntime | null;
  readonly slot: Int32Array;
}

const GLOBAL_STATE_KEY = Symbol.for("@node-ctypes/pdfium/runtime-guard/v1");
const ENV_DATA_KEY = "@node-ctypes/pdfium/runtime-guard-sab/v1";
const SLOT_FREE = 0;
const SLOT_SYNC = 1;
const SLOT_ASYNC = 2;

function getGuardState(): GuardState {
  const g = globalThis as Record<PropertyKey, unknown>;
  const existing = g[GLOBAL_STATE_KEY] as GuardState | undefined;
  if (existing) {
    return existing;
  }

  let sab: SharedArrayBuffer;
  const envSab = getEnvironmentData(ENV_DATA_KEY);
  if (envSab instanceof SharedArrayBuffer && envSab.byteLength >= Int32Array.BYTES_PER_ELEMENT) {
    sab = envSab;
  } else {
    sab = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    setEnvironmentData(ENV_DATA_KEY, sab);
  }

  const created: GuardState = {
    activeRuntime: null,
    slot: new Int32Array(sab),
  };
  g[GLOBAL_STATE_KEY] = created;
  return created;
}

function runtimeLockPath(): string {
  return path.join(os.tmpdir(), `node-pdfium-runtime-${process.pid}.lock`);
}

function kindToSlotCode(kind: PdfiumRuntimeKind): number {
  return kind === "sync" ? SLOT_SYNC : SLOT_ASYNC;
}

function slotCodeToKind(code: number): PdfiumRuntimeKind | null {
  if (code === SLOT_SYNC) return "sync";
  if (code === SLOT_ASYNC) return "async";
  return null;
}

function isLockFileStale(lockPath: string): boolean {
  try {
    const stat = fs.statSync(lockPath);
    const processStartMs = Date.now() - process.uptime() * 1000;
    return stat.mtimeMs < processStartMs - 5000;
  } catch {
    return false;
  }
}

function readLockFileKind(lockPath: string): PdfiumRuntimeKind | null {
  try {
    const raw = fs.readFileSync(lockPath, "utf8").trim();
    if (raw === "sync" || raw === "async") {
      return raw;
    }
  } catch {
    // Ignore read failures on lock file
  }
  return null;
}

function tryAcquireLockFile(lockPath: string, kind: PdfiumRuntimeKind): boolean {
  const writeNewLock = (): number => fs.openSync(lockPath, "wx", 0o600);
  let fd: number;
  try {
    fd = writeNewLock();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST" && isLockFileStale(lockPath)) {
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // Another thread may have removed or reclaimed it concurrently
      }
      fd = writeNewLock();
    } else {
      throw err;
    }
  }
  try {
    fs.writeFileSync(fd, kind, "utf8");
  } finally {
    fs.closeSync(fd);
  }
  return true;
}

/**
 * Claim the process-wide PDFium native runtime slot across JS realms and `worker_threads`.
 * PDFium maintains global process state (`FPDF_InitLibraryWithConfig` / `FPDF_DestroyLibrary`),
 * so initializing multiple independent runtimes in the same process is unsafe.
 */
export function acquirePdfiumRuntime(kind: PdfiumRuntimeKind, operation: string): symbol {
  const state = getGuardState();
  const desired = kindToSlotCode(kind);
  const previous = Atomics.compareExchange(state.slot, 0, SLOT_FREE, desired);
  if (previous !== SLOT_FREE) {
    const activeKind = state.activeRuntime?.kind ?? slotCodeToKind(previous) ?? "active";
    throw createRuntimeActiveError(
      `Cannot initialize a second ${kind} PDFium runtime while an active ${activeKind} runtime is open in this process. PDFium uses global process state; close the active runtime first or isolate concurrent runtimes in separate processes.`,
      operation,
    );
  }

  const lockPath = runtimeLockPath();
  let lockFileHeld = false;
  try {
    lockFileHeld = tryAcquireLockFile(lockPath, kind);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      const existingKind = readLockFileKind(lockPath) ?? "active";
      Atomics.store(state.slot, 0, SLOT_FREE);
      throw createRuntimeActiveError(
        `Cannot initialize a second ${kind} PDFium runtime while an active ${existingKind} runtime is open in this process. PDFium uses global process state; close the active runtime first or isolate concurrent runtimes in separate processes.`,
        operation,
      );
    }
    // Non-EEXIST FS errors (e.g. read-only tmpdir) fall back cleanly to the SharedArrayBuffer guard.
    lockFileHeld = false;
  }

  const token = Symbol(`pdfium-${kind}`);
  let onExit: (() => void) | undefined;
  if (isMainThread && lockFileHeld) {
    onExit = () => {
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // Ignore cleanup errors during process teardown
      }
    };
    process.once("exit", onExit);
  }

  state.activeRuntime = { kind, token, lockPath, lockFileHeld, onExit };
  return token;
}

/**
 * Release the process-wide PDFium native runtime slot held by `token`.
 */
export function releasePdfiumRuntime(token: symbol): void {
  const state = getGuardState();
  const current = state.activeRuntime;
  if (current?.token !== token) {
    return;
  }
  if (current.lockFileHeld) {
    try {
      fs.unlinkSync(current.lockPath);
    } catch {
      // Ignore cleanup errors if already removed
    }
  }
  if (current.onExit) {
    process.off("exit", current.onExit);
  }
  state.activeRuntime = null;
  Atomics.store(state.slot, 0, SLOT_FREE);
}

/**
 * Inspect which PDFium runtime kind is currently active in this process, if any.
 */
export function getActivePdfiumRuntimeKind(): PdfiumRuntimeKind | null {
  const state = getGuardState();
  const sabKind = state.activeRuntime?.kind ?? slotCodeToKind(Atomics.load(state.slot, 0));
  if (sabKind) {
    return sabKind;
  }
  const lockPath = runtimeLockPath();
  if (fs.existsSync(lockPath) && !isLockFileStale(lockPath)) {
    return readLockFileKind(lockPath);
  }
  return null;
}

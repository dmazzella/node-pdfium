import {
  FPDF_ERR_FILE,
  FPDF_ERR_FORMAT,
  FPDF_ERR_PAGE,
  FPDF_ERR_PASSWORD,
  FPDF_ERR_SECURITY,
  FPDF_ERR_SUCCESS,
  FPDF_ERR_UNKNOWN,
} from "./raw/pdfium_raw.ts";

/** Additional PDFium error codes (including XFA codes) and library lifecycle error codes. */
export const PDFIUM_ERROR_NAMES: Readonly<Record<number, string>> = Object.freeze({
  [FPDF_ERR_SUCCESS]: "FPDF_ERR_SUCCESS",
  [FPDF_ERR_UNKNOWN]: "FPDF_ERR_UNKNOWN",
  [FPDF_ERR_FILE]: "FPDF_ERR_FILE",
  [FPDF_ERR_FORMAT]: "FPDF_ERR_FORMAT",
  [FPDF_ERR_PASSWORD]: "FPDF_ERR_PASSWORD",
  [FPDF_ERR_SECURITY]: "FPDF_ERR_SECURITY",
  [FPDF_ERR_PAGE]: "FPDF_ERR_PAGE",
  7: "FPDF_ERR_XFALOAD",
  8: "FPDF_ERR_XFALAYOUT",
  [-1]: "PDFIUM_ERR_LIFECYCLE",
  [-2]: "PDFIUM_ERR_BINARY_NOT_FOUND",
  [-3]: "PDFIUM_ERR_ARGUMENT",
  [-4]: "PDFIUM_ERR_RUNTIME_ACTIVE",
  [-5]: "PDFIUM_ERR_ABORTED",
  [-6]: "PDFIUM_ERR_QUEUE_LIMIT",
});

const PDFIUM_ERROR_DESCRIPTIONS: Readonly<Record<number, string>> = Object.freeze({
  [FPDF_ERR_SUCCESS]: "No error",
  [FPDF_ERR_UNKNOWN]: "Unknown PDFium error",
  [FPDF_ERR_FILE]: "File not found or could not be opened",
  [FPDF_ERR_FORMAT]: "File is not in PDF format or is corrupted",
  [FPDF_ERR_PASSWORD]: "Password required or incorrect password",
  [FPDF_ERR_SECURITY]: "Unsupported security scheme",
  [FPDF_ERR_PAGE]: "Page not found or content error",
  7: "Failed to load XFA document",
  8: "Failed to lay out XFA document",
});

/**
 * Structured error thrown by `@node-ctypes/pdfium` operations.
 */
export class PdfiumError extends Error {
  readonly code: number;
  readonly codeName: string;
  readonly operation?: string;

  constructor(message: string, code: number = FPDF_ERR_UNKNOWN, operation?: string) {
    super(message);
    this.name = "PdfiumError";
    this.code = code;
    this.codeName = PDFIUM_ERROR_NAMES[code] ?? `FPDF_ERR_${code}`;
    if (operation !== undefined) {
      this.operation = operation;
    }
  }
}

export function createPdfiumError(
  code: number | bigint,
  operation: string,
  detail?: string,
): PdfiumError {
  const numCode = Number(code);
  const codeName = PDFIUM_ERROR_NAMES[numCode] ?? `FPDF_ERR_${numCode}`;
  const desc = detail ?? PDFIUM_ERROR_DESCRIPTIONS[numCode] ?? `PDFium error code ${numCode}`;
  return new PdfiumError(`${operation} failed (${codeName}): ${desc}`, numCode, operation);
}

export function createLifecycleError(message: string, operation?: string): PdfiumError {
  return new PdfiumError(message, -1, operation);
}

export function createBinaryNotFoundError(message: string): PdfiumError {
  return new PdfiumError(message, -2, "loadLibrary");
}

export function createArgumentError(message: string, operation?: string): PdfiumError {
  return new PdfiumError(message, -3, operation);
}

export function createRuntimeActiveError(message: string, operation?: string): PdfiumError {
  return new PdfiumError(message, -4, operation);
}

export function createAbortedError(
  message = "PDFium operation was aborted",
  operation?: string,
): PdfiumError {
  return new PdfiumError(message, -5, operation);
}

export function createQueueLimitError(message: string, operation?: string): PdfiumError {
  return new PdfiumError(message, -6, operation);
}

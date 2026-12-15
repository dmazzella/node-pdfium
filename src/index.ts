export { PdfiumLibrary } from "./library.ts";
export { PdfDocument } from "./document.ts";
export { PdfPage } from "./page.ts";
export { PdfObject, PdfImage } from "./page-object.ts";
export { PdfTextPage } from "./text-page.ts";
export { PdfBitmap, type PdfBitmapFormat } from "./bitmap.ts";
export { PdfMatrix } from "./matrix.ts";
export { AsyncPdfium, AsyncPdfDocument, type AsyncPdfiumOptions } from "./async.ts";
export { OwnedHandle } from "./lifetime.ts";
export { PdfiumError, PDFIUM_ERROR_NAMES } from "./errors.ts";
export { encodePng, encodePngAsync, type EncodePngOptions } from "./png.ts";
export { createFileStreamSource, createBufferSource } from "./file-access.ts";
export { parsePageRange, runCli, type CliIo } from "./cli.ts";
export {
  DEFAULT_PDFIUM_BUILD,
  PDFIUM_ENV_VAR,
  PDFIUM_SKIP_DOWNLOAD_ENV,
  ensurePdfiumBinary,
  getDefaultCacheDir,
  getPackageVendorDir,
  getPdfiumDownloadUrl,
  getPdfiumTarget,
  installVendorBinary,
  normalizeAsarPath,
  resolvePdfiumLibraryPath,
  type DownloadPdfiumOptions,
  type DownloadPdfiumResult,
  type PdfiumTarget,
  type ResolveBinaryOptions,
  type SupportedArch,
  type SupportedPlatform,
} from "./binary.ts";
export type {
  AddAttachmentOptions,
  ExtractImageOptions,
  GetPageObjectsOptions,
  NUpOptions,
  OpenDocumentOptions,
  PdfAnnotationInfo,
  PdfAttachment,
  PdfBookmark,
  PdfColorScheme,
  PdfCrop,
  PdfCustomSource,
  PdfExtractedImage,
  PdfFlattenResult,
  PdfFontInfo,
  PdfImageMetadata,
  PdfLink,
  PdfMatrixLike,
  PdfMetadata,
  PdfPageBoxes,
  PdfPageObjectType,
  PdfPoint,
  PdfRect,
  PdfRgbaColor,
  PdfRotation,
  PdfSignatureInfo,
  PdfSignatureWidgetInfo,
  PdfSize,
  PdfTaskPriority,
  PdfTextSearchMatch,
  PdfTextSearchOptions,
  PdfiumInitOptions,
  RenderPageOptions,
  SaveDocumentOptions,
} from "./types.ts";
export * as raw from "./raw/index.ts";

export { runSelfAudit } from './audit.ts';
export { burnAndRebuildPdf, selectAdaptiveDpi, toWinAnsiSafe, type BurnOutput } from './burn.ts';
export {
  bboxExpand,
  bboxFromToken,
  bboxIntersects,
  bboxIou,
  bboxOverlapArea,
  bboxUnion,
  buildLinePreservingText,
  detectTabularLineIndices,
  estimatePageSkewDegrees,
  groupTokensIntoLines,
  normalizeBBox,
  splitRawTextItemsToWordTokens,
  unrotateBBoxFromUpright,
  type RawTextItem,
  type TextLine,
} from './geometry.ts';
export { detectNerSpans, titleCaseAllCapsLinePreserveLength } from './ner.ts';
export { enrichPagesWithOcr, shouldRunOcrOnPage } from './ocr.ts';
export { detectPatternSpans, isPlausibleAccountValue, isValidAbaRouting, type PatternOptions } from './patterns.ts';
export { redactPdf } from './pipeline.ts';
export {
  detectRepeatedHeaderFooterSpans,
  propagateDocumentWide,
  expandTiltedOcrNames,
  recoverNamesAboveStreetAddresses,
  recoverStreetAddressesBelowNames,
} from './propagate.ts';
export {
  FINANCIAL_INSTITUTION_PHRASES,
  detectProtectedSpans,
  enforceZeroCorruption,
  isFinancialInstitutionText,
  isTaxFormBoilerplate,
  isValidCusip,
  normalizePhrase,
} from './protect.ts';
export {
  collectIssuerOwnedTokenIndices,
  detectFormTypes,
  detectSpatialSpans,
  isCorporateEntityText,
  isNumericOrTabularSegment,
  looksLikePersonName,
  splitLinesIntoSegments,
  type LineSegment,
  type SpatialOptions,
} from './spatial.ts';
export { UnigramTokenizer, type TokenOffset, type TokenWindow } from './tokenizer.ts';
export {
  REDACTION_CATEGORIES,
  type BBox,
  type CanvasAdapter,
  type CanvasSurface,
  type OcrAdapter,
  type OcrMode,
  type OcrRecognitionResult,
  type OcrWordBox,
  type OnnxNerAdapter,
  type OnnxNerInput,
  type OnnxNerOutput,
  type PageData,
  type PageToken,
  type PdfExtractorAdapter,
  type PipelineAdapters,
  type ProtectedKind,
  type ProtectedSpan,
  type PublicRedactionBox,
  type RedactOptions,
  type RedactResult,
  type RedactionCategory,
  type RedactionReport,
  type RedactionSource,
  type RedactionSpan,
  type RenderedPageImage,
  type RotationDegrees,
  type SelfAuditResult,
} from './types.ts';
export * from './workerProtocol.ts';
export { CONFIRMED_NER_FINANCIAL_INSTITUTION_PHRASES, SAFE_SINGLE_TOKEN_FINANCIAL_BRANDS, hasLegalEntitySuffix } from './financialBrands.ts';

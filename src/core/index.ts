export { asOcrEngine, TesseractOcrEngine, fromLegacyOcrAdapter } from './tesseractEngine.ts';
export type { OcrEngine, OcrResult, OcrRun, OcrScope, PixelImage } from './ocrEngine.ts';
export { locateRange, type LocatedRange, type TextRange } from './textGeometry.ts';
export type { CharacterSpan } from './types.ts';
export type { AuditedDocument, SurvivingPage, SurvivingToken } from './document.ts';
export { PrivacyClear, sealRelease, type PrivacyClearChecks } from './finalize.ts';
export {
  buildSignZoneLumaContext,
  extractPageAmountReads,
  parseMoneyToken,
  projectOutputPageToUpright,
  projectUprightBoxToOutput,
  reconcileDisplayedAmounts,
  type AmountRead,
  type AmountReconciliationResult,
  type AmountSignEvidence,
  type DisplayedAmount,
  type DisplayedAmountId,
  type OutputPageTransform,
  type ReconcileDisplayedAmountsOptions,
  type SignZoneLumaContext,
  type SignedCents,
  type UnresolvedSignAmount,
} from './displayedAmount.ts';
export {
  LOW_OCR_CONFIDENCE_THRESHOLD,
  buildSafeOutputFilename,
  computeAssurance,
  type AssuranceInput,
} from './assurance.ts';
export {
  FORM_FLOORS,
  detectFormTypes,
  detectFormTypesForPage,
  detectPageFormInstances,
  evaluateFormMinimums,
  type FormIdentifierFloor,
  type FormType,
} from './forms.ts';
export {
  auditOutputPixels,
  inspectOutputDocument,
  type OutputDocumentInspection,
  type OutputPixelAuditOptions,
  type OutputPixelVerificationResult,
  type WitnessPageSurface,
} from './outputWitness.ts';
export { inspectPdfStructure, type PdfStructureInspection } from './pdfStructure.ts';
export { classifyPageTokens } from './tokenClass.ts';
export {
  MODEL_SIGNAL_THRESHOLD,
  decide,
  type KeepProof,
  type Signal,
  type TokenDecision,
} from './disclosurePolicy.ts';
export {
  boundedLevenshtein,
  collectBurnedTokenKeys,
  findFuzzyPixelLeaks,
  freezePreservationObligations,
  reconcileLedger,
  reconcileOutputAudit,
  tokenKey,
  type FrozenPreservationObligations,
  type ReconcileAuditOptions,
} from './ledger.ts';
export {
  burnAndRebuildPdf,
  safePaddedBar,
  selectAdaptiveDpi,
  toWinAnsiSafe,
  type BurnOutput,
  type BurnedPageSurface,
} from './burn.ts';
export {
  asRasterBBox,
  asUprightBBox,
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
  isInverted180Angle,
  isVerticalAngle,
  normalizeBBox,
  readingGapBetweenTokens,
  rotateBBoxToUpright,
  splitRawTextItemsToWordTokens,
  unrotateBBoxFromUpright,
  type OrientedRunBasis,
  type RasterBBox,
  type RawTextItem,
  type TextLine,
  type UprightBBox,
} from './geometry.ts';
export {
  BAR_FILL_COLOR,
  BAR_LABEL_COLOR,
  INK_LUMA_THRESHOLD,
  INK_SCAN_DPI,
  INK_SCAN_MAX_DIM_PX,
  VISIBLE_TOKEN_LUMA_THRESHOLD,
  buildInkMask,
  componentsStraddling,
  detect1DBarcodeRegions,
  detectBarcodeRegions,
  findConnectedComponents,
  findUnexplainedGlyphClusters,
  hashLumaRegion,
  mergeOcrRegions,
  removeGridRules,
  rgbaToLuma,
  sampleInkRatioFromLuma,
  snapBarToInkGaps,
  type InkAnalysisResult,
  type InkComponent,
} from './inkMap.ts';
export { detectNerSpans, titleCaseAllCapsLinePreserveLength, verifyNerAdapterCanary } from './ner.ts';
export { enrichPagesWithOcr, shouldRunOcrOnPage } from './ocr.ts';
export {
  orchestratePageOcr,
  orchestrateRegionOcr,
  type LowLevelOcrRunner,
  type RegionOcrResult,
} from './ocrOrchestrate.ts';
export {
  compactDigitRuns,
  confusableDigitView,
  isIdentifierShapedOcrWord,
  mergeOcrPasses,
  sanitizeOcrWords,
  type CompactDigitRun,
} from './ocrText.ts';
export {
  detectPatternSpans,
  isPlausibleAccountValue,
  isValidAbaRouting,
  isValidIban,
  normalizeForPatternDetection,
  type PatternOptions,
} from './patterns.ts';
export {
  computeTextRunGeometry,
  extractPagesWithPdfjs,
  hasUntrustedChars,
  type PdfJsDocumentLike,
  type PdfJsLoadingTaskLike,
  type PdfJsModuleLike,
  type PdfJsPageLike,
} from './pdfjsExtract.ts';
export { redactPdf } from './pipeline.ts';
export {
  detectRepeatedHeaderFooterSpans,
  expandTiltedOcrNames,
  propagateDocumentWide,
  recoverNamesAboveStreetAddresses,
  recoverStreetAddressesBelowNames,
} from './propagate.ts';
export {
  FINANCIAL_INSTITUTION_PHRASES,
  detectProtectedSpans,
  enforceZeroCorruption,
  findMatchedFinancialBrandPhrase,
  isFinancialInstitutionText,
  isTaxFormBoilerplate,
  isValidCusip,
  isValidIsin,
  normalizePhrase,
  type ProtectionFilterResult,
} from './protect.ts';
export {
  collectIssuerOwnedTokenIndices,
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
  type AssuranceLevel,
  type AssuranceReason,
  type AssuranceReasonCode,
  type AssuranceVerdict,
  type AuditVerdict,
  type BBox,
  type BlockedRedactResult,
  type CanvasAdapter,
  type CanvasSurface,
  type ClassifiedToken,
  type FidelityReviewResult,
  type FormFloorMiss,
  type LedgerSummary,
  type LumaImage,
  type OcrAdapter,
  type OcrMode,
  type OcrRecognitionResult,
  type OcrWordBox,
  type OnnxNerAdapter,
  type OnnxNerInput,
  type OnnxNerOutput,
  type PageCoverage,
  type PageData,
  type PageFormInstance,
  type PageToken,
  type PdfExtractorAdapter,
  type PipelineAdapters,
  type PrivacyUncertainReviewResult,
  type ProtectedKind,
  type ProtectedSpan,
  type ProtectionTier,
  type PublicRedactionBox,
  type RedactOptions,
  type RedactResult,
  type Release,
  type RedactionCategory,
  type RedactionReport,
  type RedactionSource,
  type RedactionSpan,
  type RenderedPageImage,
  type ReviewItem,
  type RotationDegrees,
  type SelfAuditResult,
  type TokenClass,
  type TokenDisposition,
  type TokenProvenance,
  type ValueTokenKind,
  type VerifiedRedactResult,
} from './types.ts';
export * from './workerProtocol.ts';
export {
  CONFIRMED_NER_FINANCIAL_INSTITUTION_PHRASES,
  PERSON_SHAPED_BRANDS,
  SAFE_SINGLE_TOKEN_FINANCIAL_BRANDS,
  STREET_SHAPED_BRANDS,
  hasLegalEntitySuffix,
  isAmbiguousBrandPhrase,
} from './financialBrands.ts';
export {
  buildAuditedLayout, formatAuditedText,
  type AuditedLayout, type AuditedLayoutPage, type AuditedLine, type AuditedPageView, type AuditedTable,
  type Cell, type LayoutOptions, type LayoutProvider, type TableProposal,
} from './layout.ts';
export {
  FORM_MANIFESTS,
  extractPageYearTokens,
  resolveDocumentCalendarYear,
  type CalendarYear,
  type FormBoxSpec,
  type FormManifest,
  type PageYearToken,
  type RevisionDate,
} from './formManifests.ts';
export {
  extractFormBoxReads, formatAuditedFiguresText, prepareAuditedDocument,
  type BoxRead, type FigureLine, type PreparedDocument, type PreparedField, type PreparedFormType,
} from './prepare.ts';

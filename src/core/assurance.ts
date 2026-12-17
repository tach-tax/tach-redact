import type {
  AssuranceLevel,
  AssuranceReason,
  AssuranceReasonCode,
  AssuranceVerdict,
  PageCoverage,
  PageFormInstance,
  PublicRedactionBox,
  RedactionCategory,
  RedactionReport,
  SelfAuditResult,
} from './types.ts';

export interface FormIdentifierFloor {
  readonly formType: string;
  readonly requireTin: boolean;
  readonly requireName: boolean;
  readonly requireStreetAddress: boolean;
}

/**
 * Expected minimum identifier floors for recognized U.S. tax form types.
 * An unmet floor adds EXPECTED_IDENTIFIER_MISSING -> review (never green on a missing SSN/name).
 */
export const FORM_FLOORS: Readonly<Record<string, FormIdentifierFloor>> = {
  'W-2': { formType: 'W-2', requireTin: true, requireName: true, requireStreetAddress: true },
  '1099-B': { formType: '1099-B', requireTin: true, requireName: true, requireStreetAddress: true },
  '1099-DIV': { formType: '1099-DIV', requireTin: true, requireName: true, requireStreetAddress: true },
  '1099-INT': { formType: '1099-INT', requireTin: true, requireName: true, requireStreetAddress: true },
  '1099-NEC': { formType: '1099-NEC', requireTin: true, requireName: true, requireStreetAddress: true },
  '1099-MISC': { formType: '1099-MISC', requireTin: true, requireName: true, requireStreetAddress: false },
  '1099-R': { formType: '1099-R', requireTin: true, requireName: true, requireStreetAddress: false },
  '1099-SA': { formType: '1099-SA', requireTin: true, requireName: true, requireStreetAddress: false },
  '1099-G': { formType: '1099-G', requireTin: true, requireName: true, requireStreetAddress: false },
  '1099-K': { formType: '1099-K', requireTin: true, requireName: true, requireStreetAddress: false },
  '1099-DA': { formType: '1099-DA', requireTin: true, requireName: true, requireStreetAddress: false },
  '1098': { formType: '1098', requireTin: true, requireName: true, requireStreetAddress: false },
  '1098-T': { formType: '1098-T', requireTin: true, requireName: true, requireStreetAddress: false },
  '1098-E': { formType: '1098-E', requireTin: true, requireName: true, requireStreetAddress: false },
  'K-1': { formType: 'K-1', requireTin: true, requireName: true, requireStreetAddress: false },
  'RSU supplement': { formType: 'RSU supplement', requireTin: true, requireName: true, requireStreetAddress: true },
  '1040': { formType: '1040', requireTin: true, requireName: true, requireStreetAddress: true },
};

export const LOW_OCR_CONFIDENCE_THRESHOLD = 55;

export interface AssuranceInput {
  readonly formTypesDetected: readonly string[];
  readonly formsByPage?: readonly PageFormInstance[];
  readonly boxes?: readonly PublicRedactionBox[];
  readonly countsByCategory: Readonly<Record<RedactionCategory, number>>;
  readonly totalRedactions: number;
  readonly imageOnlyUnscannedPages: readonly number[];
  readonly imageDecodeErrorPages?: readonly number[];
  readonly nerStatus?: 'loaded' | 'disabled' | 'unavailable';
  readonly rejectedProtectedCount?: number;
  readonly coverage?: readonly PageCoverage[];
  readonly selfAudit: SelfAuditResult;
  readonly hasXfa?: boolean;
}

function addReason(
  reasons: AssuranceReason[],
  code: AssuranceReasonCode,
  severity: 'blocked' | 'review',
  message: string,
  pages?: readonly number[],
): void {
  reasons.push({
    code,
    severity,
    message,
    ...(pages !== undefined && pages.length > 0 ? { pages } : {}),
  });
}

function checkFormFloors(input: AssuranceInput): { readonly messages: string[]; readonly pages: number[] } {
  const messages: string[] = [];
  const pagesSet = new Set<number>();

  // Prefer per-page / per-region form-floor verification whenever per-page instances and boxes are available.
  if (input.formsByPage !== undefined && input.formsByPage.length > 0 && input.boxes !== undefined) {
    const boxesByPage = new Map<number, PublicRedactionBox[]>();
    for (const box of input.boxes) {
      const list = boxesByPage.get(box.page);
      if (list !== undefined) list.push(box);
      else boxesByPage.set(box.page, [box]);
    }

    for (const inst of input.formsByPage) {
      if (inst.isContinuation === true) continue;
      const allPageBoxes = boxesByPage.get(inst.pageIndex) ?? [];
      const regionBoxes =
        inst.yMin !== undefined && inst.yMax !== undefined
          ? allPageBoxes.filter((b) => b.bbox.y + b.bbox.h >= inst.yMin! && b.bbox.y <= inst.yMax!)
          : allPageBoxes;

      let tin = 0;
      let name = 0;
      let addr = 0;
      for (const box of regionBoxes) {
        if (box.category === 'SSN' || box.category === 'ITIN') tin += 1;
        else if (box.category === 'NAME') name += 1;
        // The pattern layer masks ZIP+4 extensions separately. A postal
        // suffix alone provides no evidence that the street was found.
        else if (box.category === 'STREET_ADDRESS' && box.source !== 'pattern') addr += 1;
      }

      for (const formType of inst.formTypes) {
        const floor = FORM_FLOORS[formType];
        if (floor === undefined) continue;
        const missingForForm: string[] = [];
        const minTins = formType === '1040' && inst.minTins !== undefined ? inst.minTins : 1;
        // On a joint Form 1040, exclude TINs inside dependent rows when checking the taxpayer+spouse minTins floor
        // so a taxpayer SSN + dependent SSN can never mask a missing spouse SSN!
        const depRows =
          formType === '1040' && inst.expectedPersonRows !== undefined
            ? inst.expectedPersonRows.filter((r) => r.role === 'dependent')
            : [];
        const boxCenterInRow = (b: PublicRedactionBox, row: { readonly yMin: number; readonly yMax: number }): boolean => {
          const cy = b.bbox.y + b.bbox.h * 0.5;
          return cy >= row.yMin && cy <= row.yMax;
        };
        const effectiveTin =
          depRows.length > 0
            ? regionBoxes.filter(
                (b) =>
                  (b.category === 'SSN' || b.category === 'ITIN') &&
                  !depRows.some((dr) => boxCenterInRow(b, dr)),
              ).length
            : tin;
        if (floor.requireTin && effectiveTin < minTins) {
          missingForForm.push(minTins > 1 ? `SSN/ITIN (expected >= ${minTins})` : 'SSN/ITIN');
        }
        if (floor.requireName && name < 1) missingForForm.push('NAME');
        if (floor.requireStreetAddress && addr < 1) missingForForm.push('STREET_ADDRESS');

        // Form 1040 per-role person-row verification: taxpayer, spouse, and dependent rows must
        // each be independently covered using vertical center matching so tight 14-16pt rows never
        // borrow an adjacent row's SSN/NAME.
        if (formType === '1040' && inst.expectedPersonRows !== undefined) {
          for (const row of inst.expectedPersonRows) {
            const rowBoxes = regionBoxes.filter((b) => boxCenterInRow(b, row));
            const hasRowName = rowBoxes.some((b) => b.category === 'NAME');
            const hasRowTin = rowBoxes.some((b) => b.category === 'SSN' || b.category === 'ITIN');
            if (row.requireName !== false && !hasRowName) {
              missingForForm.push(`${row.role} NAME`);
            }
            if (row.requireTin && !hasRowTin) {
              missingForForm.push(`${row.role} SSN/ITIN`);
            }
          }
        }

        if (missingForForm.length > 0) {
          const uniqueMissing = [...new Set(missingForForm)];
          messages.push(`${formType} (page ${inst.pageIndex + 1}) missing ${uniqueMissing.join(', ')}`);
          pagesSet.add(inst.pageIndex);
        }
      }
    }
    return { messages, pages: [...pagesSet].sort((a, b) => a - b) };
  }

  const tinCount = (input.countsByCategory.SSN ?? 0) + (input.countsByCategory.ITIN ?? 0);
  const nameCount = input.countsByCategory.NAME ?? 0;
  const addrCount = input.countsByCategory.STREET_ADDRESS ?? 0;

  for (const formType of input.formTypesDetected) {
    const floor = FORM_FLOORS[formType];
    if (floor === undefined) continue;
    const missingForForm: string[] = [];
    if (floor.requireTin && tinCount < 1) missingForForm.push('SSN/ITIN');
    if (floor.requireName && nameCount < 1) missingForForm.push('NAME');
    if (floor.requireStreetAddress && addrCount < 1) missingForForm.push('STREET_ADDRESS');
    if (missingForForm.length > 0) {
      messages.push(`${formType} missing ${missingForForm.join(', ')}`);
    }
  }
  return { messages, pages: [] };
}

/**
 * Single canonical owner of the redaction assurance verdict.
 * Both the browser UI and Node CLI render this exact verdict and exit/gate strictly from it.
 * Green (`verified`) means every check that could have failed ran and passed.
 */
export function computeAssurance(report: AssuranceInput | RedactionReport): AssuranceVerdict {
  const reasons: AssuranceReason[] = [];
  const audit = report.selfAudit;

  // --- BLOCKED reasons ---
  if (
    audit.leakedValueCount > 0 ||
    audit.leakedBytesCount > 0 ||
    audit.residualPatternCount > 0 ||
    !audit.structuralClean ||
    !audit.metadataClean
  ) {
    addReason(
      reasons,
      'AUDIT_LEAK_OR_RESIDUAL',
      'blocked',
      'Self-audit detected a leaked value, residual identifier pattern, or unstripped PDF structure/metadata.',
    );
  }

  if ((audit.residualPixelFindings ?? 0) > 0) {
    addReason(
      reasons,
      'RESIDUAL_PIXEL_FINDING',
      'blocked',
      `Output pixel verification found ${audit.residualPixelFindings} readable identifier(s) remaining on the burned page image.`,
    );
  }

  if (report.imageOnlyUnscannedPages.length > 0) {
    addReason(
      reasons,
      'UNSCANNED_PAGE',
      'blocked',
      `${report.imageOnlyUnscannedPages.length} page(s) require OCR but were not scanned.`,
      report.imageOnlyUnscannedPages,
    );
  }

  if ('imageDecodeErrorPages' in report && report.imageDecodeErrorPages !== undefined && report.imageDecodeErrorPages.length > 0) {
    addReason(
      reasons,
      'IMAGE_DECODE_FAILED',
      'blocked',
      `${report.imageDecodeErrorPages.length} page(s) contain image streams (e.g. CCITT/JBIG2/JPEG2000) that failed to decode.`,
      report.imageDecodeErrorPages,
    );
  }

  if (!audit.visualBarsVerified || audit.barStraddleClean === false) {
    addReason(
      reasons,
      'VISUAL_BAR_FAILED',
      'blocked',
      'One or more burned redaction bars failed opacity or glyph-coverage verification.',
    );
  }

  const ambiguous = report.coverage?.filter(c => c.ambiguousFields).map(c => c.pageIndex) ?? [];
  if (ambiguous.length) {
    addReason(reasons, 'AMBIGUOUS_OCR_FIELD', 'blocked',
      'OCR could not separate or read an identifier or financial field safely.', ambiguous);
  }

  // --- REVIEW reasons ---
  if (report.totalRedactions === 0) {
    addReason(
      reasons,
      'ZERO_REDACTIONS',
      'review',
      'Nothing was redacted. No identifiers were found. If this document contains personal data, do not share it.',
    );
  }

  const missingFloors = checkFormFloors(report);
  if (missingFloors.messages.length > 0) {
    addReason(
      reasons,
      'EXPECTED_IDENTIFIER_MISSING',
      'review',
      `Detected tax form is missing expected identifier(s): ${missingFloors.messages.join('; ')}.`,
      missingFloors.pages,
    );
  }

  if (report.nerStatus === 'unavailable') {
    addReason(
      reasons,
      'NER_UNAVAILABLE',
      'review',
      'Local ONNX NER model was unavailable; unanchored names and addresses outside labeled boxes may be missed.',
    );
  } else if (report.nerStatus === 'disabled') {
    addReason(
      reasons,
      'NER_DISABLED',
      'review',
      'Local ONNX NER was explicitly disabled; only deterministic patterns and 2D box anchors ran.',
    );
  }

  const coverage = report.coverage ?? [];
  const unreadPages = coverage.filter((c) => c.unexplained > 0).map((c) => c.pageIndex);
  if (unreadPages.length > 0) {
    addReason(
      reasons,
      'UNREAD_REGIONS',
      'review',
      `${unreadPages.length} page(s) contain unexplained ink or unread handwriting regions.`,
      unreadPages,
    );
  }

  const lowConfPages = coverage
    .filter((c) => c.ocrMeanConf !== null && c.ocrMeanConf < LOW_OCR_CONFIDENCE_THRESHOLD)
    .map((c) => c.pageIndex);
  if (lowConfPages.length > 0) {
    addReason(
      reasons,
      'LOW_OCR_CONFIDENCE',
      'review',
      `OCR confidence was below ${LOW_OCR_CONFIDENCE_THRESHOLD}% on ${lowConfPages.length} page(s).`,
      lowConfPages,
    );
  }

  if (audit.pixelVerificationRun === false) {
    addReason(
      reasons,
      'PIXEL_VERIFY_SKIPPED',
      'review',
      'Post-burn output pixel OCR verification was skipped.',
    );
  } else if ((audit.unverifiedPixelPages?.length ?? 0) > 0) {
    addReason(
      reasons,
      'UNREAD_REGIONS',
      'review',
      'Post-burn output pixel OCR returned no readable tokens on one or more non-blank pages; verification is inconclusive.',
      audit.unverifiedPixelPages,
    );
  }

  if ((audit.pixelReburnCount ?? 0) > 0) {
    addReason(
      reasons,
      'OUTPUT_PIXEL_REBURN',
      'review',
      'Output pixel verification caught a missed identifier and re-burned it; inspect the page visually for any other missed text.',
    );
  }

  if ((report.rejectedProtectedCount ?? 0) > 0) {
    addReason(
      reasons,
      'IDENTIFIER_REJECTED_BY_PROTECTION',
      'review',
      `${report.rejectedProtectedCount} candidate span(s) conflicted with protected tax figures and require manual review.`,
    );
  }

  const expectedProt = audit.protectedTokensExpected;
  if (expectedProt !== undefined && audit.protectedTokensPreserved < expectedProt) {
    addReason(
      reasons,
      'PROTECTED_TOKEN_DROPPED',
      'review',
      `${expectedProt - audit.protectedTokensPreserved} protected tax token(s) were unexpectedly dropped from the output.`,
    );
  }

  if ((audit.residualSuspiciousCount ?? 0) > 0) {
    addReason(
      reasons,
      'UNVERIFIED_RESIDUAL_CONTENT',
      'review',
      `Independent residual scan found ${audit.residualSuspiciousCount} unprotected digit run(s) or populated identity field(s) requiring visual review.`,
    );
  }

  if ('hasXfa' in report && report.hasXfa === true) {
    addReason(
      reasons,
      'XFA_UNSUPPORTED',
      'review',
      'PDF contains an XFA form layer that pdf.js renders as a placeholder; verify output visually.',
    );
  }

  let level: AssuranceLevel = 'verified';
  if (reasons.some((r) => r.severity === 'blocked') || audit.verdict === 'fail') {
    level = 'blocked';
  } else if (reasons.length > 0 || audit.verdict !== 'pass' || !audit.passed) {
    level = 'review';
  }

  return { level, reasons };
}

/**
 * Generates a privacy-safe default output filename (`redacted-N.pdf`) so taxpayer names
 * in input filenames (e.g. `JORDAN_SMITH_W2.pdf`) never leak into downloaded outputs.
 * When `preserveName` is explicitly requested, strips any token matching a redacted value.
 */
export function buildSafeOutputFilename(
  fileIndexZeroBased: number,
  originalFilename?: string,
  redactedValues: readonly string[] = [],
  preserveName = false,
): string {
  const safeDefault = `redacted-${fileIndexZeroBased + 1}.pdf`;
  if (!preserveName || originalFilename === undefined || originalFilename.trim().length === 0) {
    return safeDefault;
  }

  const base = originalFilename.replace(/^.*[/\\]/, '').replace(/\.pdf$/i, '');
  const redactTokens = new Set<string>();
  for (const val of redactedValues) {
    for (const part of val.toLowerCase().split(/[^a-z0-9]+/)) {
      if (part.length >= 2) redactTokens.add(part);
    }
  }

  const keptParts = base
    .split(/[^A-Za-z0-9]+/)
    .filter((part) => part.length > 0 && !redactTokens.has(part.toLowerCase()));
  if (keptParts.length === 0) return safeDefault;
  return `${keptParts.join('_')}.redacted.pdf`;
}

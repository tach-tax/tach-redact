import { inspectPdfStructure } from './pdfStructure.ts';
import type { PageData, PdfExtractorAdapter } from './types.ts';
import { scanOutputPageIndependently } from './witnessChecks.ts';

/**
 * Independent post-burn output document witness.
 * STRICT DATA & MODULE BOUNDARY:
 *  - Receives ONLY final output PDF bytes, `redactEin`, and `pdfAdapter`.
 *  - NEVER receives detector spans, redacted values, input protected tokens, or burner expectations.
 *  - NEVER imports `tokenClass.ts` or `disclosurePolicy.ts` (independent output scanner only!).
 */

export interface OutputDocumentInspection {
  readonly outPages: readonly PageData[];
  readonly fullOutText: string;
  readonly decodedStreamText: string;
  readonly residualPatternCount: number;
  readonly textAmbiguousCount: number;
  readonly metadataClean: boolean;
  readonly structuralClean: boolean;
  readonly issues: readonly string[];
}

export async function inspectOutputDocument(
  outputPdfBytes: Uint8Array,
  redactEin: boolean,
  pdfAdapter: PdfExtractorAdapter,
  expectedPageCount?: number,
): Promise<OutputDocumentInspection> {
  const outPages = await pdfAdapter.extractPages(outputPdfBytes);
  const fullOutText = outPages.map((p) => p.tokens.map((t) => t.str).join(' ')).join('\n');
  const struct = await inspectPdfStructure(outputPdfBytes);

  const issues: string[] = [...struct.issues];
  let structuralClean = struct.structuralClean;
  let residualPatternCount = 0;
  let textAmbiguousCount = 0;

  // P1-04: Reconcile exact unique 0..N-1 output page coverage and propagate extraction/inspect errors!
  const targetCount = expectedPageCount ?? struct.pageCount;
  if (outPages.length !== struct.pageCount || struct.pageCount !== targetCount) {
    structuralClean = false;
    issues.push(
      `Output page count mismatch: extracted ${outPages.length} page(s), structure reports ${struct.pageCount}, expected ${targetCount}.`,
    );
  }
  const seenPageIndices = new Set<number>();
  for (const page of outPages) {
    if (!Number.isInteger(page.pageIndex) || page.pageIndex < 0 || page.pageIndex >= targetCount || seenPageIndices.has(page.pageIndex)) {
      structuralClean = false;
      issues.push(`Output extractor returned invalid or duplicate page index ${String(page.pageIndex)}.`);
    }
    seenPageIndices.add(page.pageIndex);
    if (page.hasDocumentInspectError === true || page.hasImageDecodeError === true) {
      structuralClean = false;
      issues.push(`Output inspection failed on page ${page.pageIndex + 1} (decode or structural inspect error).`);
    }
  }
  for (let p = 0; p < targetCount; p += 1) {
    if (!seenPageIndices.has(p)) {
      structuralClean = false;
      issues.push(`Output extractor omitted page ${p + 1} of ${targetCount}.`);
    }
  }

  for (const page of outPages) {
    const scan = scanOutputPageIndependently(page, { redactEin, includeInvisibleText: true });
    for (const f of scan.findings) {
      residualPatternCount += 1;
      issues.push(
        `Residual ${f.category} (${f.reason}) detected in rebuilt text layer on page ${page.pageIndex + 1}.`,
      );
    }
    textAmbiguousCount += scan.ambiguousCount;
    for (const reason of scan.ambiguousReasons) {
      issues.push(
        `Ambiguous token (${reason}) remained visible in rebuilt text layer on page ${page.pageIndex + 1}.`,
      );
    }
  }

  return {
    outPages,
    fullOutText,
    decodedStreamText: struct.decodedStreamText,
    residualPatternCount,
    textAmbiguousCount,
    metadataClean: struct.metadataClean,
    structuralClean,
    issues,
  };
}

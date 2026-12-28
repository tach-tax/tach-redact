import { describe, expect, it } from 'vitest';
import { NodeOnnxNerAdapter, resolveModelPaths } from '../src/cli/onnxAdapter.ts';
import { splitRawTextItemsToWordTokens } from '../src/core/geometry.ts';
import { detectNerSpans } from '../src/core/ner.ts';
import {
  detectProtectedSpans,
  enforceZeroCorruption,
  hasLegalEntitySuffix,
  isFinancialInstitutionText,
} from '../src/core/protect.ts';
import { detectSpatialSpans } from '../src/core/spatial.ts';
import { UnigramTokenizer } from '../src/core/tokenizer.ts';
import type { PageData } from '../src/core/types.ts';

function makePage(lines: readonly { readonly text: string; readonly x: number; readonly y: number }[]): PageData {
  const raw = lines.map((l) => ({
    str: l.text,
    x: l.x,
    y: l.y,
    w: l.text.length * 6,
    h: 11,
    fontSize: 10,
  }));
  const tokens = splitRawTextItemsToWordTokens(raw, 0);
  const rawCharCount = tokens.reduce((acc, t) => acc + t.str.length, 0);
  return {
    pageIndex: 0,
    width: 612,
    height: 792,
    tokens,
    rawCharCount,
    isImageOnly: false,
    ocrUsed: false,
  };
}

describe('Empirically verified financial brand allowlist & two-tier legal-entity suffix guard', () => {
  it("preserves Sandler O'Neill, Lazard Freres (accented), and 6-token Merrill Lynch Pierce Fenner & Smith", () => {
    expect(isFinancialInstitutionText("Sandler O'Neill")).toBe(true);
    expect(isFinancialInstitutionText('Lazard Frères')).toBe(true);
    expect(isFinancialInstitutionText('Merrill Lynch, Pierce, Fenner & Smith')).toBe(true);
    expect(isFinancialInstitutionText('Charles Schwab & Co.,')).toBe(true);
    // Zero single-surname collisions:
    expect(isFinancialInstitutionText('Marcus')).toBe(false);
    expect(isFinancialInstitutionText('Morgan')).toBe(false);
    expect(isFinancialInstitutionText('Baird')).toBe(false);

    const page = makePage([
      { text: "PAYER: Sandler O'Neill and Lazard Frères", x: 40, y: 40 },
      { text: 'Merrill Lynch Pierce Fenner & Smith', x: 40, y: 60 },
    ]);
    const prot = detectProtectedSpans(page).filter((s) => s.kind === 'FINANCIAL_INSTITUTION');
    const labels = prot.map((s) => s.label);
    expect(labels.some((l) => l.includes("O'Neill"))).toBe(true);
    expect(labels.some((l) => l.includes('Lazard'))).toBe(true);
    expect(labels.some((l) => l.includes('Merrill Lynch Pierce Fenner & Smith'))).toBe(true);
  });

  it('protects boutique firms while still redacting personal grantor trusts, David Co, and recipient-anchored William Blair', () => {
    expect(hasLegalEntitySuffix('Jonathan Miller LLC', false)).toBe(true);
    expect(hasLegalEntitySuffix('Baird Wealth Management', false)).toBe(true);
    expect(hasLegalEntitySuffix('Daniel Carter & Co.', false)).toBe(true);
    expect(hasLegalEntitySuffix('JOHN A SMITH REVOCABLE TRUST', false)).toBe(false);
    expect(hasLegalEntitySuffix('JANE DOE LIVING TRUST', false)).toBe(false);
    expect(hasLegalEntitySuffix('David Co', false)).toBe(false);
    expect(hasLegalEntitySuffix('David Patel, CPA', false)).toBe(false);
    expect(hasLegalEntitySuffix('Sarah Bank', true)).toBe(false);

    const page = makePage([
      { text: 'Recipient: David Co   SSN: 000-11-2233', x: 40, y: 40 },
      { text: "RECIPIENT'S name", x: 40, y: 70 },
      { text: 'JOHN A SMITH REVOCABLE TRUST', x: 40, y: 86 },
      { text: 'Recipient: William Blair   SSN: 000-44-5566', x: 40, y: 120 },
    ]);
    const spatial = detectSpatialSpans(page, { redactEin: false });
    const prot = detectProtectedSpans(page);
    const enforced = enforceZeroCorruption(spatial, prot, new Map([[0, page.tokens]]));
    const names = enforced.accepted.filter((s) => s.category === 'NAME').map((s) => s.value);
    expect(names).toContain('David Co');
    expect(names).toContain('JOHN A SMITH REVOCABLE TRUST');
    expect(names).toContain('William Blair');
  });

  it('skips partial NER PERSON hits on boutique firm segments like Jonathan Miller LLC & Baird Wealth Management', async () => {
    const paths = resolveModelPaths();
    expect(paths, 'Real Mozilla NER model must be provisioned (no conditional skip)').not.toBeNull();
    if (paths === null) throw new Error('missing NER model');
    const adapter = await NodeOnnxNerAdapter.load(paths.modelPath, paths.tokenizerPath);
    try {
      const tokenizer = new UnigramTokenizer(adapter.tokenizerJson, 256, 32);
      const page = makePage([
        { text: 'Jonathan Miller LLC', x: 40, y: 40 },
        { text: 'Baird Wealth Management', x: 40, y: 60 },
        { text: "Sandler O'Neill", x: 40, y: 80 },
      ]);
      const spans = await detectNerSpans(page, adapter, tokenizer);
      const values = spans.map((s) => s.value ?? '');
      expect(values.some((v) => v.includes('Jonathan Miller'))).toBe(false);
      expect(values.some((v) => v.includes('Baird'))).toBe(false);
      expect(values.some((v) => v.includes('Sandler'))).toBe(false);
    } finally {
      await adapter.dispose();
    }
  });
});

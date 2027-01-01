import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { createNodeAdapters } from '../src/cli/index.ts';
import { buildAgentExport, buildAuditedLayout, redactPdf } from '../src/core/index.ts';

const FIXTURE_DIR = resolve(import.meta.dirname, 'fixtures/irs-official');

interface OfficialIrsFixtureSpec {
  readonly name: string;
  readonly file: string;
  readonly piiTokens: readonly string[];
  readonly expectedAmounts: readonly string[];
  readonly expectEinRedacted: boolean;
}

const OFFICIAL_IRS_SPECS: readonly OfficialIrsFixtureSpec[] = [
  {
    name: 'Form W-2 Copy B (2025)',
    file: 'w2-2025-copyb-filled.pdf',
    piiTokens: ['900-00-1234', '12-3456789', 'JORDAN', 'RIVERA', '742', 'EVERGREEN'],
    expectedAmounts: ['85,400.00', '12,340.50', '5,294.80', '1,238.30'],
    expectEinRedacted: true,
  },
  {
    name: 'Form 1099-DIV Copy B (2024)',
    file: '1099-div-2024-copyb-filled.pdf',
    piiTokens: ['900-00-1234', '12-3456789', 'JORDAN', 'RIVERA', '742', 'EVERGREEN'],
    expectedAmounts: ['1,450.25', '980.00'],
    expectEinRedacted: true,
  },
  {
    name: 'Form 1099-INT Copy B (2024)',
    file: '1099-int-2024-copyb-filled.pdf',
    piiTokens: ['900-00-1234', '12-3456789', 'JORDAN', 'RIVERA', '742', 'EVERGREEN'],
    expectedAmounts: ['625.50'],
    expectEinRedacted: true,
  },
  {
    name: 'Form 1099-NEC Copy B (2025)',
    file: '1099-nec-2025-copyb-filled.pdf',
    piiTokens: ['900-00-1234', '12-3456789', 'JORDAN', 'RIVERA', '742', 'EVERGREEN'],
    expectedAmounts: ['14,200.00'],
    expectEinRedacted: true,
  },
  {
    name: 'Form 1098 Copy B (2025)',
    file: '1098-2025-copyb-filled.pdf',
    piiTokens: ['900-00-1234', '12-3456789', 'JORDAN', 'RIVERA', '742', 'EVERGREEN'],
    expectedAmounts: ['18,450.00', '320,000.00', '06/15/2019'],
    expectEinRedacted: true,
  },
  {
    name: 'Form 1040 Page 1 (2025)',
    file: '1040-2025-p1-filled.pdf',
    piiTokens: ['900001234', '900-00-1234', 'JORDAN', 'RIVERA', '742', 'EVERGREEN'],
    expectedAmounts: ['85,400', '70,400'],
    expectEinRedacted: false,
  },
  {
    name: 'Form 1040 Page 2 (2025)',
    file: '1040-2025-p2-filled.pdf',
    piiTokens: ['021000021', '8844221199'],
    expectedAmounts: ['10,500', '12,340', '1,840'],
    expectEinRedacted: false,
  },
  {
    name: 'Form 8949 Page 1 (2025)',
    file: '8949-2025-p1-filled.pdf',
    piiTokens: ['900-00-1234', 'JORDAN', 'RIVERA'],
    expectedAmounts: ['12,500.00', '13,750.00', '(1,250.00)'],
    expectEinRedacted: false,
  },
];

describe('Official IRS PDFs 8/8 Verified Gate (synthetic data, Paddle Tiny + Mozilla NER + pixel verification)', () => {
  it('clears all 8 real filled official IRS PDFs + combined 2-page 1040 as verified with 0 PII/EIN leaks and 0 dropped/altered amounts or signs', async () => {
    const node = await createNodeAdapters({ enableNer: true, ocrMode: 'auto', ocrEngine: 'paddle', variant: 'tiny' });
    try {
      for (const spec of OFFICIAL_IRS_SPECS) {
        const bytes = new Uint8Array(readFileSync(resolve(FIXTURE_DIR, spec.file)));
        const res = await redactPdf(bytes, node.adapters, { verifyOutputPixels: true });
        expect(res.verdict, `${spec.name} MUST verify cleanly: ${JSON.stringify(res.report.assurance)}`).toBe('verified');
        if (res.verdict !== 'verified') throw new Error(`${spec.name} not verified`);
        expect(res.withheld, `${spec.name} must not withhold`).toBe(false);
        expect(res.report.redactEin).toBe(true);
        if (spec.expectEinRedacted) {
          expect(res.report.countsByCategory.EIN, `${spec.name} must unconditionally redact EIN`).toBeGreaterThanOrEqual(1);
        }

        const exported = buildAgentExport(res, { includeText: true });
        const auditedText = exported.auditedText ?? '';
        expect(auditedText.length, `${spec.name} auditedText must be non-empty`).toBeGreaterThan(20);
        const upperText = auditedText.toUpperCase();
        const layout = await buildAuditedLayout(res.audited);
        const layoutTexts = layout.pages.flatMap((p) => [
          ...p.tokens.map((t) => t.text),
          ...p.lines.map((l) => l.text),
          ...p.tables.flatMap((tb) => tb.cells.map((c) => c.text)),
        ]).join('\n').toUpperCase();
        const survivingTokens = res.audited.pages.flatMap((p) => p.tokens.map((t) => t.text.toUpperCase()));
        expect(survivingTokens.length, `${spec.name} must have surviving audited tokens`).toBeGreaterThan(10);
        for (const secret of spec.piiTokens) {
          const upperSecret = secret.toUpperCase();
          expect(upperText, `${spec.name} leaked "${secret}" in auditedText`).not.toContain(upperSecret);
          expect(layoutTexts, `${spec.name} leaked "${secret}" in layout text`).not.toContain(upperSecret);
          expect(survivingTokens.some((tok) => tok.includes(upperSecret)), `${spec.name} leaked "${secret}" in surviving tokens`).toBe(false);
        }
        for (const amount of spec.expectedAmounts) {
          expect(auditedText, `${spec.name} dropped or altered "${amount}"`).toContain(amount);
        }
      }

      // Combined 2-page Form 1040 (Page 1 + Page 2) also verifies cleanly end-to-end
      const merged1040 = await PDFDocument.create();
      for (const f of ['1040-2025-p1-filled.pdf', '1040-2025-p2-filled.pdf']) {
        const src = await PDFDocument.load(readFileSync(resolve(FIXTURE_DIR, f)));
        const [cp] = await merged1040.copyPages(src, [0]);
        merged1040.addPage(cp);
      }
      const res1040 = await redactPdf(new Uint8Array(await merged1040.save()), node.adapters, { verifyOutputPixels: true });
      expect(res1040.verdict, `Combined 2-page 1040 MUST verify: ${JSON.stringify(res1040.report.assurance)}`).toBe('verified');
      const exp1040 = buildAgentExport(res1040, { includeText: true });
      expect(exp1040.pageCount).toBe(2);
      const txt1040 = exp1040.auditedText ?? '';
      for (const secret of ['900001234', 'JORDAN', 'RIVERA', '742', 'EVERGREEN', '021000021', '8844221199']) {
        expect(txt1040.toUpperCase()).not.toContain(secret);
      }
      for (const amount of ['85,400', '70,400', '10,500', '12,340', '1,840']) {
        expect(txt1040).toContain(amount);
      }
    } finally {
      await node.dispose();
    }
  }, 180_000);
});

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { createNodeAdapters } from '../src/cli/index.ts';
import { buildAgentExport, redactPdf } from '../src/core/index.ts';

const FIXTURE_DIR = resolve(import.meta.dirname, 'fixtures/irs-official');

interface DrawItem {
  readonly text: string;
  readonly x: number;
  readonly y: number; // top-origin PDF points
  readonly size?: number;
}

async function buildPdf(items: readonly DrawItem[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const item of items) {
    const size = item.size ?? 10;
    page.drawText(item.text, { x: item.x, y: 792 - item.y, size, font, color: rgb(0, 0, 0) });
  }
  return new Uint8Array(await doc.save());
}

async function overlayOfficialPdf(
  file: string,
  overlays: readonly DrawItem[],
  whiteouts: readonly { readonly x: number; readonly y: number; readonly w: number; readonly h: number }[] = [],
): Promise<Uint8Array> {
  const doc = await PDFDocument.load(readFileSync(resolve(FIXTURE_DIR, file)));
  const page = doc.getPage(0);
  const { height } = page.getSize();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const wo of whiteouts) {
    page.drawRectangle({ x: wo.x, y: height - wo.y - wo.h, width: wo.w, height: wo.h, color: rgb(1, 1, 1) });
  }
  for (const ov of overlays) {
    const size = ov.size ?? 9;
    page.drawText(ov.text, { x: ov.x, y: height - ov.y, size, font, color: rgb(0, 0, 0) });
  }
  return new Uint8Array(await doc.save());
}

const W2_BASE: readonly DrawItem[] = [
  { text: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 42, size: 12 },
  { text: "Employee's SSN: 900-00-1234", x: 40, y: 66 },
  { text: "Employee's name: JORDAN RIVERA", x: 40, y: 84 },
  { text: '742 EVERGREEN TERRACE', x: 40, y: 100 },
  { text: 'AUSTIN, TX 78701', x: 40, y: 116 },
  { text: "Employer's EIN: 12-3456789", x: 340, y: 66 },
  { text: 'Acme Widgets Inc.', x: 340, y: 84 },
  { text: '1 Wages, tips, other compensation $85,400.00', x: 40, y: 146 },
];

describe('v0.5.0 R5 Targeted P0 Regressions (5 Astra R5 Probes)', () => {
  it('P0-1: stacked lowercase payee (payLwr), wrapped PAY TO THE / ORDER OF (payWrap), and joint stacked payee (payJoint)', async () => {
    const node = await createNodeAdapters({ enableNer: true, ocrMode: 'auto', ocrEngine: 'paddle', variant: 'tiny' });
    try {
      // payLwr: stacked lowercase payee name before $1,250.00
      const payLwr = await redactPdf(
        await buildPdf([
          ...W2_BASE,
          { text: 'Pay to the order of', x: 40, y: 200 },
          { text: 'hope banks $1,250.00', x: 40, y: 216 },
        ]),
        node.adapters,
        { verifyOutputPixels: true },
      );
      expect(payLwr.verdict, JSON.stringify(payLwr.report.assurance)).toBe('verified');
      const payLwrTxt = buildAgentExport(payLwr, { includeText: true }).auditedText ?? '';
      expect(payLwrTxt.toLowerCase()).not.toContain('hope');
      expect(payLwrTxt.toLowerCase()).not.toContain('banks');
      expect(payLwrTxt).toContain('$1,250.00');

      // payWrap: wrapped PAY TO THE / ORDER OF + right-side payee + amount
      const payWrap = await redactPdf(
        await buildPdf([
          ...W2_BASE,
          { text: 'PAY TO THE', x: 40, y: 200 },
          { text: 'ORDER OF', x: 40, y: 216 },
          { text: 'Hope Banks', x: 147, y: 216 },
          { text: '$1,250.00', x: 350, y: 216 },
        ]),
        node.adapters,
        { verifyOutputPixels: true },
      );
      expect(payWrap.verdict, JSON.stringify(payWrap.report.assurance)).toBe('verified');
      const payWrapTxt = buildAgentExport(payWrap, { includeText: true }).auditedText;
      expect(payWrapTxt).not.toMatch(/hope|banks/i);
      expect(payWrapTxt).toContain('$1,250.00');

      // payJoint: stacked joint payee continuation after OR
      const payJoint = await redactPdf(
        await buildPdf([
          ...W2_BASE,
          { text: 'Pay to the order of Hope Banks OR', x: 40, y: 200 },
          { text: 'Grace Fields', x: 40, y: 216 },
          { text: '$1,250.00', x: 340, y: 216 },
        ]),
        node.adapters,
        { verifyOutputPixels: true },
      );
      expect(payJoint.verdict, JSON.stringify(payJoint.report.assurance)).toBe('verified');
      const payJointTxt = buildAgentExport(payJoint, { includeText: true }).auditedText;
      expect(payJointTxt).not.toMatch(/hope|banks|grace|fields/i);
      expect(payJointTxt).toContain('$1,250.00');
    } finally {
      await node.dispose();
    }
  }, 120_000);

  it('P0-2: two-char & multi-char detached signs (-$, $-, ($, +, -USD) attach to lower 1,250.00 row, never preceding $800.00', async () => {
    const node = await createNodeAdapters({ enableNer: true, ocrMode: 'auto', ocrEngine: 'paddle', variant: 'tiny' });
    try {
      const cases: readonly (readonly [string, string, string, number])[] = [
        ['signcurrency', '-$', '1,250.00', 408],
        ['signreverse', '$-', '1,250.00', 408],
        ['signparen', '($', '1,250.00)', 408],
        ['signplus', '+', '$1,250.00', 412],
        ['signword', '-USD', '1,250.00', 392],
      ];
      for (const [id, lead, right, x] of cases) {
        const res = await redactPdf(
          await buildPdf([
            ...W2_BASE,
            { text: 'Cost or other basis', x: 298, y: 165, size: 9 },
            { text: 'Gain or loss', x: 420, y: 165, size: 9 },
            { text: '$800.00', x: 315, y: 182 },
            { text: lead, x, y: 186.5 },
            { text: right, x: 420, y: 192 },
          ]),
          node.adapters,
          { verifyOutputPixels: true },
        );
        expect(res.verdict, `${id}: ${JSON.stringify(res.report.assurance)}`).toBe('verified');
        const txt = buildAgentExport(res, { includeText: true }).auditedText;
        expect(txt, `${id} reassigned sign to $800.00:\n${txt}`).not.toContain(`$800.00 ${lead}`);
        expect(txt, `${id} failed to attach ${lead} to ${right}:\n${txt}`).toContain(`${lead} ${right}`);
      }
    } finally {
      await node.dispose();
    }
  }, 120_000);

  it('P0-3: W-2 Box 15 exact 9-digit match to redacted federal EIN is redacted while distinct state IDs stay preserved', async () => {
    const node = await createNodeAdapters({ enableNer: true, ocrMode: 'auto', ocrEngine: 'paddle', variant: 'tiny' });
    try {
      // Exact EIN match in Box 15 (98-7654321 -> 987654321) MUST be redacted
      const w2einSame = await redactPdf(
        await overlayOfficialPdf(
          'w2-2025-copyb-filled.pdf',
          [
            { text: '98-7654321', x: 162, y: 81, size: 9 },
            { text: 'NY', x: 44, y: 311, size: 9 },
            { text: '987654321', x: 82, y: 311, size: 9 },
            { text: '85,400.00', x: 205, y: 311, size: 9 },
            { text: '4,210.00', x: 285, y: 311, size: 9 },
          ],
          [{ x: 155, y: 73, w: 65, h: 10 }],
        ),
        node.adapters,
        { verifyOutputPixels: true },
      );
      expect(w2einSame.verdict, JSON.stringify(w2einSame.report.assurance)).toBe('verified');
      const sameTxt = buildAgentExport(w2einSame, { includeText: true }).auditedText;
      expect(sameTxt).not.toContain('98-7654321');
      expect(sameTxt).not.toContain('987654321');
      expect(sameTxt).toContain('NY');
      expect(sameTxt).toContain('85,400.00');
      expect(sameTxt).toContain('4,210.00');

      // Control: distinct Box 15 state ID (123456789 vs federal EIN 98-7654321) MUST stay preserved!
      const w2einDiff = await redactPdf(
        await overlayOfficialPdf(
          'w2-2025-copyb-filled.pdf',
          [
            { text: '98-7654321', x: 162, y: 81, size: 9 },
            { text: 'CA', x: 44, y: 311, size: 9 },
            { text: '123456789', x: 82, y: 311, size: 9 },
            { text: '85,400.00', x: 205, y: 311, size: 9 },
            { text: '4,210.00', x: 285, y: 311, size: 9 },
          ],
          [{ x: 155, y: 73, w: 65, h: 10 }],
        ),
        node.adapters,
        { verifyOutputPixels: true },
      );
      expect(w2einDiff.verdict, JSON.stringify(w2einDiff.report.assurance)).toBe('verified');
      const diffTxt = buildAgentExport(w2einDiff, { includeText: true }).auditedText;
      expect(diffTxt).not.toContain('98-7654321');
      expect(diffTxt).toContain('123456789');
    } finally {
      await node.dispose();
    }
  }, 120_000);

  it('P0-4: single-letter surname/name tokens (JUN O on official 1040 dependent grid & W-2, plus 1040 Last name O)', async () => {
    const node = await createNodeAdapters({ enableNer: true, ocrMode: 'auto', ocrEngine: 'paddle', variant: 'tiny' });
    try {
      // Official 1040 p1 dependent: JUN / O / 666-02-4321 / Son
      const dep1040 = await redactPdf(
        await overlayOfficialPdf('1040-2025-p1-filled.pdf', [
          { text: 'JUN', x: 162, y: 317, size: 8.5 },
          { text: 'O', x: 162, y: 329, size: 8.5 },
          { text: '666-02-4321', x: 162, y: 341, size: 8.5 },
          { text: 'Son', x: 162, y: 353, size: 8.5 },
        ]),
        node.adapters,
        { verifyOutputPixels: true },
      );
      expect(dep1040.verdict, JSON.stringify(dep1040.report.assurance)).toBe('verified');
      const depTxt = buildAgentExport(dep1040, { includeText: true }).auditedText;
      expect(depTxt).not.toContain('JUN');
      expect(depTxt).not.toMatch(/\(2\)\s*Last name\s+O\b/);
      expect(depTxt).not.toContain('666-02-4321');

      // Official W-2 employee name: JUN / O
      const w2O = await redactPdf(
        await overlayOfficialPdf(
          'w2-2025-copyb-filled.pdf',
          [
            { text: 'JUN', x: 39, y: 201, size: 9 },
            { text: 'O', x: 175, y: 201, size: 9 },
          ],
          [{ x: 37, y: 192, w: 180, h: 12 }],
        ),
        node.adapters,
        { verifyOutputPixels: true },
      );
      expect(w2O.verdict, JSON.stringify(w2O.report.assurance)).toBe('verified');
      const w2OTxt = buildAgentExport(w2O, { includeText: true }).auditedText;
      expect(w2OTxt).not.toContain('JUN');
      expect(w2OTxt).not.toMatch(/(?:^|\s)O(?:\s|$)/m);

      // Official 1040 p1 taxpayer Last name: O + middle initial M
      const p1O = await redactPdf(
        await overlayOfficialPdf(
          '1040-2025-p1-filled.pdf',
          [
            { text: 'M', x: 120, y: 105, size: 9 },
            { text: 'O', x: 256, y: 105, size: 9 },
          ],
          [{ x: 252, y: 95, w: 60, h: 14 }],
        ),
        node.adapters,
        { verifyOutputPixels: true },
      );
      expect(p1O.verdict, JSON.stringify(p1O.report.assurance)).toBe('verified');
      const p1OTxt = buildAgentExport(p1O, { includeText: true }).auditedText;
      expect(p1OTxt).not.toMatch(/^\s*M\s*$/m);
      expect(p1OTxt).not.toMatch(/^\s*O\s*$/m);
    } finally {
      await node.dispose();
    }
  }, 120_000);

  it('P0-5: official 1099 second recipient line (GRACE FIELDS / & HOPE BANKS) & alphabetic/alnum account IDs (ALPHA / HOPEBANKS / QKLRTWBM / XKTQH5MG)', async () => {
    const node = await createNodeAdapters({ enableNer: true, ocrMode: 'auto', ocrEngine: 'paddle', variant: 'tiny' });
    try {
      // 1099-NEC second recipient line: GRACE FIELDS
      const necJoint = await redactPdf(
        await overlayOfficialPdf('1099-nec-2025-copyb-filled.pdf', [
          { text: 'GRACE FIELDS', x: 54, y: 168, size: 8.5 },
        ]),
        node.adapters,
        { verifyOutputPixels: true },
      );
      expect(necJoint.verdict, JSON.stringify(necJoint.report.assurance)).toBe('verified');
      const necJointTxt = buildAgentExport(necJoint, { includeText: true }).auditedText;
      expect(necJointTxt).not.toMatch(/GRACE|FIELDS/i);

      // 1099-NEC second recipient line with leading &: & HOPE BANKS
      const necJointAmp = await redactPdf(
        await overlayOfficialPdf('1099-nec-2025-copyb-filled.pdf', [
          { text: '& HOPE BANKS', x: 54, y: 168, size: 8.5 },
        ]),
        node.adapters,
        { verifyOutputPixels: true },
      );
      expect(necJointAmp.verdict, JSON.stringify(necJointAmp.report.assurance)).toBe('verified');
      const necJointAmpTxt = buildAgentExport(necJointAmp, { includeText: true }).auditedText;
      expect(necJointAmpTxt).not.toMatch(/HOPE|BANKS/i);

      // 1099-DIV alphabetic-only Account number box: ALPHA
      const divAcct = await redactPdf(
        await overlayOfficialPdf('1099-div-2024-copyb-filled.pdf', [
          { text: 'ALPHA', x: 55, y: 349, size: 9 },
        ]),
        node.adapters,
        { verifyOutputPixels: true },
      );
      expect(divAcct.verdict, JSON.stringify(divAcct.report.assurance)).toBe('verified');
      const divAcctTxt = buildAgentExport(divAcct, { includeText: true }).auditedText;
      expect(divAcctTxt).not.toContain('ALPHA');

      // 1099-NEC alphabetic-only Account number box: HOPEBANKS
      const necId = await redactPdf(
        await overlayOfficialPdf('1099-nec-2025-copyb-filled.pdf', [
          { text: 'HOPEBANKS', x: 58, y: 240, size: 9 },
        ]),
        node.adapters,
        { verifyOutputPixels: true },
      );
      expect(necId.verdict, JSON.stringify(necId.report.assurance)).toBe('verified');
      const necIdTxt = buildAgentExport(necId, { includeText: true }).auditedText;
      expect(necIdTxt).not.toContain('HOPEBANKS');

      // 1099-INT alphabetic-only (QKLRTWBM) & single-digit alnum (XKTQH5MG) Account number box
      for (const acctId of ['QKLRTWBM', 'XKTQH5MG', 'ABC005268']) {
        const intAcct = await redactPdf(
          await overlayOfficialPdf('1099-int-2024-copyb-filled.pdf', [
            { text: acctId, x: 56, y: 348, size: 8.5 },
          ]),
          node.adapters,
          { verifyOutputPixels: true },
        );
        expect(intAcct.verdict, `${acctId}: ${JSON.stringify(intAcct.report.assurance)}`).toBe('verified');
        const txt = buildAgentExport(intAcct, { includeText: true }).auditedText;
        expect(txt).not.toContain(acctId);
      }
    } finally {
      await node.dispose();
    }
  }, 180_000);
});

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { createNodeAdapters } from '../src/cli/index.ts';
import { buildAgentExport, buildAuditedLayout, redactPdf } from '../src/core/index.ts';

const FIXTURE_DIR = resolve(import.meta.dirname, 'fixtures/irs-official');

interface DrawItem {
  readonly text: string;
  readonly x: number;
  readonly y: number; // top-origin PDF points
  readonly size?: number;
}

interface DrawRule {
  readonly x: number;
  readonly y: number; // bottom-origin pdf-lib y
  readonly w: number;
  readonly h: number;
}

async function buildPdf(items: readonly DrawItem[], rules: readonly DrawRule[] = []): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const r of rules) {
    page.drawRectangle({ x: r.x, y: r.y, width: r.w, height: r.h, color: rgb(0, 0, 0) });
  }
  for (const item of items) {
    const size = item.size ?? 10;
    page.drawText(item.text, { x: item.x, y: 792 - item.y, size, font, color: rgb(0, 0, 0) });
  }
  return new Uint8Array(await doc.save());
}

/** Overlays text (and optional white cover rectangles in top-origin coords) onto a real official IRS PDF fixture. */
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

describe('v0.5.0 R4 Structural Regressions (P0-01..P0-11 & P1-01..P1-07)', () => {
  it('fixes all 11 P0 privacy/sign blockers and all 7 P1 official-form/payment regressions', async () => {
    const node = await createNodeAdapters({ enableNer: true, ocrMode: 'auto', ocrEngine: 'paddle', variant: 'tiny' });
    try {
      // P0-01: Official 2025 1040 p1 with TWO populated dependent columns (HOPE BANKS + DOUGLAS GRANT)
      const dep2Bytes = await overlayOfficialPdf('1040-2025-p1-filled.pdf', [
        { text: 'HOPE', x: 162, y: 317, size: 8.5 },
        { text: 'BANKS', x: 162, y: 329, size: 8.5 },
        { text: '666-02-4321', x: 162, y: 341, size: 8.5 },
        { text: 'Daughter', x: 162, y: 353, size: 8.5 },
        { text: 'DOUGLAS', x: 270, y: 317, size: 8.5 },
        { text: 'GRANT', x: 270, y: 329, size: 8.5 },
        { text: '000-32-9876', x: 270, y: 341, size: 8.5 },
        { text: 'Son', x: 270, y: 353, size: 8.5 },
      ]);
      const dep2Res = await redactPdf(dep2Bytes, node.adapters, { verifyOutputPixels: true });
      expect(dep2Res.verdict, `P0-01: ${JSON.stringify(dep2Res.report.assurance)}`).toBe('verified');
      const dep2Txt = (buildAgentExport(dep2Res, { includeText: true }).auditedText ?? '').toUpperCase();
      for (const s of ['HOPE', 'BANKS', 'DOUGLAS', 'GRANT', '666-02-4321', '000-32-9876']) {
        expect(dep2Txt, `P0-01 leaked ${s}`).not.toContain(s);
      }

      // P0-02: Official 1040 filing-status name fields (HOH qualifying child + nonresident spouse)
      const hohBytes = await overlayOfficialPdf('1040-2025-p1-filled.pdf', [
        { text: 'HOPE BANKS', x: 366, y: 251, size: 8.5 },
      ]);
      const hohRes = await redactPdf(hohBytes, node.adapters, { verifyOutputPixels: true });
      expect(hohRes.verdict, `P0-02 HOH: ${JSON.stringify(hohRes.report.assurance)}`).toBe('verified');
      const hohTxt = (buildAgentExport(hohRes, { includeText: true }).auditedText ?? '').toUpperCase();
      expect(hohTxt).not.toContain('HOPE');
      expect(hohTxt).not.toContain('BANKS');

      const nraBytes = await overlayOfficialPdf('1040-2025-p1-filled.pdf', [
        { text: 'HOPE BANKS', x: 318, y: 275, size: 8.5 },
      ]);
      const nraRes = await redactPdf(nraBytes, node.adapters, { verifyOutputPixels: true });
      expect(nraRes.verdict, `P0-02 NRA: ${JSON.stringify(nraRes.report.assurance)}`).toBe('verified');
      const nraTxt = (buildAgentExport(nraRes, { includeText: true }).auditedText ?? '').toUpperCase();
      expect(nraTxt).not.toContain('HOPE');
      expect(nraTxt).not.toContain('BANKS');

      // P0-03: State-code surnames on official 1040 (JORDAN MA / HOPE MA / WAYNE CO) and W-2 (JORDAN MA)
      const f1040Ma = await overlayOfficialPdf(
        '1040-2025-p1-filled.pdf',
        [
          { text: 'MA', x: 256, y: 105, size: 9 },
          { text: 'WAYNE', x: 38, y: 128, size: 9 },
          { text: 'CO', x: 256, y: 128, size: 9 },
          { text: '9 0 0 0 0 5 6 7 8', x: 473, y: 128, size: 9 },
        ],
        [{ x: 252, y: 95, w: 60, h: 14 }],
      );
      const f1040MaRes = await redactPdf(f1040Ma, node.adapters, { verifyOutputPixels: true });
      expect(f1040MaRes.verdict, `P0-03 1040: ${JSON.stringify(f1040MaRes.report.assurance)}`).toBe('verified');
      const f1040MaTxt = buildAgentExport(f1040MaRes, { includeText: true }).auditedText ?? '';
      expect(f1040MaTxt).not.toMatch(/\bMA\b/);
      expect(f1040MaTxt).not.toMatch(/\bCO\b/);

      const w2Ma = await overlayOfficialPdf(
        'w2-2025-copyb-filled.pdf',
        [{ text: 'MA', x: 175, y: 201, size: 9 }],
        [{ x: 173, y: 192, w: 36, h: 12 }],
      );
      const w2MaRes = await redactPdf(w2Ma, node.adapters, { verifyOutputPixels: true });
      expect(w2MaRes.verdict, `P0-03 W-2 MA: ${JSON.stringify(w2MaRes.report.assurance)}`).toBe('verified');
      expect(buildAgentExport(w2MaRes, { includeText: true }).auditedText ?? '').not.toMatch(/\bMA\b/);

      // P0-04: Official 1040 Apt. no. field (12A, B, 5B, 12, 305)
      for (const apt of ['12A', 'B', '5B', '12', '305']) {
        const aptBytes = await overlayOfficialPdf('1040-2025-p1-filled.pdf', [{ text: apt, x: 424, y: 152, size: 9 }]);
        const aptRes = await redactPdf(aptBytes, node.adapters, { verifyOutputPixels: true });
        expect(aptRes.verdict, `P0-04 apt=${apt}: ${JSON.stringify(aptRes.report.assurance)}`).toBe('verified');
        const aptLine = (buildAgentExport(aptRes, { includeText: true }).auditedText ?? '')
          .split('\n')
          .find((l) => l.includes('the U.S.')) ?? '';
        expect(aptLine, `P0-04 leaked apt=${apt}`).not.toContain(apt);
      }

      // P0-05: Two-pass layout MUST NOT move trailing minus across vertical/horizontal rules
      const signRulePdf = await buildPdf(
        [
          ...W2_BASE,
          { text: '$800.00', x: 360, y: 200, size: 10 },
          { text: '-', x: 398, y: 203, size: 10 },
          { text: '$1,250.00', x: 425, y: 209, size: 10 },
        ],
        [
          { x: 405, y: 792 - 230, w: 1, h: 45 },
          { x: 340, y: 792 - 201.3, w: 150, h: 1 },
        ],
      );
      const signRuleRes = await redactPdf(signRulePdf, node.adapters, { verifyOutputPixels: true });
      expect(signRuleRes.verdict, `P0-05: ${JSON.stringify(signRuleRes.report.assurance)}`).toBe('verified');
      const signRuleTxt = buildAgentExport(signRuleRes, { includeText: true }).auditedText ?? '';
      expect(signRuleTxt).toContain('$800.00 -');
      expect(signRuleTxt).not.toContain('- $1,250.00');
      if (signRuleRes.verdict === 'verified') {
        const lay = await buildAuditedLayout(signRuleRes.audited);
        const layText = lay.pages[0]!.lines.map((l) => l.text).join('\n');
        expect(layText).toContain('$800.00 -');
        expect(layText).not.toContain('- $1,250.00');
      }

      // P0-06: Independent stacked panels (1040+W-2, 1040+1099-R, 8949+1099-B) MUST NOT suppress second form
      for (const [topForm, botForm] of [
        ['Form 1040 U.S. Individual Income Tax Return 2025', 'Form W-2 2025'],
        ['Form 1040 U.S. Individual Income Tax Return 2025', 'Form 1099-R 2025'],
        ['Form 8949 Sales and Other Dispositions of Capital Assets 2025', 'Form 1099-B 2025'],
      ] as const) {
        const stacked = await buildPdf(
          [
            { text: topForm, x: 40, y: 42, size: 11 },
            { text: 'Taxpayer name: JORDAN RIVERA', x: 40, y: 66 },
            { text: 'SSN: 900-00-1234', x: 40, y: 82 },
            { text: '742 EVERGREEN TERRACE', x: 40, y: 98 },
            { text: 'AUSTIN, TX 78701', x: 40, y: 114 },
            { text: '1a Wages $85,400.00', x: 40, y: 136 },
            { text: botForm, x: 40, y: 420, size: 11 },
            { text: '900-00-5678', x: 40, y: 440 },
            { text: 'Hope Banks', x: 40, y: 456 },
            { text: '$900.00', x: 40, y: 472 },
          ],
          [{ x: 40, y: 792 - 400, w: 530, h: 1 }],
        );
        const stackedRes = await redactPdf(stacked, node.adapters, { verifyOutputPixels: true });
        expect(stackedRes.verdict, `P0-06 ${topForm}+${botForm}`).not.toBe('verified');
      }

      // P0-07: Brokerage fold guard with ###-##-5678 and unlabelled EIN-shaped TIN
      for (const secondTin of ['###-##-5678', '12-3456789']) {
        const brok = await buildPdf([
          { text: 'Brokerage Statement 2025', x: 40, y: 42, size: 12 },
          { text: "RECIPIENT'S TIN: 900-00-1234", x: 40, y: 60 },
          { text: "RECIPIENT'S name: JORDAN RIVERA", x: 40, y: 76 },
          { text: '742 EVERGREEN TERRACE', x: 40, y: 92 },
          { text: 'AUSTIN, TX 78701', x: 40, y: 108 },
          { text: 'Form 1099-DIV 2025', x: 40, y: 420 },
          { text: secondTin, x: 40, y: 440 },
          { text: 'Hope Banks', x: 40, y: 456 },
          { text: '1a Total ordinary dividends $900.00', x: 40, y: 490 },
        ]);
        const brokRes = await redactPdf(brok, node.adapters, { verifyOutputPixels: true });
        expect(brokRes.verdict, `P0-07 ${secondTin}`).not.toBe('verified');
      }

      // P0-08: Shorter 300pt horizontal divider still blocks wrapped-reference suppression
      const shortDiv = await buildPdf(
        [
          ...W2_BASE,
          { text: 'See instructions for', x: 40, y: 398 },
          { text: 'Form 1099-DIV 2025', x: 40, y: 420 },
          { text: 'SSN: 900-00-5678', x: 40, y: 440 },
          { text: 'Hope Banks', x: 40, y: 456 },
          { text: '1a Total ordinary dividends $900.00', x: 40, y: 490 },
        ],
        [{ x: 40, y: 792 - 406, w: 300, h: 1 }],
      );
      const shortDivRes = await redactPdf(shortDiv, node.adapters, { verifyOutputPixels: true });
      expect(shortDivRes.verdict, 'P0-08 300pt divider').not.toBe('verified');

      // P0-09, P0-10, P0-11, P1-06, P1-07: Payee privacy & payment fidelity
      const payeeCases: readonly { readonly name: string; readonly items: readonly DrawItem[]; readonly secrets: readonly string[]; readonly keep: string }[] = [
        { name: 'P0-09 Grace Street', items: [{ text: 'Pay to the order of', x: 40, y: 200 }, { text: 'Grace Street $1,250.00', x: 40, y: 216 }], secrets: ['GRACE', 'STREET'], keep: '$1,250.00' },
        { name: 'P0-09 Howard Bond', items: [{ text: 'Pay to the order of', x: 40, y: 200 }, { text: 'Howard Bond 1,250.00', x: 40, y: 216 }], secrets: ['HOWARD', 'BOND'], keep: '1,250.00' },
        { name: 'P0-09 GRACE STREET', items: [{ text: 'Pay to the order of', x: 40, y: 200 }, { text: 'GRACE STREET $1,250.00', x: 40, y: 216 }], secrets: ['GRACE', 'STREET'], keep: '$1,250.00' },
        { name: 'P0-10 Sarah Bank', items: [{ text: 'Pay to the order of Sarah Bank $1,250.00', x: 40, y: 200 }], secrets: ['SARAH', 'BANK'], keep: '$1,250.00' },
        { name: 'P0-10 Grace M Bank', items: [{ text: 'Pay to the order of Grace M Bank $1,250.00', x: 40, y: 200 }], secrets: ['GRACE', 'BANK'], keep: '$1,250.00' },
        { name: 'P0-11 LI', items: [{ text: 'Pay to the order of LI $1,250.00', x: 40, y: 200 }], secrets: [' LI '], keep: '$1,250.00' },
        { name: 'P0-11 R J', items: [{ text: 'Pay to the order of R J $1,250.00', x: 40, y: 200 }], secrets: [' R J '], keep: '$1,250.00' },
        { name: 'P0-11 A J B', items: [{ text: 'Pay to the order of A J B $1,250.00', x: 40, y: 200 }], secrets: [' A J B '], keep: '$1,250.00' },
        { name: 'P0-11 stacked Li', items: [{ text: 'Pay to the order of', x: 40, y: 200 }, { text: 'Li $1,250.00', x: 40, y: 216 }], secrets: ['LI $'], keep: '$1,250.00' },
        { name: 'P0-11 stacked R. J.', items: [{ text: 'Pay to the order of', x: 40, y: 200 }, { text: 'R. J. $1,250.00', x: 40, y: 216 }], secrets: ['R. J.'], keep: '$1,250.00' },
        { name: 'P1-06 Payee: $', items: [{ text: 'Payee: Hope Banks $1,250.00', x: 40, y: 200 }], secrets: ['HOPE', 'BANKS'], keep: '$1,250.00' },
        { name: 'P1-06 Payee: bare', items: [{ text: 'Payee: Hope Banks 1,250.00', x: 40, y: 200 }], secrets: ['HOPE', 'BANKS'], keep: '1,250.00' },
        { name: 'P1-06 Payee: USD', items: [{ text: 'Payee: Hope Banks USD 1,250.00', x: 40, y: 200 }], secrets: ['HOPE', 'BANKS'], keep: '1,250.00' },
        { name: 'P1-07 inline US$', items: [{ text: 'Pay to the order of Hope Banks US$1,250.00', x: 40, y: 200 }], secrets: ['HOPE', 'BANKS'], keep: 'US$1,250.00' },
        { name: 'P1-07 stacked US$', items: [{ text: 'Pay to the order of', x: 40, y: 200 }, { text: 'Hope Banks US$1,250.00', x: 40, y: 216 }], secrets: ['HOPE', 'BANKS'], keep: 'US$1,250.00' },
      ];
      for (const tc of payeeCases) {
        const res = await redactPdf(await buildPdf([...W2_BASE, ...tc.items]), node.adapters, { verifyOutputPixels: true });
        expect(res.verdict, `${tc.name}: ${JSON.stringify(res.report.assurance)}`).toBe('verified');
        const txt = buildAgentExport(res, { includeText: true }).auditedText ?? '';
        expect(txt, `${tc.name} dropped ${tc.keep}`).toContain(tc.keep);
        for (const s of tc.secrets) expect(txt.toUpperCase(), `${tc.name} leaked ${s}`).not.toContain(s);
      }

      // P1-01: Official 1098 Copy B Box 8 replacement fills
      for (const addr of ['17 State St', '17 State Street', '77 Lombard Street', '17 MAIN ST']) {
        const b1098 = await overlayOfficialPdf(
          '1098-2025-copyb-filled.pdf',
          [{ text: addr, x: 299, y: 284, size: 8.5 }],
          [{ x: 296, y: 274, w: 140, h: 11.5 }],
        );
        const r1098 = await redactPdf(b1098, node.adapters, { verifyOutputPixels: true });
        expect(r1098.verdict, `P1-01 1098 addr=${addr}: ${JSON.stringify(r1098.report.assurance)}`).toBe('verified');
        const t1098 = (buildAgentExport(r1098, { includeText: true }).auditedText ?? '').toUpperCase();
        expect(t1098).not.toContain(addr.toUpperCase());
        expect(t1098).toContain('18,450.00');
      }

      // P1-02: Official 1040 p2 Line 16 populated (6,354 and 12,320)
      for (const val of ['6,354', '12,320']) {
        const b16 = await overlayOfficialPdf('1040-2025-p2-filled.pdf', [{ text: val, x: 522, y: 164, size: 9 }]);
        const r16 = await redactPdf(b16, node.adapters, { verifyOutputPixels: true });
        expect(r16.verdict, `P1-02 line 16=${val}: ${JSON.stringify(r16.report.assurance)}`).toBe('verified');
        expect(buildAgentExport(r16, { includeText: true }).auditedText ?? '').toContain(val);
      }

      // P1-03: Official W-2 Box 15 state + employer state ID (123-4567-8 and 123456789)
      for (const stId of ['123-4567-8', '123456789']) {
        const bw2 = await overlayOfficialPdf('w2-2025-copyb-filled.pdf', [
          { text: 'CA', x: 44, y: 311, size: 9 },
          { text: stId, x: 82, y: 311, size: 9 },
          { text: '85,400.00', x: 205, y: 311, size: 9 },
          { text: '4,210.00', x: 285, y: 311, size: 9 },
        ]);
        const rw2 = await redactPdf(bw2, node.adapters, { verifyOutputPixels: true });
        expect(rw2.verdict, `P1-03 stateId=${stId}: ${JSON.stringify(rw2.report.assurance)}`).toBe('verified');
        const tw2 = buildAgentExport(rw2, { includeText: true }).auditedText ?? '';
        expect(tw2).toContain('4,210.00');
      }

      // P1-04: Official 1040 p2 IP PIN (6-digit) + Third Party Designee (name, phone, 5-digit PIN)
      const bPin = await overlayOfficialPdf('1040-2025-p2-filled.pdf', [
        { text: 'MORGAN ELLIS', x: 145, y: 604, size: 8.5 },
        { text: '555-234-5678', x: 332, y: 604, size: 8.5 },
        { text: '54321', x: 515, y: 604, size: 8.5 },
        { text: '654321', x: 505, y: 661, size: 8.5 },
      ]);
      const rPin = await redactPdf(bPin, node.adapters, { verifyOutputPixels: true });
      expect(rPin.verdict, `P1-04 PIN+Designee: ${JSON.stringify(rPin.report.assurance)}`).toBe('verified');
      const tPin = (buildAgentExport(rPin, { includeText: true }).auditedText ?? '').toUpperCase();
      for (const s of ['MORGAN', 'ELLIS', '555-234-5678', '54321', '654321']) {
        expect(tPin, `P1-04 leaked ${s}`).not.toContain(s);
      }

      // P1-05: Official 1040 p2 paid-preparer firm (Atlas Tax LLC + synthetic firm EIN)
      const bFirm = await overlayOfficialPdf('1040-2025-p2-filled.pdf', [
        { text: 'Atlas Tax LLC', x: 155, y: 737, size: 8.5 },
        { text: '98-7654321', x: 505, y: 753, size: 8.5 },
      ]);
      const rFirm = await redactPdf(bFirm, node.adapters, { verifyOutputPixels: true });
      expect(rFirm.verdict, `P1-05 Firm: ${JSON.stringify(rFirm.report.assurance)}`).toBe('verified');
      const tFirm = buildAgentExport(rFirm, { includeText: true }).auditedText ?? '';
      expect(tFirm).not.toContain('98-7654321');
      expect(tFirm).toContain('Atlas Tax LLC');
    } finally {
      await node.dispose();
    }
  }, 300_000);
});

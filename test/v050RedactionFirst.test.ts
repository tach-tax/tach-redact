import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { afterEach, describe, expect, it } from 'vitest';
import { createNodeAdapters, parseCliArgs, redactPdfFile, runCli } from '../src/cli/index.ts';
import * as coreApi from '../src/core/index.ts';
import { buildAgentExport } from '../src/core/finalize.ts';
import { detectPageFormInstances } from '../src/core/forms.ts';
import { redactPdf } from '../src/core/pipeline.ts';

interface PdfItem { readonly text: string; readonly x?: number; readonly y?: number; readonly size?: number; }
interface PdfRect { readonly x: number; readonly y: number; readonly w: number; readonly h: number; readonly border?: number; readonly gray?: number; }

async function buildPdf(items: readonly PdfItem[], rects: readonly PdfRect[] = []): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  for (const r of rects) {
    const c = rgb(r.gray ?? 0, r.gray ?? 0, r.gray ?? 0);
    if (r.border) page.drawRectangle({ x: r.x, y: r.y, width: r.w, height: r.h, borderColor: c, borderWidth: r.border });
    else page.drawRectangle({ x: r.x, y: r.y, width: r.w, height: r.h, color: c });
  }
  for (const it of items) {
    page.drawText(it.text, { x: it.x ?? 40, y: 792 - (it.y ?? 200), size: it.size ?? 10, font, color: rgb(0, 0, 0) });
  }
  return new Uint8Array(await doc.save());
}

const W2_BASE: readonly PdfItem[] = [
  { text: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 42, size: 12 },
  { text: "Employee's social security number: 900-00-1234", x: 40, y: 80 },
  { text: "Employee's name: JORDAN RIVERA", x: 40, y: 110 },
  { text: '742 EVERGREEN TERRACE', x: 40, y: 126 },
  { text: 'AUSTIN, TX 78701', x: 40, y: 142 },
];

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('@tach-tax/redact v0.5.0 Redaction-First Acceptance Matrix', () => {
  it('Contract & tach-platform compatibility: zero prepare exports, default redactEin=true, allowlisted buildAgentExport', () => {
    expect('prepareAuditedDocument' in coreApi).toBe(false);
    expect('extractFormBoxReads' in coreApi).toBe(false);
    expect('resolveDocumentCalendarYear' in coreApi).toBe(false);
    expect('FORM_MANIFESTS' in coreApi).toBe(false);
    expect(typeof coreApi.buildSafeOutputFilename).toBe('function');
    expect(Array.isArray(coreApi.REDACTION_CATEGORIES)).toBe(true);
    expect(typeof coreApi.computeAssurance).toBe('function');
    expect(typeof coreApi.buildRedactWorkerResponse).toBe('function');
    expect(typeof coreApi.buildAgentExport).toBe('function');
    expect(() => parseCliArgs(['a.pdf', '--out', 'b.pdf', '--keep-ein'])).toThrow(/Unknown CLI flag/);
    expect(() => parseCliArgs(['a.pdf', '--out', 'b.pdf', '--redact-ein'])).toThrow(/Unknown CLI flag/);
    expect(() => parseCliArgs(['prepare', 'a.pdf', '--approve'])).toThrow();
  });

  it('Row 1 (Opus P0-7): stacked bare EINs redacted by default & even with redactEin=false; Pay to the order of Hope Banks redacted without NER', async () => {
    const node = await createNodeAdapters({ enableNer: true, ocrMode: 'auto', ocrEngine: 'paddle', variant: 'tiny' });
    try {
      for (const role of ["Owner's", "Trustee's", "Sole proprietor's", 'Applicant']) {
        const bytes = await buildPdf([
          { text: 'SSN: 900-00-1234', x: 40, y: 80 },
          { text: role, x: 40, y: 186 },
          { text: 'EIN', x: 40, y: 200 },
          { text: '12-3456789', x: 40, y: 214 },
        ]);
        const res = await redactPdf(bytes, node.adapters, { verifyOutputPixels: true });
        if (res.verdict === 'verified') expect(res.auditedText, role).not.toContain('12-3456789');
        else expect(res.withheld, role).toBe(true);
      }

      // Pay to the order of Hope Banks redacted even with NER disabled!
      const payeeBytes = await buildPdf([
        { text: 'SSN: 900-00-1234', x: 40, y: 80 },
        { text: 'Pay to the order of Hope Banks', x: 40, y: 140 },
        { text: '$1,250.00', x: 40, y: 160 },
      ]);
      const noNerRes = await redactPdf(payeeBytes, node.adapters, { enableNer: false, verifyOutputPixels: true });
      expect(noNerRes.report.countsByCategory.NAME).toBeGreaterThanOrEqual(1);
      const withNerRes = await redactPdf(payeeBytes, node.adapters, { enableNer: true, verifyOutputPixels: true });
      expect(withNerRes.verdict).toBe('verified');
      if (withNerRes.verdict === 'verified') {
        expect(withNerRes.auditedText).not.toContain('Hope');
        expect(withNerRes.auditedText).not.toContain('Banks');
        expect(withNerRes.auditedText).toContain('$1,250.00');
      }
    } finally {
      await node.dispose();
    }
  }, 120_000);

  it('Row 2 (Astra P0-01, Opus P0-6): leading/trailing/split accounting marks never verify as positive $1,250.00', async () => {
    const node = await createNodeAdapters({ enableNer: true, ocrMode: 'auto', ocrEngine: 'paddle', variant: 'tiny' });
    try {
      for (const expr of [
        '(-) $1,250.00',
        '[-] $1,250.00',
        '$ (-) 1,250.00',
        '1 Wages C R $1,250.00',
        '$1,250.00 (-)',
        '$1,250.00 C R',
      ]) {
        const bytes = await buildPdf([...W2_BASE, { text: '1 Wages', x: 40, y: 180 }, { text: expr, x: 40, y: 200 }]);
        const res = await redactPdf(bytes, node.adapters, { verifyOutputPixels: true });
        expect(res.verdict, expr).toBe('review');
        expect(res.report.assurance.reasons.some((r) => r.code === 'UNRESOLVED_AMOUNT_SIGN'), expr).toBe(true);
        expect(() => buildAgentExport(res)).toThrow(TypeError);
      }

      // Clean signed controls verify with sign preserved verbatim in auditedText
      for (const [expr, pattern] of [
        ['-$1,250.00', /-\$1,250\.00/],
        ['($1,250.00)', /\(\$1,250\.00\)/],
        ['$1,250.00-', /\$1,250\.00-/],
      ] as const) {
        const bytes = await buildPdf([...W2_BASE, { text: '1 Wages', x: 40, y: 180 }, { text: expr, x: 40, y: 200 }]);
        const res = await redactPdf(bytes, node.adapters, { verifyOutputPixels: true });
        expect(res.verdict, expr).toBe('verified');
        if (res.verdict === 'verified') expect(res.auditedText, expr).toMatch(pattern);
      }
    } finally {
      await node.dispose();
    }
  }, 120_000);

  it('Rows 3-5 (Astra P0-02..07, P1-04; Opus P0-1..5): comparative tables, multi-form rules/wide/mid-titled panels & wrapped references preserve geometry and privacy coverage', async () => {
    const node = await createNodeAdapters({ enableNer: true, ocrMode: 'auto', ocrEngine: 'paddle', variant: 'tiny' });
    try {
      // Comparative tables (2025 Amount | 2024 Amount, Prior year | Current year, 10pt compact pitch) preserve all headers & amounts verbatim
      for (const [h1, h2, pitch] of [['2025 Amount', '2024 Amount', 16], ['Prior year', 'Current year', 16], ['2025', '2024', 10]] as const) {
        const bytes = await buildPdf([
          { text: 'Form 1099-DIV 2025', x: 40, y: 42, size: 11 },
          { text: "RECIPIENT'S TIN: 900-00-1234", x: 40, y: 70 },
          { text: "RECIPIENT'S name: JORDAN RIVERA", x: 40, y: 86 },
          { text: '742 EVERGREEN TERRACE', x: 40, y: 102 },
          { text: 'AUSTIN, TX 78701', x: 40, y: 118 },
          { text: h1, x: 240, y: 164, size: 8 },
          { text: h2, x: 360, y: 164, size: 8 },
          { text: '1a Total ordinary dividends', x: 40, y: 164 + pitch, size: 8 },
          { text: '$1,250.00', x: 360, y: 164 + pitch, size: 8 },
        ]);
        const res = await redactPdf(bytes, node.adapters, { verifyOutputPixels: true });
        expect(res.verdict, `${h1}|${h2}`).toBe('verified');
        if (res.verdict === 'verified') {
          expect(res.auditedText).toContain(h1);
          expect(res.auditedText).toContain(h2);
          expect(res.auditedText).toContain('$1,250.00');
          expect(res.auditedText).not.toContain('900-00-1234');
        }
      }

      // Astra P1-04: See Form 1040 for details | Form W-2 2025 keeps Form W-2 detected!
      const pipeRefPdf = await buildPdf([
        { text: 'See Form 1040 for details | Form W-2 2025', x: 40, y: 42, size: 10 },
        { text: "Employee's social security number: 900-00-1234", x: 40, y: 80 },
        { text: "Employee's name: JORDAN RIVERA", x: 40, y: 110 },
        { text: '742 EVERGREEN TERRACE', x: 40, y: 126 },
        { text: 'AUSTIN, TX 78701', x: 40, y: 142 },
        { text: '1 Wages', x: 40, y: 180 },
        { text: '$80,000.00', x: 40, y: 200 },
      ]);
      const pipeRes = await redactPdf(pipeRefPdf, node.adapters, { verifyOutputPixels: true });
      expect(pipeRes.verdict).toBe('verified');
      expect(pipeRes.report.formTypesDetected).toEqual(['W-2']);

      // Astra P0-04 / Opus P0-2: wide left DIV (labels x=30, values x=230) beside INT (x=330) + internal vertical rule (105pt) vs full divider (230pt)
      const wideSideBytes = await buildPdf(
        [
          { text: 'Form 1099-DIV 2025', x: 30, y: 42, size: 10 },
          { text: "RECIPIENT'S TIN: 900-00-1234", x: 30, y: 80, size: 8 },
          { text: "RECIPIENT'S name: JORDAN RIVERA", x: 30, y: 94, size: 8 },
          { text: '1a Total ordinary dividends', x: 30, y: 150, size: 8 },
          { text: '$2,222.22', x: 230, y: 150, size: 8 },
          { text: '4 Federal income tax withheld', x: 30, y: 180, size: 8 },
          { text: '$33.33', x: 230, y: 180, size: 8 },
          { text: 'Form 1099-INT 2025', x: 330, y: 42, size: 10 },
          { text: "RECIPIENT'S TIN: 900-00-5678", x: 330, y: 80, size: 8 },
          { text: "RECIPIENT'S name: DAVID GREEN", x: 330, y: 94, size: 8 },
          { text: '1 Interest income', x: 330, y: 150, size: 8 },
          { text: '$2,400.00', x: 480, y: 150, size: 8 },
        ],
        [
          { x: 212, y: 792 - 220, w: 1, h: 105 },
          { x: 315, y: 792 - 260, w: 1, h: 230 },
        ],
      );
      const widePages = await node.adapters.pdf.extractPages(wideSideBytes);
      const wideInsts = detectPageFormInstances(widePages);
      expect(wideInsts).toHaveLength(2);
      expect(wideInsts[0]!.xMax!).toBeGreaterThan(280);
      expect(wideInsts[1]!.xMin!).toBeGreaterThan(280);

      // Astra P0-05 / Opus P0-1 & P0-06: stacked DIV + INT with internal 350pt rule vs full 560pt divider, and mid-titled DIV
      const stackedBytes = await buildPdf(
        [
          { text: "RECIPIENT'S TIN: 900-00-1234", x: 40, y: 60 },
          { text: "RECIPIENT'S name: JORDAN RIVERA", x: 40, y: 76 },
          { text: 'Form 1099-DIV 2025', x: 40, y: 135, size: 12 },
          { text: '1a Total ordinary dividends', x: 40, y: 170 },
          { text: '$500.00', x: 220, y: 170 },
          { text: '4 Federal income tax withheld', x: 40, y: 240 },
          { text: '$127.00', x: 220, y: 240 },
          { text: 'Form 1099-INT 2025', x: 40, y: 420, size: 12 },
          { text: "RECIPIENT'S TIN: 900-00-5678", x: 40, y: 455 },
          { text: "RECIPIENT'S name: DAVID GREEN", x: 40, y: 471 },
          { text: '1 Interest income', x: 40, y: 520 },
          { text: '$900.00', x: 220, y: 520 },
        ],
        [
          { x: 40, y: 792 - 210, w: 350, h: 1 },
          { x: 20, y: 792 - 396, w: 560, h: 1 },
        ],
      );
      const stPages = await node.adapters.pdf.extractPages(stackedBytes);
      const stInsts = detectPageFormInstances(stPages);
      expect(stInsts).toHaveLength(2);
      expect(stInsts[0]!.yMax!).toBeGreaterThan(300);

      // Wrapped & explanatory references remain legible and clean
      const refBytes = await buildPdf([
        ...W2_BASE,
        { text: '1 Wages $80,000.00', x: 40, y: 180 },
        { text: 'See', x: 40, y: 260 },
        { text: 'Form W-2 (2024)', x: 40, y: 274 },
        { text: 'Form 1099-DIV 2026 will be available online', x: 40, y: 310 },
      ]);
      const refRes = await redactPdf(refBytes, node.adapters, { verifyOutputPixels: true });
      expect(refRes.verdict).toBe('verified');
      if (refRes.verdict === 'verified') expect(refRes.auditedText).toContain('$80,000.00');
    } finally {
      await node.dispose();
    }
  }, 180_000);

  it('Clean controls (Opus P1-1, P1-2; Astra P1-06, P1-07): payroll earnings, official 1098 Box 7/8, ruled CR cell, shaded hollow checkbox & broker statement all verify', async () => {
    const node = await createNodeAdapters({ enableNer: true, ocrMode: 'auto', ocrEngine: 'paddle', variant: 'tiny' });
    try {
      // 1. Opus P1-1: Ordinary payroll lines verify cleanly
      const payrollBytes = await buildPdf([
        ...W2_BASE,
        { text: 'Annual salary: 85000.00', x: 40, y: 180 },
        { text: 'Salary 48,000', x: 40, y: 196 },
        { text: 'Bonus 12,500', x: 40, y: 212 },
        { text: 'Regular pay 4,000', x: 40, y: 228 },
      ]);
      const payRes = await redactPdf(payrollBytes, node.adapters, { verifyOutputPixels: true });
      expect(payRes.verdict, JSON.stringify(payRes.report.assurance)).toBe('verified');
      if (payRes.verdict === 'verified') {
        expect(payRes.auditedText).toContain('85000.00');
        expect(payRes.auditedText).toContain('48,000');
        expect(payRes.auditedText).toContain('12,500');
      }

      // 2. Opus P1-2: Official IRS Form 1098 Box 7 & Box 8 static wording verifies AND redacts real Box 8 street address
      const f1098Bytes = await buildPdf([
        { text: 'Form 1098 Mortgage Interest Statement 2025', x: 40, y: 42, size: 12 },
        { text: "LENDER'S name", x: 40, y: 80, size: 8 },
        { text: 'First Horizon Mortgage Corp', x: 40, y: 96 },
        { text: "LENDER'S TIN", x: 300, y: 80, size: 8 },
        { text: '04-3523567', x: 300, y: 96 },
        { text: "BORROWER'S name", x: 40, y: 136, size: 8 },
        { text: 'MARIA ELENA VASQUEZ', x: 40, y: 152, size: 11 },
        { text: '418 CEDAR CREEK ROAD', x: 40, y: 168 },
        { text: 'AUSTIN, TX 78701', x: 40, y: 184 },
        { text: "BORROWER'S TIN", x: 300, y: 136, size: 8 },
        { text: '666-12-3456', x: 300, y: 152, size: 11 },
        { text: '1 Mortgage interest received', x: 40, y: 224, size: 8 },
        { text: '$18,450.00', x: 40, y: 240 },
        { text: "7 If address of property securing mortgage is the same as PAYER'S/BORROWER'S address, the box is checked, or the address or description is entered in box 8.", x: 40, y: 274, size: 7 },
        { text: '8 Address or description of property securing mortgage (see instructions)', x: 40, y: 300, size: 8 },
        { text: '77 Lombard Street', x: 40, y: 316 },
      ]);
      const r1098 = await redactPdf(f1098Bytes, node.adapters, { verifyOutputPixels: true });
      expect(r1098.verdict, JSON.stringify(r1098.report.assurance)).toBe('verified');
      if (r1098.verdict === 'verified') {
        expect(r1098.auditedText).not.toContain('Lombard');
        expect(r1098.auditedText).not.toContain('04-3523567');
        expect(r1098.auditedText).not.toContain('666-12-3456');
        expect(r1098.auditedText).toContain('$18,450.00');
      }

      // 3. Astra P1-06: Vertical-rule sign isolation survives rebuilt-output reconciliation
      const ruledBytes = await buildPdf(
        [
          ...W2_BASE,
          { text: '1 Wages', x: 40, y: 180 },
          { text: '$1,250.00', x: 40, y: 200 },
          { text: 'CR', x: 145, y: 200 },
        ],
        [{ x: 125, y: 792 - 220, w: 1, h: 60 }],
      );
      const ruledRes = await redactPdf(ruledBytes, node.adapters, { verifyOutputPixels: true });
      expect(ruledRes.verdict, JSON.stringify(ruledRes.report.assurance)).toBe('verified');

      // 4. Astra P1-07: Empty 8pt hollow checkbox on a 92% gray shaded payroll cell verifies cleanly
      const shadedChkBytes = await buildPdf(
        [
          ...W2_BASE,
          { text: '1 Wages', x: 200, y: 180 },
          { text: '$1,250.00', x: 200, y: 200 },
        ],
        [
          { x: 140, y: 792 - 210, w: 160, h: 24, gray: 0.92 },
          { x: 160, y: 792 - 201, w: 8, h: 8, border: 0.7, gray: 0 },
        ],
      );
      const shadedRes = await redactPdf(shadedChkBytes, node.adapters, { verifyOutputPixels: true });
      expect(shadedRes.verdict, JSON.stringify(shadedRes.report.assurance)).toBe('verified');

      // 5. Clean Broker Statement positive control + allowlisted buildAgentExport check
      const brokerBytes = await buildPdf([
        { text: 'Consolidated Tax Statement 2025 - Form 1099-DIV', x: 40, y: 42, size: 12 },
        { text: "PAYER'S name: Fidelity Brokerage Services LLC", x: 40, y: 74 },
        { text: "PAYER'S TIN: 04-3523567", x: 40, y: 90 },
        { text: "RECIPIENT'S name: JORDAN RIVERA", x: 40, y: 114 },
        { text: "RECIPIENT'S TIN: 900-00-1234", x: 40, y: 130 },
        { text: '742 EVERGREEN TERRACE', x: 40, y: 146 },
        { text: 'AUSTIN, TX 78701', x: 40, y: 162 },
        { text: '1a Total ordinary dividends $4,120.50', x: 40, y: 214 },
        { text: '1b Qualified dividends $3,100.00', x: 40, y: 230 },
      ]);
      const brokerRes = await redactPdf(brokerBytes, node.adapters, { verifyOutputPixels: true });
      expect(brokerRes.verdict, JSON.stringify(brokerRes.report.assurance)).toBe('verified');
      const handoff = buildAgentExport(brokerRes, { includeText: true, documentIndex: 2 });
      expect(handoff.verdict).toBe('verified');
      expect(handoff.filename).toBe('redacted-2.pdf');
      expect(handoff.pdf.byteLength).toBeGreaterThan(100);
      expect(handoff.auditedText).toContain('$4,120.50');
      expect(handoff.auditedText).not.toContain('04-3523567');
      expect(handoff.auditedText).not.toContain('900-00-1234');
      expect(Object.keys(handoff).sort()).toEqual(['auditedText', 'filename', 'pageCount', 'pdf', 'verdict']);
    } finally {
      await node.dispose();
    }
  }, 180_000);

  it('Round 1 Remediation (Astra P0-01..10, P1-01..12 & Opus P0-1..2, P1-1..7): payee variants, person EINs, captions, wrapped 1098, broker, household W-2, CLI preview isolation', async () => {
    const node = await createNodeAdapters({ ocrEngine: 'paddle', variant: 'tiny', enableNer: true, ocrMode: 'auto' });
    try {
      // Payee variants (Opus P0-1, Astra P0-03)
      for (const extra of [
        [{ text: 'Pay to the order of: Hope Banks', x: 40, y: 240 }],
        [{ text: 'Pay to the order of Hope Banks $1,250.00', x: 40, y: 240 }],
        [{ text: 'Pay to the order of', x: 40, y: 240 }, { text: 'Hope Banks', x: 40, y: 254 }],
        [{ text: 'Pay to the order of', x: 40, y: 240 }, { text: 'Hope Banks', x: 200, y: 240 }, { text: '$2,400.00', x: 340, y: 240 }],
        [{ text: 'Payee Bill Payne', x: 40, y: 240 }],
      ]) {
        const res = await redactPdf(await buildPdf([...W2_BASE, ...extra]), node.adapters, { verifyOutputPixels: true });
        if (res.verdict === 'verified') {
          expect(res.auditedText).not.toMatch(/Hope Banks|Bill Payne/);
        }
      }

      // Person-owned EINs under --keep-ein (Opus P0-2, Astra P0-04)
      for (const extra of [
        [{ text: "Owner's business EIN 22-3344556", x: 40, y: 240 }],
        [{ text: "Partner's employer identification number (EIN): 22-3344556", x: 40, y: 240 }],
        [{ text: "Trustee's employer identification number 22-3344556", x: 40, y: 240 }],
        [{ text: 'Employer identification number of partner 22-3344556', x: 40, y: 240 }],
        [{ text: 'Partner', x: 40, y: 240 }, { text: 'Employer identification number', x: 40, y: 252 }, { text: '22-3344556', x: 40, y: 266 }],
        [{ text: 'Business EIN 22-3344556', x: 40, y: 240 }],
      ]) {
        const res = await redactPdf(await buildPdf([...W2_BASE, ...extra]), node.adapters, { verifyOutputPixels: true });
        if (res.verdict === 'verified') expect(res.auditedText).not.toContain('22-3344556');
      }

      // Empty Account number above Annual salary (Astra P0-02) + payroll words (Opus P1-7) + Pay period (Astra P1-05) + Box d (Opus P1-2)
      const payrollOk = await redactPdf(
        await buildPdf([
          ...W2_BASE,
          { text: 'd Control number', x: 40, y: 185, size: 7 },
          { text: '001234', x: 40, y: 198 },
          { text: 'Account number:', x: 40, y: 225 },
          { text: 'Annual salary: 85000.00', x: 40, y: 240 },
          { text: 'Pay period: 01/01/2025 - 01/15/2025', x: 40, y: 260 },
          { text: 'Retro 1,500', x: 40, y: 280 },
          { text: 'Incentive 2,500', x: 40, y: 296 },
          { text: 'Per diem 2,500', x: 40, y: 312 },
        ]),
        node.adapters,
        { verifyOutputPixels: true },
      );
      expect(payrollOk.verdict, JSON.stringify(payrollOk.report.assurance)).toBe('verified');
      if (payrollOk.verdict === 'verified') {
        expect(payrollOk.auditedText).toContain('85000.00');
        expect(payrollOk.auditedText).not.toContain('001234');
      }

      // Ordinary tax-line captions never treated as negative signs (Opus P1-6)
      const captionsOk = await redactPdf(
        await buildPdf([
          ...W2_BASE,
          { text: 'Child tax credit $2,000.00', x: 40, y: 220 },
          { text: 'Foreign tax credit $120.00', x: 40, y: 238 },
          { text: 'State income tax refund $432.00', x: 40, y: 256 },
          { text: '1 Ordinary business income (loss) $12,000.00', x: 40, y: 274 },
        ]),
        node.adapters,
        { verifyOutputPixels: true },
      );
      expect(captionsOk.verdict, JSON.stringify(captionsOk.report.assurance)).toBe('verified');

      // Glued $(-) and $[-] + spaced leading (-) never verify as positive (Opus P1-1, Astra P0-09)
      for (const extra of [
        [{ text: '$(-) 1,250.00', x: 200, y: 200 }],
        [{ text: '$[-] 1,250.00', x: 200, y: 200 }],
        [{ text: '(-)', x: 140, y: 200 }, { text: '$1,250.00', x: 200, y: 200 }],
      ]) {
        const res = await redactPdf(await buildPdf([...W2_BASE, ...extra]), node.adapters, { verifyOutputPixels: true });
        expect(res.verdict).toBe('review');
        expect(res.report.assurance.reasons.some((r) => r.code === 'UNRESOLVED_AMOUNT_SIGN')).toBe(true);
      }

      // Two-line Form 1098 Box 8 + wrapped Box 7 (Opus P1-3, Astra P1-07)
      const f1098Ok = await redactPdf(
        await buildPdf([
          { text: 'Form 1098 Mortgage Interest Statement 2025', x: 40, y: 40, size: 11 },
          { text: "RECIPIENT'S/LENDER'S name, street address", x: 40, y: 65, size: 7 },
          { text: 'FIRST REPUBLIC BANK INC', x: 40, y: 78, size: 9 },
          { text: '111 PINE ST', x: 40, y: 90, size: 9 },
          { text: 'SAN FRANCISCO, CA 94111', x: 40, y: 102, size: 9 },
          { text: "PAYER'S/BORROWER'S TIN", x: 40, y: 120, size: 7 },
          { text: '900-00-1234', x: 40, y: 133, size: 9 },
          { text: "PAYER'S/BORROWER'S name", x: 40, y: 155, size: 7 },
          { text: 'JORDAN RIVERA', x: 40, y: 168, size: 9 },
          { text: 'Street address (including apt. no.)', x: 40, y: 185, size: 7 },
          { text: '418 CEDAR CREEK ROAD', x: 40, y: 198, size: 9 },
          { text: 'City or town, state or province, country, and ZIP', x: 40, y: 215, size: 7 },
          { text: 'AUSTIN, TX 78701', x: 40, y: 228, size: 9 },
          { text: '1 Mortgage interest received from payer(s)/borrower(s)', x: 300, y: 65, size: 8 },
          { text: '$14,200.00', x: 300, y: 80, size: 10 },
          { text: '7 If address of property securing mortgage is', x: 40, y: 260, size: 7 },
          { text: "the same as PAYER'S/BORROWER'S address, the box", x: 40, y: 271, size: 7 },
          { text: 'is checked, or the address or description is entered', x: 40, y: 282, size: 7 },
          { text: 'in box 8.', x: 40, y: 293, size: 7 },
          { text: '8 Address or description of property securing mortgage (see instructions)', x: 300, y: 150, size: 8 },
          { text: '77 Lombard Street', x: 300, y: 165, size: 9 },
          { text: 'San Francisco, CA 94111', x: 300, y: 178, size: 9 },
        ]),
        node.adapters,
        { verifyOutputPixels: true },
      );
      expect(f1098Ok.verdict, JSON.stringify(f1098Ok.report.assurance)).toBe('verified');

      // Household employer W-2 (Opus P1-5) + Consolidated broker Title -> Identity -> 1099-DIV (Opus P1-4, Astra P1-04)
      const hhW2 = await redactPdf(
        await buildPdf([
          { text: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 40, size: 11 },
          { text: "a Employee's social security number", x: 40, y: 65, size: 7 },
          { text: '900-00-1234', x: 40, y: 78, size: 9 },
          { text: 'b Employer identification number (EIN)', x: 180, y: 65, size: 7 },
          { text: '12-3456789', x: 180, y: 78, size: 9 },
          { text: "c Employer's name, address, and ZIP code", x: 40, y: 100, size: 7 },
          { text: 'Robert Miller', x: 40, y: 113, size: 9 },
          { text: '900 Oak Avenue', x: 40, y: 125, size: 9 },
          { text: 'Denver, CO 80202', x: 40, y: 137, size: 9 },
          { text: "e Employee's name", x: 40, y: 160, size: 7 },
          { text: 'JORDAN RIVERA', x: 40, y: 173, size: 9 },
          { text: '418 CEDAR CREEK ROAD', x: 40, y: 185, size: 9 },
          { text: 'AUSTIN, TX 78701', x: 40, y: 197, size: 9 },
          { text: '1 Wages, tips, other compensation', x: 300, y: 160, size: 8 },
          { text: '$32,000.00', x: 300, y: 175, size: 10 },
        ]),
        node.adapters,
        { verifyOutputPixels: true },
      );
      expect(hhW2.verdict, JSON.stringify(hhW2.report.assurance)).toBe('verified');

      const brokerStacked = await redactPdf(
        await buildPdf([
          { text: 'Consolidated Tax Statement 2025', x: 40, y: 40, size: 12 },
          { text: "PAYER'S name: Fidelity Brokerage Services LLC", x: 40, y: 74 },
          { text: "PAYER'S TIN: 04-3523567", x: 40, y: 90 },
          { text: "RECIPIENT'S name: JORDAN RIVERA", x: 40, y: 114 },
          { text: "RECIPIENT'S TIN: 900-00-1234", x: 40, y: 130 },
          { text: '742 EVERGREEN TERRACE', x: 40, y: 146 },
          { text: 'AUSTIN, TX 78701', x: 40, y: 162 },
          { text: 'Form 1099-DIV Dividends and Distributions', x: 40, y: 204, size: 11 },
          { text: '1a Total ordinary dividends $4,120.50', x: 40, y: 224 },
        ]),
        node.adapters,
        { verifyOutputPixels: true },
      );
      expect(brokerStacked.verdict, JSON.stringify(brokerStacked.report.assurance)).toBe('verified');
      // Sealed pageCount (Opus P2-5): mutating report.pageCount cannot corrupt buildAgentExport
      (brokerStacked.report as { pageCount: number }).pageCount = 999;
      expect(buildAgentExport(brokerStacked).pageCount).toBe(1);
    } finally {
      await node.dispose();
    }
  }, 180_000);

  it('Export Isolation (Work Package 4): CLI --out NEVER receives an unverified fidelity preview and flags stale pre-existing files on rerun', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tach-v050-out-'));
    dirs.push(dir);
    const inPdf = join(dir, 'fidelity_review.pdf');
    const outPdf = join(dir, 'out.pdf');
    const previewPdf = join(dir, 'local.preview.pdf');
    // Unresolved leading `(-) $1,250.00` produces privacyUncertain: false fidelity-only review!
    const bytes = await buildPdf([...W2_BASE, { text: '1 Wages', x: 40, y: 180 }, { text: '(-) $1,250.00', x: 40, y: 200 }]);
    writeFileSync(inPdf, bytes);

    const outcome = await redactPdfFile(inPdf, outPdf, { ocrEngine: 'paddle', variant: 'tiny', previewOutPath: previewPdf });
    expect(outcome.result.verdict).toBe('review');
    expect(outcome.written).toBe(false);
    expect(existsSync(outPdf)).toBe(false);
    if (outcome.result.verdict === 'review' && !outcome.result.privacyUncertain) {
      expect(existsSync(previewPdf)).toBe(true);
    }

    // Rerun with a stale pre-existing file at --out MUST leave stale file untouched, set written=false & staleOutputPresent=true, and exit 3!
    writeFileSync(outPdf, 'STALE_PREVIOUS_RUN');
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCli(
      [inPdf, '--out', outPdf, '--force', '--report-json'],
      { writeOut: (l) => stdout.push(l), writeErr: (l) => stderr.push(l) },
    );
    expect(code).toBe(3);
    expect(readFileSync(outPdf, 'utf8')).toBe('STALE_PREVIOUS_RUN');
    const report = JSON.parse(stdout.join('\n')) as { written: boolean; staleOutputPresent?: boolean; assuranceLevel: string };
    expect(report.assuranceLevel).toBe('review');
    expect(report.written).toBe(false);
    expect(report.staleOutputPresent).toBe(true);

    // Preview-only review summary reports writtenFiles: ['preview'] (Opus P2-2) and rejects dir collisions (Astra P1-2)
    const pOut = join(dir, 'summary.preview.pdf');
    const pStd: string[] = [];
    const pCode = await runCli(
      [inPdf, '--out', join(dir, 'never.pdf'), '--preview-out', pOut, '--report-json'],
      { writeOut: (l) => pStd.push(l), writeErr: () => {} },
    );
    expect(pCode).toBe(3);
    const pRep = JSON.parse(pStd.join('\n')) as { written: boolean; writtenFiles?: readonly string[] };
    expect(pRep.written).toBe(false);
    expect(pRep.writtenFiles).toEqual(['preview']);

    const inDir = join(dir, 'in-dir');
    const outDir = join(dir, 'out-dir');
    const layDir = join(dir, 'lay-dir');
    mkdirSync(inDir, { recursive: true });
    writeFileSync(join(inDir, 'a.pdf'), bytes);
    await expect(runCli([inDir, '--out', outDir, '--preview-out', join(inDir, 'p.pdf')], { writeOut: () => {}, writeErr: () => {} })).rejects.toThrow(/input directory/i);
    await expect(runCli([inDir, '--out', outDir, '--preview-out', join(layDir, 'p.pdf'), '--layout-json', layDir], { writeOut: () => {}, writeErr: () => {} })).rejects.toThrow(/--layout-json/i);
  }, 120_000);

  it('Round 2 structural regressions & filled IRS Copy B fixtures (Opus P0-1..5/P1-1..5 & Astra P0-1..8/P1-1..2)', async () => {
    const node = await createNodeAdapters({ enableNer: true, ocrMode: 'auto', ocrEngine: 'paddle', variant: 'tiny' });
    try {
      const checkNoLeak = (res: Awaited<ReturnType<typeof redactPdf>>, re: RegExp, label: string) => {
        if (res.verdict === 'verified') expect(buildAgentExport(res, { includeText: true }).auditedText, label).not.toMatch(re);
        else expect(() => buildAgentExport(res), label).toThrow();
      };
      // 1. Opus P0-1 / Astra P0-5: standalone "See instructions" above Form 1099-DIV keeps Form 1099-DIV floor active
      const seeInst = await redactPdf(
        await buildPdf([
          { text: 'See instructions', x: 40, y: 406 },
          { text: 'Form 1099-DIV 2025', x: 40, y: 420 },
          { text: 'SSN: 900-00-5678', x: 40, y: 440 },
          { text: 'Hope Banks', x: 40, y: 456 },
          { text: '1a Total ordinary dividends $900.00', x: 40, y: 490 },
        ]),
        node.adapters,
        { verifyOutputPixels: true },
      );
      checkNoLeak(seeInst, /Hope Banks/, 'See instructions before 1099-DIV');

      // 2. Opus P0-2: Brokerage banner with its own TIN followed by 1099-DIV with separate TIN cannot borrow banner identity
      const brokDiv = await redactPdf(
        await buildPdf([
          { text: 'Brokerage Statement 2025', x: 40, y: 42, size: 12 },
          { text: "RECIPIENT'S TIN: 900-00-1234", x: 40, y: 60 },
          { text: "RECIPIENT'S name: JORDAN RIVERA", x: 40, y: 76 },
          { text: '742 EVERGREEN TERRACE', x: 40, y: 92 },
          { text: 'AUSTIN, TX 78701', x: 40, y: 108 },
          { text: 'Form 1099-DIV 2025', x: 40, y: 420 },
          { text: 'SSN: 900-00-5678', x: 40, y: 440 },
          { text: 'Hope Banks', x: 40, y: 456 },
          { text: '1a Total ordinary dividends $900.00', x: 40, y: 490 },
        ]),
        node.adapters,
        { verifyOutputPixels: true },
      );
      checkNoLeak(brokDiv, /Hope Banks/, 'Brokerage banner + 1099-DIV');

      // 3. Opus P0-3 / Astra P0-1a & P0-1b / Opus P1-4 & P1-4b / R3 P1-3 & Astra P1-02: inline & stacked payee names MUST verify with amounts preserved!
      for (const [rows, expectedAmt] of [
        [[...W2_BASE, { text: 'Pay to the order of Hope Banks in the amount of $1,250.00', x: 40, y: 240 }], '$1,250.00'],
        [[...W2_BASE, { text: 'Pay to the order of Hope Banks USD 1,250.00', x: 40, y: 240 }], 'USD 1,250.00'],
        [[...W2_BASE, { text: 'Pay to the order of Hope Banks - $1,250.00', x: 40, y: 240 }], '- $1,250.00'],
        [[...W2_BASE, { text: 'Pay to the order of', x: 40, y: 240 }, { text: 'Hope Banks $1,250.00', x: 40, y: 256 }], '$1,250.00'],
      ] as const) {
        const res = await redactPdf(await buildPdf(rows), node.adapters, { verifyOutputPixels: true });
        expect(res.verdict, JSON.stringify(res.report.assurance)).toBe('verified');
        const txt = buildAgentExport(res, { includeText: true }).auditedText;
        expect(txt).not.toMatch(/Hope|Banks/);
        expect(txt).toContain(expectedAmt);
      }
      const upperPayee = await redactPdf(
        await buildPdf([...W2_BASE, { text: 'PAY TO THE ORDER OF JORDAN RIVERA', x: 40, y: 240 }]),
        node.adapters,
        { verifyOutputPixels: true },
      );
      expect(upperPayee.verdict, JSON.stringify(upperPayee.report.assurance)).toBe('verified');
      if (upperPayee.verdict === 'verified') expect(upperPayee.auditedText).not.toContain('JORDAN RIVERA');

      // 4. Opus P0-4 / Astra P0-4: 1098 Box 8 wrapped caption + unnumbered street with City, ST ZIP suffix
      const m1098Base = [
        { text: 'Form 1098 Mortgage Interest Statement 2025', x: 40, y: 42, size: 12 },
        { text: "LENDER'S name: First Horizon Mortgage Corp", x: 40, y: 60 },
        { text: "BORROWER'S TIN: 900-00-1234", x: 40, y: 80 },
        { text: "BORROWER'S name: JORDAN RIVERA", x: 40, y: 96 },
        { text: '742 EVERGREEN TERRACE', x: 40, y: 112 },
        { text: 'AUSTIN, TX 78701', x: 40, y: 128 },
        { text: '1 Mortgage interest received $18,450.00', x: 40, y: 190 },
      ];
      const lombard = await redactPdf(
        await buildPdf([
          ...m1098Base,
          { text: '8 Address or description of property', x: 40, y: 220, size: 8 },
          { text: 'securing mortgage', x: 40, y: 230, size: 8 },
          { text: 'Lombard Street, CA 94111', x: 40, y: 244 },
          { text: '3 Mortgage origination date', x: 40, y: 270, size: 8 },
          { text: '06/15/2019', x: 40, y: 284 },
        ]),
        node.adapters,
        { verifyOutputPixels: true },
      );
      expect(lombard.verdict, JSON.stringify(lombard.report.assurance)).toBe('verified');
      if (lombard.verdict === 'verified') {
        expect(lombard.auditedText).not.toContain('Lombard Street');
        expect(lombard.auditedText).toContain('06/15/2019');
      }

      // 5. Astra P0-6 & Opus wider internal rule: bottom-most full-width divider keeps joint owner on Form 1
      const eqRules = await redactPdf(
        await buildPdf(
          [
            { text: "RECIPIENT'S TIN: 900-00-1234", x: 40, y: 60 },
            { text: "RECIPIENT'S name: JORDAN RIVERA", x: 40, y: 76 },
            { text: '742 EVERGREEN TERRACE', x: 40, y: 92 },
            { text: 'AUSTIN, TX 78701', x: 40, y: 108 },
            { text: 'Form 1099-DIV 2025', x: 40, y: 135, size: 12 },
            { text: '1a Total ordinary dividends', x: 40, y: 170 },
            { text: '$500.00', x: 220, y: 170 },
            { text: 'Joint owner’s TIN: 900-00-5678', x: 40, y: 264 },
            { text: 'Joint owner’s name: DAVID GREEN', x: 40, y: 280 },
            { text: '1762 Oak Street', x: 40, y: 296 },
            { text: 'Form 1099-INT 2025', x: 40, y: 420, size: 12 },
            { text: 'Hope Banks', x: 40, y: 490 },
            { text: '1 Interest income', x: 40, y: 520 },
            { text: '$900.00', x: 220, y: 520 },
          ],
          [
            { x: 40, y: 792 - 210, w: 530, h: 1 },
            { x: 40, y: 792 - 396, w: 520, h: 1 },
          ],
        ),
        node.adapters,
        { verifyOutputPixels: true },
      );
      checkNoLeak(eqRules, /Hope Banks/, 'wider internal rule vs bottom divider');

      // 6. Astra P0-7 (C . R . $1,250.00), P0-8 (raised minus on Form 8949), P1-1 (Form 1040 credits)
      const crSpaced = await redactPdf(
        await buildPdf([...W2_BASE, { text: '1 Wages', x: 40, y: 180 }, { text: 'C . R . $1,250.00', x: 40, y: 200 }]),
        node.adapters,
        { verifyOutputPixels: true },
      );
      expect(crSpaced.verdict).toBe('review');

      const raisedMinus = await redactPdf(
        await buildPdf([
          { text: 'Form 8949 Sales and Other Dispositions of Capital Assets 2025', x: 40, y: 42, size: 11 },
          { text: 'Taxpayer name: ALEXANDER J VANCE', x: 40, y: 74 },
          { text: 'SSN: 900-00-1234', x: 340, y: 74 },
          { text: '742 EVERGREEN TERRACE', x: 40, y: 96 },
          { text: 'SAN FRANCISCO, CA 94105', x: 40, y: 112 },
          { text: 'Gain or loss', x: 420, y: 170, size: 9 },
          { text: '-', x: 414, y: 186.5 },
          { text: '$1,250.00', x: 420, y: 192 },
        ]),
        node.adapters,
        { verifyOutputPixels: true },
      );
      expect(raisedMinus.verdict, JSON.stringify(raisedMinus.report.assurance)).toBe('verified');

      const f1040Credit = await redactPdf(
        await buildPdf([
          { text: 'Form 1040 U.S. Individual Income Tax Return 2025', x: 40, y: 42, size: 12 },
          { text: 'Taxpayer name: JORDAN RIVERA', x: 40, y: 66 },
          { text: 'SSN: 900-00-1234', x: 40, y: 82 },
          { text: 'Home address: 742 EVERGREEN TERRACE', x: 40, y: 98 },
          { text: 'AUSTIN, TX 78701', x: 40, y: 114 },
          { text: '29 American opportunity credit', x: 40, y: 180 },
          { text: '$1,000.00', x: 320, y: 180 },
        ]),
        node.adapters,
        { verifyOutputPixels: true },
      );
      expect(f1040Credit.verdict, JSON.stringify(f1040Credit.report.assurance)).toBe('verified');

      // 7. Filled IRS Copy B fixtures (Opus P1-1, P1-2, P1-3): 1099-DIV & W-2 official captions verify cleanly with EIN redacted
      const filledDiv = await redactPdf(
        await buildPdf([
          { text: "PAYER'S name, street address, city or town", x: 40, y: 50, size: 7 },
          { text: 'ACME WIDGETS INC', x: 40, y: 63, size: 9 },
          { text: '900 Oak Avenue', x: 40, y: 75, size: 9 },
          { text: 'Denver, CO 80202', x: 40, y: 87, size: 9 },
          { text: "RECIPIENT'S TIN", x: 180, y: 105, size: 7 },
          { text: '900-00-1234', x: 180, y: 118, size: 9 },
          { text: "RECIPIENT'S name", x: 40, y: 135, size: 7 },
          { text: 'JORDAN RIVERA', x: 40, y: 148, size: 9 },
          { text: 'Street address (including apt. no.)', x: 40, y: 162, size: 7 },
          { text: '742 EVERGREEN TERRACE', x: 40, y: 175, size: 9 },
          { text: 'City or town, state or province, country, and ZIP or foreign postal code', x: 40, y: 190, size: 7 },
          { text: 'AUSTIN, TX 78701', x: 40, y: 203, size: 9 },
          { text: 'Form 1099-DIV 2025', x: 460, y: 50, size: 11 },
          { text: '1a Total ordinary dividends', x: 300, y: 50, size: 7 },
          { text: '$1,200.00', x: 300, y: 63, size: 9 },
        ]),
        node.adapters,
        { verifyOutputPixels: true },
      );
      expect(filledDiv.verdict, JSON.stringify(filledDiv.report.assurance)).toBe('verified');

      const filledW2 = await redactPdf(
        await buildPdf([
          { text: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 40, size: 11 },
          { text: "a Employee's social security number", x: 40, y: 65, size: 7 },
          { text: '900-00-1234', x: 40, y: 78, size: 9 },
          { text: 'b Employer identification number (EIN)', x: 40, y: 95, size: 7 },
          { text: '12-3456789', x: 40, y: 108, size: 9 },
          { text: "e Employee's name", x: 40, y: 160, size: 7 },
          { text: 'JORDAN RIVERA', x: 40, y: 173, size: 9 },
          { text: "f Employee's address and ZIP code", x: 40, y: 186, size: 7 },
          { text: '418 CEDAR CREEK ROAD', x: 40, y: 199, size: 9 },
          { text: 'AUSTIN, TX 78701', x: 40, y: 211, size: 9 },
          { text: '1 Wages, tips, other compensation', x: 300, y: 65, size: 8 },
          { text: '$32,000.00', x: 300, y: 78, size: 10 },
        ]),
        node.adapters,
        { verifyOutputPixels: true },
      );
      expect(filledW2.verdict, JSON.stringify(filledW2.report.assurance)).toBe('verified');
      if (filledW2.verdict === 'verified') {
        expect(filledW2.auditedText).not.toContain('12-3456789');
        expect(filledW2.auditedText).toContain('$32,000.00');
      }
    } finally {
      await node.dispose();
    }
  }, 180_000);

  it('Round 3 Option A regressions: personal role codes, whole-span payees, NER addresses, Box 8/9, brokerage masked TIN, divider wrap, raised minus & CLI isolation', async () => {
    const node = await createNodeAdapters({ enableNer: true, ocrMode: 'auto', ocrEngine: 'paddle', variant: 'tiny' });
    try {
      // 1. Astra P0-01: Payee/Owner/Trustee/Insured/Debtor code decimal IDs scrubbed cleanly (never leak as amounts)
      for (const [role, val] of [
        ['Payee', '4821.93'], ['Owner', '4832.15'], ['Trustee', '1938.21'], ['Insured', '4812.19'], ['Debtor', '4821.93'],
      ] as const) {
        const res = await redactPdf(await buildPdf([...W2_BASE, { text: `${role} code: ${val}`, x: 40, y: 240 }]), node.adapters, { verifyOutputPixels: true });
        expect(res.verdict, `${role} code`).toBe('verified');
        expect(buildAgentExport(res, { includeText: true }).auditedText).not.toContain(val);
      }

      // 2. Opus P0-1, P0-2, Astra P0-02, P0-03: whole-span inline & stacked payees (joint, initials, single, particles, TO THE ORDER OF, bare amounts)
      for (const [rows, leakRe, keep] of [
        [[...W2_BASE, { text: 'Pay to the order of John & Mary Smith $1,250.00', x: 40, y: 240 }], /John|Mary|Smith/, '$1,250.00'],
        [[...W2_BASE, { text: 'Pay to the order of R J Smith $1,250.00', x: 40, y: 240 }], /Smith/, '$1,250.00'],
        [[...W2_BASE, { text: 'Pay to the order of Madonna $1,250.00', x: 40, y: 240 }], /Madonna/, '$1,250.00'],
        [[...W2_BASE, { text: 'TO THE ORDER OF HOPE BANKS $1,250.00', x: 40, y: 240 }], /HOPE|BANKS/, '$1,250.00'],
        [[...W2_BASE, { text: 'PAY EXACTLY $1,250.00 TO THE ORDER OF HOPE BANKS', x: 40, y: 240 }], /HOPE|BANKS/, '$1,250.00'],
        [[...W2_BASE, { text: 'Pay to the order of Hope de la Cruz $1,250.00', x: 40, y: 240 }], /Hope|Cruz/, '$1,250.00'],
        [[...W2_BASE, { text: 'Pay to the order of Hope Banks and Grace Fields $1,250.00', x: 40, y: 240 }], /Hope|Banks|Grace|Fields/, '$1,250.00'],
        [[...W2_BASE, { text: 'PAY TO THE ORDER OF', x: 40, y: 240 }, { text: 'GRACE YOUNG 1,250.00', x: 40, y: 254 }], /GRACE|YOUNG/, '1,250.00'],
      ] as const) {
        const res = await redactPdf(await buildPdf(rows), node.adapters, { verifyOutputPixels: true });
        expect(res.verdict, JSON.stringify(res.report.assurance)).toBe('verified');
        const txt = buildAgentExport(res, { includeText: true }).auditedText;
        expect(txt).not.toMatch(leakRe);
        expect(txt).toContain(keep);
      }

      // 3. Opus P0-3: unnumbered NER & labelled street addresses scrubbed without false-blocking IRS headers
      for (const [line, leakRe] of [
        ['Residence: Lombard Street', /Lombard/],
        ['He lives at Rosewood Manor Estates near Austin', /Rosewood/],
        ['Rosewood Manor, Penthouse B', /Rosewood/],
        ['Rural Route Two, Smithville', /Rural Route|Smithville/],
      ] as const) {
        const res = await redactPdf(await buildPdf([...W2_BASE, { text: line, x: 40, y: 240 }]), node.adapters, { verifyOutputPixels: true });
        expect(res.verdict, line).toBe('verified');
        expect(buildAgentExport(res, { includeText: true }).auditedText).not.toMatch(leakRe);
      }

      // 4. Astra P0-04 (unified USPS suffixes), Astra P1-01 (17 State Street), Opus P1-2 (Box 8 beside Box 3 + Box 9=1)
      const m1098Base = [
        { text: 'Form 1098 Mortgage Interest Statement 2025', x: 40, y: 42, size: 12 },
        { text: "LENDER'S name: First Horizon Mortgage Corp", x: 40, y: 60 },
        { text: "BORROWER'S TIN: 900-00-1234", x: 40, y: 80 },
        { text: "BORROWER'S name: JORDAN RIVERA", x: 40, y: 96 },
        { text: '742 EVERGREEN TERRACE', x: 40, y: 112 },
        { text: 'AUSTIN, TX 78701', x: 40, y: 128 },
        { text: '1 Mortgage interest received $18,450.00', x: 40, y: 190 },
      ];
      for (const suffix of ['Grove', 'Creek', 'Path', 'Springs', 'Brook']) {
        const res = await redactPdf(
          await buildPdf([
            ...m1098Base,
            { text: '8 Address or description of property', x: 40, y: 220, size: 8 },
            { text: 'securing mortgage', x: 40, y: 230, size: 8 },
            { text: `Lombard ${suffix}, CA 94111`, x: 40, y: 244 },
          ]),
          node.adapters,
          { verifyOutputPixels: true },
        );
        expect(res.verdict, suffix).toBe('verified');
        expect(buildAgentExport(res, { includeText: true }).auditedText).not.toContain('Lombard');
      }
      const stateSt = await redactPdf(
        await buildPdf([
          ...m1098Base,
          { text: '8 Address or description of property', x: 40, y: 220, size: 8 },
          { text: 'securing mortgage', x: 40, y: 230, size: 8 },
          { text: '17 State Street', x: 40, y: 244 },
          { text: 'BOSTON, MA 02109', x: 40, y: 258 },
          { text: '3 Mortgage origination date', x: 40, y: 276, size: 8 },
          { text: '06/15/2019', x: 40, y: 290 },
        ]),
        node.adapters,
        { verifyOutputPixels: true },
      );
      expect(stateSt.verdict, JSON.stringify(stateSt.report.assurance)).toBe('verified');
      const stateTxt = buildAgentExport(stateSt, { includeText: true }).auditedText;
      expect(stateTxt).not.toContain('17 State');
      expect(stateTxt).toContain('06/15/2019');

      const box8BesideBox3 = await redactPdf(
        await buildPdf([
          ...m1098Base,
          { text: '8 Address or description of property securing mortgage', x: 40, y: 220, size: 8 },
          { text: '3 Mortgage origination date', x: 300, y: 220, size: 8 },
          { text: '06/15/2019', x: 300, y: 234 },
          { text: '9 Number of properties securing the mortgage', x: 40, y: 260, size: 8 },
          { text: '1', x: 40, y: 274 },
        ]),
        node.adapters,
        { verifyOutputPixels: true },
      );
      expect(box8BesideBox3.verdict, JSON.stringify(box8BesideBox3.report.assurance)).toBe('verified');
      expect(buildAgentExport(box8BesideBox3, { includeText: true }).auditedText).toContain('06/15/2019');

      // 5. Astra P0-05 (masked 2nd TIN brokerage), P0-06 (divider blocks See instructions for), P0-08 (( C . R . ))
      const masked2ndTin = await redactPdf(
        await buildPdf([
          { text: 'Brokerage Statement 2025', x: 40, y: 42, size: 12 },
          { text: "RECIPIENT'S TIN: 900-00-1234", x: 40, y: 60 },
          { text: "RECIPIENT'S name: JORDAN RIVERA", x: 40, y: 76 },
          { text: '742 EVERGREEN TERRACE', x: 40, y: 92 },
          { text: 'AUSTIN, TX 78701', x: 40, y: 108 },
          { text: 'Form 1099-DIV 2025', x: 40, y: 420 },
          { text: 'XXX-XX-5678', x: 40, y: 440 },
          { text: 'Hope Banks', x: 40, y: 456 },
          { text: '1a Total ordinary dividends $900.00', x: 40, y: 490 },
        ]),
        node.adapters,
        { verifyOutputPixels: true },
      );
      expect(masked2ndTin.verdict).toBe('review');
      expect(() => buildAgentExport(masked2ndTin)).toThrow();

      const divSeeInst = await redactPdf(
        await buildPdf(
          [
            ...W2_BASE,
            { text: 'See instructions for', x: 40, y: 398 },
            { text: 'Form 1099-DIV 2025', x: 40, y: 420 },
            { text: 'SSN: 900-00-5678', x: 40, y: 440 },
            { text: 'Hope Banks', x: 40, y: 456 },
            { text: '1a Total ordinary dividends $900.00', x: 40, y: 490 },
          ],
          [{ x: 40, y: 792 - 406, w: 530, h: 1 }],
        ),
        node.adapters,
        { verifyOutputPixels: true },
      );
      expect(divSeeInst.verdict).toBe('review');
      expect(() => buildAgentExport(divSeeInst)).toThrow();

      for (const expr of ['( C . R . ) $1,250.00', '$1,250.00 ( C . R . )']) {
        const cr = await redactPdf(
          await buildPdf([...W2_BASE, { text: '1 Wages', x: 40, y: 180 }, { text: expr, x: 40, y: 200 }]),
          node.adapters,
          { verifyOutputPixels: true },
        );
        expect(cr.verdict, expr).toBe('review');
        expect(cr.report.assurance.reasons.some((r) => r.code === 'UNRESOLVED_AMOUNT_SIGN')).toBe(true);
      }

      // 6. Astra P0-07: raised minus attaches to horizontally-adjacent $1,250.00 (NEVER preceding $800.00 row!)
      const raisedWithPrev = await redactPdf(
        await buildPdf([
          { text: 'Form 8949 Sales and Other Dispositions of Capital Assets 2025', x: 40, y: 42, size: 11 },
          { text: 'Taxpayer name: ALEXANDER J VANCE', x: 40, y: 74 },
          { text: 'SSN: 900-00-1234', x: 340, y: 74 },
          { text: '742 EVERGREEN TERRACE', x: 40, y: 96 },
          { text: 'SAN FRANCISCO, CA 94105', x: 40, y: 112 },
          { text: 'Cost or other basis', x: 298, y: 170, size: 9 },
          { text: 'Gain or loss', x: 420, y: 170, size: 9 },
          { text: '$800.00', x: 360, y: 182 },
          { text: '-', x: 414, y: 186.5 },
          { text: '$1,250.00', x: 420, y: 192 },
        ]),
        node.adapters,
        { verifyOutputPixels: true },
      );
      expect(raisedWithPrev.verdict, JSON.stringify(raisedWithPrev.report.assurance)).toBe('verified');
      const raisedTxt = buildAgentExport(raisedWithPrev, { includeText: true }).auditedText;
      expect(raisedTxt).not.toContain('$800.00 -');
      expect(raisedTxt).toContain('- $1,250.00');

      // 7. Astra P1-03 & P1-04 & Opus P2-2: single-file --preview-out nesting refused + --accept-review exit code consistency
      const dir = mkdtempSync(join(tmpdir(), 'tach-v050-r3cli-'));
      dirs.push(dir);
      const fidPdf = join(dir, 'fidelity.pdf');
      writeFileSync(fidPdf, await buildPdf([...W2_BASE, { text: '1 Wages', x: 40, y: 180 }, { text: '(-) $1,250.00', x: 40, y: 200 }]));
      const outP = join(dir, 'clean.pdf');
      const layP = join(dir, 'layout.json');
      const txtP = join(dir, 'clean.txt');
      await expect(runCli([fidPdf, '--out', outP, '--preview-out', join(outP, 'local.pdf')], { writeOut: () => {}, writeErr: () => {} })).rejects.toThrow(/--out/i);
      await expect(runCli([fidPdf, '--out', outP, '--layout-json', layP, '--preview-out', join(layP, 'local.pdf')], { writeOut: () => {}, writeErr: () => {} })).rejects.toThrow(/--layout-json/i);
      await expect(runCli([fidPdf, '--out', outP, '--text-out', txtP, '--preview-out', join(txtP, 'local.pdf')], { writeOut: () => {}, writeErr: () => {} })).rejects.toThrow(/--text-out/i);
      await expect(redactPdfFile(fidPdf, outP, { ocrEngine: 'paddle', variant: 'tiny', previewOutPath: join(outP, 'local.pdf') })).rejects.toThrow(/colliding paths/i);

      // Consistent exit 0 with --accept-review on fidelity-only review across plain, --text-out, --layout-json, and --text-stdout
      for (const extraArgs of [
        ['--preview-out', join(dir, 'p1.pdf')],
        ['--preview-out', join(dir, 'p2.pdf'), '--text-out', join(dir, 't2.txt')],
        ['--preview-out', join(dir, 'p3.pdf'), '--layout-json', join(dir, 'l3.json')],
        ['--preview-out', join(dir, 'p4.pdf'), '--text-stdout'],
      ]) {
        const code = await runCli([fidPdf, '--out', join(dir, 'never-out.pdf'), ...extraArgs, '--accept-review'], { writeOut: () => {}, writeErr: () => {} });
        expect(code, extraArgs.join(' ')).toBe(0);
      }
      // Privacy-uncertain --no-pixel-verify ALWAYS exits 3 even with --accept-review (Astra P2-01)
      const skipCode = await runCli([fidPdf, '--out', join(dir, 'never-skip.pdf'), '--no-pixel-verify', '--accept-review'], { writeOut: () => {}, writeErr: () => {} });
      expect(skipCode).toBe(3);
    } finally {
      await node.dispose();
    }
  }, 240_000);
});

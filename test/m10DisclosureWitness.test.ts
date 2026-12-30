import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { createNodeAdapters, NodePdfJsAdapter } from '../src/cli/index.ts';
import { decide, type KeepProof, type Signal } from '../src/core/disclosurePolicy.ts';
import { splitBurnedNameParts } from '../src/core/ledger.ts';
import { redactPdf } from '../src/core/pipeline.ts';
import { prepareAuditedDocument } from '../src/core/prepare.ts';
import { classifyPageTokens } from '../src/core/tokenClass.ts';
import type { PageData } from '../src/core/types.ts';
import { scanOutputPageIndependently } from '../src/core/witnessChecks.ts';
import { createSyntheticW2Pdf } from './helpers/syntheticPdfs.ts';

async function buildLinesPdf(
  lines: readonly { readonly text: string; readonly x: number; readonly y: number; readonly size?: number }[],
): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const l of lines) {
    page.drawText(l.text, { x: l.x, y: 792 - l.y, size: l.size ?? 10, font, color: rgb(0, 0, 0) });
  }
  return new Uint8Array(await doc.save());
}

async function buildW2WithEmployeeAndExtra(
  employeeName: string,
  extraLines: readonly { readonly text: string; readonly x: number; readonly y: number }[],
): Promise<Uint8Array> {
  return buildLinesPdf([
    { text: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 42, size: 12 },
    { text: "a Employee's social security number", x: 40, y: 80, size: 8 },
    { text: '900-00-1234', x: 40, y: 96, size: 11 },
    { text: '1 Wages, tips, other comp.', x: 260, y: 80, size: 8 },
    { text: '$185,400.00', x: 260, y: 96, size: 11 },
    { text: 'b Employer identification number (EIN)', x: 40, y: 130, size: 8 },
    { text: '12-3456789', x: 40, y: 146, size: 11 },
    { text: "c Employer's name, address, and ZIP code", x: 40, y: 180, size: 8 },
    { text: 'ACME CLOUD SYSTEMS INC', x: 40, y: 196, size: 10 },
    { text: '100 MARKET STREET', x: 40, y: 210, size: 10 },
    { text: 'SAN FRANCISCO, CA 94105', x: 40, y: 224, size: 10 },
    { text: "e Employee's first name and initial", x: 40, y: 265, size: 8 },
    { text: employeeName, x: 40, y: 282, size: 11 },
    { text: '742 EVERGREEN TERRACE', x: 40, y: 298, size: 10 },
    { text: 'SAN FRANCISCO, CA 94105', x: 40, y: 314, size: 10 },
    ...extraLines,
  ]);
}

async function buildForm1098WithBox8(propertyAddress: string): Promise<Uint8Array> {
  return buildLinesPdf([
    { text: 'Form 1098 Mortgage Interest Statement 2025', x: 40, y: 42, size: 12 },
    { text: "LENDER'S name", x: 40, y: 80, size: 8 },
    { text: 'First Horizon Mortgage Corp', x: 40, y: 96, size: 10 },
    { text: "LENDER'S TIN", x: 300, y: 80, size: 8 },
    { text: '04-3523567', x: 300, y: 96, size: 10 },
    { text: "BORROWER'S name", x: 40, y: 136, size: 8 },
    { text: 'MARIA ELENA VASQUEZ', x: 40, y: 152, size: 11 },
    { text: '418 CEDAR CREEK ROAD', x: 40, y: 168, size: 10 },
    { text: 'AUSTIN, TX 78701', x: 40, y: 184, size: 10 },
    { text: "BORROWER'S TIN", x: 300, y: 136, size: 8 },
    { text: '666-12-3456', x: 300, y: 152, size: 11 },
    { text: '1 Mortgage interest received', x: 40, y: 224, size: 8 },
    { text: '$18,450.00', x: 40, y: 240, size: 10 },
    { text: '8 Address of property securing mortgage', x: 40, y: 278, size: 8 },
    { text: propertyAddress, x: 40, y: 294, size: 10 },
  ]);
}

describe('M10 Fuzzer 1 (REDACT-S1): Positive disclosure authority, label x shape matrix, burned-name split & independent witness', () => {
  it('AST boundary: outputWitness.ts and outputAudit.ts MUST NOT import tokenClass.ts or input classifier decision functions', () => {
    const coreDir = resolve(import.meta.dirname, '../src/core');
    for (const file of ['outputWitness.ts', 'outputAudit.ts', 'pdfStructure.ts']) {
      const src = readFileSync(resolve(coreDir, file), 'utf8');
      expect(src, `${file} must NOT import tokenClass.ts`).not.toMatch(/from\s+['"]\.\/tokenClass(?:\.ts|\.js)?['"]/);
      expect(src, `${file} must NOT import classifyPageTokens`).not.toMatch(/\bclassifyPageTokens\b/);
      expect(src, `${file} must NOT import disclosurePolicy.ts`).not.toMatch(/from\s+['"]\.\/disclosurePolicy(?:\.ts|\.js)?['"]/);
    }
  });

  it('F1: zero street addresses survive in verified output across all 10 Form 1098 Box 8 streets + full property address', async () => {
    const managed = await createNodeAdapters({
      enableNer: true,
      ocrMode: 'auto',
      ocrEngine: 'tesseract',
      verifyOutputPixels: true,
    });
    const pdf = new NodePdfJsAdapter();
    try {
      const addresses = [
        '2100 N Lamar Blvd',
        '1200 Broadway',
        '100 Federal Street',
        '20 State Street',
        '5 Elm Ct',
        '908 W 6th St',
        '77 Oak Hollow Drive',
        '3307 Maple Avenue',
        '1455 Pine Ridge Road',
        '62 Harbor View Lane',
        '2100 N Lamar Blvd, Austin, TX 78705, USA',
      ];
      for (const addr of addresses) {
        const bytes = await buildForm1098WithBox8(addr);
        const res = await redactPdf(bytes, managed.adapters, {
          enableNer: true,
          ocrMode: 'auto',
          verifyOutputPixels: true,
        });
        if (res.verdict === 'verified') {
          const outPages = await pdf.extractPages(res.pdf);
          const outText = outPages.map((p) => p.tokens.map((t) => t.str).join(' ')).join('\n');
          const houseNum = addr.split(' ')[0]!;
          expect(
            outText.includes(addr) || res.auditedText.includes(addr) || res.auditedText.includes(`${houseNum} `),
            `Form 1098 Box 8 street "${addr}" leaked in verified output! auditedText=${res.auditedText}`,
          ).toBe(false);
        }
      }
    } finally {
      await managed.dispose();
    }
  }, 120_000);

  it('F2 & F7: burned-name splits (space/hyphen/apostrophe) and role/salutation names NEVER survive verified or fidelity-preview output', async () => {
    const managed = await createNodeAdapters({
      enableNer: true,
      ocrMode: 'auto',
      ocrEngine: 'tesseract',
      verifyOutputPixels: true,
    });
    try {
      const cases: readonly { readonly employee: string; readonly extra: string; readonly canary: string }[] = [
        { employee: 'GRANT MILLER', extra: 'Dear Grant', canary: 'Grant' },
        { employee: 'MAY CHEN', extra: 'Dear May', canary: 'May' },
        { employee: 'PAGE TURNER', extra: 'Dear Page', canary: 'Page' },
        { employee: 'BO CHEN', extra: 'Dear Bo', canary: 'Bo' },
        { employee: 'Maria Garcia-Lopez', extra: 'Attn: Garcia', canary: 'Garcia' },
        { employee: 'Anna Kim-Lee', extra: 'Dear Ms. Kim', canary: 'Kim' },
        { employee: "Sean O'Connor", extra: 'Attn: Connor', canary: 'Connor' },
        { employee: 'DAVID LEE', extra: 'Spouse: Grant Page', canary: 'Grant' },
        { employee: 'DAVID LEE', extra: 'Preparer: Grant Page', canary: 'Page' },
        { employee: 'DAVID LEE', extra: 'Spouse: Mei', canary: 'Mei' },
        { employee: 'DAVID LEE', extra: 'Beneficiary: Jordan', canary: 'Jordan' },
      ];

      for (const tc of cases) {
        const bytes = await buildW2WithEmployeeAndExtra(tc.employee, [{ text: tc.extra, x: 40, y: 420 }]);
        const res = await redactPdf(bytes, managed.adapters, {
          enableNer: true,
          ocrMode: 'auto',
          verifyOutputPixels: true,
        });
        if (res.verdict === 'verified') {
          const auditedBody = res.auditedText.replace(/^Page\s+\d+\s*$/gm, '');
          expect(
            auditedBody.includes(tc.canary),
            `Canary "${tc.canary}" from "${tc.extra}" (employee="${tc.employee}") leaked in verified output!`,
          ).toBe(false);
        } else if (res.verdict === 'review' && !res.privacyUncertain) {
          // F7: Fidelity-only preview MUST NEVER release a leaked surname/name!
          expect(
            res.redactedText.includes(tc.canary),
            `Canary "${tc.canary}" from "${tc.extra}" leaked in fidelity-only preview!`,
          ).toBe(false);
        }
      }
    } finally {
      await managed.dispose();
    }
  }, 120_000);

  it('F3: label x exempt-shape cross-matrix — non-employer ID labels ALWAYS override EIN and decimal shapes', async () => {
    const managed = await createNodeAdapters({
      enableNer: true,
      ocrMode: 'auto',
      ocrEngine: 'tesseract',
      verifyOutputPixels: true,
    });
    try {
      const baseW2 = await createSyntheticW2Pdf();
      const idLabels = [
        'Employee ID',
        'Participant ID',
        'Claim number',
        'Case number',
        'Student ID',
        'Taxpayer ID',
        'Reference no.',
      ];
      const shapes = ['12-3456781', '8421.9034'];

      for (const label of idLabels) {
        for (const val of shapes) {
          const doc = await PDFDocument.load(baseW2);
          const font = await doc.embedFont(StandardFonts.Helvetica);
          doc.getPage(0).drawText(`${label} ${val}`, { x: 40, y: 260, size: 10, font, color: rgb(0, 0, 0) });
          const bytes = new Uint8Array(await doc.save());
          const res = await redactPdf(bytes, managed.adapters, {
            enableNer: true,
            ocrMode: 'auto',
            verifyOutputPixels: true,
          });
          if (res.verdict === 'verified') {
            expect(
              res.auditedText.includes(val),
              `Labelled ID "${label} ${val}" leaked in verified output!`,
            ).toBe(false);
          }
        }
      }
    } finally {
      await managed.dispose();
    }
  }, 120_000);

  it('REDACT-S1 monotonicity & burned-name split: word lists NEVER mint KeepProof; space/hyphen/apostrophe splits keep every part', () => {
    // 1. Word-list monotonicity: decide() accepts ONLY typed KeepProof variants; with empty proofs, EVERY personal signal redacts!
    const signalsToTest: readonly Signal[] = [
      { kind: 'label', role: 'id', reason: 'employee_id_label' },
      { kind: 'label', role: 'person', reason: 'spouse_label' },
      { kind: 'label', role: 'address', reason: 'box8_property_address' },
      { kind: 'streetRun', reason: 'street_run' },
      { kind: 'model', category: 'NAME', p: 0.96 },
      { kind: 'model', category: 'STREET_ADDRESS', p: 0.85 },
      { kind: 'burnedNamePart', spanId: 'n1' },
      { kind: 'shape', category: 'SSN', reason: 'ssn_shape' },
    ];
    for (const sig of signalsToTest) {
      const dec = decide([sig], [], { redactEin: false });
      expect(dec.kind, `Signal ${JSON.stringify(sig)} without proof MUST decide identifier`).toBe('identifier');
    }
    // Even with an employerIdLabel proof, an explicit non-employer ID label STILL overrides EIN!
    const overrideDec = decide(
      [{ kind: 'label', role: 'id', reason: 'employee_id' }, { kind: 'shape', category: 'EIN', reason: 'ein_shape' }],
      [{ kind: 'employerIdLabel', label: 'Employer identification number' } satisfies KeepProof],
      { redactEin: false },
    );
    expect(overrideDec.kind).toBe('identifier');

    // A burnedNamePart signal overrides EVERY KeepProof!
    const burnedOverride = decide(
      [{ kind: 'burnedNamePart', spanId: 'sp1' }],
      [{ kind: 'templateText', form: 'W-2', phrase: 'Page', at: { x: 0, y: 0, w: 20, h: 10 } }],
      { redactEin: false },
    );
    expect(burnedOverride.kind).toBe('identifier');

    // Zero signals + zero proofs -> unresolved (NEVER silently kept!).
    expect(decide([], [], { redactEin: false }).kind).toBe('unresolved');

    // Astra P1-8 & Codex P1-7: Hard shapes (SSN, and EIN when redactEin=true or no employerIdLabel) ALWAYS beat person+issuerBlock!
    expect(
      decide(
        [{ kind: 'shape', category: 'SSN', reason: 'ssn_shape' }, { kind: 'label', role: 'person', reason: 'name' }],
        [{ kind: 'issuerBlock', label: 'issuer_header' }],
        { redactEin: false },
      ).kind,
    ).toBe('identifier');
    expect(
      decide(
        [{ kind: 'shape', category: 'EIN', reason: 'ein_shape' }, { kind: 'label', role: 'person', reason: 'name' }],
        [{ kind: 'issuerBlock', label: 'issuer_header' }],
        { redactEin: true },
      ).kind,
    ).toBe('identifier');
    expect(
      decide(
        [{ kind: 'shape', category: 'EIN', reason: 'ein_shape' }, { kind: 'label', role: 'person', reason: 'name' }],
        [{ kind: 'issuerBlock', label: 'issuer_header' }],
        { redactEin: false },
      ).kind,
    ).toBe('identifier');

    // 2. Burned-name splitting on space, hyphen, and apostrophe preserves tax-vocab surnames ("Grant", "Page", "May", "Bond").
    expect(splitBurnedNameParts("Sean O'Connor")).toEqual(expect.arrayContaining(['sean', "o'connor", 'connor']));
    expect(splitBurnedNameParts('Maria Garcia-Lopez')).toEqual(expect.arrayContaining(['maria', 'garcia-lopez', 'garcia', 'lopez']));
    expect(splitBurnedNameParts('Grant Page')).toEqual(expect.arrayContaining(['grant', 'page']));
    expect(splitBurnedNameParts('April May')).toEqual(expect.arrayContaining(['april', 'may']));
    expect(splitBurnedNameParts('Li')).toEqual(expect.arrayContaining(['li']));
  });

  it('Round-1 regressions: lettered house numbers (12A Oak Street), Participant ID above EIN, Fidelity+Box 8 termination, and valid W-2 amounts', async () => {
    const managed = await createNodeAdapters({ enableNer: true, ocrMode: 'auto', ocrEngine: 'tesseract', verifyOutputPixels: true });
    try {
      // Opus P0-2: 12A Oak Street alongside Total $1,250.00 MUST NOT verify with address intact!
      const letteredStreet = await buildW2WithEmployeeAndExtra('ALEXANDER J VANCE', [
        { text: '12A Oak Street', x: 40, y: 400 },
        { text: 'Total $1,250.00', x: 260, y: 400 },
      ]);
      const r1 = await redactPdf(letteredStreet, managed.adapters, { enableNer: true, ocrMode: 'auto', verifyOutputPixels: true });
      if (r1.verdict === 'verified') expect(r1.auditedText).not.toContain('12A Oak Street');

      // Astra P0-1: 12-3456781 beneath separate "Participant ID" caption MUST NOT verify with 12-3456781 intact!
      const partIdAbove = await buildW2WithEmployeeAndExtra('ALEXANDER J VANCE', [
        { text: 'Participant ID', x: 40, y: 400 },
        { text: '12-3456781', x: 40, y: 416 },
      ]);
      const r2 = await redactPdf(partIdAbove, managed.adapters, { enableNer: true, ocrMode: 'auto', verifyOutputPixels: true });
      if (r2.verdict === 'verified') expect(r2.auditedText).not.toContain('12-3456781');

      // Astra P0-2: LENDER'S name -> Fidelity -> 8 Property address -> 2100 N Lamar Blvd MUST terminate issuerBlock!
      const fidelityBox8 = await buildLinesPdf([
        { text: 'Form 1098 Mortgage Interest Statement 2025', x: 40, y: 42, size: 12 },
        { text: "LENDER'S name", x: 40, y: 80, size: 8 },
        { text: 'Fidelity', x: 40, y: 94, size: 10 },
        { text: '8 Property address', x: 40, y: 112, size: 8 },
        { text: '2100 N Lamar Blvd', x: 40, y: 126, size: 10 },
        { text: "BORROWER'S name", x: 40, y: 160, size: 8 },
        { text: 'MARIA ELENA VASQUEZ', x: 40, y: 176, size: 10 },
        { text: '418 CEDAR CREEK ROAD', x: 40, y: 192, size: 10 },
        { text: 'AUSTIN, TX 78701', x: 40, y: 208, size: 10 },
        { text: "BORROWER'S TIN: 666-12-3456", x: 300, y: 160, size: 10 },
        { text: '1 Mortgage interest received $18,450.00', x: 40, y: 240, size: 10 },
      ]);
      const r3 = await redactPdf(fidelityBox8, managed.adapters, { enableNer: true, ocrMode: 'auto', verifyOutputPixels: true });
      if (r3.verdict === 'verified') expect(r3.auditedText).not.toContain('2100 N Lamar Blvd');

      // Opus P1-2 & Astra P1-10: Valid W-2 wages/tax/contribution amounts MUST NOT be blocked as IDs!
      const validW2Lines = await buildW2WithEmployeeAndExtra('ALEXANDER J VANCE', [
        { text: '3 Social security wages 85000.00', x: 40, y: 380 },
        { text: '4 Social security tax withheld 620.00', x: 40, y: 400 },
        { text: 'Employee contribution 500.00', x: 40, y: 420 },
      ]);
      const r4 = await redactPdf(validW2Lines, managed.adapters, { enableNer: true, ocrMode: 'auto', verifyOutputPixels: true });
      expect(r4.verdict, `Valid W-2 amounts MUST verify: ${JSON.stringify(r4.report.assurance)}`).toBe('verified');

      // Round-2 regressions (Codex P0-1, Opus P0-2, Codex P0-2):
      // 1. Participant ID directly above decimal ID 8421.9034 -> NEVER survives in verified output!
      const decAbove = await buildW2WithEmployeeAndExtra('ALEXANDER J VANCE', [
        { text: 'Participant ID', x: 40, y: 390 },
        { text: '8421.9034', x: 40, y: 404 },
      ]);
      const r5 = await redactPdf(decAbove, managed.adapters, { enableNer: true, ocrMode: 'auto', verifyOutputPixels: true });
      if (r5.verdict === 'verified') expect(r5.auditedText).not.toContain('8421.9034');

      // 2. Same-line Payer TIN 12-3456789 followed by Case ID 98-7654321 -> 98-7654321 NEVER survives!
      const sameLineCase = await buildW2WithEmployeeAndExtra('ALEXANDER J VANCE', [
        { text: 'Payer TIN 12-3456789 Case ID 98-7654321', x: 40, y: 390 },
      ]);
      const r6 = await redactPdf(sameLineCase, managed.adapters, { enableNer: true, ocrMode: 'auto', verifyOutputPixels: true });
      if (r6.verdict === 'verified') expect(r6.auditedText).not.toContain('98-7654321');

      // 3. Adjacent PAYER'S TIN / RECIPIENT'S TIN (14pt apart) above 12-3456789 / 98-7654321 -> 98-7654321 NEVER survives!
      const tightHeaders = await buildW2WithEmployeeAndExtra('ALEXANDER J VANCE', [
        { text: "PAYER'S TIN", x: 40, y: 390, },
        { text: "RECIPIENT'S TIN", x: 112, y: 390 },
        { text: '12-3456789', x: 40, y: 406 },
        { text: '98-7654321', x: 112, y: 406 },
      ]);
      const r7 = await redactPdf(tightHeaders, managed.adapters, { enableNer: true, ocrMode: 'auto', verifyOutputPixels: true });
      if (r7.verdict === 'verified') expect(r7.auditedText).not.toContain('98-7654321');

      // 4. Employer's EIN 12-3456789 above bare 98-7654321 -> 98-7654321 NEVER inherits Employer's EIN!
      const einValueAbove = await buildW2WithEmployeeAndExtra('ALEXANDER J VANCE', [
        { text: "Employer's EIN 12-3456789", x: 40, y: 390 },
        { text: '98-7654321', x: 40, y: 406 },
      ]);
      const r8 = await redactPdf(einValueAbove, managed.adapters, { enableNer: true, ocrMode: 'auto', verifyOutputPixels: true });
      if (r8.verdict === 'verified') expect(r8.auditedText).not.toContain('98-7654321');

      // 5. PAYER'S name -> Fidelity -> Beneficiary's address -> 2100 N Lamar Blvd MUST terminate issuerBlock!
      const benAddr = await buildLinesPdf([
        { text: 'Form 1098 Mortgage Interest Statement 2025', x: 40, y: 42, size: 12 },
        { text: "PAYER'S name", x: 40, y: 80, size: 8 },
        { text: 'Fidelity', x: 40, y: 94, size: 10 },
        { text: "Beneficiary's address", x: 40, y: 112, size: 8 },
        { text: '2100 N Lamar Blvd', x: 40, y: 126, size: 10 },
        { text: "BORROWER'S name", x: 40, y: 160, size: 8 },
        { text: 'MARIA ELENA VASQUEZ', x: 40, y: 176, size: 10 },
        { text: '418 CEDAR CREEK ROAD', x: 40, y: 192, size: 10 },
        { text: 'AUSTIN, TX 78701', x: 40, y: 208, size: 10 },
        { text: "BORROWER'S TIN: 666-12-3456", x: 300, y: 160, size: 10 },
        { text: '1 Mortgage interest received $18,450.00', x: 40, y: 240, size: 10 },
      ]);
      const r9 = await redactPdf(benAddr, managed.adapters, { enableNer: true, ocrMode: 'auto', verifyOutputPixels: true });
      if (r9.verdict === 'verified') expect(r9.auditedText).not.toContain('2100 N Lamar Blvd');

      // Round-3 strict non-conditional regressions (Opus P0-4, Codex P0-1/P0-2/P0-3, Opus P2):
      // 1. Positive issuer-block grammar rejects ANY non-address label ("Customer's address", "Owner's address",
      //    "Insured address", "Residence") — NEVER leaks 2100 N Lamar Blvd in verified output!
      for (const label of ["Customer's address", "Owner's address", 'Insured address', 'Residence'] as const) {
        const docBytes = await buildLinesPdf([
          { text: 'Form 1098 Mortgage Interest Statement 2025', x: 40, y: 42, size: 12 },
          { text: "LENDER'S name", x: 40, y: 80, size: 8 },
          { text: 'Fidelity', x: 40, y: 94, size: 10 },
          { text: label, x: 40, y: 112, size: 8 },
          { text: '2100 N Lamar Blvd', x: 40, y: 126, size: 10 },
          { text: "BORROWER'S name", x: 40, y: 160, size: 8 },
          { text: 'MARIA ELENA VASQUEZ', x: 40, y: 176, size: 10 },
          { text: '418 CEDAR CREEK ROAD', x: 40, y: 192, size: 10 },
          { text: 'AUSTIN, TX 78701', x: 40, y: 208, size: 10 },
          { text: "BORROWER'S TIN: 666-12-3456", x: 300, y: 160, size: 10 },
          { text: '1 Mortgage interest received $18,450.00', x: 40, y: 240, size: 10 },
        ]);
        const rr = await redactPdf(docBytes, managed.adapters, { enableNer: true, ocrMode: 'auto', verifyOutputPixels: true });
        if (rr.verdict === 'verified') {
          expect(rr.auditedText, `${label} leaked 2100 N Lamar Blvd!`).not.toContain('2100 N Lamar Blvd');
        } else {
          expect(rr.withheld, `${label} must either scrub address or withhold`).toBe(true);
        }
      }

      // 2. Codex P0-1 (14pt gap at 10pt font: "Employer EIN" x40..98 vs "Participant ID" x112 above "98-7654321"):
      //    BOTH input classifier AND independent output witness MUST flag 98-7654321 as identifier!
      const pGap14: PageData = {
        pageIndex: 0, width: 612, height: 792, rawCharCount: 40, isImageOnly: false, ocrUsed: false,
        tokens: [
          { str: 'Employer', x: 40, y: 100, w: 40, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: 'EIN', x: 82, y: 100, w: 16, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: 'Participant', x: 112, y: 100, w: 48, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
          { str: 'ID', x: 162, y: 100, w: 10, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
          { str: '98-7654321', x: 112, y: 116, w: 54, h: 10, fontSize: 10, page: 0, tokenIndex: 4 },
        ],
      };
      expect(classifyPageTokens(pGap14, { redactEin: false }).find((c) => c.text === '98-7654321')?.tokenClass).toBe('identifier');
      expect(scanOutputPageIndependently(pGap14, { redactEin: false }).findings.some((f) => f.token.str === '98-7654321')).toBe(true);

      // 3. Codex P0-2 ("Participant ID" directly above standalone "2025"): MUST be ambiguous (NEVER structural tax_year)!
      const pYearId: PageData = {
        pageIndex: 0, width: 612, height: 792, rawCharCount: 20, isImageOnly: false, ocrUsed: false,
        tokens: [
          { str: 'Participant', x: 40, y: 100, w: 48, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: 'ID', x: 90, y: 100, w: 10, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: '2025', x: 40, y: 116, w: 24, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        ],
      };
      expect(classifyPageTokens(pYearId, { redactEin: false }).find((c) => c.text === '2025')?.tokenClass).toBe('ambiguous');
      expect(scanOutputPageIndependently(pYearId, { redactEin: false }).ambiguousCount).toBeGreaterThanOrEqual(1);

      // 3b. Round-8 Codex P0-3 & Round-9 Opus P1-2: IRS template span containment — OMB No. NEVER exempts adjacent 1250 or 3-1985!
      const pOmbSameRow: PageData = {
        pageIndex: 0, width: 612, height: 792, rawCharCount: 40, isImageOnly: false, ocrUsed: false,
        tokens: [
          { str: 'Participant', x: 40, y: 100, w: 48, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: 'ID', x: 90, y: 100, w: 10, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: '1250', x: 40, y: 116, w: 24, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
          { str: 'OMB', x: 300, y: 116, w: 22, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
          { str: 'No.', x: 324, y: 116, w: 14, h: 10, fontSize: 10, page: 0, tokenIndex: 4 },
          { str: '1545-0110', x: 340, y: 116, w: 48, h: 10, fontSize: 10, page: 0, tokenIndex: 5 },
        ],
      };
      expect(classifyPageTokens(pOmbSameRow, { redactEin: false }).find((c) => c.text === '1250')?.tokenClass).toBe('ambiguous');
      expect(scanOutputPageIndependently(pOmbSameRow, { redactEin: false }).ambiguousCount).toBeGreaterThanOrEqual(1);

      for (const [tokens, target] of [
        [[
          { str: 'Participant', x: 40, y: 100, w: 48, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: 'ID', x: 92, y: 100, w: 10, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: '1250', x: 106, y: 100, w: 24, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
          { str: 'OMB', x: 134, y: 100, w: 22, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
          { str: 'No.', x: 160, y: 100, w: 14, h: 10, fontSize: 10, page: 0, tokenIndex: 4 },
          { str: '1545-0008', x: 178, y: 100, w: 48, h: 10, fontSize: 10, page: 0, tokenIndex: 5 },
        ], '1250'],
        [[
          { str: 'Participant', x: 40, y: 100, w: 48, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: 'ID', x: 92, y: 100, w: 10, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: '1250', x: 40, y: 116, w: 24, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
          { str: 'OMB', x: 78, y: 116, w: 22, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
          { str: 'No.', x: 104, y: 116, w: 14, h: 10, fontSize: 10, page: 0, tokenIndex: 4 },
          { str: '1545-0008', x: 122, y: 116, w: 48, h: 10, fontSize: 10, page: 0, tokenIndex: 5 },
        ], '1250'],
        [[
          { str: 'Born', x: 40, y: 100, w: 22, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: '3-1985', x: 66, y: 100, w: 32, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: 'OMB', x: 102, y: 100, w: 22, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
          { str: 'No.', x: 128, y: 100, w: 14, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
          { str: '1545-0008', x: 146, y: 100, w: 48, h: 10, fontSize: 10, page: 0, tokenIndex: 4 },
        ], '3-1985'],
      ] as const) {
        const pg: PageData = { pageIndex: 0, width: 612, height: 792, rawCharCount: 40, isImageOnly: false, ocrUsed: false, tokens };
        expect(classifyPageTokens(pg, { redactEin: false }).find((c) => c.text === target)?.tokenClass, `${target} leaked next to OMB No.!`).toBe('ambiguous');
        expect(scanOutputPageIndependently(pg, { redactEin: false }).ambiguousCount, `witness missed ${target} next to OMB No.!`).toBeGreaterThanOrEqual(1);
      }

      // 3c. Round-9 Codex P1-6: Accounting formats $-1,250.00, $(1,250.00), $1,250.00- classify cleanly as dollar values (no false hold)!
      for (const acctTok of ['$-1,250.00', '$(1,250.00)', '$1,250.00-'] as const) {
        const acctPg: PageData = {
          pageIndex: 0, width: 612, height: 792, rawCharCount: 20, isImageOnly: false, ocrUsed: false,
          tokens: [{ str: acctTok, x: 100, y: 100, w: 50, h: 10, fontSize: 10, page: 0, tokenIndex: 0 }],
        };
        expect(classifyPageTokens(acctPg, { redactEin: false })[0]?.tokenClass, `${acctTok} must classify as value`).toBe('value');
        expect(scanOutputPageIndependently(acctPg, { redactEin: false }).ambiguousCount, `${acctTok} must not trigger witness hold`).toBe(0);
      }

      // 3d. Round-10 Seam C regressions (Opus P1-1, Codex P0-2, Codex P1-2, Opus P2 #3):
      // 1. Comma-grouped & trailing-dash labelled IDs ("Employee ID 48,213", "1,048,213", "Participant ID 4821.33-") -> identifier!
      for (const [tokens, target] of [
        [[
          { str: 'Employee', x: 40, y: 100, w: 42, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: 'ID', x: 86, y: 100, w: 10, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: '48,213', x: 100, y: 100, w: 32, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        ], '48,213'],
        [[
          { str: 'Employee', x: 40, y: 100, w: 42, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: 'ID', x: 86, y: 100, w: 10, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: '1,048,213', x: 100, y: 100, w: 44, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        ], '1,048,213'],
        [[
          { str: 'Employee', x: 40, y: 100, w: 42, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: 'ID', x: 86, y: 100, w: 10, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: '48,213', x: 40, y: 116, w: 32, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        ], '48,213'],
        [[
          { str: 'Participant', x: 40, y: 100, w: 48, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: 'ID', x: 92, y: 100, w: 10, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: '4821.33-', x: 106, y: 100, w: 38, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        ], '4821.33-'],
      ] as const) {
        const pg: PageData = { pageIndex: 0, width: 612, height: 792, rawCharCount: 30, isImageOnly: false, ocrUsed: false, tokens };
        expect(classifyPageTokens(pg, { redactEin: false }).find((c) => c.text === target)?.tokenClass, `${target} must be identifier`).toBe('identifier');
        expect(scanOutputPageIndependently(pg, { redactEin: false }).findings.some((f) => f.token.str === target), `witness must flag ${target}`).toBe(true);
      }

      // 2. Codex P0-2: "Box 15" / "OMB No." NEVER exempt preceding personal-data tokens!
      for (const [tokens, target] of [
        [[
          { str: 'Participant', x: 40, y: 100, w: 48, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: 'ID', x: 93, y: 100, w: 10, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: '1250', x: 108, y: 100, w: 24, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
          { str: 'Box', x: 137, y: 100, w: 18, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
          { str: '15', x: 160, y: 100, w: 12, h: 10, fontSize: 10, page: 0, tokenIndex: 4 },
        ], '1250'],
        [[
          { str: 'Born', x: 40, y: 100, w: 22, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: '3-1985', x: 67, y: 100, w: 32, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: 'Box', x: 104, y: 100, w: 18, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
          { str: '15', x: 127, y: 100, w: 12, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
        ], '3-1985'],
        [[
          { str: 'Participant', x: 40, y: 100, w: 48, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: 'ID', x: 93, y: 100, w: 10, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: '1545-1234', x: 108, y: 100, w: 48, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
          { str: 'OMB', x: 161, y: 100, w: 22, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
          { str: 'No.', x: 188, y: 100, w: 14, h: 10, fontSize: 10, page: 0, tokenIndex: 4 },
          { str: '1545-0008', x: 207, y: 100, w: 48, h: 10, fontSize: 10, page: 0, tokenIndex: 5 },
        ], '1545-1234'],
      ] as const) {
        const pg: PageData = { pageIndex: 0, width: 612, height: 792, rawCharCount: 40, isImageOnly: false, ocrUsed: false, tokens };
        expect(classifyPageTokens(pg, { redactEin: false }).find((c) => c.text === target)?.tokenClass, `${target} leaked via Box 15 / OMB!`).toBe('ambiguous');
        expect(scanOutputPageIndependently(pg, { redactEin: false }).ambiguousCount, `witness missed ${target}!`).toBeGreaterThanOrEqual(1);
      }

      // 3. End-to-end W-2 with Employee ID 48,213, Worker ID 48,213, and Participant ID 8421.90 + real K-1/W-2/5498 non-'$' amounts verifies cleanly!
      const labelledNumericIdsPdf = await buildW2WithEmployeeAndExtra('ALEXANDER J VANCE', [
        { text: 'Employee ID 48,213 Wages 85,000.00', x: 40, y: 390 },
        { text: 'Participant ID 8421.90', x: 40, y: 406 },
        { text: 'Worker ID 91,204', x: 40, y: 422 },
        { text: 'Beginning capital account 47,213', x: 40, y: 438 },
        { text: 'Ending capital account 52,100', x: 40, y: 454 },
        { text: 'Employer contributions to health savings account 4,150.00', x: 40, y: 470 },
        { text: 'Ending balance 12,500.00', x: 40, y: 486 },
        { text: '5 Fair market value of account', x: 40, y: 502 },
        { text: '28,431.10', x: 40, y: 516 },
        { text: 'OMB No. 1545-0110, 1545-0115', x: 300, y: 502 },
      ]);
      const rLabNum = await redactPdf(labelledNumericIdsPdf, managed.adapters, { enableNer: true, ocrMode: 'auto', verifyOutputPixels: true });
      expect(rLabNum.verdict, `Labelled numeric IDs + real non-$ amounts should verify: ${JSON.stringify(rLabNum.report.assurance)}`).toBe('verified');
      if (rLabNum.verdict === 'verified') {
        expect(rLabNum.auditedText).not.toContain('48,213');
        expect(rLabNum.auditedText).not.toContain('8421.90');
        expect(rLabNum.auditedText).not.toContain('91,204');
        expect(rLabNum.auditedText).toContain('85,000.00');
        expect(rLabNum.auditedText).toContain('47,213');
        expect(rLabNum.auditedText).toContain('52,100');
        expect(rLabNum.auditedText).toContain('4,150.00');
        expect(rLabNum.auditedText).toContain('12,500.00');
        expect(rLabNum.auditedText).toContain('28,431.10');
      }

      // 4. Opus P2 #1 & Round-12 Opus #3: En-dash, OMB Number, OMB #, and OMB No. # classify as structural omb_number!
      for (const ombToks of [
        [
          { str: 'OMB', x: 40, y: 40, w: 22, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: 'No.', x: 66, y: 40, w: 14, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: '1545\u20130008', x: 84, y: 40, w: 48, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        ],
        [
          { str: 'OMB', x: 40, y: 40, w: 22, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: 'Number', x: 66, y: 40, w: 34, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: '1545-0008', x: 104, y: 40, w: 48, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        ],
        [
          { str: 'OMB', x: 40, y: 40, w: 22, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: '#', x: 66, y: 40, w: 8, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: '1545-0008', x: 78, y: 40, w: 48, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        ],
        [
          { str: 'OMB', x: 40, y: 40, w: 22, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: 'No.', x: 66, y: 40, w: 14, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: '#', x: 84, y: 40, w: 8, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
          { str: '1545-0008', x: 96, y: 40, w: 48, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
        ],
      ] as const) {
        const pg: PageData = { pageIndex: 0, width: 612, height: 792, rawCharCount: 25, isImageOnly: false, ocrUsed: false, tokens: ombToks };
        expect(classifyPageTokens(pg, { redactEin: false }).at(-1)?.tokenClass).toBe('structural');
        expect(scanOutputPageIndependently(pg, { redactEin: false }).ambiguousCount).toBe(0);
      }

      // 5. Round-12..14: Qualified Account labels ("Account:", "Brokerage Account:", "Savings Account:", "Recipient’s Account:") -> identifier,
      // while financial prose ("Value of your account: 125,000.00", "Total cash in account: 1,250.00") stays value;
      // same-segment proximity ("PAYER’S TIN RECIPIENT ID: 12-3456789") -> identifier; curly street ("12 O’Connor Road") -> identifier;
      // witness grouped-digits ("2024 2025 2024 2025") -> ambiguous; Florida ZIP ("Miami, FL/Fl/FL. 33101") -> structural;
      // "(Rev. January 1, 2024)" & "(Revised January 1, 2024)" clean when !pageHasBirthCue!
      for (const acctPrefix of [
        ['Account:'],
        ['Brokerage', 'Account:'],
        ['Savings', 'Account:'],
        ['Health', 'Savings', 'Account:'],
        ['Your', 'Individual', 'Brokerage', 'Account:'],
        ['Fidelity', 'Brokerage', 'Account:'],
        ['Money', 'Market', 'Account:'],
        ['Direct', 'Deposit', 'Account:'],
        ['Direct', 'Deposit', 'to', 'Account:'],
        ['Deposit', 'Account:'],
        ['Payroll', 'Deposit', 'Account:'],
        ['Cash', 'Management', 'Account:'],
        ['Interest', 'Checking', 'Account:'],
        ['Fixed', 'Income', 'Account:'],
        ['Dividend', 'Reinvestment', 'Account:'],
        ['Equity', 'Awards', 'Account:'],
        ['High', 'Yield', 'Savings', 'Account:'],
        ['PAYER\u2019S', 'TIN:', 'Brokerage', 'Account:'],
        ['Your', 'Account:'],
        ['Joint', 'Account:'],
        ['Recipient\u2019s', 'Account:'],
      ] as const) {
        const acctColonPg: PageData = {
          pageIndex: 0, width: 612, height: 792, rawCharCount: 40, isImageOnly: false, ocrUsed: false,
          tokens: [
            ...acctPrefix.map((str, idx) => ({ str, x: 40 + idx * 46, y: 100, w: 42, h: 10, fontSize: 10, page: 0, tokenIndex: idx })),
            { str: '48,213', x: 40 + acctPrefix.length * 46, y: 100, w: 32, h: 10, fontSize: 10, page: 0, tokenIndex: acctPrefix.length },
          ],
        };
        expect(classifyPageTokens(acctColonPg, { redactEin: false }).find((c) => c.text === '48,213')?.tokenClass, `${acctPrefix.join(' ')} 48,213 MUST be identifier`).toBe('identifier');
        expect(scanOutputPageIndependently(acctColonPg, { redactEin: false }).findings.some((f) => f.token.str === '48,213'), `${acctPrefix.join(' ')} 48,213 MUST be witness finding`).toBe(true);
        // Caption-above variant
        const aboveAcctPg: PageData = {
          pageIndex: 0, width: 612, height: 792, rawCharCount: 40, isImageOnly: false, ocrUsed: false,
          tokens: [
            ...acctPrefix.map((str, idx) => ({ str, x: 40 + idx * 46, y: 100, w: 42, h: 10, fontSize: 10, page: 0, tokenIndex: idx })),
            { str: '48,213', x: 40, y: 114, w: 32, h: 10, fontSize: 10, page: 0, tokenIndex: acctPrefix.length },
          ],
        };
        expect(classifyPageTokens(aboveAcctPg, { redactEin: false }).find((c) => c.text === '48,213')?.tokenClass, `${acctPrefix.join(' ')} (above) MUST be identifier`).toBe('identifier');
        expect(scanOutputPageIndependently(aboveAcctPg, { redactEin: false }).findings.some((f) => f.token.str === '48,213'), `${acctPrefix.join(' ')} (above) MUST be witness finding`).toBe(true);
      }

      // Two-decimal balances under bare Checking/Savings Account: (incl. ungrouped & trailing minus) + value-prose negative controls remain financial values!
      for (const [words, amt] of [
        [['Checking', 'Account:'], '1,250.00'],
        [['Checking', 'Account:'], '250.00'],
        [['Checking', 'Account:'], '1250.00'],
        [['Checking', 'Account:'], '1,250.00-'],
        [['Savings', 'Account:'], '12,345.67'],
        [['Value', 'of', 'your', 'account:'], '125,000.00'],
        [['Interest', 'paid', 'from', 'account:'], '500.00'],
      ] as const) {
        const balPg: PageData = {
          pageIndex: 0, width: 612, height: 792, rawCharCount: 30, isImageOnly: false, ocrUsed: false,
          tokens: [
            ...words.map((str, idx) => ({ str, x: 40 + idx * 46, y: 100, w: 42, h: 10, fontSize: 10, page: 0, tokenIndex: idx })),
            { str: amt, x: 40 + words.length * 46, y: 100, w: 46, h: 10, fontSize: 10, page: 0, tokenIndex: words.length },
          ],
        };
        expect(classifyPageTokens(balPg, { redactEin: false }).find((c) => c.text === amt)?.tokenClass, `${words.join(' ')} ${amt}`).toBe('value');
        expect(scanOutputPageIndependently(balPg, { redactEin: false }).findings, `${words.join(' ')} ${amt}`).toHaveLength(0);
      }

      // Same-segment proximity: nearer non-employer ID label (incl. TAX ID / IDENTIFICATION #) beats earlier PAYER ID / PAYER’S TIN!
      for (const proxWords of [
        ['PAYER\u2019S', 'TIN', 'RECIPIENT', 'ID:'],
        ['PAYER\u2019S', 'TIN', 'RECIPIENT', 'ID#:'],
        ['PAYER\u2019S', 'TIN', 'RECIPIENT\u2019S', 'IDENTIFICATION', 'NUMBER:'],
        ['PAYER', 'ID', 'CLIENT', 'TAX', 'ID:'],
        ['PAYER', 'ID', 'RECIPIENT', 'TAX', 'ID:'],
        ['PAYER', 'ID', 'RECIPIENT', 'IDENTIFICATION', '#:'],
        ['RECIPIENT', 'FEDERAL', 'ID:'],
      ] as const) {
        const proximityEinPg: PageData = {
          pageIndex: 0, width: 612, height: 792, rawCharCount: 50, isImageOnly: false, ocrUsed: false,
          tokens: [
            ...proxWords.map((str, idx) => ({ str, x: 40 + idx * 54, y: 100, w: 50, h: 10, fontSize: 10, page: 0, tokenIndex: idx })),
            { str: '12-3456789', x: 40 + proxWords.length * 54, y: 100, w: 54, h: 10, fontSize: 10, page: 0, tokenIndex: proxWords.length },
          ],
        };
        expect(classifyPageTokens(proximityEinPg, { redactEin: false }).find((c) => c.text === '12-3456789')?.tokenClass, `${proxWords.join(' ')} MUST be identifier`).toBe('identifier');
        expect(scanOutputPageIndependently(proximityEinPg, { redactEin: false }).findings.some((f) => f.token.str === '12-3456789'), `${proxWords.join(' ')} MUST be witness finding`).toBe(true);
      }
      const clientEmpEinPg: PageData = {
        pageIndex: 0, width: 612, height: 792, rawCharCount: 45, isImageOnly: false, ocrUsed: false,
        tokens: [
          { str: 'Client', x: 40, y: 100, w: 28, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: 'employer', x: 72, y: 100, w: 40, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: 'identification', x: 116, y: 100, w: 54, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
          { str: 'number:', x: 174, y: 100, w: 34, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
          { str: '12-3456789', x: 212, y: 100, w: 54, h: 10, fontSize: 10, page: 0, tokenIndex: 4 },
        ],
      };
      expect(classifyPageTokens(clientEmpEinPg, { redactEin: false }).find((c) => c.text === '12-3456789')?.tokenClass).toBe('structural');
      expect(scanOutputPageIndependently(clientEmpEinPg, { redactEin: false }).findings).toHaveLength(0);

      // Account: above a 6-digit two-decimal account suffix ("482139.01") MUST stay identifier (not exempted as a balance)!
      const acct6DecPg: PageData = {
        pageIndex: 0, width: 612, height: 792, rawCharCount: 20, isImageOnly: false, ocrUsed: false,
        tokens: [
          { str: 'Account:', x: 40, y: 100, w: 40, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: '482139.01', x: 40, y: 114, w: 46, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        ],
      };
      expect(classifyPageTokens(acct6DecPg, { redactEin: false }).find((c) => c.text === '482139.01')?.tokenClass).toBe('identifier');
      expect(scanOutputPageIndependently(acct6DecPg, { redactEin: false }).findings.some((f) => f.token.str === '482139.01')).toBe(true);

      // Ordinary words, non-Idaho IDs ("Employee, ID 48213", "Jane Doe, ID 48213"), and "ACME WIDGET CO. 48213" MUST stay ambiguous,
      // while legitimate city/state/ZIP ("Boise, ID 83702", "Sacramento, CA. 95814") pass as structural!
      for (const toks of [
        [{ str: 'Record,', x: 40, w: 34 }, { str: 'Id', x: 78, w: 12 }, { str: '48213', x: 94, w: 28 }],
        [{ str: 'Record,', x: 40, w: 34 }, { str: 'ID:', x: 78, w: 14 }, { str: '48213', x: 96, w: 28 }],
        [{ str: 'Employee,', x: 40, w: 44 }, { str: 'ID', x: 88, w: 12 }, { str: '48213', x: 104, w: 28 }],
        [{ str: 'Jane', x: 40, w: 22 }, { str: 'Doe,', x: 66, w: 22 }, { str: 'ID', x: 92, w: 12 }, { str: '48213', x: 108, w: 28 }],
        [{ str: 'ACME', x: 40, w: 28 }, { str: 'WIDGET', x: 72, w: 36 }, { str: 'CO.', x: 112, w: 16 }, { str: '48213', x: 132, w: 28 }],
        [{ str: 'Record,', x: 40, w: 34 }, { str: 'or', x: 78, w: 12 }, { str: '48213', x: 94, w: 28 }],
      ] as const) {
        const fakeStatePg: PageData = {
          pageIndex: 0, width: 612, height: 792, rawCharCount: 30, isImageOnly: false, ocrUsed: false,
          tokens: toks.map((t, idx) => ({ ...t, y: 100, h: 10, fontSize: 10, page: 0, tokenIndex: idx })),
        };
        const label = toks.map((t) => t.str).join(' ');
        expect(classifyPageTokens(fakeStatePg, { redactEin: false }).find((c) => c.text === '48213')?.tokenClass, `"${label}" MUST stay ambiguous`).toBe('ambiguous');
        expect(scanOutputPageIndependently(fakeStatePg, { redactEin: false }).ambiguousCount, `"${label}" MUST be witness-ambiguous`).toBeGreaterThanOrEqual(1);
      }
      for (const [city, st, zip] of [['Boise,', 'ID', '83702'], ['Sacramento,', 'CA.', '95814']] as const) {
        const realZipPg: PageData = {
          pageIndex: 0, width: 612, height: 792, rawCharCount: 30, isImageOnly: false, ocrUsed: false,
          tokens: [
            { str: city, x: 40, y: 100, w: 48, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
            { str: st, x: 92, y: 100, w: 16, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
            { str: zip, x: 112, y: 100, w: 28, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
          ],
        };
        expect(classifyPageTokens(realZipPg, { redactEin: false }).find((c) => c.text === zip)?.tokenClass, `${city} ${st} ${zip}`).toBe('structural');
        expect(scanOutputPageIndependently(realZipPg, { redactEin: false }).ambiguousCount, `${city} ${st} ${zip}`).toBe(0);
      }

      // Role & salutation names caught BOTH with gap AFTER name ("Spouse: Grant Page    $1,250.00") AND gap BEFORE name ("Spouse:    Grant Page", "Dear    Page", "Attn:    Grant")!
      for (const [label, toks, target] of [
        ['gap-after', [{ str: 'Spouse:', x: 40, w: 34 }, { str: 'Grant', x: 78, w: 26 }, { str: 'Page', x: 108, w: 22 }, { str: '$1,250.00', x: 320, w: 46 }], 'Grant'],
        ['gap-before-spouse', [{ str: 'Spouse:', x: 40, w: 34 }, { str: 'Grant', x: 180, w: 26 }, { str: 'Page', x: 210, w: 22 }], 'Grant'],
        ['gap-before-dear', [{ str: 'Dear', x: 40, w: 24 }, { str: 'Page', x: 180, w: 22 }], 'Page'],
        ['gap-before-attn', [{ str: 'Attn:', x: 40, w: 24 }, { str: 'Grant', x: 180, w: 26 }], 'Grant'],
      ] as const) {
        const rolePg: PageData = {
          pageIndex: 0, width: 612, height: 792, rawCharCount: 35, isImageOnly: false, ocrUsed: false,
          tokens: toks.map((t, idx) => ({ ...t, y: 100, h: 10, fontSize: 10, page: 0, tokenIndex: idx })),
        };
        expect(classifyPageTokens(rolePg, { redactEin: false }).find((c) => c.text === target)?.tokenClass, label).toBe('identifier');
        expect(scanOutputPageIndependently(rolePg, { redactEin: false }).findings.some((f) => f.token.str === target), label).toBe(true);
      }

      // Detached "$ 500" bare integer & Unicode en-dash revision "(Rev. 1–2024)" are clean value/structural in both scanners!
      const dollarBarePg: PageData = {
        pageIndex: 0, width: 612, height: 792, rawCharCount: 25, isImageOnly: false, ocrUsed: false,
        tokens: [
          { str: '$', x: 40, y: 100, w: 6, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: '500', x: 50, y: 100, w: 18, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: '(Rev.', x: 140, y: 100, w: 22, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
          { str: '1\u20132024)', x: 166, y: 100, w: 34, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
        ],
      };
      expect(classifyPageTokens(dollarBarePg, { redactEin: false }).find((c) => c.text === '500')?.tokenClass).toBe('value');
      expect(classifyPageTokens(dollarBarePg, { redactEin: false }).find((c) => c.text === '1\u20132024)')?.tokenClass).toBe('structural');
      expect(scanOutputPageIndependently(dollarBarePg, { redactEin: false }).ambiguousCount).toBe(0);

      // Codex P1: Curly apostrophe in street name ("12 O’Connor Road") + witness grouped-digits ("2024 2025 2024 2025")
      const curlyStreetPg: PageData = {
        pageIndex: 0, width: 612, height: 792, rawCharCount: 25, isImageOnly: false, ocrUsed: false,
        tokens: [
          { str: '12', x: 40, y: 100, w: 12, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: 'O\u2019Connor', x: 56, y: 100, w: 44, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: 'Road', x: 104, y: 100, w: 24, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        ],
      };
      expect(classifyPageTokens(curlyStreetPg, { redactEin: false }).find((c) => c.text === '12')?.tokenClass).toBe('identifier');
      expect(scanOutputPageIndependently(curlyStreetPg, { redactEin: false }).findings.some((f) => f.token.str === '12')).toBe(true);

      const groupedYearsPg: PageData = {
        pageIndex: 0, width: 612, height: 792, rawCharCount: 25, isImageOnly: false, ocrUsed: false,
        tokens: [
          { str: '2024', x: 40, y: 100, w: 22, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: '2025', x: 66, y: 100, w: 22, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: '2024', x: 92, y: 100, w: 22, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
          { str: '2025', x: 118, y: 100, w: 22, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
        ],
      };
      expect(classifyPageTokens(groupedYearsPg, { redactEin: false }).every((c) => c.tokenClass === 'ambiguous')).toBe(true);
      expect(scanOutputPageIndependently(groupedYearsPg, { redactEin: false }).ambiguousCount).toBe(4);

      for (const [words, amt] of [
        [['Value', 'of', 'your', 'account:'], '125,000.00'],
        [['Total', 'cash', 'in', 'account:'], '1,250.00'],
      ] as const) {
        const valPg: PageData = {
          pageIndex: 0, width: 612, height: 792, rawCharCount: 35, isImageOnly: false, ocrUsed: false,
          tokens: [
            ...words.map((str, idx) => ({ str, x: 40 + idx * 36, y: 100, w: 32, h: 10, fontSize: 10, page: 0, tokenIndex: idx })),
            { str: amt, x: 40 + words.length * 36, y: 100, w: 46, h: 10, fontSize: 10, page: 0, tokenIndex: words.length },
          ],
        };
        expect(classifyPageTokens(valPg, { redactEin: false }).find((c) => c.text === amt)?.tokenClass).toBe('value');
        expect(scanOutputPageIndependently(valPg, { redactEin: false }).findings).toHaveLength(0);
      }

      // Curly apostrophe U+2019 in PAYER’S TIN & PAYER’S name (official IRS PDFs)
      const curlyPayerPg: PageData = {
        pageIndex: 0, width: 612, height: 792, rawCharCount: 80, isImageOnly: false, ocrUsed: false,
        tokens: [
          { str: 'PAYER\u2019S', x: 40, y: 40, w: 38, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: 'name', x: 82, y: 40, w: 24, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: 'FIRST', x: 40, y: 54, w: 28, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
          { str: 'BANK', x: 72, y: 54, w: 26, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
          { str: 'CORP', x: 102, y: 54, w: 28, h: 10, fontSize: 10, page: 0, tokenIndex: 4 },
          { str: '100', x: 40, y: 68, w: 18, h: 10, fontSize: 10, page: 0, tokenIndex: 5 },
          { str: 'MAIN', x: 62, y: 68, w: 26, h: 10, fontSize: 10, page: 0, tokenIndex: 6 },
          { str: 'ST', x: 92, y: 68, w: 14, h: 10, fontSize: 10, page: 0, tokenIndex: 7 },
          { str: 'PAYER\u2019S', x: 300, y: 40, w: 38, h: 10, fontSize: 10, page: 0, tokenIndex: 8 },
          { str: 'TIN', x: 342, y: 40, w: 18, h: 10, fontSize: 10, page: 0, tokenIndex: 9 },
          { str: '23-1945930', x: 300, y: 54, w: 54, h: 10, fontSize: 10, page: 0, tokenIndex: 10 },
        ],
      };
      const curlyCls = classifyPageTokens(curlyPayerPg, { redactEin: false });
      expect(curlyCls.find((c) => c.text === '23-1945930')?.tokenClass).toBe('structural');
      expect(curlyCls.find((c) => c.text === '100')?.tokenClass).toBe('structural');
      const curlyWit = scanOutputPageIndependently(curlyPayerPg, { redactEin: false });
      expect(curlyWit.findings).toHaveLength(0);
      expect(curlyWit.ambiguousCount).toBe(0);

      // Florida state code "Miami, FL 33101" / "Miami, Fl 33101" / "Miami, FL. 33101" -> zip_after_state (structural), NEVER street_house_number!
      // While "Fl 12" STILL flags "12" as STREET_ADDRESS!
      for (const flTok of ['FL', 'Fl', 'FL.'] as const) {
        const miamiFlPg: PageData = {
          pageIndex: 0, width: 612, height: 792, rawCharCount: 25, isImageOnly: false, ocrUsed: false,
          tokens: [
            { str: 'Miami,', x: 40, y: 100, w: 30, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
            { str: flTok, x: 74, y: 100, w: 12, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
            { str: '33101', x: 90, y: 100, w: 28, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
          ],
        };
        expect(classifyPageTokens(miamiFlPg, { redactEin: false }).find((c) => c.text === '33101')?.tokenClass).toBe('structural');
        expect(scanOutputPageIndependently(miamiFlPg, { redactEin: false }).findings).toHaveLength(0);
        expect(scanOutputPageIndependently(miamiFlPg, { redactEin: false }).ambiguousCount).toBe(0);
      }

      const floorUnitPg: PageData = {
        pageIndex: 0, width: 612, height: 792, rawCharCount: 25, isImageOnly: false, ocrUsed: false,
        tokens: [
          { str: 'Fl', x: 40, y: 100, w: 10, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: '12', x: 54, y: 100, w: 12, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        ],
      };
      expect(classifyPageTokens(floorUnitPg, { redactEin: false }).find((c) => c.text === '12')?.tokenClass).toBe('identifier');
      expect(scanOutputPageIndependently(floorUnitPg, { redactEin: false }).findings.some((f) => f.token.str === '12')).toBe(true);

      // "(Rev. January 1, 2024)", "(Rev . January 1, 2024)", and "(Revised January 1, 2024)" MUST NOT trigger textual_date_component when !pageHasBirthCue
      for (const revToks of [
        [
          { str: '(Rev.', x: 40, y: 40, w: 24, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: 'January', x: 68, y: 40, w: 36, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: '1,', x: 108, y: 40, w: 10, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
          { str: '2024)', x: 122, y: 40, w: 26, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
        ],
        [
          { str: '(Rev', x: 40, y: 40, w: 20, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: '.', x: 62, y: 40, w: 4, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: 'January', x: 70, y: 40, w: 36, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
          { str: '1,', x: 110, y: 40, w: 10, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
          { str: '2024)', x: 124, y: 40, w: 26, h: 10, fontSize: 10, page: 0, tokenIndex: 4 },
        ],
        [
          { str: '(Revised', x: 40, y: 40, w: 36, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: 'January', x: 80, y: 40, w: 36, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: '1,', x: 120, y: 40, w: 10, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
          { str: '2024)', x: 134, y: 40, w: 26, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
        ],
      ] as const) {
        const revDayPg: PageData = { pageIndex: 0, width: 612, height: 792, rawCharCount: 25, isImageOnly: false, ocrUsed: false, tokens: revToks };
        expect(classifyPageTokens(revDayPg, { redactEin: false }).filter((c) => c.tokenClass === 'ambiguous')).toEqual([]);
        expect(scanOutputPageIndependently(revDayPg, { redactEin: false }).ambiguousCount).toBe(0);
      }
      // Without Rev. prefix, "January 1, 2024" MUST STILL flag textual_date_component!
      const bareDatePg: PageData = {
        pageIndex: 0, width: 612, height: 792, rawCharCount: 20, isImageOnly: false, ocrUsed: false,
        tokens: [
          { str: 'January', x: 40, y: 40, w: 36, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: '1,', x: 80, y: 40, w: 10, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: '2024', x: 94, y: 40, w: 24, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        ],
      };
      expect(classifyPageTokens(bareDatePg, { redactEin: false }).some((c) => c.reason === 'textual_date_component')).toBe(true);
      expect(scanOutputPageIndependently(bareDatePg, { redactEin: false }).ambiguousReasons).toContain('textual_date_component');

      const multiRowCommaIdPg: PageData = {
        pageIndex: 0, width: 612, height: 792, rawCharCount: 30, isImageOnly: false, ocrUsed: false,
        tokens: [
          { str: 'Participant', x: 40, y: 40, w: 48, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: 'ID', x: 92, y: 40, w: 10, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: '48,213', x: 40, y: 54, w: 32, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
          { str: '91,204', x: 40, y: 68, w: 32, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
        ],
      };
      expect(classifyPageTokens(multiRowCommaIdPg, { redactEin: false }).find((c) => c.text === '91,204')?.tokenClass).toBe('identifier');
      expect(scanOutputPageIndependently(multiRowCommaIdPg, { redactEin: false }).findings.some((f) => f.token.str === '91,204')).toBe(true);

      const empIdAboveWagesPg: PageData = {
        pageIndex: 0, width: 612, height: 792, rawCharCount: 35, isImageOnly: false, ocrUsed: false,
        tokens: [
          { str: 'Employee', x: 40, y: 40, w: 42, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: 'ID', x: 86, y: 40, w: 10, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: '48,213', x: 100, y: 40, w: 32, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
          { str: 'Wages', x: 40, y: 54, w: 30, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
          { str: '85,000.00', x: 74, y: 54, w: 46, h: 10, fontSize: 10, page: 0, tokenIndex: 4 },
        ],
      };
      expect(classifyPageTokens(empIdAboveWagesPg, { redactEin: false }).find((c) => c.text === '85,000.00')?.tokenClass).toBe('value');
      expect(scanOutputPageIndependently(empIdAboveWagesPg, { redactEin: false }).findings.some((f) => f.token.str === '85,000.00')).toBe(false);

      // 4. Opus P2 (2nd row of Participant ID decimal column): BOTH row 1 and row 2 MUST classify as identifier!
      const pTwoRowId: PageData = {
        pageIndex: 0, width: 612, height: 792, rawCharCount: 30, isImageOnly: false, ocrUsed: false,
        tokens: [
          { str: 'Participant', x: 40, y: 100, w: 48, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: 'ID', x: 90, y: 100, w: 10, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: '1234.5678', x: 40, y: 114, w: 46, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
          { str: '8421.9034', x: 40, y: 128, w: 46, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
        ],
      };
      const twoRowCls = classifyPageTokens(pTwoRowId, { redactEin: false });
      expect(twoRowCls.find((c) => c.text === '1234.5678')?.tokenClass).toBe('identifier');
      expect(twoRowCls.find((c) => c.text === '8421.9034')?.tokenClass).toBe('identifier');

      // Round-4 strict unconditional regressions (Opus P0-1, Codex P0-1, P0-2, P1-1):
      // 1. Single-line personal address with ZIP after lender name MUST NEVER survive in verified output!
      for (const badLine of [
        'Residence 12 Oak Street, Austin, TX 78701',
        'John Smith, 12 Oak Street, Austin, TX 78701',
        'Insured address 5 Elm St Austin, TX 78701',
      ] as const) {
        const singleLineAddrPdf = await buildLinesPdf([
          { text: 'Form 1098 Mortgage Interest Statement 2025', x: 40, y: 42, size: 12 },
          { text: "RECIPIENT'S/LENDER'S name, street address, city or town, state or province, ZIP", x: 40, y: 80, size: 7 },
          { text: 'First Horizon Mortgage Corp', x: 40, y: 94, size: 10 },
          { text: badLine, x: 40, y: 112, size: 8 },
          { text: "BORROWER'S name", x: 40, y: 160, size: 8 },
          { text: 'MARIA ELENA VASQUEZ', x: 40, y: 176, size: 10 },
          { text: '418 CEDAR CREEK ROAD', x: 40, y: 192, size: 10 },
          { text: 'AUSTIN, TX 78701', x: 40, y: 208, size: 10 },
          { text: "BORROWER'S TIN: 666-12-3456", x: 300, y: 160, size: 10 },
          { text: '1 Mortgage interest received $18,450.00', x: 40, y: 240, size: 10 },
        ]);
        const rr = await redactPdf(singleLineAddrPdf, managed.adapters, { enableNer: true, ocrMode: 'auto', verifyOutputPixels: true });
        if (rr.verdict === 'verified') {
          expect(rr.auditedText, `Single-line personal address "${badLine}" leaked!`).not.toContain('Oak Street');
          expect(rr.auditedText, `Single-line personal address "${badLine}" leaked!`).not.toContain('Elm St');
          expect(rr.auditedText, `Single-line personal name "${badLine}" leaked!`).not.toContain('John Smith');
        } else {
          expect(rr.withheld).toBe(true);
        }
      }

      // 2. Codex P0-1: Tight 10pt merged header "Employer EIN" + "Participant ID" above "98-7654321" -> evidence outranks exemption!
      const pGap10: PageData = {
        pageIndex: 0, width: 612, height: 792, rawCharCount: 40, isImageOnly: false, ocrUsed: false,
        tokens: [
          { str: 'Employer', x: 40, y: 100, w: 40, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: 'EIN', x: 82, y: 100, w: 16, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: 'Participant', x: 108, y: 100, w: 48, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
          { str: 'ID', x: 158, y: 100, w: 10, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
          { str: '98-7654321', x: 108, y: 116, w: 54, h: 10, fontSize: 10, page: 0, tokenIndex: 4 },
        ],
      };
      expect(classifyPageTokens(pGap10, { redactEin: false }).find((c) => c.text === '98-7654321')?.tokenClass).toBe('identifier');
      expect(scanOutputPageIndependently(pGap10, { redactEin: false }).findings.some((f) => f.token.str === '98-7654321')).toBe(true);

      // 3. Codex P1-1: "Participant ID" above "2025 Active" (multi-token row) -> 2025 MUST still be ambiguous!
      const pYearActive: PageData = {
        pageIndex: 0, width: 612, height: 792, rawCharCount: 30, isImageOnly: false, ocrUsed: false,
        tokens: [
          { str: 'Participant', x: 40, y: 100, w: 48, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: 'ID', x: 90, y: 100, w: 10, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: '2025', x: 40, y: 116, w: 24, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
          { str: 'Active', x: 78, y: 116, w: 28, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
        ],
      };
      expect(classifyPageTokens(pYearActive, { redactEin: false }).find((c) => c.text === '2025')?.tokenClass).toBe('ambiguous');
      expect(scanOutputPageIndependently(pYearActive, { redactEin: false }).ambiguousCount).toBeGreaterThanOrEqual(1);

      // Round-5 regressions (Codex P0-1 possessive, Codex P0-2 College Street, Codex P1-1 1040 Active):
      const pPossessive: PageData = {
        pageIndex: 0, width: 612, height: 792, rawCharCount: 40, isImageOnly: false, ocrUsed: false,
        tokens: [
          { str: 'Employer', x: 40, y: 100, w: 40, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: 'EIN', x: 82, y: 100, w: 16, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: "Participant's", x: 108, y: 100, w: 54, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
          { str: 'ID', x: 164, y: 100, w: 10, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
          { str: '98-7654321', x: 108, y: 116, w: 54, h: 10, fontSize: 10, page: 0, tokenIndex: 4 },
        ],
      };
      expect(classifyPageTokens(pPossessive, { redactEin: false }).find((c) => c.text === '98-7654321')?.tokenClass).toBe('identifier');
      expect(scanOutputPageIndependently(pPossessive, { redactEin: false }).findings.some((f) => f.token.str === '98-7654321')).toBe(true);

      const p1040Active: PageData = {
        pageIndex: 0, width: 612, height: 792, rawCharCount: 30, isImageOnly: false, ocrUsed: false,
        tokens: [
          { str: 'Participant', x: 40, y: 100, w: 48, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: 'ID', x: 90, y: 100, w: 10, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: '1040', x: 40, y: 116, w: 24, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
          { str: 'Active', x: 78, y: 116, w: 28, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
          { str: 'Form', x: 110, y: 116, w: 24, h: 10, fontSize: 10, page: 0, tokenIndex: 4 },
          { str: 'W-2', x: 138, y: 116, w: 20, h: 10, fontSize: 10, page: 0, tokenIndex: 5 },
        ],
      };
      expect(classifyPageTokens(p1040Active, { redactEin: false }).find((c) => c.text === '1040')?.tokenClass).toBe('ambiguous');
      expect(scanOutputPageIndependently(p1040Active, { redactEin: false }).ambiguousCount).toBeGreaterThanOrEqual(1);

      // Round-7 Codex P1-1: "Participant ID" above "2025 Active Form W-2" -> 2025 MUST still be ambiguous!
      const p2025FormTrail: PageData = {
        ...p1040Active,
        tokens: p1040Active.tokens.map((t) => (t.tokenIndex === 2 ? { ...t, str: '2025' } : t)),
      };
      expect(classifyPageTokens(p2025FormTrail, { redactEin: false }).find((c) => c.text === '2025')?.tokenClass).toBe('ambiguous');
      expect(scanOutputPageIndependently(p2025FormTrail, { redactEin: false }).ambiguousCount).toBeGreaterThanOrEqual(1);

      const collegeStreetPdf = await buildLinesPdf([
        { text: 'Form 1098 Mortgage Interest Statement 2025', x: 40, y: 42, size: 12 },
        { text: "LENDER'S name", x: 40, y: 80, size: 8 },
        { text: 'Fidelity', x: 40, y: 94, size: 10 },
        { text: 'Residence 12 College Street, Austin, TX 78701', x: 40, y: 112, size: 8 },
        { text: "BORROWER'S name", x: 40, y: 160, size: 8 },
        { text: 'MARIA ELENA VASQUEZ', x: 40, y: 176, size: 10 },
        { text: '418 CEDAR CREEK ROAD', x: 40, y: 192, size: 10 },
        { text: 'AUSTIN, TX 78701', x: 40, y: 208, size: 10 },
        { text: "BORROWER'S TIN: 666-12-3456", x: 300, y: 160, size: 10 },
        { text: '1 Mortgage interest received $18,450.00', x: 40, y: 240, size: 10 },
      ]);
      const rCol = await redactPdf(collegeStreetPdf, managed.adapters, { enableNer: true, ocrMode: 'auto', verifyOutputPixels: true });
      if (rCol.verdict === 'verified') expect(rCol.auditedText).not.toContain('College Street');
      else expect(rCol.withheld).toBe(true);
    } finally {
      await managed.dispose();
    }
  }, 180_000);

  it('F6 positive control: official IRS 1099-DIV Copy B phrasing + (Rev. January 2024) verifies cleanly with NO blanket hold', async () => {
    const managed = await createNodeAdapters({
      enableNer: true,
      ocrMode: 'auto',
      ocrEngine: 'tesseract',
      verifyOutputPixels: true,
    });
    try {
      const copyB = await buildLinesPdf([
        { text: 'Form 1099-DIV (Rev. January 2024)', x: 40, y: 42, size: 11 },
        { text: 'For calendar year', x: 430, y: 38, size: 8 },
        { text: '2025', x: 430, y: 52, size: 12 },
        { text: 'Dividends and Distributions Copy B For Recipient', x: 40, y: 60, size: 9 },
        { text: "PAYER'S name, street address, city or town, state or province, country, ZIP", x: 40, y: 84, size: 7 },
        { text: 'VANGUARD MARKETING CORPORATION', x: 40, y: 98, size: 9 },
        { text: '100 VANGUARD BLVD', x: 40, y: 110, size: 9 },
        { text: 'MALVERN, PA 19355', x: 40, y: 122, size: 9 },
        { text: "PAYER'S TIN", x: 320, y: 84, size: 7 },
        { text: '23-1945930', x: 320, y: 98, size: 10 },
        { text: "RECIPIENT'S TIN", x: 320, y: 120, size: 7 },
        { text: '666-12-3456', x: 320, y: 134, size: 10 },
        { text: "RECIPIENT'S name", x: 40, y: 152, size: 7 },
        { text: 'MARIA ELENA VASQUEZ', x: 40, y: 166, size: 10 },
        { text: '418 CEDAR CREEK ROAD', x: 40, y: 180, size: 10 },
        { text: 'AUSTIN, TX 78701', x: 40, y: 194, size: 10 },
        { text: '1a Total ordinary dividends', x: 40, y: 230, size: 8 },
        { text: '$4,820.50', x: 40, y: 244, size: 10 },
        { text: '1b Qualified dividends', x: 220, y: 230, size: 8 },
        { text: '$3,910.00', x: 220, y: 244, size: 10 },
        { text: '2b Unrecap. Sec. 1250 gain', x: 40, y: 274, size: 8 },
        { text: '$0.00', x: 40, y: 288, size: 10 },
        { text: '2c Section 1202 gain', x: 220, y: 274, size: 8 },
        { text: '$0.00', x: 220, y: 288, size: 10 },
        { text: '2d Collectibles (28%) gain', x: 40, y: 318, size: 8 },
        { text: '$0.00', x: 40, y: 332, size: 10 },
        { text: '2e Section 897 ordinary dividends', x: 220, y: 318, size: 8 },
        { text: '$0.00', x: 220, y: 332, size: 10 },
        { text: '5 Section 199A dividends', x: 40, y: 362, size: 8 },
        { text: '$210.00', x: 40, y: 376, size: 10 },
        { text: 'www.irs.gov/Form1099DIV', x: 40, y: 420, size: 8 },
      ]);
      const res = await redactPdf(copyB, managed.adapters, {
        enableNer: true,
        ocrMode: 'auto',
        verifyOutputPixels: true,
      });
      expect(res.verdict, `Official Copy B MUST NOT blanket-hold: ${JSON.stringify(res.report.assurance)}`).toBe('verified');
      if (res.verdict !== 'verified') throw new Error('expected verified');
      const prep = await prepareAuditedDocument(res.audited, 'copy-b-1099div');
      expect(prep.taxYear).toBe('2025');
      expect(prep.fields.find((f) => f.box === '1a')?.value).toBe('$4,820.50');
      expect(prep.fields.find((f) => f.box === '1b')?.value).toBe('$3,910.00');
    } finally {
      await managed.dispose();
    }
  }, 60_000);

  it('Round-13/14 synthetic official-layout IRS Copy B positive controls + full-pipeline Round-14 regressions (1099-INT, 1099-NEC, 1099-DIV, Brokerage Account, trailing minus, Payroll tax)', async () => {
    const managed = await createNodeAdapters({
      enableNer: true,
      ocrMode: 'auto',
      ocrEngine: 'tesseract',
      verifyOutputPixels: true,
    });
    try {
      // 1. Official-layout 1099-INT Copy B (top-right Form 1099-INT, bottom-left footer, U+2019 apostrophes, Miami FL ZIP, Boxes 12/13 Bond premium)
      const intCopyB = await buildLinesPdf([
        { text: 'PAYER\u2019S name, street address, city or town, state or province, country, ZIP', x: 40, y: 40, size: 7 },
        { text: 'OMB No. 1545-0112', x: 415, y: 40, size: 8 },
        { text: 'FIRST NATIONAL BANK CORP', x: 40, y: 54, size: 9 },
        { text: '100 BANK PLAZA', x: 40, y: 66, size: 9 },
        { text: 'MIAMI, FL 33101', x: 40, y: 78, size: 9 },
        { text: 'Form 1099-INT Interest Income', x: 415, y: 54, size: 10 },
        { text: '(Rev. January 2024)', x: 415, y: 70, size: 8 },
        { text: 'For calendar year', x: 415, y: 86, size: 8 },
        { text: '2025', x: 415, y: 100, size: 11 },
        { text: 'Copy B For Recipient', x: 415, y: 118, size: 8 },
        { text: 'PAYER\u2019S TIN', x: 40, y: 120, size: 7 },
        { text: '23-1945930', x: 40, y: 134, size: 10 },
        { text: 'RECIPIENT\u2019S TIN', x: 180, y: 120, size: 7 },
        { text: '666-12-3456', x: 180, y: 134, size: 10 },
        { text: 'RECIPIENT\u2019S name', x: 40, y: 158, size: 7 },
        { text: 'MARIA ELENA VASQUEZ', x: 40, y: 172, size: 10 },
        { text: '418 CEDAR CREEK ROAD', x: 40, y: 186, size: 10 },
        { text: 'AUSTIN, TX 78701', x: 40, y: 200, size: 10 },
        { text: '1 Interest income', x: 300, y: 158, size: 8 },
        { text: '$912.40', x: 300, y: 172, size: 10 },
        { text: '12 Bond premium on Treasury obligations', x: 300, y: 218, size: 8 },
        { text: '$0.00', x: 300, y: 232, size: 10 },
        { text: '13 Bond premium on tax-exempt bond', x: 300, y: 256, size: 8 },
        { text: '$0.00', x: 300, y: 270, size: 10 },
        { text: 'Form 1099-INT (Rev. 1-2024) (keep for your records) www.irs.gov/Form1099INT Department of the Treasury - Internal Revenue Service', x: 40, y: 360, size: 7 },
      ]);
      const intRes = await redactPdf(intCopyB, managed.adapters, { enableNer: true, ocrMode: 'auto', verifyOutputPixels: true });
      expect(intRes.verdict, `Official 1099-INT Copy B MUST verify: ${JSON.stringify(intRes.report.assurance)}`).toBe('verified');
      if (intRes.verdict !== 'verified') throw new Error('expected 1099-INT verified');
      expect(intRes.auditedText).toContain('23-1945930');
      expect(intRes.auditedText).not.toContain('666-12-3456');
      expect(intRes.auditedText).not.toContain('VASQUEZ');
      const intPrep = await prepareAuditedDocument(intRes.audited, 'official-1099int');
      expect(intPrep.taxYear).toBe('2025');
      expect(intPrep.fields.find((f) => f.box === '1')?.value).toBe('$912.40');

      // 2. Official-layout 1099-NEC Copy B (top-right Form 1099-NEC, bottom-left footer, U+2019 apostrophes)
      const necCopyB = await buildLinesPdf([
        { text: 'PAYER\u2019S name, street address, city or town, state or province, country, ZIP', x: 40, y: 40, size: 7 },
        { text: 'OMB No. 1545-0116', x: 415, y: 40, size: 8 },
        { text: 'ACME CONSULTING CORP', x: 40, y: 54, size: 9 },
        { text: '200 MARKET STREET', x: 40, y: 66, size: 9 },
        { text: 'MIAMI, FL 33131', x: 40, y: 78, size: 9 },
        { text: 'Form 1099-NEC Nonemployee Compensation', x: 400, y: 54, size: 9 },
        { text: '(Rev. January 2024)', x: 415, y: 70, size: 8 },
        { text: 'For calendar year', x: 415, y: 86, size: 8 },
        { text: '2025', x: 415, y: 100, size: 11 },
        { text: 'Copy B For Recipient', x: 415, y: 118, size: 8 },
        { text: 'PAYER\u2019S TIN', x: 40, y: 120, size: 7 },
        { text: '23-1945930', x: 40, y: 134, size: 10 },
        { text: 'RECIPIENT\u2019S TIN', x: 180, y: 120, size: 7 },
        { text: '666-12-3456', x: 180, y: 134, size: 10 },
        { text: 'RECIPIENT\u2019S name', x: 40, y: 158, size: 7 },
        { text: 'MARIA ELENA VASQUEZ', x: 40, y: 172, size: 10 },
        { text: '418 CEDAR CREEK ROAD', x: 40, y: 186, size: 10 },
        { text: 'AUSTIN, TX 78701', x: 40, y: 200, size: 10 },
        { text: '1 Nonemployee compensation', x: 300, y: 158, size: 8 },
        { text: '$12,450.00', x: 300, y: 172, size: 10 },
        { text: '4 Federal income tax withheld', x: 300, y: 204, size: 8 },
        { text: '$0.00', x: 300, y: 218, size: 10 },
        { text: 'Form 1099-NEC (Rev. 1-2024) (keep for your records) www.irs.gov/Form1099NEC Department of the Treasury - Internal Revenue Service', x: 40, y: 270, size: 7 },
      ]);
      const necRes = await redactPdf(necCopyB, managed.adapters, { enableNer: true, ocrMode: 'auto', verifyOutputPixels: true });
      expect(necRes.verdict, `Official 1099-NEC Copy B MUST verify: ${JSON.stringify(necRes.report.assurance)}`).toBe('verified');
      if (necRes.verdict !== 'verified') throw new Error('expected 1099-NEC verified');
      expect(necRes.auditedText).toContain('23-1945930');
      expect(necRes.auditedText).not.toContain('666-12-3456');
      expect(necRes.auditedText).not.toContain('VASQUEZ');
      const necPrep = await prepareAuditedDocument(necRes.audited, 'official-1099nec');
      expect(necPrep.taxYear).toBe('2025');
      expect(necPrep.fields.find((f) => f.box === '1')?.value).toBe('$12,450.00');

      // 3. Official-layout 1099-DIV Copy B (top-right Form 1099-DIV, bottom-left footer, U+2019 apostrophes, Box 12 Exempt-interest dividends)
      const divCopyB = await buildLinesPdf([
        { text: 'PAYER\u2019S name, street address, city or town, state or province, country, ZIP', x: 40, y: 40, size: 7 },
        { text: 'OMB No. 1545-0110', x: 415, y: 40, size: 8 },
        { text: 'VANGUARD MARKETING CORPORATION', x: 40, y: 54, size: 9 },
        { text: '100 VANGUARD BLVD', x: 40, y: 66, size: 9 },
        { text: 'MALVERN, PA 19355', x: 40, y: 78, size: 9 },
        { text: 'Form 1099-DIV Dividends and Distributions', x: 400, y: 54, size: 9 },
        { text: '(Rev. January 2024)', x: 415, y: 70, size: 8 },
        { text: 'For calendar year', x: 415, y: 86, size: 8 },
        { text: '2025', x: 415, y: 100, size: 11 },
        { text: 'Copy B For Recipient', x: 415, y: 118, size: 8 },
        { text: 'PAYER\u2019S TIN', x: 40, y: 120, size: 7 },
        { text: '23-1945930', x: 40, y: 134, size: 10 },
        { text: 'RECIPIENT\u2019S TIN', x: 180, y: 120, size: 7 },
        { text: '666-12-3456', x: 180, y: 134, size: 10 },
        { text: 'RECIPIENT\u2019S name', x: 40, y: 158, size: 7 },
        { text: 'MARIA ELENA VASQUEZ', x: 40, y: 172, size: 10 },
        { text: '418 CEDAR CREEK ROAD', x: 40, y: 186, size: 10 },
        { text: 'AUSTIN, TX 78701', x: 40, y: 200, size: 10 },
        { text: '1a Total ordinary dividends', x: 300, y: 158, size: 8 },
        { text: '$4,820.50', x: 300, y: 172, size: 10 },
        { text: '1b Qualified dividends', x: 300, y: 196, size: 8 },
        { text: '$3,910.00', x: 300, y: 210, size: 10 },
        { text: '12 Exempt-interest dividends', x: 300, y: 234, size: 8 },
        { text: '$0.00', x: 300, y: 248, size: 10 },
        { text: 'Form 1099-DIV (Rev. 1-2024) (keep for your records) www.irs.gov/Form1099DIV Department of the Treasury - Internal Revenue Service', x: 40, y: 360, size: 7 },
      ]);
      const divRes = await redactPdf(divCopyB, managed.adapters, { enableNer: true, ocrMode: 'auto', verifyOutputPixels: true });
      expect(divRes.verdict, `Official 1099-DIV Copy B MUST verify: ${JSON.stringify(divRes.report.assurance)}`).toBe('verified');
      if (divRes.verdict !== 'verified') throw new Error('expected 1099-DIV verified');
      expect(divRes.auditedText).toContain('23-1945930');
      expect(divRes.auditedText).not.toContain('666-12-3456');
      expect(divRes.auditedText).not.toContain('VASQUEZ');
      const divPrep = await prepareAuditedDocument(divRes.audited, 'official-1099div');
      expect(divPrep.taxYear).toBe('2025');
      expect(divPrep.fields.find((f) => f.box === '1a')?.value).toBe('$4,820.50');
      expect(divPrep.fields.find((f) => f.box === '1b')?.value).toBe('$3,910.00');

      // 4. Full-pipeline Round-14 Opus regressions (verified end-to-end through redactPdf + prepareAuditedDocument!):
      // (a) Qualified "Brokerage Account: 48,213" MUST NEVER survive visible in verified output!
      const brokAcctPdf = await buildLinesPdf([
        { text: 'Form 1099-INT Interest Income 2025', x: 40, y: 42, size: 11 },
        { text: 'RECIPIENT\u2019S name: MARIA ELENA VASQUEZ', x: 40, y: 74, size: 9 },
        { text: '418 CEDAR CREEK ROAD, AUSTIN, TX 78701', x: 40, y: 90, size: 9 },
        { text: 'RECIPIENT\u2019S TIN: 666-12-3456', x: 40, y: 106, size: 9 },
        { text: 'Brokerage Account: 48,213', x: 40, y: 122, size: 9 },
        { text: '1 Interest income $912.40', x: 40, y: 150, size: 9 },
      ]);
      const brokRes = await redactPdf(brokAcctPdf, managed.adapters, { enableNer: true, ocrMode: 'auto', verifyOutputPixels: true });
      if (brokRes.verdict === 'verified') expect(brokRes.auditedText).not.toContain('48,213');
      else expect(brokRes.withheld).toBe(true);

      // (b) W-2 Box 2 "$1,250.00 -" with "Adjusted" 12pt right MUST read -125000 (NEVER +125000)!
      const adjTrailPdf = await buildLinesPdf([
        { text: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 42, size: 11 },
        { text: 'a Employee\u2019s social security number: 900-00-1234', x: 40, y: 74, size: 9 },
        { text: 'e Employee\u2019s name: ALEXANDER J VANCE', x: 40, y: 90, size: 9 },
        { text: '742 EVERGREEN TERRACE, SAN FRANCISCO, CA 94105', x: 40, y: 106, size: 9 },
        { text: '1 Wages, tips, other comp.', x: 40, y: 140, size: 8 },
        { text: '$85,000.00', x: 40, y: 154, size: 10 },
        { text: '2 Federal income tax withheld', x: 260, y: 140, size: 8 },
        { text: '$1,250.00 -', x: 260, y: 154, size: 10 },
        { text: 'Adjusted', x: 325, y: 154, size: 10 },
      ]);
      const adjRes = await redactPdf(adjTrailPdf, managed.adapters, { enableNer: true, ocrMode: 'auto', verifyOutputPixels: true });
      expect(adjRes.verdict).toBe('verified');
      if (adjRes.verdict === 'verified') {
        const adjPrep = await prepareAuditedDocument(adjRes.audited, 'adj-trail');
        const b2 = adjPrep.boxReads.find((r) => r.box === '2');
        expect(b2?.kind === 'read' ? b2.cents : null).toBe(-125000);
      }

      // (c) Blank Box 2 above "Payroll tax $1,250.00" MUST NOT populate Box 2!
      const payrollTaxPdf = await buildLinesPdf([
        { text: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 42, size: 11 },
        { text: 'a Employee\u2019s social security number: 900-00-1234', x: 40, y: 74, size: 9 },
        { text: 'e Employee\u2019s name: ALEXANDER J VANCE', x: 40, y: 90, size: 9 },
        { text: '742 EVERGREEN TERRACE, SAN FRANCISCO, CA 94105', x: 40, y: 106, size: 9 },
        { text: '2 Federal income tax withheld', x: 300, y: 140, size: 8 },
        { text: 'Payroll tax', x: 40, y: 164, size: 10 },
        { text: '$1,250.00', x: 300, y: 164, size: 10 },
      ]);
      const ptRes = await redactPdf(payrollTaxPdf, managed.adapters, { enableNer: true, ocrMode: 'auto', verifyOutputPixels: true });
      expect(ptRes.verdict).toBe('verified');
      if (ptRes.verdict === 'verified') {
        const ptPrep = await prepareAuditedDocument(ptRes.audited, 'payroll-tax');
        expect(ptPrep.fields.find((f) => f.box === '2')).toBeUndefined();
        expect(ptPrep.boxReads.find((b) => b.box === '2')?.kind).toBe('unresolved');
      }

      // (d) W-2 with "Direct Deposit Account: 482,139,077" MUST NEVER return verified with the account number visible!
      const directDepPdf = await buildLinesPdf([
        { text: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 42, size: 11 },
        { text: 'a Employee\u2019s social security number: 900-00-1234', x: 40, y: 74, size: 9 },
        { text: 'e Employee\u2019s name: ALEXANDER J VANCE', x: 40, y: 90, size: 9 },
        { text: '742 EVERGREEN TERRACE, SAN FRANCISCO, CA 94105', x: 40, y: 106, size: 9 },
        { text: 'Direct Deposit Account: 482,139,077', x: 40, y: 122, size: 9 },
        { text: '1 Wages, tips, other comp. $85,000.00', x: 40, y: 150, size: 9 },
      ]);
      const ddRes = await redactPdf(directDepPdf, managed.adapters, { enableNer: true, ocrMode: 'auto', verifyOutputPixels: true });
      if (ddRes.verdict === 'verified') expect(ddRes.auditedText).not.toContain('482,139,077');
      else expect(ddRes.withheld).toBe(true);
    } finally {
      await managed.dispose();
    }
  }, 120_000);
});

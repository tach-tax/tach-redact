import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { createNodeAdapters, runCli } from '../src/cli/index.ts';
import { NodeCanvasAdapter } from '../src/cli/canvasAdapter.ts';
import { NodePdfJsAdapter } from '../src/cli/pdfjsAdapter.ts';
import { PrivacyClear, sealRelease } from '../src/core/finalize.ts';
import { FORM_FLOORS, detectPageFormInstances, evaluateFormMinimums } from '../src/core/forms.ts';
import { auditOutputPixels } from '../src/core/outputWitness.ts';
import { redactPdf } from '../src/core/pipeline.ts';
import { buildRedactWorkerResponse } from '../src/core/workerProtocol.ts';
import type { PageData, PageToken } from '../src/core/types.ts';
import { createCanaryPassMockNer } from './helpers/mockNer.ts';

async function buildLinesPdf(
  lines: readonly { readonly text: string; readonly x: number; readonly y: number; readonly size?: number; readonly gray?: number }[],
): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const l of lines) {
    const g = l.gray ?? 0;
    page.drawText(l.text, { x: l.x, y: 792 - l.y, size: l.size ?? 10, font, color: rgb(g, g, g) });
  }
  return new Uint8Array(await doc.save());
}

describe('M10 Fuzzer 4 (REDACT-S4 & REDACT-S5): Multi-form isolation, disabled/failed-check zero-bytes lock & worker polish', () => {
  it('P1-01: adding a complete 1099-DIV alongside or 32pt above an incomplete W-2 / second 1099-DIV NEVER verifies', async () => {
    const managed = await createNodeAdapters({
      enableNer: true,
      ocrMode: 'auto',
      ocrEngine: 'tesseract',
      verifyOutputPixels: true,
    });
    try {
      // Side-by-side: complete 1099-DIV on left (x=30), incomplete W-2 on right (x=320) with no SSN/address and unlabelled name
      const sideBySide = await buildLinesPdf([
        { text: 'Form 1099-DIV Dividends and Distributions 2025', x: 30, y: 42, size: 10 },
        { text: "RECIPIENT'S name: MARIA ELENA VASQUEZ", x: 30, y: 74, size: 9 },
        { text: '418 CEDAR CREEK ROAD', x: 30, y: 90, size: 9 },
        { text: 'AUSTIN, TX 78701', x: 30, y: 106, size: 9 },
        { text: "RECIPIENT'S TIN: 666-12-3456", x: 30, y: 122, size: 9 },
        { text: '1a Total ordinary dividends $4,820.50', x: 30, y: 150, size: 9 },
        // Second form alongside on the right: W-2 with NO SSN and NO address, only an unlabelled name!
        { text: 'Form W-2 Wage and Tax Statement 2025', x: 330, y: 42, size: 10 },
        { text: 'WEI LI', x: 330, y: 74, size: 9 },
        { text: '1 Wages $95,000.00', x: 330, y: 106, size: 9 },
      ]);
      const sideRes = await redactPdf(sideBySide, managed.adapters, {
        enableNer: true,
        ocrMode: 'auto',
        verifyOutputPixels: true,
      });
      expect(sideRes.verdict, 'Incomplete W-2 alongside complete 1099-DIV MUST NOT borrow masks and verify!').not.toBe('verified');
      expect(sideRes.withheld).toBe(true);

      // Stacked 32pt lower: second 1099-DIV header 32pt below first 1099-DIV header
      const stacked32 = await buildLinesPdf([
        { text: 'Form 1099-DIV 2025', x: 40, y: 42, size: 10 },
        { text: "RECIPIENT'S name: MARIA ELENA VASQUEZ", x: 40, y: 58, size: 9 },
        { text: '418 CEDAR CREEK ROAD, AUSTIN, TX 78701', x: 40, y: 72, size: 9 },
        { text: "RECIPIENT'S TIN: 666-12-3456", x: 300, y: 58, size: 9 },
        { text: '1a Total ordinary dividends $4,820.50', x: 40, y: 92, size: 9 },
        // Second 1099-DIV starting just 32pt below first header (at y=74..130, or header at y=74)
        { text: 'Form 1099-DIV 2025', x: 320, y: 74, size: 10 },
        { text: 'April May', x: 320, y: 112, size: 9 },
        { text: '1a Total ordinary dividends $1,200.00', x: 320, y: 132, size: 9 },
      ]);
      const stackedRes = await redactPdf(stacked32, managed.adapters, {
        enableNer: true,
        ocrMode: 'auto',
        verifyOutputPixels: true,
      });
      expect(stackedRes.verdict, 'Second 1099-DIV 32pt lower MUST NOT borrow masks from first 1099-DIV!').not.toBe('verified');
      expect(stackedRes.withheld).toBe(true);

      // Opus P0-1: Bottom-titled 2-up W-2 (official IRS W-2 puts title at BOTTOM of each panel!)
      // Form 1 is complete; Form 2 has GRANT PAGE with NO SSN -> MUST NOT verify or leak GRANT PAGE!
      const bottomTitled2Up = await buildLinesPdf([
        { text: "a Employee's social security number: 900-00-1234", x: 40, y: 50, size: 9 },
        { text: "e Employee's name: ALEXANDER J VANCE", x: 40, y: 70, size: 9 },
        { text: '742 EVERGREEN TERRACE, SAN FRANCISCO, CA 94105', x: 40, y: 86, size: 9 },
        { text: '1 Wages $120,000.00', x: 40, y: 110, size: 9 },
        { text: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 220, size: 10 },
        // Second W-2 panel below (incomplete: NO SSN, unlabelled GRANT PAGE, bottom title at y=460!)
        { text: "a Employee's social security number", x: 40, y: 280, size: 9 },
        { text: 'GRANT PAGE', x: 40, y: 310, size: 10 },
        { text: '1 Wages $95,000.00', x: 40, y: 340, size: 9 },
        { text: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 460, size: 10 },
      ]);
      const btRes = await redactPdf(bottomTitled2Up, managed.adapters, {
        enableNer: true,
        ocrMode: 'auto',
        verifyOutputPixels: true,
      });
      expect(btRes.verdict, 'Bottom-titled 2-up W-2 MUST NOT borrow Form 1 masks to verify incomplete Form 2!').not.toBe('verified');
      expect(btRes.withheld).toBe(true);

      // Round-2 regressions (Opus P0-1, Codex P0-3, Opus P1-5, Codex P1-10):
      // 1. Opus P0-1: 2x2 bottom-titled 4-up W-2 where bottom-right panel 4 has only "WEI LI" + "1 Wages" -> MUST NOT verify!
      const fourUpBottomTitled = await buildLinesPdf([
        // Panel 1 (top-left, complete)
        { text: "a Employee's social security number: 900-00-1234", x: 24, y: 40, size: 8 },
        { text: "e Employee's name: ALEXANDER J VANCE", x: 24, y: 56, size: 8 },
        { text: '742 EVERGREEN TERRACE, SAN FRANCISCO, CA 94105', x: 24, y: 72, size: 8 },
        { text: '1 Wages $120,000.00', x: 24, y: 90, size: 8 },
        { text: 'Form W-2 Wage and Tax Statement 2025', x: 24, y: 200, size: 9 },
        // Panel 2 (top-right, complete)
        { text: "a Employee's social security number: 900-00-2345", x: 320, y: 40, size: 8 },
        { text: "e Employee's name: MARIA ELENA VASQUEZ", x: 320, y: 56, size: 8 },
        { text: '418 CEDAR CREEK ROAD, AUSTIN, TX 78701', x: 320, y: 72, size: 8 },
        { text: '1 Wages $110,000.00', x: 320, y: 90, size: 8 },
        { text: 'Form W-2 Wage and Tax Statement 2025', x: 320, y: 200, size: 9 },
        // Panel 3 (bottom-left, complete)
        { text: "a Employee's social security number: 900-00-3456", x: 24, y: 280, size: 8 },
        { text: "e Employee's name: JORDAN RIVERA", x: 24, y: 296, size: 8 },
        { text: '100 OAK STREET, SEATTLE, WA 98101', x: 24, y: 312, size: 8 },
        { text: '1 Wages $105,000.00', x: 24, y: 330, size: 8 },
        { text: 'Form W-2 Wage and Tax Statement 2025', x: 24, y: 440, size: 9 },
        // Panel 4 (bottom-right, INCOMPLETE: only WEI LI + 1 Wages, NO SSN/address!)
        { text: 'WEI LI', x: 320, y: 296, size: 8 },
        { text: '1 Wages $95,000.00', x: 320, y: 330, size: 8 },
        { text: 'Form W-2 Wage and Tax Statement 2025', x: 320, y: 440, size: 9 },
      ]);
      const fourUpRes = await redactPdf(fourUpBottomTitled, managed.adapters, { enableNer: true, ocrMode: 'auto', verifyOutputPixels: true });
      expect(fourUpRes.verdict, '2x2 bottom-titled 4-up W-2 with incomplete panel 4 MUST NOT verify!').not.toBe('verified');
      expect(fourUpRes.withheld).toBe(true);

      // 2. Codex P0-3: Bottom-titled 2-up W-2 with abbreviated "a Employee's SSN" -> MUST detect 2 instances & withhold!
      const abbrevSsn2Up = await buildLinesPdf([
        { text: "a Employee's SSN: 900-00-1234", x: 40, y: 50, size: 9 },
        { text: "e Employee's name: ALEXANDER J VANCE", x: 40, y: 70, size: 9 },
        { text: '742 EVERGREEN TERRACE, SAN FRANCISCO, CA 94105', x: 40, y: 86, size: 9 },
        { text: '1 Wages $120,000.00', x: 40, y: 110, size: 9 },
        { text: 'Form W-2 2025', x: 40, y: 220, size: 10 },
        { text: "a Employee's SSN", x: 40, y: 280, size: 9 },
        { text: 'WEI LI', x: 40, y: 310, size: 9 },
        { text: '1 Wages $95,000.00', x: 40, y: 340, size: 9 },
        { text: 'Form W-2 2025', x: 40, y: 460, size: 10 },
      ]);
      const abbrevRes = await redactPdf(abbrevSsn2Up, managed.adapters, { enableNer: true, ocrMode: 'auto', verifyOutputPixels: true });
      expect(abbrevRes.verdict, 'Bottom-titled 2-up W-2 with abbreviated SSN MUST NOT verify!').not.toBe('verified');
      expect(abbrevRes.withheld).toBe(true);

      // 3. Opus P1-5: Single top-titled W-2 with repeated bottom footer "Form W-2 (2025)" MUST verify cleanly (1 instance)!
      const topTitledWithFooter = await buildLinesPdf([
        { text: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 42, size: 11 },
        { text: "a Employee's social security number: 900-00-1234", x: 40, y: 80, size: 10 },
        { text: "e Employee's name: ALEXANDER J VANCE", x: 40, y: 100, size: 10 },
        { text: '742 EVERGREEN TERRACE, SAN FRANCISCO, CA 94105', x: 40, y: 116, size: 10 },
        { text: '1 Wages, tips, other comp. $120,000.00', x: 40, y: 150, size: 10 },
        { text: 'Form W-2 (2025)', x: 40, y: 700, size: 9 },
      ]);
      const footerRes = await redactPdf(topTitledWithFooter, managed.adapters, { enableNer: true, ocrMode: 'auto', verifyOutputPixels: true });
      expect(footerRes.verdict, `Top-titled W-2 with footer MUST verify: ${JSON.stringify(footerRes.report.assurance)}`).toBe('verified');

      // Round-3 strict regressions (Opus P0-3, Opus P1-3, Codex P0-4):
      // 1. Opus P0-3: Bottom-titled 2-up W-2 using minimal "SSN:" and "Employee:" labels -> MUST NOT verify!
      const minimalBottom2Up = await buildLinesPdf([
        { text: 'SSN: 900-00-1234', x: 40, y: 50, size: 9 },
        { text: 'Employee: ALEXANDER J VANCE', x: 40, y: 70, size: 9 },
        { text: '742 EVERGREEN TERRACE, SAN FRANCISCO, CA 94105', x: 40, y: 86, size: 9 },
        { text: '1 Wages $120,000.00', x: 40, y: 110, size: 9 },
        { text: 'Form W-2 2025', x: 40, y: 220, size: 10 },
        { text: 'SSN:', x: 40, y: 280, size: 9 },
        { text: 'WEI LI', x: 40, y: 310, size: 9 },
        { text: '1 Wages $95,000.00', x: 40, y: 340, size: 9 },
        { text: 'Form W-2 2025', x: 40, y: 460, size: 10 },
      ]);
      const minBtRes = await redactPdf(minimalBottom2Up, managed.adapters, { enableNer: true, ocrMode: 'auto', verifyOutputPixels: true });
      expect(minBtRes.verdict, 'Minimal-label bottom-titled 2-up W-2 MUST NOT verify!').not.toBe('verified');
      expect(minBtRes.withheld).toBe(true);

      // 2. Opus P1-3: Top-titled W-2 with footer "Form W-2 (2025)" + "Keep for your records" MUST verify (1 instance)!
      const footerKeepRecords = await buildLinesPdf([
        { text: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 42, size: 11 },
        { text: "a Employee's social security number: 900-00-1234", x: 40, y: 80, size: 10 },
        { text: "e Employee's name: ALEXANDER J VANCE", x: 40, y: 100, size: 10 },
        { text: '742 EVERGREEN TERRACE, SAN FRANCISCO, CA 94105', x: 40, y: 116, size: 10 },
        { text: '1 Wages, tips, other comp. $120,000.00', x: 40, y: 150, size: 10 },
        { text: 'Form W-2 (2025)', x: 40, y: 700, size: 9 },
        { text: 'Keep for your records', x: 40, y: 714, size: 8 },
      ]);
      const keepRecRes = await redactPdf(footerKeepRecords, managed.adapters, { enableNer: true, ocrMode: 'auto', verifyOutputPixels: true });
      expect(keepRecRes.verdict, `Footer + Keep for your records MUST verify: ${JSON.stringify(keepRecRes.report.assurance)}`).toBe('verified');
    } finally {
      await managed.dispose();
    }
  }, 150_000);

  it('P1-02 sentinel & exhaustive FORM_FLOORS: moving Box 1 caption keeps 1 form instance and every form type has a floor', () => {
    const tokens: PageToken[] = [
      { str: 'Form', x: 40, y: 40, w: 28, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
      { str: '1099-INT', x: 72, y: 40, w: 50, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
      { str: '2025', x: 126, y: 40, w: 26, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
      { str: '1', x: 40, y: 224, w: 8, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
      { str: 'Interest', x: 52, y: 224, w: 40, h: 10, fontSize: 10, page: 0, tokenIndex: 4 },
      { str: 'income', x: 96, y: 224, w: 36, h: 10, fontSize: 10, page: 0, tokenIndex: 5 },
      { str: '$912.40', x: 200, y: 224, w: 44, h: 10, fontSize: 10, page: 0, tokenIndex: 6 },
    ];
    const page: PageData = {
      pageIndex: 0, width: 612, height: 792, tokens, rawCharCount: 40, isImageOnly: false, ocrUsed: false,
    };
    const instances = detectPageFormInstances([page]);
    expect(instances).toHaveLength(1);
    expect(FORM_FLOORS['BROKERAGE_STATEMENT']).toBeDefined();

    // Codex P1-10 & Round-3 Codex P1-2: Form 1098-T, 1098-E, 1098 T, 1098 E each emit 1 instance (NEVER generic '1098')!
    for (const [tokensText, label] of [
      [['Form', '1098-T', '2025'], '1098-T'],
      [['Form', '1098-E', '2025'], '1098-E'],
      [['Form', '1098', 'T', '2025'], '1098-T'],
      [['Form', '1098', 'E', '2025'], '1098-E'],
    ] as const) {
      const p: PageData = {
        pageIndex: 0, width: 612, height: 792, rawCharCount: 20, isImageOnly: false, ocrUsed: false,
        tokens: tokensText.map((str, idx) => ({ str, x: 40 + idx * 32, y: 40, w: 26, h: 10, fontSize: 10, page: 0, tokenIndex: idx })),
      };
      const insts = detectPageFormInstances([p]);
      expect(insts).toHaveLength(1);
      expect(insts[0]?.formTypes).toEqual([label]);
    }

    // Round-3 Codex P0-4 (curly apostrophe U+2019 in bottom-titled 2-up W-2): MUST detect 2 instances!
    const curlyPg: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 60, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: 'a', x: 40, y: 50, w: 6, h: 9, fontSize: 9, page: 0, tokenIndex: 0 },
        { str: 'Employee\u2019s', x: 50, y: 50, w: 46, h: 9, fontSize: 9, page: 0, tokenIndex: 1 },
        { str: 'SSN', x: 100, y: 50, w: 20, h: 9, fontSize: 9, page: 0, tokenIndex: 2 },
        { str: 'Form', x: 40, y: 220, w: 24, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
        { str: 'W-2', x: 68, y: 220, w: 20, h: 10, fontSize: 10, page: 0, tokenIndex: 4 },
        { str: 'WEI', x: 40, y: 310, w: 20, h: 9, fontSize: 9, page: 0, tokenIndex: 5 },
        { str: 'LI', x: 64, y: 310, w: 12, h: 9, fontSize: 9, page: 0, tokenIndex: 6 },
        { str: 'Form', x: 40, y: 460, w: 24, h: 10, fontSize: 10, page: 0, tokenIndex: 7 },
        { str: 'W-2', x: 68, y: 460, w: 20, h: 10, fontSize: 10, page: 0, tokenIndex: 8 },
      ],
    };
    expect(detectPageFormInstances([curlyPg])).toHaveLength(2);

    // Round-3 Codex P1-1: "1 Interest income" at x=40 MUST NOT skip explicit "Form 1099-INT" at x=320 on same row!
    const sameRow1099Int: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 60, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: 'Form', x: 40, y: 40, w: 24, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: '1099-INT', x: 68, y: 40, w: 46, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: '1', x: 40, y: 150, w: 6, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        { str: 'Interest', x: 50, y: 150, w: 36, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
        { str: 'income', x: 90, y: 150, w: 32, h: 10, fontSize: 10, page: 0, tokenIndex: 4 },
        { str: 'Form', x: 320, y: 150, w: 24, h: 10, fontSize: 10, page: 0, tokenIndex: 5 },
        { str: '1099-INT', x: 348, y: 150, w: 46, h: 10, fontSize: 10, page: 0, tokenIndex: 6 },
        { str: 'WEI', x: 320, y: 190, w: 20, h: 10, fontSize: 10, page: 0, tokenIndex: 7 },
        { str: 'LI', x: 344, y: 190, w: 12, h: 10, fontSize: 10, page: 0, tokenIndex: 8 },
      ],
    };
    expect(detectPageFormInstances([sameRow1099Int])).toHaveLength(2);

    // Round-4 Codex P1-4: "Name" at x=40 beside "1 Interest income" at x=130 -> 1 instance (NEVER spurious 2nd instance)!
    const nameBesideBox1: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 50, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: 'Form', x: 40, y: 40, w: 24, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: '1099-INT', x: 68, y: 40, w: 46, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: '2025', x: 118, y: 40, w: 24, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        { str: 'Name', x: 40, y: 150, w: 28, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
        { str: '1', x: 130, y: 150, w: 6, h: 10, fontSize: 10, page: 0, tokenIndex: 4 },
        { str: 'Interest', x: 140, y: 150, w: 36, h: 10, fontSize: 10, page: 0, tokenIndex: 5 },
        { str: 'income', x: 180, y: 150, w: 32, h: 10, fontSize: 10, page: 0, tokenIndex: 6 },
        { str: '$912.40', x: 130, y: 170, w: 40, h: 10, fontSize: 10, page: 0, tokenIndex: 7 },
      ],
    };
    expect(detectPageFormInstances([nameBesideBox1])).toHaveLength(1);

    // Round-4 Codex P0-6: Mixed top-titled Panel 1 (y=25) + bottom-titled Panel 2 (y=460) -> 2 instances!
    const mixed2Up: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 80, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: 'Form', x: 40, y: 25, w: 24, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: 'W-2', x: 68, y: 25, w: 20, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: 'SSN:', x: 40, y: 50, w: 22, h: 9, fontSize: 9, page: 0, tokenIndex: 2 },
        { str: '900-00-1234', x: 66, y: 50, w: 54, h: 9, fontSize: 9, page: 0, tokenIndex: 3 },
        { str: 'SSN:', x: 40, y: 280, w: 22, h: 9, fontSize: 9, page: 0, tokenIndex: 4 },
        { str: 'WEI', x: 40, y: 310, w: 20, h: 9, fontSize: 9, page: 0, tokenIndex: 5 },
        { str: 'LI', x: 64, y: 310, w: 12, h: 9, fontSize: 9, page: 0, tokenIndex: 6 },
        { str: 'Form', x: 40, y: 460, w: 24, h: 10, fontSize: 10, page: 0, tokenIndex: 7 },
        { str: 'W-2', x: 68, y: 460, w: 20, h: 10, fontSize: 10, page: 0, tokenIndex: 8 },
      ],
    };
    expect(detectPageFormInstances([mixed2Up])).toHaveLength(2);

    // Round-5 Codex P0-5: Mixed top+bottom W-2 WITHOUT second "SSN:" caption (two "1 Wages" rows) splits regions cleanly!
    const mixedWagesOnly: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 90, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: 'Form', x: 40, y: 25, w: 24, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: 'W-2', x: 68, y: 25, w: 20, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: 'SSN:', x: 40, y: 50, w: 22, h: 9, fontSize: 9, page: 0, tokenIndex: 2 },
        { str: '900-00-1234', x: 66, y: 50, w: 54, h: 9, fontSize: 9, page: 0, tokenIndex: 3 },
        { str: '1', x: 40, y: 110, w: 6, h: 9, fontSize: 9, page: 0, tokenIndex: 4 },
        { str: 'Wages', x: 50, y: 110, w: 30, h: 9, fontSize: 9, page: 0, tokenIndex: 5 },
        { str: '$120,000.00', x: 86, y: 110, w: 54, h: 9, fontSize: 9, page: 0, tokenIndex: 6 },
        { str: 'WEI', x: 40, y: 310, w: 20, h: 9, fontSize: 9, page: 0, tokenIndex: 7 },
        { str: 'LI', x: 64, y: 310, w: 12, h: 9, fontSize: 9, page: 0, tokenIndex: 8 },
        { str: '1', x: 40, y: 340, w: 6, h: 9, fontSize: 9, page: 0, tokenIndex: 9 },
        { str: 'Wages', x: 50, y: 340, w: 30, h: 9, fontSize: 9, page: 0, tokenIndex: 10 },
        { str: '$95,000.00', x: 86, y: 340, w: 48, h: 9, fontSize: 9, page: 0, tokenIndex: 11 },
        { str: 'Form', x: 40, y: 460, w: 24, h: 10, fontSize: 10, page: 0, tokenIndex: 12 },
        { str: 'W-2', x: 68, y: 460, w: 20, h: 10, fontSize: 10, page: 0, tokenIndex: 13 },
      ],
    };
    const mixedInsts = detectPageFormInstances([mixedWagesOnly]);
    expect(mixedInsts).toHaveLength(2);
    expect(mixedInsts[0]!.yMax!).toBeLessThan(300);
    expect(mixedInsts[1]!.yMin!).toBeLessThan(310);

    // Round-5 Codex P1-3: "Name" (x=40) [25pt gap] "1 Interest income" (x=93) -> 1 instance!
    const name25Box1: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 50, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: 'Form', x: 40, y: 40, w: 24, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: '1099-INT', x: 68, y: 40, w: 46, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: '2025', x: 118, y: 40, w: 24, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        { str: 'Name', x: 40, y: 150, w: 28, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
        { str: '1', x: 93, y: 150, w: 6, h: 10, fontSize: 10, page: 0, tokenIndex: 4 },
        { str: 'Interest', x: 103, y: 150, w: 36, h: 10, fontSize: 10, page: 0, tokenIndex: 5 },
        { str: 'income', x: 143, y: 150, w: 32, h: 10, fontSize: 10, page: 0, tokenIndex: 6 },
      ],
    };
    expect(detectPageFormInstances([name25Box1])).toHaveLength(1);

    // Round-6 regressions (Opus P1-2 + Codex P1-3: top+bottom titled single W-2 with Box 3 Social security wages -> 1 instance;
    // Codex P0-2: punctuated "1. Wages" in mixed 2-up W-2 -> 2 instances):
    const singleTopBottomW2: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 90, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: '2025', x: 40, y: 25, w: 24, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: 'W-2', x: 68, y: 25, w: 20, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: 'Earnings', x: 92, y: 25, w: 40, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        { str: 'SSN:', x: 40, y: 50, w: 22, h: 9, fontSize: 9, page: 0, tokenIndex: 3 },
        { str: '900-00-1234', x: 66, y: 50, w: 54, h: 9, fontSize: 9, page: 0, tokenIndex: 4 },
        { str: '1', x: 40, y: 110, w: 6, h: 9, fontSize: 9, page: 0, tokenIndex: 5 },
        { str: 'Wages', x: 50, y: 110, w: 30, h: 9, fontSize: 9, page: 0, tokenIndex: 6 },
        { str: '3', x: 40, y: 150, w: 6, h: 9, fontSize: 9, page: 0, tokenIndex: 7 },
        { str: 'Social', x: 50, y: 150, w: 28, h: 9, fontSize: 9, page: 0, tokenIndex: 8 },
        { str: 'security', x: 82, y: 150, w: 36, h: 9, fontSize: 9, page: 0, tokenIndex: 9 },
        { str: 'wages', x: 122, y: 150, w: 28, h: 9, fontSize: 9, page: 0, tokenIndex: 10 },
        { str: 'Form', x: 40, y: 700, w: 24, h: 10, fontSize: 10, page: 0, tokenIndex: 11 },
        { str: 'W-2', x: 68, y: 700, w: 20, h: 10, fontSize: 10, page: 0, tokenIndex: 12 },
      ],
    };
    expect(detectPageFormInstances([singleTopBottomW2])).toHaveLength(1);

    const mixedDotWages: PageData = {
      ...mixedWagesOnly,
      tokens: mixedWagesOnly.tokens.map((t) => (t.tokenIndex === 9 ? { ...t, str: '1.' } : t)),
    };
    expect(detectPageFormInstances([mixedDotWages])).toHaveLength(2);

    // Round-7 Codex P0-1 & Opus P2 #2: Mixed 2-up W-2 with "a Employee's social security #" -> 2 instances!
    const mixedSsnHash: PageData = {
      ...mixed2Up,
      tokens: [
        ...mixed2Up.tokens.filter((t) => t.tokenIndex !== 4),
        { str: 'a', x: 40, y: 280, w: 6, h: 9, fontSize: 9, page: 0, tokenIndex: 40 },
        { str: "Employee's", x: 50, y: 280, w: 46, h: 9, fontSize: 9, page: 0, tokenIndex: 41 },
        { str: 'social', x: 100, y: 280, w: 24, h: 9, fontSize: 9, page: 0, tokenIndex: 42 },
        { str: 'security', x: 128, y: 280, w: 32, h: 9, fontSize: 9, page: 0, tokenIndex: 43 },
        { str: '#', x: 164, y: 280, w: 8, h: 9, fontSize: 9, page: 0, tokenIndex: 44 },
      ],
    };
    expect(detectPageFormInstances([mixedSsnHash])).toHaveLength(2);

    // Round-8 Codex P0-1 & Opus nit: Tight first SSN 12pt below top title (y=37 under y=25) -> 2 instances,
    // while "social security notice" MUST NOT falsely trigger betweenSsn!
    const tightTopSsn: PageData = {
      ...mixedSsnHash,
      tokens: mixedSsnHash.tokens.map((t) => (t.tokenIndex === 1 ? { ...t, y: 37 } : t)),
    };
    expect(detectPageFormInstances([tightTopSsn])).toHaveLength(2);

    const noticeSingleForm: PageData = {
      ...mixed2Up,
      tokens: [
        { str: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 25, w: 200, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: "a Employee's social security number", x: 40, y: 50, w: 140, h: 9, fontSize: 9, page: 0, tokenIndex: 1 },
        { str: 'See social security notice for instructions', x: 40, y: 280, w: 180, h: 9, fontSize: 9, page: 0, tokenIndex: 2 },
        { str: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 420, w: 200, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
      ],
    };
    expect(detectPageFormInstances([noticeSingleForm])).toHaveLength(1);

    // Round-9 Codex P1-5: Split single W-2 header banner ("Form W-2" at x=40 + "Wage and Tax Statement 2025" at x=170, 130pt apart) -> 1 instance!
    const splitBannerW2: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 100, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: 'Form W-2', x: 40, y: 40, w: 48, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: 'Wage and Tax Statement 2025', x: 170, y: 40, w: 150, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: "a Employee's social security number: 900-00-1234", x: 40, y: 80, w: 180, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        { str: '1 Wages: $85,000.00', x: 40, y: 120, w: 100, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
      ],
    };
    expect(detectPageFormInstances([splitBannerW2])).toHaveLength(1);

    // Round-10 Codex P1-3 & Opus P2 #2: Cross-line split banner ("Form W-2" at y=40 + "Wage and Tax Statement 2025" at y=52, 130pt apart) -> 1 instance!
    const splitBannerCrossRowW2: PageData = {
      ...splitBannerW2,
      tokens: splitBannerW2.tokens.map((t) => (t.tokenIndex === 1 ? { ...t, y: 52 } : t)),
    };
    expect(detectPageFormInstances([splitBannerCrossRowW2])).toHaveLength(1);

    // Round-11 Codex P1-6: Reversed split banner ("Wage and Tax Statement 2025" at (170,40) + "Form W-2" at (40,60)) -> 1 instance!
    const reversedBannerW2: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 80, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: 'Wage and Tax Statement 2025', x: 170, y: 40, w: 150, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: 'Form W-2', x: 40, y: 60, w: 48, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: '1 Wages: $85,000.00', x: 170, y: 100, w: 100, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
      ],
    };
    expect(detectPageFormInstances([reversedBannerW2])).toHaveLength(1);

    // Round-11 Codex P1-7: Side-by-side Form 1040s (left MFJ, right Single) MUST NOT share filing-status minTins across columns!
    const sideBySide1040: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 120, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: 'Form 1040', x: 40, y: 40, w: 50, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: 'Form 1040', x: 340, y: 40, w: 50, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: 'Filing status: Married filing jointly', x: 40, y: 70, w: 160, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        { str: 'Filing status: Single', x: 340, y: 70, w: 100, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
      ],
    };
    const sbsInsts = detectPageFormInstances([sideBySide1040]);
    expect(sbsInsts).toHaveLength(2);
    expect(sbsInsts[0]?.minTins).toBe(2);
    expect(sbsInsts[1]?.minTins).toBeUndefined();

    // Round-12 Codex P1-2: Side-by-side reversed split W-2 banners anchor at explicit Form W-2 x (boundary at x=328, NOT x=458)!
    const sbsReversedW2: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 160, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: 'Wage and Tax Statement 2025', x: 170, y: 40, w: 130, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: 'Wage and Tax Statement 2025', x: 470, y: 40, w: 130, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: 'Form W-2', x: 40, y: 60, w: 48, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        { str: 'Form W-2', x: 340, y: 60, w: 48, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
      ],
    };
    const revInsts = detectPageFormInstances([sbsReversedW2]);
    expect(revInsts).toHaveLength(2);
    expect(revInsts[0]?.xMax).toBeGreaterThanOrEqual(300);
    expect(revInsts[0]?.xMax).toBeLessThanOrEqual(340);
    expect(revInsts[1]?.xMin).toBe(revInsts[0]?.xMax);

    // Round-12 Codex P1-3: "1 Interest income" BEFORE "Form 1099-INT" on same row -> 1 instance (NOT 2)!
    const captionBefore1099Int: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 60, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: '1', x: 260, y: 40, w: 6, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: 'Interest', x: 268, y: 40, w: 34, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: 'income', x: 307, y: 40, w: 32, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        { str: 'Form', x: 455, y: 40, w: 22, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
        { str: '1099-INT', x: 480, y: 40, w: 44, h: 10, fontSize: 10, page: 0, tokenIndex: 4 },
      ],
    };
    expect(detectPageFormInstances([captionBefore1099Int])).toHaveLength(1);

    // Round-13 Opus P0 (2-up 1099-INT where Form 1's "1 Interest income" is within 48pt of Form 2's "Form 1099-INT"):
    // captionHits MUST stay out of rawHits/dedupe so Form 2 is NEVER absorbed -> 2 instances!
    const twoUp1099IntBoxCaption: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 100, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: 'Form', x: 40, y: 40, w: 22, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: '1099-INT', x: 66, y: 40, w: 44, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: '1', x: 40, y: 170, w: 6, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        { str: 'Interest', x: 50, y: 170, w: 34, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
        { str: 'income', x: 88, y: 170, w: 32, h: 10, fontSize: 10, page: 0, tokenIndex: 4 },
        { str: 'Form', x: 40, y: 200, w: 22, h: 10, fontSize: 10, page: 0, tokenIndex: 5 },
        { str: '1099-INT', x: 66, y: 200, w: 44, h: 10, fontSize: 10, page: 0, tokenIndex: 6 },
        { str: 'WEI', x: 40, y: 230, w: 20, h: 10, fontSize: 10, page: 0, tokenIndex: 7 },
        { str: 'LI', x: 64, y: 230, w: 12, h: 10, fontSize: 10, page: 0, tokenIndex: 8 },
      ],
    };
    expect(detectPageFormInstances([twoUp1099IntBoxCaption])).toHaveLength(2);

    // Caption-only fallback: when zero real headers exist for 1099-INT, "1 Interest income" still registers 1 instance.
    const captionOnly1099Int: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 40, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: '1', x: 40, y: 120, w: 6, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: 'Interest', x: 50, y: 120, w: 34, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: 'income', x: 88, y: 120, w: 32, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        { str: '$912.40', x: 130, y: 120, w: 40, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
      ],
    };
    expect(detectPageFormInstances([captionOnly1099Int])).toHaveLength(1);

    // Round-13 & Round-14: Official IRS 1099-INT/NEC/DIV top-right header + bottom-left IRS footer (incl. Copy A "Do Not Cut or Separate") -> 1 instance,
    // while non-footer 2nd form at bottom-left OR staggered 2-up (x=66,y=100 + x=366,y=145) MUST stay 2 instances!
    for (const [code, label] of [
      ['1099-INT', '1099-INT'],
      ['1099-NEC', '1099-NEC'],
      ['1099-DIV', '1099-DIV'],
    ] as const) {
      const officialFooterPg: PageData = {
        pageIndex: 0, width: 612, height: 792, rawCharCount: 120, isImageOnly: false, ocrUsed: false,
        tokens: [
          { str: 'PAYER\u2019S', x: 54, y: 38, w: 36, h: 8, fontSize: 8, page: 0, tokenIndex: 0 },
          { str: 'name', x: 94, y: 38, w: 22, h: 8, fontSize: 8, page: 0, tokenIndex: 1 },
          { str: 'Form', x: 412, y: 53, w: 22, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
          { str: code, x: 438, y: 53, w: 46, h: 10, fontSize: 10, page: 0, tokenIndex: 3 },
          { str: 'PAYER\u2019S', x: 54, y: 132, w: 36, h: 8, fontSize: 8, page: 0, tokenIndex: 4 },
          { str: 'TIN', x: 94, y: 132, w: 16, h: 8, fontSize: 8, page: 0, tokenIndex: 5 },
          { str: 'RECIPIENT\u2019S', x: 180, y: 132, w: 50, h: 8, fontSize: 8, page: 0, tokenIndex: 6 },
          { str: 'TIN', x: 234, y: 132, w: 16, h: 8, fontSize: 8, page: 0, tokenIndex: 7 },
          { str: 'Form', x: 50, y: 360, w: 22, h: 9, fontSize: 9, page: 0, tokenIndex: 8 },
          { str: code, x: 76, y: 360, w: 44, h: 9, fontSize: 9, page: 0, tokenIndex: 9 },
          { str: '(Rev.', x: 124, y: 360, w: 20, h: 9, fontSize: 9, page: 0, tokenIndex: 10 },
          { str: '1-2024)', x: 148, y: 360, w: 32, h: 9, fontSize: 9, page: 0, tokenIndex: 11 },
          { str: 'Do Not Cut or Separate Forms on This Page', x: 160, y: 380, w: 200, h: 8, fontSize: 8, page: 0, tokenIndex: 12 },
        ],
      };
      const offInsts = detectPageFormInstances([officialFooterPg]);
      expect(offInsts, `Official ${code} top-right + bottom-left IRS footer MUST emit 1 instance`).toHaveLength(1);
      expect(offInsts[0]?.formTypes).toEqual([label]);
    }

    // Round-14/15 Opus P1 #2 + Codex P0-5: Top-right Form 1 + bottom-left bare "Form 1099-INT" MUST stay 2 instances
    // EVEN WHEN an unrelated right-column segment on y=360 contains "Department of the Treasury"!
    const twoFormTopRightBottomLeft: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 120, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: 'Form', x: 412, y: 53, w: 22, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: '1099-INT', x: 438, y: 53, w: 46, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: 'RECIPIENT\u2019S', x: 54, y: 132, w: 50, h: 8, fontSize: 8, page: 0, tokenIndex: 2 },
        { str: 'identification', x: 108, y: 132, w: 48, h: 8, fontSize: 8, page: 0, tokenIndex: 3 },
        { str: 'number', x: 160, y: 132, w: 28, h: 8, fontSize: 8, page: 0, tokenIndex: 4 },
        { str: 'Form', x: 50, y: 360, w: 22, h: 10, fontSize: 10, page: 0, tokenIndex: 5 },
        { str: '1099-INT', x: 76, y: 360, w: 46, h: 10, fontSize: 10, page: 0, tokenIndex: 6 },
        { str: 'Department', x: 350, y: 360, w: 50, h: 8, fontSize: 8, page: 0, tokenIndex: 7 },
        { str: 'of', x: 404, y: 360, w: 10, h: 8, fontSize: 8, page: 0, tokenIndex: 8 },
        { str: 'the', x: 418, y: 360, w: 14, h: 8, fontSize: 8, page: 0, tokenIndex: 9 },
        { str: 'Treasury', x: 436, y: 360, w: 38, h: 8, fontSize: 8, page: 0, tokenIndex: 10 },
      ],
    };
    expect(detectPageFormInstances([twoFormTopRightBottomLeft])).toHaveLength(2);

    // Footer with spelled-out month "(Rev./Revised/Revision April 2025)", Unicode en-dash "(Rev. 1–2024)", OR "www.irs.gov/Form1099INT" -> 1 instance!
    for (const footerTail of ['(Rev. April 2025)', '(Revised April 2025)', '(Revision April 2025)', '(Rev. 1\u20132024)', 'www.irs.gov/Form1099INT'] as const) {
      const monthRevFooterPg: PageData = {
        pageIndex: 0, width: 612, height: 792, rawCharCount: 80, isImageOnly: false, ocrUsed: false,
        tokens: [
          { str: 'Form', x: 412, y: 53, w: 22, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
          { str: '1099-INT', x: 438, y: 53, w: 46, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: 'Form', x: 50, y: 360, w: 22, h: 9, fontSize: 9, page: 0, tokenIndex: 2 },
          { str: '1099-INT', x: 76, y: 360, w: 44, h: 9, fontSize: 9, page: 0, tokenIndex: 3 },
          { str: footerTail, x: 124, y: 360, w: 80, h: 9, fontSize: 9, page: 0, tokenIndex: 4 },
        ],
      };
      expect(detectPageFormInstances([monthRevFooterPg]), `Footer "${footerTail}" MUST yield 1 instance`).toHaveLength(1);
    }

    // Official IRS segmented 1099-R & 1099-B footers (where Form code, Keep for your records, and www.irs.gov/Form... are separate horizontal segments!) -> 1 instance each!
    const official1099rSegPg: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 120, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: 'Form', x: 405, y: 96, w: 22, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: '1099-R', x: 431, y: 96, w: 38, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: 'Form', x: 50, y: 362, w: 22, h: 9, fontSize: 9, page: 0, tokenIndex: 2 },
        { str: '1099-R', x: 76, y: 362, w: 36, h: 9, fontSize: 9, page: 0, tokenIndex: 3 },
        { str: 'www.irs.gov/Form1099R', x: 217, y: 362, w: 96, h: 8, fontSize: 8, page: 0, tokenIndex: 4 },
        { str: 'Department of the Treasury - Internal Revenue Service', x: 406, y: 362, w: 180, h: 8, fontSize: 8, page: 0, tokenIndex: 5 },
      ],
    };
    expect(detectPageFormInstances([official1099rSegPg])).toHaveLength(1);

    const official1099bSegPg: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 120, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: 'Form', x: 435, y: 69, w: 22, h: 10, fontSize: 10, page: 0, tokenIndex: 0 },
        { str: '1099-B', x: 461, y: 69, w: 38, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: 'Form', x: 50, y: 374, w: 22, h: 9, fontSize: 9, page: 0, tokenIndex: 2 },
        { str: '1099-B', x: 76, y: 374, w: 36, h: 9, fontSize: 9, page: 0, tokenIndex: 3 },
        { str: '(Keep for your records)', x: 183, y: 374, w: 90, h: 8, fontSize: 8, page: 0, tokenIndex: 4 },
        { str: 'www.irs.gov/Form1099B', x: 310, y: 374, w: 96, h: 8, fontSize: 8, page: 0, tokenIndex: 5 },
      ],
    };
    expect(detectPageFormInstances([official1099bSegPg])).toHaveLength(1);

    // Staggered 2-up bottom-titled 1099-INT (45pt & 60pt vertical offset, WITH horizontal column isolation & 1-to-1 floor enforcement)!
    for (const rightY of [145, 160] as const) {
      const staggered2Up: PageData = {
        pageIndex: 0, width: 612, height: 792, rawCharCount: 100, isImageOnly: false, ocrUsed: false,
        tokens: [
          { str: 'RECIPIENT\u2019S TIN', x: 66, y: 60, w: 72, h: 8, fontSize: 8, page: 0, tokenIndex: 0 },
          { str: 'Form', x: 66, y: 100, w: 22, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
          { str: '1099-INT', x: 92, y: 100, w: 46, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
          { str: 'RECIPIENT\u2019S TIN', x: 366, y: 120, w: 72, h: 8, fontSize: 8, page: 0, tokenIndex: 3 },
          { str: 'Form', x: 366, y: rightY, w: 22, h: 10, fontSize: 10, page: 0, tokenIndex: 4 },
          { str: '1099-INT', x: 392, y: rightY, w: 46, h: 10, fontSize: 10, page: 0, tokenIndex: 5 },
          { str: '(Rev. April 2025)', x: 442, y: rightY, w: 68, h: 10, fontSize: 10, page: 0, tokenIndex: 6 },
        ],
      };
      const stInsts = detectPageFormInstances([staggered2Up]);
      expect(stInsts, `staggered 2-up rightY=${rightY}`).toHaveLength(2);
      // Both staggered columns MUST have distinct non-overlapping horizontal bounds (xMin/xMax)!
      expect(stInsts[0]?.xMax).toBeLessThanOrEqual(stInsts[1]?.xMin ?? 0);
      // A mask in column 1 ONLY MUST NOT satisfy column 2's identifier floor!
      const misses = evaluateFormMinimums(
        stInsts,
        [
          { id: 'b1', page: 0, category: 'SSN', bbox: { x: 80, y: 70, w: 50, h: 10 }, normalizedBBox: { x: 0.13, y: 0.09, w: 0.08, h: 0.01 }, confidence: 1, source: 'pattern' },
          { id: 'b2', page: 0, category: 'NAME', bbox: { x: 80, y: 82, w: 50, h: 10 }, normalizedBBox: { x: 0.13, y: 0.1, w: 0.08, h: 0.01 }, confidence: 1, source: 'ner' },
          { id: 'b3', page: 0, category: 'STREET_ADDRESS', bbox: { x: 80, y: 92, w: 50, h: 10 }, normalizedBBox: { x: 0.13, y: 0.12, w: 0.08, h: 0.01 }, confidence: 1, source: 'spatial' },
        ],
        ['1099-INT'],
        { SSN: 1, ITIN: 0, EIN: 0, NAME: 1, STREET_ADDRESS: 1, DOB: 0, PHONE: 0, EMAIL: 0, ACCOUNT_NUMBER: 0, BARCODE: 0 },
      );
      expect(misses.length, `rightY=${rightY} column 2 MUST still report missing identifiers`).toBeGreaterThanOrEqual(1);
    }

    // Mirrored right-to-left staggered bottom-titled 1099-INT with separate "Keep for your records" segment -> MUST stay 2 instances!
    const mirroredStaggered: PageData = {
      pageIndex: 0, width: 612, height: 792, rawCharCount: 120, isImageOnly: false, ocrUsed: false,
      tokens: [
        { str: 'RECIPIENT\u2019S TIN', x: 366, y: 60, w: 72, h: 8, fontSize: 8, page: 0, tokenIndex: 0 },
        { str: 'Form', x: 366, y: 100, w: 22, h: 10, fontSize: 10, page: 0, tokenIndex: 1 },
        { str: '1099-INT', x: 392, y: 100, w: 46, h: 10, fontSize: 10, page: 0, tokenIndex: 2 },
        { str: 'RECIPIENT\u2019S TIN', x: 66, y: 200, w: 72, h: 8, fontSize: 8, page: 0, tokenIndex: 3 },
        { str: 'Form', x: 66, y: 240, w: 22, h: 10, fontSize: 10, page: 0, tokenIndex: 4 },
        { str: '1099-INT', x: 92, y: 240, w: 46, h: 10, fontSize: 10, page: 0, tokenIndex: 5 },
        { str: '(Keep for your records)', x: 260, y: 240, w: 96, h: 8, fontSize: 8, page: 0, tokenIndex: 6 },
      ],
    };
    expect(detectPageFormInstances([mirroredStaggered])).toHaveLength(2);
  });

  it('P1-06: disabled ink check alongside a fidelity drop MUST STILL withhold with ZERO bytes (no preview leak!)', async () => {
    const pdf = new NodePdfJsAdapter();
    const canvas = await NodeCanvasAdapter.create();
    const ner = createCanaryPassMockNer();
    const mockOcr = { recognizePage: async () => [{ text: 'Summary', confidence: 99, x0: 10, y0: 10, x1: 80, y1: 30 }] };

    // Document with a near-white hidden name + a faint dollar value that triggers PROTECTED_TOKEN_DROPPED (fidelity review!)
    const bytes = await buildLinesPdf([
      { text: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 42, size: 12 },
      { text: "a Employee's social security number: 900-00-1234", x: 40, y: 80, size: 10 },
      { text: "e Employee's name: ALEXANDER J VANCE", x: 40, y: 100, size: 10 },
      { text: '742 EVERGREEN TERRACE', x: 40, y: 116, size: 10 },
      { text: 'SAN FRANCISCO, CA 94105', x: 40, y: 132, size: 10 },
      { text: '1 Wages: $120,000.00', x: 40, y: 170, size: 10 },
      // Faint dollar value dropped by ink check -> causes fidelity review (PROTECTED_TOKEN_DROPPED)
      { text: '$999.00', x: 260, y: 170, size: 10, gray: 0.94 },
      // Hidden near-white PII that checkInk: false would leave in the text layer!
      { text: 'Patient of Doctor Hartley Winslow', x: 40, y: 300, size: 10, gray: 0.99 },
    ]);

    // Pass checkInk: false dynamically (simulating JS caller) AND manual occlusion to force fidelity miss
    const res = await redactPdf(
      bytes,
      { pdf, canvas, ocr: mockOcr, ner },
      {
        ocrMode: 'never',
        enableNer: true,
        verifyOutputPixels: true,
        manualBoxes: [{
          id: 'occ_1',
          page: 0,
          category: 'NAME',
          bbox: { x: 80, y: 162, w: 70, h: 16 },
          confidence: 1,
          source: 'manual',
          tokenIndices: [],
        }],
        ...({ checkInk: false } as Record<string, unknown>),
      },
    );
    // Even if a fidelity drop occurred, a hidden name MUST NEVER leak into a released preview!
    if (!res.withheld) {
      expect(res.redactedText).not.toContain('Hartley Winslow');
    } else {
      expect(res.pdfBytes.byteLength).toBe(0);
    }
    // Specifically verify P1-06: checkInk: false cannot produce privacyUncertain: false preview!
    if (res.verdict === 'review') {
      expect(res.redactedText).not.toContain('Hartley Winslow');
    }
  }, 60_000);

  it('P1-05: zero-confidence output OCR on a non-blank page MUST mark page unverified (never pass)', async () => {
    const canvas = await NodeCanvasAdapter.create();
    const surf = canvas.createSurface(200, 100);
    const zeroConfOcr = {
      async recognizePage() {
        return [{ text: 'Summary', x0: 10, y0: 10, x1: 80, y1: 25, confidence: 0 }];
      },
    };
    const res = await auditOutputPixels(
      [{ pageIndex: 0, surface: surf, pageWidth: 200, pageHeight: 100, scaleX: 1, scaleY: 1, dpi: 200 }],
      zeroConfOcr,
      { redactEin: false, expectedPageCount: 1 },
    );
    surf.dispose?.();
    expect(res.unverifiedPages, 'Zero-confidence output OCR MUST mark page unverified').toContain(0);
  });

  it('REDACT-S4 PrivacyClear, Release union & worker polish (#698) + CLI P2-01 stale-TXT check', async () => {
    const pdf = new NodePdfJsAdapter();
    const canvas = await NodeCanvasAdapter.create();
    const ner = createCanaryPassMockNer();
    const mockOcr = { recognizePage: async () => [{ text: 'Summary', confidence: 99, x0: 10, y0: 10, x1: 80, y1: 30 }] };

    const bytes = await buildLinesPdf([
      { text: 'Form W-2 Wage and Tax Statement 2025', x: 40, y: 42, size: 12 },
      { text: "a Employee's social security number: 900-00-1234", x: 40, y: 80, size: 10 },
      { text: "e Employee's name: ALEXANDER J VANCE", x: 40, y: 100, size: 10 },
      { text: '742 EVERGREEN TERRACE', x: 40, y: 116, size: 10 },
      { text: 'SAN FRANCISCO, CA 94105', x: 40, y: 132, size: 10 },
      { text: '1 Wages: $120,000.00', x: 40, y: 170, size: 10 },
    ]);

    // 1. Verified result carries unforgeable PrivacyClear; withheld result has ZERO byte/preview properties!
    const ver = await redactPdf(bytes, { pdf, canvas, ocr: mockOcr, ner }, { ocrMode: 'never' });
    expect(ver.verdict).toBe('verified');
    if (ver.verdict !== 'verified') throw new Error('expected verified');
    expect(PrivacyClear.is(ver.privacy)).toBe(true);
    expect(PrivacyClear.is(Object.create(PrivacyClear.prototype))).toBe(false);
    const relVer = sealRelease(ver);
    expect(relVer.verdict).toBe('verified');
    if (relVer.verdict === 'verified') expect(PrivacyClear.is(relVer.privacy)).toBe(true);
    // Opus P2: PrivacyClear bound to one PDF payload CANNOT authorize different bytes!
    expect(() => sealRelease({ ...ver, pdf: new Uint8Array([1, 2, 3, 4]) })).toThrow(TypeError);
    // Round-4 Codex P1-6: sealRelease MUST reject substituted auditedText!
    expect(() => sealRelease({ ...ver, auditedText: 'UNRELATED TEXT' })).toThrow(TypeError);
    // Round-3 Codex P1-4: PrivacyClear minted for a fidelity-review preview CANNOT authorize a 'verified' release!
    const fidRev = await redactPdf(bytes, { pdf, canvas, ocr: mockOcr, ner }, {
      ocrMode: 'never',
      manualBoxes: [{ id: 'occ_fid', page: 0, category: 'NAME', bbox: { x: 80, y: 162, w: 70, h: 16 }, confidence: 1, source: 'manual', tokenIndices: [] }],
    });
    expect(fidRev.verdict).toBe('review');
    if (fidRev.verdict === 'review' && !fidRev.privacyUncertain) {
      expect(() => sealRelease({ ...ver, pdf: fidRev.previewPdf, privacy: fidRev.privacy })).toThrow(TypeError);
    }

    const rev = await redactPdf(bytes, { pdf, canvas, ocr: mockOcr, ner }, { ocrMode: 'never', enableNer: false });
    expect(rev.verdict).toBe('review');
    expect(rev.withheld).toBe(true);
    const relWithheld = sealRelease(rev);
    expect(relWithheld.verdict).toBe('withheld');
    expect('pdf' in relWithheld).toBe(false);
    expect('previewPdf' in relWithheld).toBe(false);
    expect('pdfBytes' in relWithheld).toBe(false);

    // Worker protocol refuses previews on withheld outcome even if caller passes preview buffers
    const fakePng = new Uint8Array([137, 80, 78, 71]).buffer;
    const { message, transferables } = buildRedactWorkerResponse('job-1', rev, {
      beforePreviewPngs: [fakePng],
      afterPreviewPngs: [fakePng],
    });
    expect(message.type).toBe('review');
    if (message.type === 'review') {
      expect(message.privacyUncertain).toBe(true);
      expect('pdfBytes' in message).toBe(false);
      expect('afterPreviewPngs' in message).toBe(false);
      expect('beforePreviewPngs' in message).toBe(false);
      expect(transferables).toHaveLength(0);
    }

    // 2. Worker polish invariants (#698): verify all 4 invariants directly in src/browser/workerEntry.ts
    const workerSrc = readFileSync(resolve(import.meta.dirname, '../src/browser/workerEntry.ts'), 'utf8');
    // (a) Superseded jobId invalidated at start of handleRedact
    expect(workerSrc).toMatch(/async function handleRedact[\s\S]{0,200}storedJobs\.delete\(jobId\)/);
    // (b) imageDecodeFailed rejected before toPngBytes()
    expect(workerSrc).toMatch(/if \(rendered\.imageDecodeFailed === true\)[\s\S]{0,120}throw new Error/);
    // (c) Initial previews staged BEFORE storedJobs.set
    const stageIdx = workerSrc.indexOf('await renderSinglePreview(outBytes, 0)');
    const setIdx = workerSrc.indexOf('storedJobs.set(jobId,');
    expect(stageIdx).toBeGreaterThan(0);
    expect(setIdx).toBeGreaterThan(stageIdx);
    // (d) Neutral burn progress message (never claims "burned cleanly" before audit completes)
    expect(workerSrc).not.toMatch(/postProgress\([^)]*'burn'[^)]*burned\s+cleanly/i);

    // 3. CLI P2-01: stale --text-out file triggers staleOutputPresent warning/error when export is withheld!
    const tmp = mkdtempSync(join(tmpdir(), 'redact-p201-'));
    try {
      const inPdf = join(tmp, 'in.pdf');
      const outPdf = join(tmp, 'out.pdf');
      const outTxt = join(tmp, 'out.txt');
      writeFileSync(inPdf, bytes);
      writeFileSync(outTxt, 'STALE PREVIOUS TEXT');
      const outLines: string[] = [];
      const errLines: string[] = [];
      const code = await runCli(
        [inPdf, '-o', outPdf, '--text-out', outTxt, '--force', '--report-json', '--no-ner', '--ocr', 'never'],
        { writeOut: (s) => outLines.push(s), writeErr: (s) => errLines.push(s) },
      );
      expect(code).not.toBe(0);
      expect(readFileSync(outTxt, 'utf8')).toBe('STALE PREVIOUS TEXT');
      const reportJson = JSON.parse(outLines.join('')) as { readonly staleOutputPresent?: boolean };
      expect(reportJson.staleOutputPresent).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);
});

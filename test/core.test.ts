import { bboxExpand, bboxUnion } from '../src/core/geometry.ts';
import { describe, expect, it } from 'vitest';
import { NodeOnnxNerAdapter, resolveModelPaths } from '../src/cli/onnxAdapter.ts';
import {
  asRasterBBox,
  asUprightBBox,
  estimatePageSkewDegrees,
  rotateBBoxToUpright,
  splitRawTextItemsToWordTokens,
  unrotateBBoxFromUpright,
} from '../src/core/geometry.ts';
import { detectNerSpans, titleCaseAllCapsLinePreserveLength } from '../src/core/ner.ts';
import { detectPatternSpans, isValidAbaRouting } from '../src/core/patterns.ts';
import { expandTiltedOcrNames, propagateDocumentWide, recoverNamesAboveStreetAddresses, recoverStreetAddressesBelowNames } from '../src/core/propagate.ts';
import {
  detectProtectedSpans,
  enforceZeroCorruption,
  isFinancialInstitutionText,
  isValidCusip,
} from '../src/core/protect.ts';
import { collectIssuerOwnedTokenIndices, detectFormTypes, detectSpatialSpans, inspectSpatialFields } from '../src/core/spatial.ts';
import { UnigramTokenizer } from '../src/core/tokenizer.ts';
import type { PageData, RedactionSpan } from '../src/core/types.ts';

function makePageFromLines(
  lines: readonly { readonly text: string; readonly x: number; readonly y: number }[],
  pageIndex = 0,
  ocrUsed = false,
): PageData {
  const raw = lines.map((l) => ({
    str: l.text,
    x: l.x,
    y: l.y,
    w: l.text.length * 6,
    h: 11,
    fontSize: 10,
  }));
  const tokens = splitRawTextItemsToWordTokens(raw, pageIndex);
  const rawCharCount = tokens.reduce((acc, t) => acc + t.str.length, 0);
  return {
    pageIndex,
    width: 612,
    height: 792,
    tokens,
    rawCharCount,
    isImageOnly: ocrUsed,
    ocrUsed,
  };
}

describe('protect.ts Zero-Corruption guard', () => {
  it('validates real CUSIPs and protects dollars, shares, dates, state codes, W-2 codes, and brokerages without matching lone surnames', () => {
    expect(isValidCusip('037833100')).toBe(true);
    expect(isValidCusip('594918104')).toBe(true);
    expect(isValidCusip('67066G104')).toBe(true);
    expect(isValidCusip('037833101')).toBe(false);
    expect(isFinancialInstitutionText('Charles Schwab & Co.')).toBe(true);
    expect(isFinancialInstitutionText('Edward Jones')).toBe(true);
    expect(isFinancialInstitutionText('Morgan Stanley')).toBe(true);
    expect(isFinancialInstitutionText('Raymond James')).toBe(true);
    // RC-2 regression: lone surname "Morgan" or "Casey Morgan" must NOT match "Morgan Stanley".
    expect(isFinancialInstitutionText('Morgan')).toBe(false);
    expect(isFinancialInstitutionText('Casey Morgan')).toBe(false);
    expect(isFinancialInstitutionText('ALEXANDER J VANCE')).toBe(false);

    const page = makePageFromLines([
      { text: 'Charles Schwab Form 1099-B', x: 40, y: 40 },
      { text: 'AAPL 67066G104 125.5000 01/15/2025 $28,450.25 14.5% CA NY RSU CASDI', x: 40, y: 80 },
    ]);
    const prot = detectProtectedSpans(page);
    const kinds = new Set(prot.map((p) => p.kind));
    expect(kinds.has('FINANCIAL_INSTITUTION')).toBe(true);
    expect(kinds.has('IRS_FORM_LABEL')).toBe(true);
    expect(kinds.has('CUSIP')).toBe(true);
    // Global all-digit check-digit CUSIP exemption is deleted in v0.4.0 (~10% bare SSN collision)
    const allDigitPage = makePageFromLines([
      { text: 'AAPL 037833100 125.5000 $28,450.25', x: 40, y: 80 },
    ]);
    expect(detectProtectedSpans(allDigitPage).some((p) => p.kind === 'CUSIP')).toBe(false);
    expect(kinds.has('SHARE_COUNT')).toBe(true);
    expect(kinds.has('TRADE_DATE')).toBe(true);
    expect(kinds.has('DOLLAR')).toBe(true);
    expect(kinds.has('PERCENTAGE')).toBe(true);
    expect(kinds.has('US_STATE')).toBe(true);
    expect(kinds.has('W2_CODE')).toBe(true);
  });

  it('rejects candidates overlapping protected dollar amounts, trims US state codes, and drops bare trailing ZIPs (RC-4)', () => {
    const page = makePageFromLines([
      { text: '742 Evergreen Terrace, CA 94105', x: 40, y: 80 },
      { text: '$185,400.00', x: 40, y: 110 },
    ]);
    const prot = detectProtectedSpans(page);
    const addrTokens = page.tokens.filter((t) => t.y === 80);
    const dollarToken = page.tokens.find((t) => t.str === '$185,400.00')!;

    const candidates: RedactionSpan[] = [
      {
        id: 'c_addr',
        page: 0,
        category: 'STREET_ADDRESS',
        bbox: { x: 40, y: 80, w: 186, h: 11 },
        confidence: 0.9,
        source: 'ner',
        tokenIndices: addrTokens.map((t) => t.tokenIndex),
        value: '742 Evergreen Terrace, CA 94105',
      },
      {
        id: 'c_dollar',
        page: 0,
        category: 'ACCOUNT_NUMBER',
        bbox: { x: dollarToken.x, y: dollarToken.y, w: dollarToken.w, h: dollarToken.h },
        confidence: 0.8,
        source: 'pattern',
        tokenIndices: [dollarToken.tokenIndex],
        value: '$185,400.00',
      },
    ];

    const res = enforceZeroCorruption(candidates, prot, new Map([[0, page.tokens]]));
    expect(res.rejectedCount).toBe(1);
    expect(res.accepted.every((s) => s.id !== 'c_dollar')).toBe(true);
    const caToken = page.tokens.find((t) => t.str === 'CA')!;
    const zipToken = page.tokens.find((t) => t.str === '94105')!;
    for (const s of res.accepted) {
      expect(s.tokenIndices).not.toContain(caToken.tokenIndex);
      expect(s.tokenIndices).not.toContain(zipToken.tokenIndex);
    }
    const streetToken = page.tokens.find((t) => t.str === 'Evergreen')!;
    expect(res.accepted.some((s) => s.tokenIndices.includes(streetToken.tokenIndex))).toBe(true);
  });
});

describe('patterns.ts deterministic recognizers (incl. RC-5 OCR tolerances)', () => {
  it('detects synthetic SSNs, ITINs, masked SSNs, emails, phones, ABA routing, structured & OCR-split accounts, and OCR SSN slips', () => {
    expect(isValidAbaRouting('021000021')).toBe(true);
    expect(isValidAbaRouting('021000022')).toBe(false);

    const page = makePageFromLines([
      { text: 'SSN 000-12-3456 and 666-34-5678 and 900-00-1234 and XXX-XX-7890', x: 40, y: 40 },
      { text: 'ITIN 900-70-4321 Employer EIN 12-3456789', x: 40, y: 60 },
      { text: 'DOB: 04/12/1988 Trade Date: 01/15/2025', x: 40, y: 80 },
      { text: 'Routing: 021000021 Account Number: 8421-9034 Account: XXXX-4821', x: 40, y: 100 },
      { text: 'PE-8008-RSU CHK-407-0101 MIF-407-0202', x: 40, y: 120 },
      { text: 'alex.vance@example.test (415) 555-0192', x: 40, y: 140 },
    ]);

    const defaultSpans = detectPatternSpans(page, { redactEin: false });
    const cats = defaultSpans.map((s) => s.category);
    expect(cats.filter((c) => c === 'SSN').length).toBe(4);
    expect(cats.filter((c) => c === 'ITIN').length).toBe(1);
    expect(cats.filter((c) => c === 'EIN').length).toBe(0);
    expect(cats.filter((c) => c === 'DOB').length).toBe(1);
    expect(cats.filter((c) => c === 'ACCOUNT_NUMBER').length).toBe(6);
    expect(cats.filter((c) => c === 'EMAIL').length).toBe(1);
    expect(cats.filter((c) => c === 'PHONE').length).toBe(1);

    const withEin = detectPatternSpans(page, { redactEin: true });
    expect(withEin.filter((s) => s.category === 'EIN').length).toBe(1);

    // RC-5a & RC-5c: OCR 3-3-4 SSN slip & interior-space split account ID
    const ocrPage = makePageFromLines(
      [
        { text: 'SSN: 000-004-1004', x: 40, y: 40 },
        { text: 'Account: SRB-101 0-2025', x: 40, y: 60 },
      ],
      0,
      true,
    );
    const ocrSpans = detectPatternSpans(ocrPage, { redactEin: false });
    expect(ocrSpans.some((s) => s.category === 'SSN' && s.value === '000-004-1004')).toBe(true);
    expect(ocrSpans.some((s) => s.category === 'ACCOUNT_NUMBER' && s.value === 'SRB-101 0-2025')).toBe(true);
  });
});

describe('spatial.ts + propagate.ts + geometry.ts (RC-1, RC-2, RC-3, RC-5)', () => {
  it('handles joint "&" names (RC-1), inline Recipient/Taxpayer/Account names (RC-2/5c), and street-anchored name recovery (RC-5b)', () => {
    const page = makePageFromLines([
      { text: 'Recipient: Sam & Taylor Chen   SSN: 000-08-1008', x: 40, y: 40 },
      { text: 'Recipient: Casey Morgan   SSN: 000-15-3015', x: 40, y: 60 },
      { text: 'Taxpayer: Elena Rostova | TIN: 000-08-8008', x: 40, y: 80 },
      { text: 'Account: Sam Chen SSN: 000-08-1008', x: 40, y: 100 },
      { text: '+ | Jordan Blake $0.00', x: 40, y: 200 },
      { text: '410 Terry Ave N', x: 40, y: 214 },
    ]);

    const spatial = detectSpatialSpans(page, { redactEin: false });
    const names = spatial.filter((s) => s.category === 'NAME').map((s) => s.value);
    expect(names).toContain('Sam & Taylor Chen');
    expect(names).toContain('Casey Morgan');
    expect(names).toContain('Elena Rostova');
    expect(names).toContain('Sam Chen');

    const addrTokens = page.tokens.filter((t) => t.y === 214);
    const seedWithAddr: RedactionSpan[] = [
      ...spatial,
      {
        id: 'addr_seed',
        page: 0,
        category: 'STREET_ADDRESS',
        bbox: { x: 40, y: 214, w: 90, h: 11 },
        confidence: 0.9,
        source: 'ner',
        tokenIndices: addrTokens.map((t) => t.tokenIndex),
        value: '410 Terry Ave N',
      },
    ];
    const issuerSet = collectIssuerOwnedTokenIndices(page, false);
    const recovered = recoverNamesAboveStreetAddresses(page, seedWithAddr, issuerSet);
    expect(recovered.some((s) => s.category === 'NAME' && s.value === 'Jordan Blake')).toBe(true);
  });

  it('propagates adjacent multi-token names across pages without scrubbing "Bond" in a securities table', () => {
    const p1 = makePageFromLines(
      [
        { text: "RECIPIENT'S name", x: 40, y: 60 },
        { text: 'ROSE BOND', x: 40, y: 76 },
        { text: '118 OAK RIDGE LANE', x: 40, y: 92 },
        { text: 'NEW YORK, NY 10001', x: 40, y: 108 },
      ],
      0,
    );
    const p2 = makePageFromLines(
      [
        { text: 'ROSE BOND', x: 40, y: 40 },
        { text: 'US Treasury Bond Fund $1,250.00', x: 40, y: 90 },
      ],
      1,
    );

    const seed = detectSpatialSpans(p1, { redactEin: false });
    expect(seed.some((s) => s.category === 'NAME' && s.value === 'ROSE BOND')).toBe(true);
    expect(seed.some((s) => s.category === 'STREET_ADDRESS' && s.value === '118 OAK RIDGE LANE')).toBe(true);

    const propagated = propagateDocumentWide([p1, p2], seed);
    expect(propagated.some((s) => s.page === 1 && s.category === 'NAME' && s.value === 'ROSE BOND')).toBe(true);
    expect(propagated.some((s) => s.page === 1 && s.value === 'Bond')).toBe(false);
  });

  it('maps rotated upright bboxes back to original page coordinates cleanly for 0/90/180/270 deg (RC-3)', () => {
    const origW = 612;
    const origH = 792;
    const sample = asUprightBBox({ x: 50, y: 100, w: 120, h: 14 });
    const b0 = unrotateBBoxFromUpright(sample, origW, origH, 0);
    expect(b0).toEqual({ x: 50, y: 100, w: 120, h: 14 });

    const b180 = unrotateBBoxFromUpright(sample, origW, origH, 180);
    expect(b180).toEqual({ x: origW - 170, y: origH - 114, w: 120, h: 14 });

    const b90 = unrotateBBoxFromUpright(sample, origW, origH, 90);
    expect(b90).toEqual({ x: 100, y: origH - 170, w: 14, h: 120 });

    const b270 = unrotateBBoxFromUpright(sample, origW, origH, 270);
    expect(b270).toEqual({ x: origW - 114, y: 50, w: 14, h: 120 });

    // Roundtrip: RasterBBox -> UprightBBox -> RasterBBox is exact identity for all 4 orientations.
    const raw = asRasterBBox({ x: 42, y: 672, w: 90, h: 60 });
    for (const deg of [0, 90, 180, 270] as const) {
      expect(unrotateBBoxFromUpright(rotateBBoxToUpright(raw, origW, origH, deg), origW, origH, deg)).toEqual(raw);
    }
  });
});

describe('tokenizer.ts and ner.ts with Mozilla/smart-pii-redactor-v1-onnx', () => {
  it('preserves 1:1 char length when title-casing ALL-CAPS lines', () => {
    const raw = 'ALEXANDER J VANCE';
    const tc = titleCaseAllCapsLinePreserveLength(raw);
    expect(tc).toBe('Alexander J Vance');
    expect(tc.length).toBe(raw.length);
  });

  it(
    'runs live ONNX q4 NER on ALL-CAPS names/addresses while protecting brokerages & 1099-B rows',
    async () => {
      const paths = resolveModelPaths();
      expect(paths, 'Real Mozilla NER model must be provisioned (no conditional skip)').not.toBeNull();
      if (paths === null) throw new Error('missing NER model');

    const adapter = await NodeOnnxNerAdapter.load(paths.modelPath, paths.tokenizerPath);
    try {
      const tokenizer = new UnigramTokenizer(adapter.tokenizerJson, 256, 32);
      const windows = tokenizer.encodeWindows('Alexander J Vance lives at 742 Evergreen Terrace Apt 4B');
      expect(windows.length).toBe(1);
      expect(windows[0]!.seqLen).toBeGreaterThan(4);

      const page = makePageFromLines([
        { text: 'Charles Schwab Edward Jones Morgan Stanley Raymond James', x: 40, y: 40 },
        { text: 'ALEXANDER J VANCE', x: 40, y: 80 },
        { text: '742 EVERGREEN TERRACE APT 4B', x: 40, y: 96 },
        { text: 'AAPL 037833100 125.5000 01/15/2025 $28,450.25 CA', x: 40, y: 140 },
      ]);

      const nerSpans = await detectNerSpans(page, adapter, tokenizer);
      const values = nerSpans.map((s) => `${s.category}:${s.value}`);
      expect(nerSpans.some((s) => s.category === 'NAME' && (s.value ?? '').includes('ALEXANDER'))).toBe(true);
      expect(nerSpans.some((s) => s.category === 'STREET_ADDRESS' && (s.value ?? '').includes('EVERGREEN'))).toBe(true);
      for (const v of values) {
        expect(v).not.toMatch(/Schwab|Edward|Morgan|Raymond|037833100|28,450/);
      }
    } finally {
      await adapter.dispose();
    }
  });
});

describe('v3 regressions: Property: inline address, tilted OCR name/street recovery, and 2-pass RANSAC skew', () => {
  it('scrubs Property: street addresses on rental statements while ignoring Property Taxes dollar lines', () => {
    const page = makePageFromLines([
      { text: 'Property: 2910 Tennyson St, Denver, CO 80212', x: 40, y: 40 },
      { text: 'Property Taxes: ,000.00', x: 40, y: 60 },
    ]);
    const spans = detectSpatialSpans(page, { redactEin: false });
    expect(spans.some((s) => s.category === 'STREET_ADDRESS' && (s.value ?? '').includes('2910 Tennyson St'))).toBe(true);
    expect(spans.some((s) => (s.value ?? '').includes('5,000'))).toBe(false);
  });

  it('expands tilted 1-word OCR names and recovers street addresses directly below names', () => {
    const tokens = [
      { str: 'Morgan', x: 64, y: 302, w: 32, h: 9, fontSize: 9, page: 0, tokenIndex: 0 },
      { str: 'Ellis', x: 100, y: 299, w: 20, h: 9, fontSize: 9, page: 0, tokenIndex: 1 },
      { str: '820', x: 65, y: 314, w: 16, h: 9, fontSize: 9, page: 0, tokenIndex: 2 },
      { str: 'N', x: 84, y: 312, w: 7, h: 9, fontSize: 9, page: 0, tokenIndex: 3 },
      { str: 'Michigan', x: 94, y: 310, w: 36, h: 9, fontSize: 9, page: 0, tokenIndex: 4 },
      { str: 'Ave,', x: 133, y: 307, w: 18, h: 9, fontSize: 9, page: 0, tokenIndex: 5 },
      { str: 'IL', x: 160, y: 305, w: 10, h: 9, fontSize: 9, page: 0, tokenIndex: 6 },
    ];
    const page: PageData = { pageIndex: 0, width: 612, height: 792, tokens, rawCharCount: 30, isImageOnly: true, ocrUsed: true };
    const seed: RedactionSpan[] = [{
      id: 'seed_ellis',
      page: 0,
      category: 'NAME',
      bbox: { x: 100, y: 299, w: 20, h: 9 },
      confidence: 0.9,
      source: 'spatial',
      tokenIndices: [1],
      value: 'Ellis',
    }];
    const expanded = expandTiltedOcrNames(page, seed, new Set());
    expect(expanded.some((s) => s.category === 'NAME' && s.value === 'Morgan Ellis')).toBe(true);
    const streets = recoverStreetAddressesBelowNames(page, [...seed, ...expanded], new Set());
    expect(streets.some((s) => s.category === 'STREET_ADDRESS' && (s.value ?? '').includes('820 N Michigan Ave'))).toBe(true);
  });

  it('estimates 3.2 deg clockwise page tilt accurately via 2-pass RANSAC without firing on 0 deg pages', () => {
    const tiltedTokens = [];
    let idx = 0;
    const rad = (3.2 * Math.PI) / 180;
    for (let row = 0; row < 5; row += 1) {
      for (let col = 0; col < 6; col += 1) {
        const x = 40 + col * 55;
        const y = 80 + row * 35 + Math.tan(rad) * (x - 40);
        tiltedTokens.push({ str: 'WORD' + col, x, y, w: 30, h: 10, fontSize: 10, page: 0, tokenIndex: idx });
        idx += 1;
      }
    }
    const deg = estimatePageSkewDegrees(tiltedTokens);
    expect(deg).toBeGreaterThanOrEqual(3.0);
    expect(deg).toBeLessThanOrEqual(3.4);

    const flatTokens = tiltedTokens.map((t, i) => ({ ...t, y: 80 + Math.floor(i / 6) * 35 }));
    expect(estimatePageSkewDegrees(flatTokens)).toBe(0);
  });
});

describe('geometry bboxUnion and bboxExpand regression', () => {
  it('bboxExpand covers full height (y - pad .. y + h + pad) without truncating bottom half', () => {
    const out = bboxExpand({ x: 100, y: 70, w: 60, h: 10 }, 1.5, 612, 792);
    expect(out.x).toBeCloseTo(98.5);
    expect(out.y).toBeCloseTo(68.5);
    expect(out.w).toBeCloseTo(63);
    expect(out.h).toBeCloseTo(13);
  });

  it('bboxUnion covers full height of all member boxes', () => {
    const out = bboxUnion([
      { x: 10, y: 20, w: 30, h: 10 },
      { x: 10, y: 35, w: 40, h: 12 },
    ]);
    expect(out).toEqual({ x: 10, y: 20, w: 40, h: 27 });
  });
});

describe('Recipient columns', () => {
  it.each(['482 North Willow Road Unit 7', '482North Willow Road Unit 7', '482 North WillowRoad'])(
    'finds %s beside the name without absorbing another column', address => {
      const page = makePageFromLines([
        { text: 'Recipient: Robin Example', x: 20, y: 25 },
        { text: address, x: 225, y: 25 },
        { text: '$3,665.21', x: 490, y: 25 },
      ]);
      expect(detectSpatialSpans(page, { redactEin: false }).filter(s => s.category === 'STREET_ADDRESS'))
        .toMatchObject([{ value: address }]);
    },
  );

  it('recognizes RSU statements as forms with recipient floors', () => {
    const page = makePageFromLines([{ text: 'Restricted stock unit statement', x: 20, y: 12 }]);
    expect(detectFormTypes([page])).toEqual(['RSU supplement']);
  });

  it('flags a corrupted comb even if the adjacent amount contributes enough digits', () => {
    const page = makePageFromLines([
      { text: 'Recipient SSN', x: 20, y: 12 },
      { text: 'Proceeds', x: 220, y: 12 },
      { text: 'SSN0 0 0001 885,000', x: 20, y: 33 },
      { text: '$92.40', x: 250, y: 33 },
    ], 0, true);
    expect(inspectSpatialFields(page, { redactEin: false }).ambiguous).toBe(true);
    const damaged = makePageFromLines([
      { text: 'Payee TIN', x: 20, y: 12 },
      { text: 'Unclear', x: 20, y: 33 },
      { text: '1|2[0/4', x: 20, y: 54 },
    ], 0, true);
    expect(inspectSpatialFields({
      ...damaged, tokens: damaged.tokens.map(t => ({ ...t, recognitionConfidence: 25 })),
    }, { redactEin: false }).ambiguous).toBe(true);
  });

  it('detects a partial SSN in an aligned column when the header was unreadable', () => {
    const page = makePageFromLines(
      ['000-89-2001', '000-42-2002', '00-11-2003', '000-01-2004'].flatMap((text, i) => [
        { text, x: 34, y: 35 + i * 20 },
        { text: '$1,234.56', x: 200, y: 35 + i * 20 },
      ]), 0, true,
    );
    expect(inspectSpatialFields(page, { redactEin: false }).ambiguous).toBe(true);
  });

  it('keeps following the SSN column past the first rows beside money without touching neighboring CUSIPs', () => {
    const page = makePageFromLines([
      { text: 'Recipient SSN', x: 20, y: 12 },
      { text: 'Proceeds', x: 220, y: 12 },
      { text: 'CUSIP', x: 400, y: 12 },
      ...Array.from({ length: 16 }, (_, i) => [
        { text: i === 15 ? '0 0 0 8 9 6 7 8 9' : '000451234', x: 20, y: 32 + i * 18 },
        { text: '$5,679.10', x: 220, y: 32 + i * 18 },
        { text: '037833100', x: 400, y: 32 + i * 18 },
      ]).flat(),
    ], 0, true);
    const spans = detectSpatialSpans(page, { redactEin: false });
    const ids = spans.filter(s => s.category === 'SSN');
    expect(ids).toHaveLength(16);
    expect(ids.at(-1)?.value).toBe('0 0 0 8 9 6 7 8 9');
    expect(spans.every(s => s.bbox.x + s.bbox.w < 220)).toBe(true);
  });
});

it('redacts a single OCR word after a recipient label without taking the next field', () => {
  const page = makePageFromLines([
    { text: 'Form', x: 65, y: 29 },
    { text: 'Recipient: JORDANRIVERA', x: 20, y: 40 },
    { text: '$1,200.00', x: 250, y: 40 },
    { text: 'Recipient: SSN: 000-01-1234', x: 20, y: 70 },
  ], 0, true);
  const names = detectSpatialSpans(page, { redactEin: false }).filter(s => s.category === 'NAME');
  expect(names.map(s => s.value)).toEqual(['JORDANRIVERA']);
  expect(expandTiltedOcrNames(page, names, new Set())).toEqual([]);
});

it.each(['Recipientname:', 'Recipient name:'])('masks the value below OCR header %s without taking the next column', (label) => {
  const page = makePageFromLines([
    { text: label, x: 30, y: 50 },
    { text: 'Street address', x: 230, y: 50 },
    { text: 'Robin Sparrow', x: 30, y: 68 },
    { text: '$2,340.00', x: 30, y: 95 },
  ], 0, true);
  const names = detectSpatialSpans(page, { redactEin: false }).filter(s => s.category === 'NAME');
  expect(names.map(s => s.value)).toEqual(['Robin Sparrow']);
  const burned = { ...page, tokens: page.tokens.filter(t => t.y !== 68) };
  expect(detectSpatialSpans(burned, { redactEin: false }).filter(s => s.category === 'NAME')).toEqual([]);
});

it('preserves Street as a surname before a separate address label', () => {
  const page = makePageFromLines([
    { text: 'Recipient name: Alex Street', x: 30, y: 50 },
    { text: 'Address:', x: 230, y: 50 },
  ], 0, true);
  const names = detectSpatialSpans(page, { redactEin: false }).filter(s => s.category === 'NAME');
  expect(names.map(s => s.value)).toContain('Alex Street');
});

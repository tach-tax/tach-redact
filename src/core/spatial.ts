import { intersectRanges, selection, wholeToken } from './textGeometry.ts';
import {
  bboxFromToken,
  bboxUnion,
  groupTokensIntoLines,
  isInverted180Angle,
  readingGapBetweenTokens,
  type TextLine,
} from './geometry.ts';
import { confusableDigitView } from './ocrText.ts';
import { isPlausibleAccountValue, normalizeForPatternDetection } from './patterns.ts';
import {
  findMatchedFinancialBrandPhrase,
  hasLegalEntitySuffix,
  isAmbiguousBrandPhrase,
  isFinancialInstitutionText,
  isTaxFormBoilerplate,
} from './protect.ts';
import type { PageData, PageFormInstance, PageToken, RedactionCategory, RedactionSpan } from './types.ts';

export interface LineSegment {
  readonly lineIndex: number;
  readonly page: number;
  readonly x: number;
  readonly xEnd: number;
  readonly y: number;
  readonly h: number;
  readonly tokens: readonly PageToken[];
  readonly text: string;
  readonly nextSiblingX: number;
}

interface AnchorRule {
  readonly id: string;
  readonly category: RedactionCategory;
  readonly phrases: readonly string[];
  readonly isIssuerSide: boolean;
  readonly allowAddressBelow: boolean;
  readonly allowSingleWordName?: boolean;
  readonly multiRowColumn?: boolean;
}

const ANCHOR_RULES: readonly AnchorRule[] = [
  {
    id: 'employee_ssn',
    category: 'SSN',
    phrases: [
      'employee s social security number',
      'employees social security number',
      'employee s social security',
      'employees social security',
      'employee s ssn',
      'employees ssn',
      'employee s ssa number',
      'employees ssa number',
      'employee ssa number',
      'ssa number',
      'recipient s tin',
      'recipients tin',
      'recipient s identification number',
      'recipients identification number',
      'recipient s tax id',
      'participant s tin',
      'borrower s tin',
      'student s tin',
      'payee s tin',
      'partner s ssn or tin',
      'partner s identifying number',
      'shareholder s identifying number',
      'your social security number',
      'spouse s social security number',
      'beneficiary s ssn',
      'covered individual s ssn',
      'covered individuals ssn',
      'dependent s ssn',
      'taxpayer identification number',
      'social security number',
    ],
    isIssuerSide: false,
    allowAddressBelow: false,
    multiRowColumn: true,
  },
  {
    id: 'issuer_ein',
    category: 'EIN',
    phrases: [
      'employer identification number',
      'employer s ein',
      'employer s fed id number',
      'employers fed id number',
      'employer fed id number',
      'employer s fed id',
      'employers fed id',
      'employer fed id',
      'payer s tin',
      'payers tin',
      'payer s federal identification number',
      'filer s tin',
      'lender s tin',
      'partnership s employer identification number',
      'corporation s employer identification number',
    ],
    isIssuerSide: true,
    allowAddressBelow: false,
  },
  {
    id: 'recipient_first_name',
    category: 'NAME',
    phrases: [
      'your first name and middle initial',
      'if joint return spouse s first name and middle initial',
      'if joint return spouse s first name',
      'spouse s first name and middle initial',
      'spouse s first name',
      'spouses first name',
      'first name and middle initial',
      'first name',
    ],
    isIssuerSide: false,
    allowAddressBelow: false,
    allowSingleWordName: true,
    multiRowColumn: true,
  },
  {
    id: 'recipient_name',
    category: 'NAME',
    phrases: [
      'employee s first name and initial',
      'employees first name and initial',
      'employee s name',
      'employees name',
      'employee name',
      'name of employee',
      'recipient s name',
      'recipients name',
      'recipient name',
      'name of recipient',
      'payee s name',
      'payee name',
      'borrower s name',
      'borrower name',
      'student s name',
      'student name',
      'participant s name',
      'participant name',
      'partner s name',
      'partner name',
      'shareholder s name',
      'shareholder name',
      'name of taxpayer',
      'full name',
      'account holder',
      'account owner',
      'owner name',
      'taxpayer name',
      'spouse s name',
      'spouses name',
      'spouse name',
      'name of spouse',
      'co applicant name',
      'co borrower name',
      'joint owner',
      'joint holder',
      'beneficiary s name',
      'beneficiary name',
      'dependent s name',
      'dependents name',
      'dependent name',
      'name of dependent',
      'child s name',
      'qualifying child',
      'preparer s name',
      'preparers name',
      'paid preparer s name',
      'prepared for',
      'registration',
    ],
    isIssuerSide: false,
    allowAddressBelow: true,
    allowSingleWordName: true,
  },
  {
    id: 'table_person_name',
    category: 'NAME',
    phrases: [
      'covered individual s name',
      'covered individuals name',
      'covered individual name',
      'covered individuals',
      'dependents',
      'name of covered individual',
    ],
    isIssuerSide: false,
    allowAddressBelow: false,
    allowSingleWordName: false,
    multiRowColumn: true,
  },
  {
    id: 'recipient_last_name',
    category: 'NAME',
    phrases: [
      'last name',
      'your last name',
      'spouse s last name',
      'surname',
    ],
    isIssuerSide: false,
    allowAddressBelow: false,
    allowSingleWordName: true,
    multiRowColumn: true,
  },
  {
    id: 'issuer_name',
    category: 'NAME',
    phrases: [
      'employer s name address and zip code',
      'employers name address and zip code',
      'employer s name',
      'payer s name street address',
      'payers name street address',
      'payer s name',
      'payers name',
      'filer s name',
      'lender s name',
    ],
    isIssuerSide: true,
    allowAddressBelow: true,
  },
  {
    id: 'recipient_address',
    category: 'STREET_ADDRESS',
    phrases: [
      'street address including apt no',
      'street address',
      'recipient s street address',
      'employee s address',
      'mailing address',
      'home address',
      'residential address',
      'recipient address',
    ],
    isIssuerSide: false,
    allowAddressBelow: false,
  },
  {
    id: 'account_number',
    category: 'ACCOUNT_NUMBER',
    phrases: [
      'account number see instructions',
      'number see instructions',
      'account number',
      'account no',
      'account #',
      'acct number',
      'acct no',
      'acct #',
      'control number',
      'loan number',
      'policy number',
      'client id',
      'member id',
    ],
    isIssuerSide: false,
    allowAddressBelow: false,
    multiRowColumn: true,
  },
  {
    id: 'single_id_number',
    category: 'ACCOUNT_NUMBER',
    phrases: [
      'checking account',
      'savings account',
      'customer number',
      'customer no',
      'customer id',
      'driver s license',
      'drivers license',
      'driver license',
      'passport number',
      'passport no',
      'state id',
    ],
    isIssuerSide: false,
    allowAddressBelow: false,
    multiRowColumn: false,
  },
  {
    id: 'dob_anchor',
    category: 'DOB',
    phrases: [
      'covered individual s date of birth',
      'date of birth',
      'birth date',
      'birthdate',
      'dob',
    ],
    isIssuerSide: false,
    allowAddressBelow: false,
    multiRowColumn: true,
  },
];

const FORM_SIGNATURES: readonly { readonly label: string; readonly re: RegExp }[] = [
  {
    label: 'W-2',
    re: /\bform\s+w[-.\s]?2\b|\bw[-.]?2\b|wage\s+and\s+tax\s+statement|wage\s+and\s+tax\b[\s\S]{0,120}\bstatement/i,
  },
  { label: '1099-B', re: /\b1099-?b\b|proceeds\s+from\s+broker\s+and\s+barter/i },
  { label: '1099-DIV', re: /\b1099-?div\b|dividends\s+and\s+distributions/i },
  { label: '1099-INT', re: /\b1099-?int\b|interest\s+income/i },
  { label: '1099-NEC', re: /\b1099-?nec\b|nonemployee\s+compensation/i },
  { label: '1099-MISC', re: /\b1099-?misc\b|miscellaneous\s+information/i },
  { label: '1099-R', re: /\b1099-?r\b|distributions\s+from\s+pensions/i },
  { label: '1099-SA', re: /\b1099-?sa\b|distributions\s+from\s+an\s+hsa/i },
  { label: '1099-G', re: /\b1099-?g\b|certain\s+government\s+payments/i },
  { label: '1099-K', re: /\b1099-?k\b|payment\s+card\s+and\s+third\s+party/i },
  { label: '1099-DA', re: /\b1099-?da\b|digital\s+asset\s+proceeds/i },
  { label: '1098-T', re: /\b1098-?t\b|tuition\s+statement/i },
  { label: '1098-E', re: /\b1098-?e\b|student\s+loan\s+interest/i },
  { label: '1098', re: /\bform\s+1098\b|mortgage\s+interest\s+statement/i },
  { label: '1095-A', re: /\b1095-?a\b|health\s+insurance\s+marketplace\s+statement/i },
  { label: 'K-1', re: /\bschedule\s+k-?1\b/i },
  { label: 'RSU supplement', re: /\b(?:rsu|restricted stock unit)\s+(?:tax\s+)?(?:supplement|statement)\b/i },
  { label: '1040', re: /\bform\s+1040\b|u\.?s\.?\s+individual\s+income\s+tax\s+return/i },
  { label: 'BROKERAGE_STATEMENT', re: /\b(?:consolidated|composite)\s+(?:tax\s+)?statement\b|\bbrokerage\s+statement\b/i },
];

const UNAMBIGUOUS_CORPORATE_WORDS = new Set<string>([
  'incorporated', 'llc', 'llp', 'corp', 'corporation', 'company', 'ltd', 'limited', 'plc',
  'systems', 'technologies', 'technology', 'solutions', 'services', 'holdings',
  'partnership', 'university', 'college', 'hospital', 'department', 'agency',
  'investments', 'securities', 'brokerage', 'financial', 'clearing', 'payroll',
  'enterprises', 'industries', 'funds', 'logistics', 'cloud', 'tech', 'healthvault',
]);

export function isCorporateEntityText(text: string, isRecipientAnchored = false): boolean {
  if (hasLegalEntitySuffix(text, isRecipientAnchored)) return true;
  if (isRecipientAnchored) return false;
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 0);
  return words.some((w) => UNAMBIGUOUS_CORPORATE_WORDS.has(w));
}

export function detectFormTypesForPage(page: PageData): string[] {
  const found = new Set<string>();
  const pageText = page.tokens.map((t) => t.str).join(' ');
  for (const sig of FORM_SIGNATURES) {
    if (sig.re.test(pageText)) found.add(sig.label);
  }
  return [...found];
}

export function detectFormTypes(pages: readonly PageData[]): string[] {
  const found = new Set<string>();
  for (const page of pages) {
    for (const label of detectFormTypesForPage(page)) {
      found.add(label);
    }
  }
  return [...found];
}

const EXPLICIT_CONTINUATION_RE =
  /\b(?:form\s+[a-z0-9-]+\s*\(?\s*continued\s*\)?|continuation\s+(?:sheet|page|statement)|detail\s+for\s+(?:dividends|interest|proceeds)|supplemental\s+information)\b/i;
const FULL_FORM_START_HEADER_RE =
  /\b(?:wage\s+and\s+tax\s+statement|employee(?:'s|s)?\s+social\s+security\s+number|recipient(?:'s|s)?\s+tin|proceeds\s+from\s+broker|dividends\s+and\s+distributions|interest\s+income|u\.?s\.?\s+individual\s+income\s+tax\s+return)\b/i;

function detect1040ExpectedPersonRows(
  lines: readonly TextLine[],
): { readonly rows: readonly { readonly role: 'taxpayer' | 'spouse' | 'dependent'; readonly yMin: number; readonly yMax: number; readonly requireTin: boolean; readonly requireName?: boolean }[]; readonly isJoint: boolean } {
  const rows: { role: 'taxpayer' | 'spouse' | 'dependent'; yMin: number; yMax: number; readonly requireTin: boolean; readonly requireName?: boolean }[] = [];
  let isJoint = false;

  const isPopulatedDataLine = (line: TextLine | undefined): boolean => {
    if (line === undefined) return false;
    const t = line.text.trim();
    if (t.length < 2) return false;
    // Reject another header line (e.g. "If joint return, spouse's first name...", "Home address...", "Income", "Attach Form...")
    if (
      /\b(?:first\s*name|last\s*name|social\s+security|home\s+address|city,\s*town|dependents:|filing\s+status|wages,\s*salaries|total\s+income|digital\s+assets|attach\s+form|standard\s+deduction|sign\s+here|refund)\b/i.test(
        t,
      ) ||
      /^\s*(?:income|deductions|tax\s+and\s+credits|payments|refund|amount\s+you\s+owe)\s*$/i.test(t)
    ) {
      return false;
    }
    return /[A-Za-z0-9]/.test(t);
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const txt = line.text;

    if (/\byour\s+first\s+name\b/i.test(txt)) {
      const next = lines[i + 1];
      if (isPopulatedDataLine(next)) {
        rows.push({ role: 'taxpayer', yMin: next!.y - 2, yMax: next!.y + next!.h + 2, requireTin: true });
      }
    } else if (/\btaxpayer(?:'s|s)?\s+name\s*:/i.test(txt)) {
      // Allow inline taxpayer SSN on the same line OR immediately following line (before spouse/dependents/wages).
      const nextLine = lines[i + 1];
      const nextIsTaxpayerTin =
        nextLine !== undefined &&
        nextLine.y - (line.y + line.h) <= 28 &&
        !/\b(?:spouse|dependent|home\s+address|1a\s+wages|wages)\b/i.test(nextLine.text) &&
        /\b(?:ssn|social\s+security|tin)\b/i.test(nextLine.text);
      const yMax = nextIsTaxpayerTin ? nextLine!.y + nextLine!.h + 2 : line.y + line.h + 2;
      rows.push({ role: 'taxpayer', yMin: line.y - 2, yMax, requireTin: true });
    }

    if (/\bspouse(?:'s|s)?\s+(?:first\s+name|name)\b/i.test(txt)) {
      if (/\bspouse(?:'s|s)?\s+name\s*:\s*\S+/i.test(txt)) {
        isJoint = true;
        // Include an immediately following spouse SSN line (or generic "SSN: ..." line not belonging to
        // a dependent/taxpayer, or a 2-line "Spouse's social security number\n<value>" block) in the spouse band.
        const nextLine = lines[i + 1];
        const nextIsSpouseTin =
          nextLine !== undefined &&
          nextLine.y - (line.y + line.h) <= 28 &&
          !/\b(?:dependent|taxpayer|home\s+address|1a\s+wages|wages)\b/i.test(nextLine.text) &&
          (/\bspouse(?:'s|s)?\s+(?:ssn|social\s+security|tin)\b/i.test(nextLine.text) ||
            /^\s*(?:ssn|social\s+security(?:\s+(?:no\.?|number))?|tin)\s*[:#]/i.test(nextLine.text));
        let yMax = nextIsSpouseTin ? nextLine!.y + nextLine!.h + 2 : line.y + line.h + 2;
        if (nextIsSpouseTin && !/\d{4,}/.test(nextLine!.text)) {
          const valLine = lines[i + 2];
          if (
            valLine !== undefined &&
            valLine.y - (nextLine!.y + nextLine!.h) <= 28 &&
            !/\b(?:dependent|taxpayer|home\s+address|wages)\b/i.test(valLine.text) &&
            /\d{4,}/.test(valLine.text)
          ) {
            yMax = valLine.y + valLine.h + 2;
          }
        }
        rows.push({ role: 'spouse', yMin: line.y - 2, yMax, requireTin: true });
      } else {
        const next = lines[i + 1];
        if (isPopulatedDataLine(next)) {
          isJoint = true;
          rows.push({ role: 'spouse', yMin: next!.y - 2, yMax: next!.y + next!.h + 2, requireTin: true });
        }
      }
    }

    if (
      /\bfilling\s+status\s*:\s*married\s+filing\s+jointly\b/i.test(txt) ||
      /\bfiling\s+status\s*:\s*married\s+filing\s+jointly\b/i.test(txt) ||
      /\[[xX✓✔]\]\s*married\s+filing\s+jointly\b/i.test(txt) ||
      /^\s*married\s+filing\s+jointly\s*$/i.test(txt)
    ) {
      isJoint = true;
    }

    if (/\bdependent(?:'s|s)?\s+(?:ssn|social\s+security(?:\s+(?:no\.?|number))?|tin)\s*[:#]/i.test(txt)) {
      // Tag inline dependent SSN-only rows so dependent TINs can NEVER satisfy taxpayer/spouse minTins.
      rows.push({ role: 'dependent', yMin: line.y - 2, yMax: line.y + line.h + 2, requireTin: false, requireName: false });
    } else if (/\bdependents?\s*:/i.test(txt) || /\bdependent(?:'s|s)?\s+name\s*:/i.test(txt)) {
      if (/\bdependent(?:'s|s)?\s+name\s*:\s*\S+/i.test(txt)) {
        rows.push({ role: 'dependent', yMin: line.y - 2, yMax: line.y + line.h + 2, requireTin: false });
      } else {
        for (let k = i + 1; k < Math.min(lines.length, i + 6); k += 1) {
          const cand = lines[k]!;
          if (cand.y - lines[k - 1]!.y > Math.max(cand.h * 3, 30)) break;
          if (!isPopulatedDataLine(cand)) break;
          if (/^\s*\d{1,2}[a-z]?\s+[A-Za-z]/i.test(cand.text)) break;
          rows.push({ role: 'dependent', yMin: cand.y - 2, yMax: cand.y + cand.h + 2, requireTin: false });
        }
      }
    }
  }

  return { rows, isJoint };
}

export function detectPageFormInstances(pages: readonly PageData[]): PageFormInstance[] {
  const instances: PageFormInstance[] = [];
  let prevForms = new Set<string>();

  for (const page of pages) {
    const lines = groupTokensIntoLines(page.tokens);
    const pageText = page.tokens.map((t) => t.str).join(' ');

    // Locate vertical header anchors for each form signature on this page so BOTH distinct stacked forms
    // (e.g. W-2 + 1099-INT) AND repeated stacked instances of the same form (e.g. two W-2s on one page)
    // get independent vertical regions.
    const headerHits: { readonly label: string; readonly y: number }[] = [];
    const lastYByLabel = new Map<string, number>();
    const has1040OnPage = FORM_SIGNATURES.some((s) => s.label === '1040' && s.re.test(pageText));
    for (let li = 0; li < lines.length; li += 1) {
      const line = lines[li]!;
      for (const sig of FORM_SIGNATURES) {
        if (!sig.re.test(line.text)) continue;
        // Never treat instructional cross-references ("Attach Copy B of Form W-2", "Form(s) W-2", "See Form 1099-INT")
        // as standalone form instances on the page.
        if (
          /\b(?:attach\s+(?:copy|form)|retain\s+copy|copy\s+[a-z0-9]\s+of\s+form|form\(s\)\s*w-?2|total\s+amount\s+from\s+form|see\s+instructions\s+for\s+form)\b/i.test(
            line.text,
          )
        ) {
          continue;
        }
        const prevY = lastYByLabel.get(sig.label);
        if (prevY !== undefined) {
          if (Math.abs(line.y - prevY) < 72) continue;
          // Ignore trailing bare page-footer echoes of the same form (e.g. "Form W-2 2025" at bottom of page
          // with no subsequent body lines below it).
          const trailingBodyLines = lines.slice(li + 1).filter(
            (nl) =>
              nl.text.trim().length > 0 &&
              !/^\s*(?:page\s+\d+(?:\s+of\s+\d+)?|copy\s+[a-z0-9]\b|department\s+of\s+the\s+treasury|internal\s+revenue\s+service|cat\.\s*no\.|omb\s+no\.|for\s+privacy\s+act)/i.test(
                nl.text,
              ),
          );
          if (trailingBodyLines.length === 0) continue;
        }
        lastYByLabel.set(sig.label, line.y);
        headerHits.push({ label: sig.label, y: line.y });
      }
    }
    // Fallback for multi-line signatures (e.g. "Wage and Tax\nStatement")
    for (const label of detectFormTypesForPage(page)) {
      if (!lastYByLabel.has(label)) {
        if (label === 'W-2' && has1040OnPage && /\bform\(s\)\s*w-?2\b/i.test(pageText) && !/\bwage\s+and\s+tax\s+statement\b/i.test(pageText)) {
          continue;
        }
        lastYByLabel.set(label, 0);
        headerHits.push({ label, y: 0 });
      }
    }
    headerHits.sort((a, b) => a.y - b.y);

    // Group headers within 55pt vertically into one form region; split headers >= 55pt apart into
    // distinct vertical regions so a complete W-2 at top cannot satisfy a bare 1099-INT below.
    const regions: { labels: string[]; yStart: number }[] = [];
    for (const hit of headerHits) {
      const last = regions[regions.length - 1];
      if (last !== undefined && Math.abs(hit.y - last.yStart) < 55) {
        last.labels.push(hit.label);
      } else {
        regions.push({ labels: [hit.label], yStart: hit.y });
      }
    }

    if (regions.length === 0) {
      instances.push({ pageIndex: page.pageIndex, formTypes: [] });
      continue;
    }

    const pageFormTypes = headerHits.map((h) => h.label);
    const sharesPrevForm = pageFormTypes.length > 0 && pageFormTypes.every((f) => prevForms.has(f));
    // Continuation bypass applies ONLY on explicit continuation/detail sheets that do NOT start a
    // fresh form with its own primary header block (never generic "Page 2 of 2" or stray "continued").
    const isContinuationPage =
      page.pageIndex > 0 &&
      regions.length === 1 &&
      sharesPrevForm &&
      EXPLICIT_CONTINUATION_RE.test(pageText) &&
      !FULL_FORM_START_HEADER_RE.test(pageText);

    for (let ri = 0; ri < regions.length; ri += 1) {
      const reg = regions[ri]!;
      const nextReg = regions[ri + 1];
      const yMin = ri === 0 ? 0 : Math.max(0, reg.yStart - 10);
      const yMax = nextReg !== undefined ? Math.max(yMin + 10, nextReg.yStart - 6) : page.height;
      const regLines = lines.filter((l) => l.y + l.h >= yMin && l.y <= yMax);
      const has1040 = reg.labels.includes('1040');
      const f1040Meta = has1040 ? detect1040ExpectedPersonRows(regLines) : undefined;
      const minTins = f1040Meta?.isJoint ? 2 : undefined;

      instances.push({
        pageIndex: page.pageIndex,
        formTypes: reg.labels,
        ...(regions.length > 1 ? { yMin, yMax } : {}),
        ...(isContinuationPage ? { isContinuation: true } : {}),
        ...(minTins !== undefined ? { minTins } : {}),
        ...(f1040Meta !== undefined && f1040Meta.rows.length > 0 ? { expectedPersonRows: f1040Meta.rows } : {}),
      });
    }

    prevForms = new Set(pageFormTypes);
  }
  return instances;
}

function normLabel(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9#]+/g, ' ').replace(/\s+/g, ' ').trim();
}

const SEG_DOLLAR_RE = /^\(?[-+]?\$?\d{1,3}(?:,\d{3})+(?:\.\d{2,4})?\)?$|^\(?[-+]?\$\d+(?:\.\d{1,4})?\)?$/;
const SEG_DATE_RE = /^(?:\d{1,2}\/\d{1,2}\/\d{2,4}|\d{4}-\d{2}-\d{2}|VARIOUS)$/i;

export function isNumericOrTabularSegment(seg: LineSegment): boolean {
  let dollarOrDecimal = 0;
  let dateCount = 0;
  for (const tok of seg.tokens) {
    if (SEG_DOLLAR_RE.test(tok.str) || /^\d+\.\d{2,}$/.test(tok.str)) dollarOrDecimal += 1;
    if (SEG_DATE_RE.test(tok.str)) dateCount += 1;
  }
  return dollarOrDecimal >= 1 || dateCount >= 2;
}

/** Splits each visual line into horizontal box cells wherever tokens are separated by a wide column gap. */
export function splitLinesIntoSegments(lines: readonly TextLine[], pageWidth: number): LineSegment[] {
  const segments: LineSegment[] = [];
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx];
    if (line === undefined || line.tokens.length === 0) continue;
    const rawGroups: PageToken[][] = [];
    let current: PageToken[] = [];
    for (const tok of line.tokens) {
      const prev = current[current.length - 1];
      if (prev !== undefined) {
        const gap = readingGapBetweenTokens(prev, tok);
        const gapThreshold = Math.max(prev.fontSize * 1.8, 16);
        const distinctWidget =
          prev.widgetRect !== undefined &&
          tok.widgetRect !== undefined &&
          (prev.widgetRect.x !== tok.widgetRect.x || prev.widgetRect.y !== tok.widgetRect.y);
        if (gap > gapThreshold || distinctWidget) {
          rawGroups.push(current);
          current = [tok];
          continue;
        }
      }
      current.push(tok);
    }
    if (current.length > 0) rawGroups.push(current);

    for (let gIdx = 0; gIdx < rawGroups.length; gIdx += 1) {
      const grp = rawGroups[gIdx];
      if (grp === undefined || grp.length === 0) continue;
      const box = bboxUnion(grp.map(bboxFromToken));
      const nextGrp = rawGroups[gIdx + 1];
      const nextSiblingX = nextGrp !== undefined && nextGrp[0] !== undefined ? nextGrp[0].x : pageWidth;
      segments.push({
        lineIndex: lineIdx,
        page: line.page,
        x: box.x,
        xEnd: box.x + box.w,
        y: box.y,
        h: box.h,
        tokens: grp,
        text: grp.map((t) => t.str).join(' '),
        nextSiblingX,
      });
    }
  }
  return segments;
}

function matchAnchorRule(
  segText: string,
  ocrUsed = false,
): { readonly rule: AnchorRule; readonly matchedPhrase: string; readonly hasInlineColon: boolean } | null {
  const norm = normLabel(segText);
  if (norm.length < 3) return null;
  const paddedNorm = ` ${norm} `;
  for (const rule of ANCHOR_RULES) {
    for (const phrase of rule.phrases) {
      // Require word-boundary match so PII values containing short anchor words
      // (e.g. "DOBSON", "DOBBS", "1234 N DOBSON RD" containing "dob") are never treated as labels.
      const wordMatch = paddedNorm.includes(` ${phrase} `);
      const ocrGluedMatch = ocrUsed && phrase.length >= 10 && norm.includes(phrase);
      if (wordMatch || ocrGluedMatch) {
        // Allow up to 60 chars of slack so official IRS PAYER labels don't overflow by 1 char.
        if (norm.length > phrase.length + 60 && !segText.includes(':')) continue;
        return { rule, matchedPhrase: phrase, hasInlineColon: segText.includes(':') };
      }
    }
  }
  if (ocrUsed && /\b(?:employee|recipient)\s*s?\s+[a-z]{3,6}\s+(?:street\s+)?address\b/.test(norm)) {
    const recipRule = ANCHOR_RULES.find((r) => r.id === 'recipient_name');
    if (recipRule !== undefined && norm.length <= 90) {
      return { rule: recipRule, matchedPhrase: 'ocr_recipient_name_address', hasInlineColon: segText.includes(':') };
    }
  }
  return null;
}

const STREET_START_RE = /^(?:\d{1,6}\s+[\p{L}0-9]|\bP\.?\s*O\.?\s*Box\b|\bPO\s+Box\b)/iu;
/** Comprehensive USPS Publication 28 C1 street suffixes (singular, plural, and abbreviations). */
const STREET_SUFFIX_RE =
  /\b(?:st|street|streets|ave|avenue|avenues|blvd|boulevard|rd|road|roads|dr|drive|drives|ln|lane|lanes|way|ways|ct|court|courts|pl|place|places|plz|plaza|cir|circle|circles|pkwy|parkway|ter|terrace|trl|trail|trails|hwy|highway|broadway|turnpike|pike|sq|square|squares|loop|aly|alley|pass|row|run|xing|crossing|prairie|rapid|rapids|branch|ranch|valley|valleys|summit|ridge|ridges|bridge|bridges|fort|forge|forges|forest|island|islands|mission|cliff|cliffs|inlet|glen|glens|brook|brooks|creek|creeks|meadow|meadows|heights|hill|hills|park|parks|point|points|spring|springs|station|view|views|village|vista|walk|well|wells|woods|estate|estates|field|fields|flat|flats|garden|gardens|grove|groves|harbor|haven|hollow|junction|knoll|knolls|lake|lakes|landing|lodge|manor|mill|mills|mount|orchard|oval|overpass|path|pine|pines|plain|plains|port|rest|river|shoal|shore|shores|skyway|spur|stream|trace|track|tunnel|union|viaduct|apt|suite|ste|unit|fl|floor|bldg|#\d+)\b/i;
const SECONDARY_ADDR_LINE_RE = /^(?:(?:apt|apartment|suite|ste|unit|fl|floor|bldg|building|rm|room|lot|dept|box)\b\.?\s*[A-Za-z0-9#-]+|#[A-Za-z0-9-]+|(?:c\/o|care\s+of|attn:?)\s+\S.+)$/i;
const CITY_STATE_ZIP_RE = /^[\p{L} .'-]+,?\s+[A-Z]{2}\s+\d{5}(?:\s*-\d{4})?$/u;
const CITY_STATE_ZIP_OCR_RE = /^[\p{L} .'-]+,?\s+[A-Z]{2}\s+\d{5}(?:\s*-\d{1,4})?$/u;
const DOLLAR_LIKE_RE = /^\(?-?\$?\d{1,3}(?:,\d{3})*(?:\.\d{2})\)?$/;
const REGISTRATION_KEYWORD_RE = /\b(?:jt\s*ten|jtwros|jt\s*wros|wros|cust|utma|ugma|tod|pod|fbo|ira|roth\s+ira|ten\s+com|ttee|trustee|c\/f|jtten|ten\s+ent)\b/i;
const PERSONAL_TRUST_RE = /\b(?:revocable|irrevocable|living|family\s+trust|grantor|testamentary|trustee|ttee|fbo|u\/a|dtd|estate\s+of)\b/i;

function looksLikeStreetLine(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 4) return false;
  if (CITY_STATE_ZIP_RE.test(trimmed)) return false;
  if (STREET_START_RE.test(trimmed)) return true;
  if (SECONDARY_ADDR_LINE_RE.test(trimmed)) return true;
  if (/\d/.test(trimmed) && STREET_SUFFIX_RE.test(trimmed) && !DOLLAR_LIKE_RE.test(trimmed)) return true;
  return false;
}

function isCareOfLine(text: string): boolean {
  return /^(?:c\/o|care\s+of)\s+/i.test(text.trim());
}

/**
 * Recognizes individual, joint, Unicode (`JOSÉ GARCÍA`), personal trust, and brokerage registration
 * taxpayer names (`JOHN A SMITH & JANE B SMITH JT TEN WROS`).
 * Skips boilerplate veto when `isRecipientAnchored === true` so names like `GRANT HILL` and `LARRY PAGE`
 * are never suppressed!
 */
export function looksLikePersonName(text: string, isRecipientAnchored = false, allowGluedCamel = false): boolean {
  const cleaned = text.trim();
  const isPersonalTrust = PERSONAL_TRUST_RE.test(cleaned);
  const isRegistration = REGISTRATION_KEYWORD_RE.test(cleaned);
  const maxLen = isRegistration ? 115 : isPersonalTrust ? 96 : 76;
  if (cleaned.length < 3 || cleaned.length > maxLen) return false;
  if (!isPersonalTrust && !isRegistration && /\d/.test(cleaned)) return false;

  // Recipient anchors override financial brands; uncorroborated person-shaped brands do not block mailing blocks.
  if (!isRecipientAnchored && !isPersonalTrust && !isRegistration) {
    const matchedBrand = findMatchedFinancialBrandPhrase(cleaned);
    if (matchedBrand !== null && !isAmbiguousBrandPhrase(matchedBrand)) return false;
  }
  if (isCorporateEntityText(cleaned, isRecipientAnchored || isPersonalTrust || isRegistration)) return false;
  // Skip boilerplate veto completely when recipient-anchored!
  if (!isRecipientAnchored && isTaxFormBoilerplate(cleaned)) return false;

  const normalized =
    (allowGluedCamel || isRecipientAnchored) && /^\p{Lu}\p{Ll}{2,15}\p{Lu}\p{Ll}{2,15}$/u.test(cleaned)
      ? cleaned.replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
      : cleaned;
  const words = normalized.replace(/[,.'&/-]/g, ' ').split(/\s+/).filter((w) => w.length > 0);
  const maxWords = isRegistration ? 12 : isPersonalTrust ? 10 : 6;
  if (words.length < 2 || words.length > maxWords) return false;
  const alphaWords = words.filter((w) => /^\p{L}+$/u.test(w));
  return alphaWords.length >= 2;
}

function isValidSingleWordName(text: string, isRecipientAnchored: boolean): boolean {
  const raw = text.trim();
  // A field label ending in ':' or '#' (e.g. "SSN:", "DOB:", "Name:") is never a person's name.
  if (/[:#]$/.test(raw)) return false;
  const cleaned = raw.replace(/^[,.:;]+|[,.:;]+$/g, '');
  if (!/^[\p{L}][\p{L}'-]{1,35}$/u.test(cleaned)) return false;
  if (isCorporateEntityText(cleaned, true)) return false;
  if (!isRecipientAnchored && isTaxFormBoilerplate(cleaned)) return false;
  // Reject ONLY unmistakable non-surname form artifacts (OCR-joined headings & tax ID acronyms),
  // NEVER real surnames like Street, Page, State, City, Box, Line, First, Last, See, or Total!
  if (/^(?:firstname|lastname|middleinitial|name|initial|none|n\/a|instructions|ssn|itin|tin|ein|dob)$/i.test(cleaned)) {
    return false;
  }
  return true;
}

function extractInlineAfterColon(seg: LineSegment): readonly PageToken[] {
  const colonIdx = seg.tokens.findIndex((t) => t.str.includes(':'));
  if (colonIdx < 0) return [];
  const colonTok = seg.tokens[colonIdx];
  if (colonTok === undefined) return [];
  const afterColon = colonTok.str.slice(colonTok.str.indexOf(':') + 1).trim();
  if (afterColon.length > 0) return seg.tokens.slice(colonIdx);
  return seg.tokens.slice(colonIdx + 1);
}

const INLINE_STOP_TOKEN_RE = /^(?:\||ssn:?|tin:?|ein:?|ptin:?|firm'?s:?|account:?|acct:?|address:?|dob:?|box|stock:?|plan:?|page|date:?)$/i;
const INLINE_NAME_LABEL_RE = /^(?:recipient|employee|taxpayer|spouse|dependent|child|payee|borrower|student|participant|beneficiary|holder|owner|partner|shareholder|account):$/i;
const INLINE_ADDR_LABEL_RE = /^(?:address|street|property|residence|premises):$/i;

/**
 * Strips trailing numeric/SSN/TIN/label/relationship tokens from a candidate name segment
 * (e.g. "Quillfeather 900 00 1234" -> ["Quillfeather"], "Thackeray 900001235" -> ["Thackeray"],
 * "Hollis Vandermeer PTIN P01234567" -> ["Hollis", "Vandermeer"]).
 */
function stripTrailingNonNameTokens(tokens: readonly PageToken[]): PageToken[] {
  const out: PageToken[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i]!;
    const raw = t.str.trim();
    if (
      /^\d/.test(raw) ||
      /^X{3,}/i.test(raw) ||
      /^(?:ptin|ein|ssn|tin|firm'?s?|relationship|daughter|son|child|spouse|parent|dependent|box|line|phone|email|dob|date)$/i.test(
        raw.replace(/[:.,]+$/, ''),
      )
    ) {
      break;
    }
    out.push(t);
  }
  return out;
}

/**
 * Finds all non-overlapping anchor rule occurrences inside a single horizontal segment
 * (handling IRS multi-column headers like "Your first name and middle initial  Last name  Your social security number"
 * and "Dependents: (1) First name Last name (2) SSN (3) Relationship").
 */
interface SubAnchorMatch {
  readonly rule: AnchorRule;
  readonly matchedPhrase: string;
  readonly subSegment: LineSegment;
  readonly inlineAfterPhrase: readonly PageToken[];
}

function matchAllAnchorRulesInSegment(seg: LineSegment, ocrUsed: boolean): SubAnchorMatch[] {
  // OCR can drop the space inside this header. Keep both words tied to
  // the same token so the following column still bounds the value below.
  const flatWords: { readonly word: string; readonly tokIdx: number }[] = [];
  for (let ti = 0; ti < seg.tokens.length; ti += 1) {
    const raw = seg.tokens[ti]!.str;
    const norm = ocrUsed && /^recipientname:?$/i.test(raw.trim()) ? 'recipient name' : normLabel(raw);
    for (const w of norm.split(' ')) {
      if (w.length > 0) flatWords.push({ word: w, tokIdx: ti });
    }
  }
  if (flatWords.length === 0) return [];

  interface RawHit {
    readonly rule: AnchorRule;
    readonly phrase: string;
    readonly startWord: number;
    readonly endWord: number; // exclusive
    readonly startTok: number;
    readonly endTok: number; // inclusive
  }

  const hits: RawHit[] = [];
  for (const rule of ANCHOR_RULES) {
    for (const phrase of rule.phrases) {
      const pWords = phrase.split(' ').filter((w) => w.length > 0);
      if (pWords.length === 0 || pWords.length > flatWords.length) continue;
      for (let i = 0; i + pWords.length <= flatWords.length; i += 1) {
        let ok = true;
        for (let k = 0; k < pWords.length; k += 1) {
          if (flatWords[i + k]!.word !== pWords[k]) {
            ok = false;
            break;
          }
        }
        if (ok) {
          hits.push({
            rule,
            phrase,
            startWord: i,
            endWord: i + pWords.length,
            startTok: flatWords[i]!.tokIdx,
            endTok: flatWords[i + pWords.length - 1]!.tokIdx,
          });
        }
      }
    }
  }

  if (hits.length === 0) {
    // Fallback to existing OCR glued / fuzzy anchor match
    const single = matchAnchorRule(seg.text, ocrUsed);
    if (single === null) return [];
    const narrowed = narrowSegmentToMatchedPhrase(seg, single.matchedPhrase, flatWords);
    return [{ rule: single.rule, matchedPhrase: single.matchedPhrase, subSegment: narrowed, inlineAfterPhrase: [] }];
  }

  // Prefer earlier position, then longer phrase (so "spouse s social security number" beats "ssn" and "your first name and middle initial" beats "first name").
  hits.sort((a, b) => a.startWord - b.startWord || (b.endWord - b.startWord) - (a.endWord - a.startWord));
  const chosen: RawHit[] = [];
  let cursor = 0;
  for (const h of hits) {
    if (h.startWord < cursor) continue;
    // Skip short single-word "ssn"/"dob"/"last name" embedded inside an unrelated long sentence unless it's a form header or inline colon.
    if (h.endWord - h.startWord === 1 && seg.tokens.length > 12 && !seg.text.includes(':') && !/\b(?:first\s+name|dependents|spouse|social\s+security)\b/i.test(seg.text)) {
      continue;
    }
    chosen.push(h);
    cursor = h.endWord;
  }

  if (chosen.length === 1) {
    const h = chosen[0]!;
    const narrowed = narrowSegmentToMatchedPhrase(seg, h.phrase, flatWords);
    const afterToks = seg.tokens.slice(h.endTok + 1);
    return [{ rule: h.rule, matchedPhrase: h.phrase, subSegment: narrowed, inlineAfterPhrase: afterToks }];
  }

  const out: SubAnchorMatch[] = [];
  for (let ci = 0; ci < chosen.length; ci += 1) {
    const h = chosen[ci]!;
    const nextH = chosen[ci + 1];
    const startTok = seg.tokens[h.startTok]!;
    const endTok = seg.tokens[h.endTok]!;
    const nextStartTok = nextH !== undefined ? seg.tokens[nextH.startTok] : undefined;
    const subTokens = seg.tokens.slice(h.startTok, nextH !== undefined ? nextH.startTok : seg.tokens.length);
    const afterToks = seg.tokens.slice(h.endTok + 1, nextH !== undefined ? nextH.startTok : seg.tokens.length);
    const subSeg: LineSegment = {
      ...seg,
      x: startTok.x,
      xEnd: endTok.x + endTok.w,
      nextSiblingX: nextStartTok !== undefined ? nextStartTok.x : seg.nextSiblingX,
      tokens: subTokens,
      text: subTokens.map((t) => t.str).join(' '),
    };
    out.push({ rule: h.rule, matchedPhrase: h.phrase, subSegment: subSeg, inlineAfterPhrase: afterToks });
  }
  return out;
}

function extractInlineLabeledSpans(
  line: TextLine,
  page: PageData,
  out: RedactionSpan[],
  counter: { n: number },
): void {
  const tokens = line.tokens;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === undefined) continue;
    const raw = tok.str.trim();

    const prevRaw = i > 0 ? (tokens[i - 1]?.str.trim() ?? '') : '';
    const isMultiTokenNameLabel =
      /^name:$/i.test(raw) &&
      /^(?:employee(?:'s|s)?|recipient(?:'s|s)?|taxpayer(?:'s|s)?|spouse(?:'s|s)?|dependent(?:'s|s)?|child(?:'s|s)?|co-?applicant(?:'s|s)?|co-?borrower(?:'s|s)?|joint|payee(?:'s|s)?|borrower(?:'s|s)?|student(?:'s|s)?|participant(?:'s|s)?|beneficiary(?:'s|s)?|holder(?:'s|s)?|owner(?:'s|s)?|partner(?:'s|s)?|shareholder(?:'s|s)?|full|member(?:'s|s)?|customer(?:'s|s)?|applicant(?:'s|s)?|insured(?:'s|s)?)$/i.test(prevRaw);
    const isNameLabel = INLINE_NAME_LABEL_RE.test(raw) || isMultiTokenNameLabel;
    const isAddrLabel = INLINE_ADDR_LABEL_RE.test(raw);
    if (!isNameLabel && !isAddrLabel) continue;

    const collected: PageToken[] = [];
    for (let j = i + 1; j < tokens.length; j += 1) {
      const next = tokens[j];
      if (next === undefined) break;
      const prev = j === i + 1 ? tok : tokens[j - 1]!;
      const gap = readingGapBetweenTokens(prev, next);
      if (j > i + 1 && gap > Math.max(prev.fontSize * 2.2, 20)) break;
      // On a row of column headers (both OCR and rebuilt text layers), "Street address"
      // starts the next column. Preserve real surnames such as "Alex Street".
      if (
        isNameLabel && j === i + 1 && gap > Math.max(prev.fontSize * 1.8, 16) &&
        /^street$/i.test(next.str.trim()) && /^address:?$/i.test(tokens[j + 1]?.str.trim() ?? '')
      ) break;
      if (INLINE_STOP_TOKEN_RE.test(next.str.trim()) || /^[A-Za-z]{2,15}:$/.test(next.str.trim())) break;
      collected.push(next);
    }
    if (collected.length === 0) continue;

    if (isNameLabel) {
      // OCR can join both names into one word or assign a tilted surname
      // to another row. Check for a close continuation before accepting one.
      const recipient = page.ocrUsed && /^recipient:$/i.test(raw);
      const first = collected[0]!;
      if (recipient && collected.length === 1 && isValidSingleWordName(first.str, true)) {
        const next = page.tokens.find(t =>
          t.x >= first.x + first.w && t.x - first.x - first.w <= first.fontSize &&
          Math.abs(t.y + t.h / 2 - first.y - first.h / 2) <= Math.max(t.h, first.h) / 2 &&
          isValidSingleWordName(t.str, true) && !INLINE_STOP_TOKEN_RE.test(t.str));
        if (next) collected.push(next);
      }
      const value = collected.map((t) => t.str).join(' ');
      const singleAllowed = isMultiTokenNameLabel || recipient;
      if (looksLikePersonName(value, true) || (singleAllowed && isValidSingleWordName(value, true))) {
        addSpatialSpan(out, counter, line.page, 'NAME', collected, 0.95, `inline_${raw.slice(0, -1).toLowerCase()}`);
      }
      continue;
    }

    if (isAddrLabel) {
      const streetToks: PageToken[] = [];
      for (let k = 0; k < collected.length; k += 1) {
        const ct = collected[k]!;
        streetToks.push(ct);
        if (ct.str.endsWith(',') && k >= 2) break;
      }
      const streetVal = streetToks.map((t) => t.str).join(' ').replace(/,\s*$/, '');
      if (looksLikeStreetLine(streetVal)) {
        addSpatialSpan(out, counter, line.page, 'STREET_ADDRESS', streetToks, 0.94, 'inline_address');
      }
    }
  }
}

function findSegmentsBelow(
  anchor: LineSegment,
  allSegments: readonly LineSegment[],
  maxLines: number,
  skipNumericSegments: boolean,
  stopAtCityStateZip = false,
): LineSegment[] {
  const results: LineSegment[] = [];
  const inverted180 = isInverted180Angle(anchor.tokens[0]?.angleDeg);
  const minX = inverted180 ? anchor.x - 160 : anchor.x - 18;
  const maxX = inverted180
    ? anchor.xEnd + 18
    : Math.min(anchor.nextSiblingX - 6, Math.max(anchor.xEnd + 80, anchor.x + 210));
  let lastY = inverted180 ? anchor.y : anchor.y + anchor.h;
  const maxGap = Math.max(anchor.h * 2.8, 28);
  const ordered = inverted180 ? [...allSegments].sort((a, b) => b.y - a.y) : allSegments;

  for (const cand of ordered) {
    if (inverted180) {
      if (cand.y + cand.h >= anchor.y + anchor.h * 0.6) continue;
      if (lastY - (cand.y + cand.h) > maxGap) break;
    } else {
      if (cand.y <= anchor.y + anchor.h * 0.4) continue;
      if (cand.y - lastY > maxGap) break;
    }
    if (cand.x < minX || cand.x >= maxX) continue;
    if (skipNumericSegments && isNumericOrTabularSegment(cand)) continue;
    if (matchAnchorRule(cand.text) !== null) break;
    results.push(cand);
    lastY = inverted180 ? cand.y : cand.y + cand.h;
    if (stopAtCityStateZip && CITY_STATE_ZIP_RE.test(cand.text.trim())) break;
    if (results.length >= maxLines) break;
  }
  return results;
}

function addSpatialSpan(
  out: RedactionSpan[],
  counter: { n: number },
  page: number,
  category: RedactionCategory,
  tokens: readonly PageToken[],
  confidence: number,
  anchorLabel: string,
  match?: RegExpExecArray,
): void {
  if (tokens.length === 0) return;
  const normalized = normalizeForPatternDetection(tokens.map(t => t.str).join(' '));
  const tin = category === 'SSN' || category === 'EIN';
  const matches = tin
    ? [...normalized.matchAll(/\b(?:\d{3}[-.\s]\d{2}[-.\s]\d{4}|\d{2}-\d{7}|\d{9}|X{3}[-.\s]?X{2}[-.\s]?\d{4})\b/gi)]
    : match ? [match] : [];
  let offset = 0;
  const offsets = tokens.map(t => {
    const start = offset;
    offset += t.str.length + 1;
    return { tokenIndex: t.tokenIndex, start, end: offset - 1 };
  });
  const groups = matches.length
    ? matches.map(m => intersectRanges(offsets, m.index, m.index + m[0].length))
    : [tokens.map(wholeToken)];
  for (const ranges of groups) {
    out.push({
      id: `spa_p${page}_${counter.n++}`,
      page, category, confidence, source: 'spatial', anchorLabel,
      ...selection({ tokens }, ranges),
    });
  }
}

function pickOcrNameTokens(tokens: readonly PageToken[]): PageToken[] {
  const picked: PageToken[] = [];
  for (const t of tokens) {
    const alpha = t.str.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, '');
    if (alpha.length < 1 || !/^\p{L}+$/u.test(alpha)) {
      if (t.str === '&' && picked.length > 0) {
        picked.push(t);
        continue;
      }
      if (picked.length > 0 && (/\$|\d/.test(t.str) || /[|]/.test(t.str))) break;
      continue;
    }
    const prev = picked[picked.length - 1];
    if (prev !== undefined && t.x - (prev.x + prev.w) > Math.max(prev.h * 2.5, 22)) break;
    picked.push(t);
  }
  return picked;
}

/**
 * When two adjacent box labels (e.g. "b Employer's FED ID number" and "a Employee's SSA number")
 * merge into a single horizontal segment on tight forms/OCR, narrows the anchor's horizontal origin
 * to the exact sub-tokens matching `matchedPhrase` so `findSegmentsBelow` never drifts left into
 * the neighboring column (e.g. Box b Employer EIN).
 */
function narrowSegmentToMatchedPhrase(
  seg: LineSegment,
  matchedPhrase: string,
  flatWords: readonly { readonly word: string; readonly tokIdx: number }[],
): LineSegment {
  const phraseWords = matchedPhrase.split(' ').filter((w) => w.length > 0);
  if (phraseWords.length === 0 || seg.tokens.length <= 1) return seg;

  for (let i = 0; i + phraseWords.length <= flatWords.length; i += 1) {
    let ok = true;
    for (let k = 0; k < phraseWords.length; k += 1) {
      if (flatWords[i + k]!.word !== phraseWords[k]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      const startTokIdx = flatWords[i]!.tokIdx;
      const endTokIdx = flatWords[i + phraseWords.length - 1]!.tokIdx;
      if (startTokIdx === 0) return seg;
      // Only narrow horizontal origin when the prefix to the left belongs to a DIFFERENT box/column
      // (another anchor rule, an issuer keyword like "Employer"/"Payer"/"FED ID", or > 65pt to the left),
      // NOT a short label prefix like "e Employee's" before "first name and initial"!
      const startTok = seg.tokens[startTokIdx]!;
      const endTok = seg.tokens[endTokIdx]!;
      const prefixText = seg.tokens.slice(0, startTokIdx).map((t) => t.str).join(' ');
      const hasDistinctPrefix =
        matchAnchorRule(prefixText) !== null ||
        /\b(?:employer|payer|filer|lender|fed\s*id|ein)\b/i.test(prefixText) ||
        startTok.x - seg.x > 65;
      if (!hasDistinctPrefix) return seg;
      const subTokens = seg.tokens.slice(startTokIdx);
      return {
        ...seg,
        x: startTok.x,
        xEnd: Math.max(endTok.x + endTok.w, seg.xEnd),
        tokens: subTokens,
        text: subTokens.map((t) => t.str).join(' '),
      };
    }
  }
  return seg;
}

function resolveAnchorValue(
  rule: AnchorRule,
  anchor: LineSegment,
  allSegments: readonly LineSegment[],
  ocrUsed: boolean,
  out: RedactionSpan[],
  counter: { n: number },
  inlineAfterPhrase: readonly PageToken[] = [],
): void {
  const inlineColonToks = extractInlineAfterColon(anchor);
  const inlineToks = inlineColonToks.length > 0 ? inlineColonToks : inlineAfterPhrase;
  const inlineText = inlineToks.map((t) => t.str).join(' ');

  if (rule.category === 'NAME') {
    // If an inline value after the label is already redacted ("[REDACTED:NAME]"), this anchor is satisfied —
    // never fall through to findSegmentsBelow and misclassify the next field label ("Employee Address:", "Employee SSN:")!
    if (/^\s*\[REDACTED:[A-Z_]+\]/i.test(inlineText)) {
      return;
    }
    const isRecip = !rule.isIssuerSide;
    const cleanInline = stripTrailingNonNameTokens(inlineToks);
    const cleanInlineText = cleanInline.map((t) => t.str).join(' ');
    const isColonLessBoilerplateContinuation =
      inlineColonToks.length === 0 &&
      (/^(?:and|or|of|street|address|zip|code|initial|middle|first\s*name|last\s*name|see|instructions|including|\()/i.test(
        cleanInlineText,
      ) ||
        isTaxFormBoilerplate(cleanInlineText));
    if (
      cleanInline.length > 0 &&
      !isColonLessBoilerplateContinuation &&
      (looksLikePersonName(cleanInlineText, isRecip) || (rule.allowSingleWordName === true && isValidSingleWordName(cleanInlineText, isRecip)))
    ) {
      addSpatialSpan(out, counter, anchor.page, 'NAME', cleanInline, 0.94, rule.id);
      return;
    }

    const maxRows = rule.multiRowColumn === true ? 12 : rule.allowAddressBelow ? 4 : 1;
    const below = findSegmentsBelow(anchor, allSegments, maxRows, true);
    let nameCount = 0;

    for (const b of below) {
      const trimmedB = b.text.trim();
      // Never strip ZIP code off a City, State ZIP line and mistake "SAN FRANCISCO, CA" for a person name!
      if (CITY_STATE_ZIP_RE.test(trimmedB)) {
        break;
      }
      // Never treat numbered tax lines ("1a Wages, salaries, tips", "35a Refund") or form field headers as person names!
      if (
        /^\s*\d{1,2}[a-z]?\s+[A-Za-z]/i.test(trimmedB) ||
        /\b(?:wages|salaries|tips|refund|taxable\s+income|total\s+income|other\s+income|adjusted\s+gross|standard\s+deduction|federal\s+income\s+tax|interest\s+income|dividends|withheld|total\s+tax|amount\s+you\s+owe|overpaid|attach\s+form|routing\s+number|filing\s+status|first\s*name|last\s*name|middle\s*initial|if\s+joint\s+return|digital\s+assets|presidential\s+election|capital\s+gain|estimated\s+tax|schedule\s+[a-z0-9]|third\s+party\s+designee|child\s+tax\s+credit|occupation\b|employee(?:'s|s)?\s+(?:ssn|social\s+security|address)|recipient(?:'s|s)?\s+address|street\s+address|mailing\s+address|social\s+security\s+number|home\s+address|city,\s*town|sign\s+here)\b/i.test(
          trimmedB,
        )
      ) {
        break;
      }
      // If a row already contains a redaction placeholder (e.g. during self-audit on rebuilt output),
      // count it as satisfied rather than walking past it into an address/city line.
      if (/^\[REDACTED:[A-Z_]+\]$/i.test(trimmedB)) {
        if (trimmedB.toUpperCase() === '[REDACTED:NAME]') nameCount += 1;
        continue;
      }
      const rawNameTokens = ocrUsed ? pickOcrNameTokens(b.tokens) : stripTrailingNonNameTokens(b.tokens);
      const bNameTokens = rawNameTokens.length > 0 ? rawNameTokens : b.tokens;
      const bNameText = ocrUsed
        ? bNameTokens.map((t) => t.str.replace(/^[^\p{L}&]+|[^\p{L}&]+$/gu, '')).filter((s) => s.length > 0).join(' ')
        : bNameTokens.map((t) => t.str).join(' ');

      const matchesMultiWord = looksLikePersonName(bNameText, isRecip, ocrUsed);
      const matchesSingleWord =
        rule.allowSingleWordName === true && isValidSingleWordName(bNameText, isRecip);

      if (rule.multiRowColumn === true && !rule.allowAddressBelow) {
        if (bNameTokens.length > 0 && (matchesMultiWord || matchesSingleWord)) {
          addSpatialSpan(out, counter, anchor.page, 'NAME', bNameTokens, 0.92, rule.id);
          nameCount += 1;
        } else {
          break;
        }
        continue;
      }

      if (nameCount === 0 && bNameTokens.length > 0 && (matchesMultiWord || matchesSingleWord)) {
        addSpatialSpan(out, counter, anchor.page, 'NAME', bNameTokens, 0.93, rule.id);
        nameCount += 1;
      } else if (rule.allowAddressBelow && isCareOfLine(b.text)) {
        addSpatialSpan(out, counter, anchor.page, 'NAME', b.tokens, 0.9, `${rule.id}_co`);
      } else if (rule.allowAddressBelow && looksLikeStreetLine(b.text)) {
        let addrToks: readonly PageToken[] = b.tokens;
        if (ocrUsed) {
          const picked: PageToken[] = [];
          for (const t of b.tokens) {
            if (!/[\p{L}0-9]/u.test(t.str)) continue;
            const prev = picked[picked.length - 1];
            if (prev !== undefined && t.x - (prev.x + prev.w) > Math.max(prev.h * 3, 28)) break;
            picked.push(t);
          }
          addrToks = picked;
        }
        if (addrToks.length > 0) {
          addSpatialSpan(out, counter, anchor.page, 'STREET_ADDRESS', addrToks, 0.91, `${rule.id}_addr`);
        }
      } else if (CITY_STATE_ZIP_RE.test(b.text.trim())) {
        break;
      }
    }
    return;
  }

  if (rule.category === 'STREET_ADDRESS') {
    if (inlineToks.length > 0 && looksLikeStreetLine(inlineText)) {
      addSpatialSpan(out, counter, anchor.page, 'STREET_ADDRESS', inlineToks, 0.93, rule.id);
      return;
    }
    const below = findSegmentsBelow(anchor, allSegments, 3, true);
    for (const b of below) {
      if (looksLikeStreetLine(b.text)) {
        addSpatialSpan(out, counter, anchor.page, 'STREET_ADDRESS', b.tokens, 0.92, rule.id);
      } else if (CITY_STATE_ZIP_RE.test(b.text.trim())) {
        break;
      }
    }
    return;
  }

  if (rule.category === 'ACCOUNT_NUMBER') {
    // Check inline tokens (with or without colon, e.g. "Customer no. 4455667788" or "Driver license CO 12-345-6789")
    // FIRST so single-value inline labels never walk down into unrelated lines below!
    if (inlineToks.length > 0) {
      const joinedInline = inlineToks.map((t) => t.str).join(' ');
      const groupedInline = inlineToks.filter((t) => /^[0-9*•●#X-]+$/i.test(t.str) && /\d/.test(t.str));
      if (groupedInline.length >= 2 && isPlausibleAccountValue(joinedInline)) {
        addSpatialSpan(out, counter, anchor.page, 'ACCOUNT_NUMBER', groupedInline, 0.94, rule.id);
        return;
      }
      const plausibleInline = inlineToks.filter((t) => isPlausibleAccountValue(t.str));
      if (plausibleInline.length > 0) {
        addSpatialSpan(out, counter, anchor.page, 'ACCOUNT_NUMBER', plausibleInline, 0.94, rule.id);
        return;
      }
      // If this was a single-value identity anchor with an inline value attempt (like "Driver license CO ..."),
      // do not fall through to unrelated lines below unless no value was on the same line.
      if (rule.multiRowColumn !== true && inlineToks.some((t) => /\d/.test(t.str))) {
        return;
      }
    }
    const candidates = findSegmentsBelow(anchor, allSegments, rule.multiRowColumn === true ? 15 : 1, false);
    let matchedAny = false;
    for (const c of candidates) {
      // Collect all plausible account tokens (handles grouped account numbers like "1234 5678 9012 3456"!)
      const joinedClean = c.tokens.map((t) => t.str).join(' ');
      const groupedDigitTokens = c.tokens.filter((t) => /^[0-9*•●#X-]+$/i.test(t.str) && /\d/.test(t.str));
      if (groupedDigitTokens.length >= 2 && isPlausibleAccountValue(joinedClean)) {
        addSpatialSpan(out, counter, anchor.page, 'ACCOUNT_NUMBER', groupedDigitTokens, 0.94, rule.id);
        matchedAny = true;
        if (rule.multiRowColumn !== true) return;
        continue;
      }
      const plausible = c.tokens.filter((t) => isPlausibleAccountValue(t.str));
      if (plausible.length > 0) {
        addSpatialSpan(out, counter, anchor.page, 'ACCOUNT_NUMBER', plausible, 0.94, rule.id);
        matchedAny = true;
        if (rule.multiRowColumn !== true) return;
      } else if (matchedAny) {
        // Stop multi-row column walk at first non-matching row
        break;
      }
    }
    return;
  }

  if (rule.category === 'SSN' || rule.category === 'EIN') {
    const candidates =
      inlineToks.length > 0
        ? [{ tokens: inlineToks, text: inlineText }]
        : findSegmentsBelow(anchor, allSegments, rule.multiRowColumn === true && !rule.isIssuerSide ? 12 : 2, false);
    let matchedAny = false;
    for (const c of candidates) {
      const trimmedCand = c.text.trim();
      if (/^\[REDACTED:[A-Z_]+\]$/i.test(trimmedCand) || CITY_STATE_ZIP_RE.test(trimmedCand)) continue;
      // Do not treat ordinary multi-letter English text (e.g. "SAN FRANCISCO, CA 94105") as an OCR-confusable SSN.
      const hasPlainWord = c.tokens.some((t) => /[A-Za-z]{4,}/.test(t.str) && !/^X+$/i.test(t.str));
      if (hasPlainWord) continue;
      const norm = normalizeForPatternDetection(c.text);
      const confNorm = c.tokens
        .map((t) => normalizeForPatternDetection(confusableDigitView(t.str, ocrUsed)))
        .join(' ');
      const compactDigits = confNorm.replace(/\D/g, '');

      if (rule.category === 'SSN') {
        // Recipient-side TIN anchors accept 2-7 EIN shape too, but W-2 `employee_ssn` must never grab Box b Employer EIN.
        const allowEinShape = rule.id !== 'employee_ssn';
        const isTinShape =
          /(?:\d{3}[-.\s]\d{2}[-.\s]\d{4}|\b\d{9}\b|X{3}[-.\s]?X{2}|X{5,}\d{1,4})/i.test(norm) ||
          /\d{3}[-.\s]\d{2}[-.\s]\d{4}/.test(confNorm) ||
          (allowEinShape && (/\d{2}-\d{7}/.test(norm) || /\d{2}-\d{7}/.test(confNorm))) ||
          (compactDigits.length === 9 && (allowEinShape || !/^\d{2}-\d{7}$/.test(norm.trim()))) ||
          (ocrUsed && /\b\d{2}[-.\s]\d{2}[-.\s]\d{4}\b/.test(confNorm));
        if (isTinShape) {
          addSpatialSpan(out, counter, anchor.page, 'SSN', c.tokens, 0.97, rule.id);
          matchedAny = true;
          if (rule.multiRowColumn !== true) return;
          continue;
        }
        if (matchedAny) break;
      } else if (rule.category === 'EIN' && /\d{2}-\d{7}/.test(norm)) {
        addSpatialSpan(out, counter, anchor.page, 'EIN', c.tokens, 0.95, rule.id);
        return;
      }
    }
    return;
  }

  if (rule.category === 'DOB') {
    const candidates =
      inlineToks.length > 0
        ? [{ tokens: inlineToks, text: inlineText }]
        : findSegmentsBelow(anchor, allSegments, rule.multiRowColumn === true ? 12 : 1, false);
    let matchedAny = false;
    for (const c of candidates) {
      const date = /\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|\d{4}[/-]\d{1,2}[/-]\d{1,2}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2},?\s+\d{4}|\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?,?\s+\d{4}/i.exec(c.text);
      if (date) {
        addSpatialSpan(out, counter, anchor.page, 'DOB', c.tokens, 0.95, rule.id, date);
        matchedAny = true;
        if (rule.multiRowColumn !== true) return;
      } else if (matchedAny) {
        break;
      }
    }
  }
}

function isCorroboratedIssuerLine(text: string, blockHasEin: boolean): boolean {
  if (isCorporateEntityText(text, false)) return true;
  const brand = findMatchedFinancialBrandPhrase(text);
  if (brand === null) return false;
  if (!isAmbiguousBrandPhrase(brand)) return true;
  return blockHasEin || hasLegalEntitySuffix(text, false);
}

/**
 * Unanchored mailing-block detector:
 * Walks upward from each non-issuer `CITY, ST ZIP` anchor (including split `City ST` | `ZIP`
 * segments on the same line, common on W-2 Box f and OCR scans), collecting ALL contiguous street /
 * apartment / unit / `C/O` lines until reaching the owner name line (merging split `First` | `Last`
 * W-2 Box e segments on that same line). Never skips uncorroborated person-shaped or street-shaped
 * brands (`ALEX BROWN / 12345 SIXTH STREET`).
 */
function detectUnanchoredAddressBlocks(
  segments: readonly LineSegment[],
  issuerOwnedSegmentSet: ReadonlySet<LineSegment>,
  ocrUsed: boolean,
  out: RedactionSpan[],
  counter: { n: number },
): void {
  const cityStateZipRe = ocrUsed ? CITY_STATE_ZIP_OCR_RE : CITY_STATE_ZIP_RE;
  const byLine = new Map<number, LineSegment[]>();
  for (const s of segments) {
    const arr = byLine.get(s.lineIndex) ?? [];
    arr.push(s);
    byLine.set(s.lineIndex, arr);
  }
  for (const arr of byLine.values()) arr.sort((a, b) => a.x - b.x);

  const usedAnchorLines = new Set<string>();

  for (const seg of segments) {
    if (issuerOwnedSegmentSet.has(seg) || isNumericOrTabularSegment(seg)) continue;
    let hasCityStateZip = cityStateZipRe.test(seg.text.trim());
    let anchorCombinedText = seg.text.trim();

    // Handle City/State/ZIP split across 2-3 adjacent horizontal segments on the same (or slightly tilted) line
    // (e.g. "West Steven OR" [gap 22pt] "75097-4243", or "North Barbarafort" [gap] "VA" [gap] "61715-34")
    if (!hasCityStateZip && /^[\p{L} .'-]+,?(?:\s+[A-Z]{2})?$/u.test(seg.text.trim())) {
      const segMidY = seg.y + seg.h * 0.5;
      const rightNeighbors = segments
        .filter(
          (cand) =>
            cand !== seg &&
            !issuerOwnedSegmentSet.has(cand) &&
            !isNumericOrTabularSegment(cand) &&
            cand.x >= seg.xEnd - 2 &&
            cand.x <= seg.xEnd + 110 &&
            Math.abs(cand.y + cand.h * 0.5 - segMidY) <= Math.max(seg.h, cand.h) * 0.85,
        )
        .sort((a, b) => a.x - b.x);

      let joined = seg.text.trim();
      let prevEnd = seg.xEnd;
      for (let k = 0; k < Math.min(rightNeighbors.length, 2); k += 1) {
        const nxt = rightNeighbors[k]!;
        if (nxt.x - prevEnd > 60) break;
        joined = `${joined} ${nxt.text.trim()}`;
        prevEnd = nxt.xEnd;
        if (cityStateZipRe.test(joined)) {
          hasCityStateZip = true;
          anchorCombinedText = joined;
          break;
        }
      }
    }

    const hasOcrStreetAndZip = ocrUsed && looksLikeStreetLine(seg.text) && /\b\d{5}(?:-\d{1,4})?\b/.test(seg.text);
    if (!hasCityStateZip && !hasOcrStreetAndZip) continue;

    const anchorKey = `${seg.lineIndex}:${Math.round(seg.x / 10)}`;
    if (usedAnchorLines.has(anchorKey)) continue;
    usedAnchorLines.add(anchorKey);

    const singleLineStreet = looksLikeStreetLine(anchorCombinedText);
    const streetLines: LineSegment[] = [];
    const careOfLines: LineSegment[] = [];
    let cursor = seg;

    if (singleLineStreet) {
      streetLines.push(seg);
    } else {
      // Walk upward collecting contiguous street-like / apt / unit / C/O lines (up to 4 lines).
      for (let step = 0; step < 4; step += 1) {
        const above = segments
          .filter(
            (s) =>
              s.y < cursor.y &&
              cursor.y - (s.y + s.h) <= Math.max(cursor.h * 2.8, 28) &&
              Math.abs(s.x - cursor.x) <= 28 &&
              !isNumericOrTabularSegment(s) &&
              !issuerOwnedSegmentSet.has(s) &&
              matchAnchorRule(s.text) === null,
          )
          .sort((a, b) => b.y - a.y);
        const top = above[0];
        if (top === undefined) break;
        if (isCareOfLine(top.text)) {
          careOfLines.push(top);
          cursor = top;
          continue;
        }
        if (looksLikeStreetLine(top.text)) {
          streetLines.push(top);
          cursor = top;
          continue;
        }
        break;
      }
    }

    if (streetLines.length === 0) continue;

    // Look for owner line immediately above the highest street / C/O line.
    // On OCR pages, skip a single thin OCR-garbage artifact line (e.g. "1} acre, Teepe i=" or "= -- -- 12")
    // between Box e (name) and Box f (address) if needed.
    const aboveTop = segments
      .filter(
        (s) =>
          s.y < cursor.y &&
          cursor.y - (s.y + s.h) <= Math.max(cursor.h * 3.2, 34) &&
          Math.abs(s.x - cursor.x) <= 28 &&
          matchAnchorRule(s.text) === null,
      )
      .sort((a, b) => b.y - a.y);
    let ownerLine = aboveTop[0];
    if (
      ocrUsed &&
      ownerLine !== undefined &&
      aboveTop[1] !== undefined &&
      !/^\p{Lu}[\p{L}'-]+(?:\s+\p{Lu}[\p{L}'-]+)*$/u.test(ownerLine.text.trim()) &&
      /^\p{Lu}[\p{L}'-]+/u.test(aboveTop[1].text.trim())
    ) {
      ownerLine = aboveTop[1];
    }

    // Merge split W-2 Box e "First name" | "Last name" segments on the same line (gap <= 60pt)
    let ownerLineSegments: LineSegment[] = ownerLine !== undefined ? [ownerLine] : [];
    if (ownerLine !== undefined && ownerLine.tokens.length === 1 && /^[\p{L}'-]+$/u.test(ownerLine.text.trim())) {
      const sameOwnerLine = byLine.get(ownerLine.lineIndex) ?? [];
      const oPos = sameOwnerLine.indexOf(ownerLine);
      if (oPos >= 0) {
        let prevEnd = ownerLine.xEnd;
        for (let k = oPos + 1; k < Math.min(sameOwnerLine.length, oPos + 3); k += 1) {
          const sib = sameOwnerLine[k]!;
          if (issuerOwnedSegmentSet.has(sib) || isNumericOrTabularSegment(sib)) break;
          if (sib.x - prevEnd > 60) break;
          if (sib.x > cursor.x + 210) break;
          const sibAlpha = sib.tokens.filter((t) => /^\p{Lu}[\p{L}'-]{1,24}$/u.test(t.str.replace(/^[,.:;]+|[,.:;]+$/g, '')));
          if (sibAlpha.length === 0) break;
          ownerLineSegments.push(sib);
          prevEnd = sib.xEnd;
        }
      }
    }

    const ownerCombinedText = ownerLineSegments.map((s) => s.text).join(' ');
    const blockHasEin = [...ownerLineSegments, ...careOfLines, ...streetLines, seg].some(
      (s) => /\b\d{2}-\d{7}\b/.test(s.text),
    );
    if (
      ownerLine !== undefined &&
      (ownerLineSegments.some((s) => issuerOwnedSegmentSet.has(s)) ||
        isCorroboratedIssuerLine(ownerCombinedText, blockHasEin))
    ) {
      continue;
    }

    if (!singleLineStreet) {
      for (const sl of streetLines) {
        // Never skip street-shaped brands like "12345 SIXTH STREET" or "88 LAUREL ROAD"
        const brand = findMatchedFinancialBrandPhrase(sl.text);
        if (brand !== null && !isAmbiguousBrandPhrase(brand)) continue;
        const slToks: PageToken[] = [...sl.tokens];
        // On tilted scans, a trailing unit/suite suffix ("Suite 931" or "381" after "Apt.") can land on an
        // adjacent line just above the street's rightmost token. Collect any immediate unit continuation.
        const lastTok = slToks[slToks.length - 1];
        if (lastTok !== undefined) {
          const lastRight = lastTok.x + lastTok.w;
          const lastMidY = lastTok.y + lastTok.h * 0.5;
          const endsWithUnitPrefix = /\b(?:apt|apartment|suite|ste|unit|fl|floor|bldg|rm|room|lot|#)\.?$/i.test(
            sl.text.trim(),
          );
          const rightCont = segments
            .filter(
              (cand) =>
                cand !== sl &&
                !issuerOwnedSegmentSet.has(cand) &&
                !isNumericOrTabularSegment(cand) &&
                cand.x >= lastRight - 2 &&
                cand.x - lastRight <= Math.max(lastTok.fontSize * 2.5, 20) &&
                Math.abs(cand.y + cand.h * 0.5 - lastMidY) <= Math.max(lastTok.h, cand.h) * 0.75 &&
                (SECONDARY_ADDR_LINE_RE.test(cand.text.trim()) ||
                  (endsWithUnitPrefix && /^[A-Za-z0-9#-]{1,8}$/.test(cand.text.trim()))),
            )
            .sort((a, b) => a.x - b.x)[0];
          if (rightCont !== undefined) {
            for (const rt of rightCont.tokens) slToks.push(rt);
          }
        }
        addSpatialSpan(out, counter, sl.page, 'STREET_ADDRESS', slToks, 0.89, 'mailing_block');
      }
      for (const co of careOfLines) {
        addSpatialSpan(out, counter, co.page, 'NAME', co.tokens, 0.87, 'mailing_block_co');
      }
    }

    if (ownerLine !== undefined) {
      let ownerTokens = ocrUsed
        ? ownerLineSegments.flatMap((s) => pickOcrNameTokens(s.tokens))
        : ownerLineSegments.flatMap((s) => s.tokens);
      // On OCR pages, drop trailing all-lowercase junk tokens (e.g. "Joseph Brooks us") after >= 2 capitalized words
      if (ocrUsed && ownerTokens.length >= 3) {
        const capPrefix: PageToken[] = [];
        for (const t of ownerTokens) {
          const cleanT = t.str.replace(/^[^\p{L}&]+|[^\p{L}&]+$/gu, '');
          if (capPrefix.length >= 2 && /^[a-z]{1,4}$/.test(cleanT)) break;
          capPrefix.push(t);
        }
        if (capPrefix.length >= 2) ownerTokens = capPrefix;
      }
      const ownerText = ownerTokens
        .map((t) => t.str.replace(/^[^\p{L}&]+|[^\p{L}&]+$/gu, ''))
        .filter((s) => s.length > 0)
        .join(' ');
      if (ownerTokens.length > 0 && looksLikePersonName(ownerText, false, ocrUsed)) {
        addSpatialSpan(out, counter, ownerLine.page, 'NAME', ownerTokens, 0.86, 'mailing_block_name');
      }
    }
  }
}

export interface SpatialOptions {
  readonly redactEin: boolean;
}

/**
 * Returns all token indices inside issuer/employer/payer blocks when redactEin is false so ONNX NER
 * never over-redacts payer identity.
 *  - Stops issuer block collection at the FIRST City/State/ZIP line so employee PII below can
 *    never be swallowed even if the employee label is OCR-mangled.
 *  - Requires corroboration (issuer anchor, legal suffix, EIN, or form header) before marking
 *    person-shaped or street-shaped brand phrases (`ALEX BROWN`, `EDWARD JONES`, `SIXTH STREET`) issuer-owned.
 */
export function collectIssuerOwnedTokenIndices(page: PageData, redactEin: boolean): Set<number> {
  const owned = new Set<number>();
  if (redactEin) return owned;
  const lines = groupTokensIntoLines(page.tokens);
  const segments = splitLinesIntoSegments(lines, page.width);

  for (const seg of segments) {
    if (isNumericOrTabularSegment(seg)) continue;
    const matched = matchAnchorRule(seg.text);
    if (matched !== null && matched.rule.isIssuerSide) {
      for (const t of seg.tokens) owned.add(t.tokenIndex);
      // Only `issuer_name` owns a multi-line address block below; `issuer_ein` owns at most 1 EIN line
      // and NEVER swallows a recipient mailing block sitting beneath an inline `PAYER'S TIN: XX-XXXXXXX`!
      if (matched.rule.allowAddressBelow) {
        for (const child of findSegmentsBelow(seg, segments, 4, false, true)) {
          for (const t of child.tokens) owned.add(t.tokenIndex);
        }
      } else if (!/\b\d{2}-\d{7}\b/.test(seg.text)) {
        for (const child of findSegmentsBelow(seg, segments, 1, false, false)) {
          if (/\b\d{2}-\d{7}\b/.test(child.text)) {
            for (const t of child.tokens) owned.add(t.tokenIndex);
          }
        }
      }
      continue;
    }

    const isCorp = isCorporateEntityText(seg.text);
    const matchedBrand = findMatchedFinancialBrandPhrase(seg.text);
    const isUnambiguousBrand =
      matchedBrand !== null &&
      (!isAmbiguousBrandPhrase(matchedBrand) ||
        hasLegalEntitySuffix(seg.text, false) ||
        /\b(?:form\s+(?:1099|1098|w-?2|5498)|consolidated|statement|\d{2}-\d{7})\b/i.test(seg.text));

    if (isCorp || isUnambiguousBrand) {
      for (const t of seg.tokens) owned.add(t.tokenIndex);
      for (const child of findSegmentsBelow(seg, segments, 3, true, true)) {
        if (looksLikeStreetLine(child.text) || CITY_STATE_ZIP_RE.test(child.text.trim())) {
          for (const t of child.tokens) owned.add(t.tokenIndex);
        }
      }
    }
  }
  return owned;
}

// A recipient block may put the street in a separate column, without
// an address label or city/ZIP. Require a house number and a street suffix
// here since the looser mailing-block heuristic also accepts numeric labels.
function recipientStreets(
  segments: readonly LineSegment[],
  issuer: ReadonlySet<LineSegment>,
  out: RedactionSpan[],
  counter: { n: number },
): void {
  const labels = segments.filter(s => !issuer.has(s) &&
    /\b(?:recipient|employee|taxpayer|participant|payee|beneficiary|holder|owner)\b/i.test(s.text));
  for (const seg of segments) {
    if (issuer.has(seg) || isNumericOrTabularSegment(seg)) continue;
    // Skew may split a wide header into different text lines.
    if (!labels.some(s => s.x <= seg.x && (s.lineIndex === seg.lineIndex ||
        (s.xEnd <= seg.x && Math.abs(s.y - seg.y) <= Math.max(s.h, seg.h) * 1.5)))) continue;
    const start = seg.tokens.findIndex(t => /^\d{1,6}(?:\p{L}+)?$/u.test(t.str));
    if (start < 0) continue;
    const tokens = seg.tokens.slice(start);
    // OCR can omit either space in a numbered street. Normalize only for
    // detection, keeping the original tokens and coordinates for the mask.
    const address = tokens.map(t => t.str).join(' ')
      .replace(/^(\d+)\s*[,;:]\s*/, '$1 ')
      .replace(/^(\d+)(?=\p{L})/u, '$1 ')
      .replace(/(\p{L})(street|road|avenue|boulevard|lane|drive|court|place|way|terrace)\b/iu, '$1 $2');
    if (!STREET_START_RE.test(address) || !STREET_SUFFIX_RE.test(address) || CITY_STATE_ZIP_RE.test(address)) continue;
    addSpatialSpan(out, counter, seg.page, 'STREET_ADDRESS', tokens, 0.94, 'recipient_street');
  }
}

const ID_HEADER = /^(?:(?:recipient|employee|taxpayer|payee|participant)(?:'s|s)?\s+)?(?:ssn|tin|social security number)[:#]?$/i;

// Follow the ID column through the table, irrespective of the presence of
// currency in sibling columns. Short or overlong OCR runs are unsafe cuts.
function inspectIdentifierColumns(page: PageData, lines: readonly TextLine[], segments: readonly LineSegment[]) {
  const spans: RedactionSpan[] = [];
  let ambiguous = false;
  for (const header of segments) {
    if (!ID_HEADER.test(header.text)) continue;
    // A comb may be the only readable evidence below a heading. Broken
    // grid strokes are often decoded as pipes, brackets or slashes.
    if (page.ocrUsed && page.tokens.some(t =>
      t.y > header.y + header.h && t.x >= header.x - 12 && t.x < header.nextSiblingX - 6 &&
      (t.recognitionConfidence ?? 100) < 60 && /\d/.test(t.str) && /[\[\]|/\\].*[\[\]|/\\]/.test(t.str))) {
      ambiguous = true;
    }
    let last = header.y + header.h;
    for (const row of lines.slice(header.lineIndex + 1)) {
      if (row.y - last > Math.max(32, header.h * 3)) break;
      const cell = row.tokens.filter(t => t.x >= header.x - 12 && t.x < header.nextSiblingX - 6);
      if (!cell.length || Math.abs(cell[0]!.x - header.x) > Math.max(20, header.h * 2)) break;
      const text = cell.map(t => t.str).join(' ');
      if (/\[REDACTED:/.test(text)) break;
      const labeled = /^(?:ssn|tin)/i.test(text);
      if (labeled && page.ocrUsed && row.text.includes('$') &&
          !/^(?:ssn|tin)\s*[:#]?\s*(?:\d{3}[-. ]\d{2}[-. ]\d{4}|\d{9})(?=$|\s*[-+]?\$)/i.test(text)) {
        ambiguous = true;
        break;
      }
      const value = text.replace(/^(?:ssn|tin)\s*[:#{]?\s*/i, '').split(/[$,]/)[0]!.trim();
      const digits = value.replace(/[\s.-]/g, '');
      if (!/^\d+$/.test(digits)) {
        if (page.ocrUsed && row.text.includes('$') && (text.match(/\d/g)?.length ?? 0) >= 4) ambiguous = true;
        break;
      }
      last = row.y + row.h;
      if (digits.length !== 9) {
        if (page.ocrUsed && (labeled || digits.length >= 5) && row.text.includes('$')) ambiguous = true;
        break;
      }
      if (labeled || /[$,]/.test(text)) continue;
      if (/^\d{2}-\d{7}$/.test(value) || /^\d{5}-\d{4}$/.test(value)) break;
      spans.push({
        id: 'column_p' + page.pageIndex + '_' + spans.length, page: page.pageIndex,
        category: 'SSN', confidence: 0.97, source: 'spatial', anchorLabel: 'ssn_column',
        ...selection({ tokens: cell }, cell.map(wholeToken)),
      });
    }
  }
  // A degraded scan can lose the heading or turn grid lines into glyphs.
  // Use aligned, hyphenated IDs to locate that column independently. Do
  // not release broken digit groups or comb fragments inside it.
  if (page.ocrUsed) {
    const standard = /^\d{3}-\d{2}-\d{4}$/;
    const ids = page.tokens.filter(t => standard.test(t.str));
    if (ids.length >= 3) {
      const left = ids[0]!.x;
      const tolerance = Math.max(12, ids[0]!.h * 2);
      const aligned = (t: PageToken) => Math.abs(t.x - left) <= tolerance;
      if (ids.every(aligned)) {
        const top = Math.min(...ids.map(t => t.y)) - 3 * tolerance;
        const bottom = Math.max(...ids.map(t => t.y + t.h)) + 3 * tolerance;
        const covered = new Set(spans.flatMap(s => s.tokenIndices));
        for (const row of lines) {
          if (row.y < top || row.y > bottom) continue;
          const first = row.tokens.find(t => aligned(t) && /\d/.test(t.str));
          if (!first || standard.test(first.str) || covered.has(first.tokenIndex)) continue;
          if (/^(?:ssn|tin)[:#]?\d{3}-\d{2}-\d{4}(?:\$|$)/i.test(first.str)) continue;
          const damaged = /\d{2,4}-\d{2,3}-\d{3,5}/.test(first.str) ||
            (/[\[\]|/\\]/.test(first.str) && /\d.*\d/.test(first.str));
          if (damaged || (row.text.includes('$') && !first.str.startsWith('$'))) ambiguous = true;
        }
      }
    }
  }
  return { spans, ambiguous };
}

/** Layer 2: 2D Box-Anchor + Inline Key-Value + Column-Table Spatial Engine over a single page. */
export function detectSpatialSpans(page: PageData, options: SpatialOptions): RedactionSpan[] {
  return inspectSpatialFields(page, options).spans;
}

export function inspectSpatialFields(page: PageData, options: SpatialOptions) {
  const lines = groupTokensIntoLines(page.tokens);
  const segments = splitLinesIntoSegments(lines, page.width);
  const out: RedactionSpan[] = [];
  const counter = { n: 0 };
  const issuerOwnedSegments = new Set<LineSegment>();

  for (const line of lines) {
    extractInlineLabeledSpans(line, page, out, counter);
  }

  for (const seg of segments) {
    if (isNumericOrTabularSegment(seg)) continue;
    const matches = matchAllAnchorRulesInSegment(seg, page.ocrUsed);
    if (matches.length === 0) continue;

    for (const matched of matches) {
      if (matched.rule.isIssuerSide && !options.redactEin) {
        issuerOwnedSegments.add(matched.subSegment);
        // Stop issuer block at first City/State/ZIP line; NEVER let `issuer_ein` swallow recipient lines below!
        if (matched.rule.allowAddressBelow) {
          for (const child of findSegmentsBelow(matched.subSegment, segments, 4, false, true)) {
            issuerOwnedSegments.add(child);
          }
        } else if (!/\b\d{2}-\d{7}\b/.test(matched.subSegment.text)) {
          for (const child of findSegmentsBelow(matched.subSegment, segments, 1, false, false)) {
            if (/\b\d{2}-\d{7}\b/.test(child.text)) {
              issuerOwnedSegments.add(child);
            }
          }
        }
        if (matched.rule.id === 'issuer_ein') {
          const inlineToks = extractInlineAfterColon(matched.subSegment);
          const cands =
            inlineToks.length > 0
              ? [{ tokens: inlineToks, text: inlineToks.map((t) => t.str).join(' ') }]
              : findSegmentsBelow(matched.subSegment, segments, 1, false);
          for (const c of cands) {
            if (/\b\d{3}-\d{2}-\d{4}\b/.test(c.text)) {
              addSpatialSpan(out, counter, page.pageIndex, 'SSN', c.tokens, 0.96, 'payer_ssn');
            }
          }
        }
        continue;
      }
      resolveAnchorValue(
        matched.rule,
        matched.subSegment,
        segments,
        page.ocrUsed,
        out,
        counter,
        matched.inlineAfterPhrase,
      );
    }
  }

  recipientStreets(segments, issuerOwnedSegments, out, counter);
  detectUnanchoredAddressBlocks(segments, issuerOwnedSegments, page.ocrUsed, out, counter);
  const columns = inspectIdentifierColumns(page, lines, segments);
  out.push(...columns.spans);
  return { spans: out, ambiguous: columns.ambiguous };
}

export { isFinancialInstitutionText };

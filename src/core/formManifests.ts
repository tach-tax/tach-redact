export {
  extractPageYearTokens,
  resolveDocumentCalendarYear,
  type CalendarYear,
  type PageYearToken,
  type RevisionDate,
} from './yearRoles.ts';

/**
 * REDACT-S3: Pinned official IRS form box manifests listing EVERY printed box
 * (both target and competing boxes) so 2D cell partitioning happens across the full form
 * before any candidate amount filtering.
 * REDACT-S6 year-role resolution lives in `yearRoles.ts` and is re-exported above.
 */

export type PreparedFormType = 'W-2' | '1099-INT' | '1099-DIV' | '1099-NEC';

export interface FormBoxSpec {
  readonly box: string;
  readonly label: string;
  readonly pattern: RegExp;
  /** True only for boxes extracted into PreparedDocument.fields; false for competing boxes that still partition cells! */
  readonly extract: boolean;
}

export interface FormManifest {
  readonly formType: PreparedFormType;
  readonly boxes: readonly FormBoxSpec[];
}

export const FORM_MANIFESTS: Readonly<Record<PreparedFormType, FormManifest>> = {
  'W-2': {
    formType: 'W-2',
    boxes: [
      { box: 'a', label: "Employee's social security number", pattern: /^employee(?:['’]s|s)?\s+social\s+security\s+(?:number|no\.?)$/i, extract: false },
      { box: 'b', label: 'Employer identification number (EIN)', pattern: /^employer\s+(?:identification|id)\s+number(?:\s*\(ein\))?$/i, extract: false },
      { box: 'c', label: "Employer's name, address, and ZIP code", pattern: /^employer(?:['’]s|s)?\s+name/i, extract: false },
      { box: 'd', label: 'Control number', pattern: /^control\s+number$/i, extract: false },
      { box: 'e', label: "Employee's first name and initial", pattern: /^employee(?:['’]s|s)?\s+(?:first\s+)?name/i, extract: false },
      { box: 'f', label: "Employee's address and ZIP code", pattern: /^employee(?:['’]s|s)?\s+address/i, extract: false },
      { box: '1', label: 'Wages, tips, other compensation', pattern: /^wages(?:,?\s*tips,?\s*other\s+comp(?:ensation)?\.?)?$/i, extract: true },
      { box: '2', label: 'Federal income tax withheld', pattern: /^federal\s+(?:income\s+)?tax\s+(?:withheld|withholding)$/i, extract: true },
      { box: '3', label: 'Social security wages', pattern: /^social\s+security\s+wages$/i, extract: false },
      { box: '4', label: 'Social security tax withheld', pattern: /^social\s+security\s+tax\s+(?:withheld|withholding)$/i, extract: false },
      { box: '5', label: 'Medicare wages and tips', pattern: /^medicare\s+wages(?:\s+and\s+tips)?$/i, extract: false },
      { box: '6', label: 'Medicare tax withheld', pattern: /^medicare\s+tax\s+(?:withheld|withholding)$/i, extract: false },
      { box: '7', label: 'Social security tips', pattern: /^social\s+security\s+tips$/i, extract: false },
      { box: '8', label: 'Allocated tips', pattern: /^allocated\s+tips$/i, extract: false },
      { box: '10', label: 'Dependent care benefits', pattern: /^dependent\s+care\s+benefits$/i, extract: false },
      { box: '11', label: 'Nonqualified plans', pattern: /^nonqualified\s+plans$/i, extract: false },
      { box: '12a', label: 'Code 12a', pattern: /^(?:see\s+instructions\s+for\s+box\s+12|code\b.*)?$/i, extract: false },
      { box: '12b', label: 'Code 12b', pattern: /^(?:code\b.*)?$/i, extract: false },
      { box: '12c', label: 'Code 12c', pattern: /^(?:code\b.*)?$/i, extract: false },
      { box: '12d', label: 'Code 12d', pattern: /^(?:code\b.*)?$/i, extract: false },
      { box: '13', label: 'Statutory employee / Retirement plan / Third-party sick pay', pattern: /^(?:statutory\s+employee|retirement\s+plan)/i, extract: false },
      { box: '14', label: 'Other', pattern: /^other$/i, extract: false },
      { box: '15', label: 'State', pattern: /^state(?:\s+employer(?:['’]s|s)?\s+state\s+id.*)?$/i, extract: false },
      { box: '16', label: 'State wages, tips, etc.', pattern: /^state\s+wages(?:,?\s*tips,?\s*etc\.?)?$/i, extract: false },
      { box: '17', label: 'State income tax', pattern: /^state\s+(?:income\s+)?tax(?:\s+withheld)?$/i, extract: false },
      { box: '18', label: 'Local wages, tips, etc.', pattern: /^local\s+wages(?:,?\s*tips,?\s*etc\.?)?$/i, extract: false },
      { box: '19', label: 'Local income tax', pattern: /^local\s+(?:income\s+)?tax$/i, extract: false },
      { box: '20', label: 'Locality name', pattern: /^locality\s+name$/i, extract: false },
    ],
  },
  '1099-INT': {
    formType: '1099-INT',
    boxes: [
      { box: '1', label: 'Interest income', pattern: /^interest\s+income$/i, extract: true },
      { box: '2', label: 'Early withdrawal penalty', pattern: /^early\s+withdrawal\s+penalty$/i, extract: false },
      { box: '3', label: 'Interest on U.S. Savings Bonds and Treasury obligations', pattern: /^interest\s+on\s+u\.?s\.?\s+savings\s+bonds/i, extract: false },
      { box: '4', label: 'Federal income tax withheld', pattern: /^federal\s+(?:income\s+)?tax\s+(?:withheld|withholding)$/i, extract: true },
      { box: '5', label: 'Investment expenses', pattern: /^investment\s+expenses$/i, extract: false },
      { box: '6', label: 'Foreign tax paid', pattern: /^foreign\s+tax\s+paid$/i, extract: false },
      { box: '7', label: 'Foreign country or U.S. possession', pattern: /^foreign\s+country/i, extract: false },
      { box: '8', label: 'Tax-exempt interest', pattern: /^tax[- ]?exempt\s+interest$/i, extract: false },
      { box: '9', label: 'Specified private activity bond interest', pattern: /^specified\s+private\s+activity/i, extract: false },
      { box: '10', label: 'Market discount', pattern: /^market\s+discount$/i, extract: false },
      { box: '11', label: 'Bond premium', pattern: /^bond\s+premium$/i, extract: false },
      { box: '12', label: 'Bond premium on Treasury obligations', pattern: /^bond\s+premium\s+on\s+treasury/i, extract: false },
      { box: '13', label: 'Bond premium on tax-exempt bond', pattern: /^bond\s+premium\s+on\s+tax[- ]?exempt/i, extract: false },
      { box: '14', label: 'Tax-exempt and tax credit bond CUSIP no.', pattern: /^tax[- ]?exempt\s+and\s+tax\s+credit/i, extract: false },
      { box: '15', label: 'State', pattern: /^state$/i, extract: false },
      { box: '16', label: 'State identification no.', pattern: /^state\s+(?:identification|id)/i, extract: false },
      { box: '17', label: 'State tax withheld', pattern: /^state\s+tax\s+withheld$/i, extract: false },
    ],
  },
  '1099-DIV': {
    formType: '1099-DIV',
    boxes: [
      { box: '1a', label: 'Total ordinary dividends', pattern: /^(?:total\s+)?ordinary\s+dividends$/i, extract: true },
      { box: '1b', label: 'Qualified dividends', pattern: /^qualified\s+dividends$/i, extract: true },
      { box: '2a', label: 'Total capital gain distributions', pattern: /^total\s+capital\s+gain\s+distr/i, extract: false },
      { box: '2b', label: 'Unrecap. Sec. 1250 gain', pattern: /^unrecap\.?\s*sec\.?\s*1250/i, extract: false },
      { box: '2c', label: 'Section 1202 gain', pattern: /^section\s+1202/i, extract: false },
      { box: '2d', label: 'Collectibles (28%) gain', pattern: /^collectibles/i, extract: false },
      { box: '2e', label: 'Section 897 ordinary dividends', pattern: /^section\s+897\s+ordinary/i, extract: false },
      { box: '2f', label: 'Section 897 capital gain', pattern: /^section\s+897\s+capital/i, extract: false },
      { box: '3', label: 'Nondividend distributions', pattern: /^nondividend\s+distributions$/i, extract: false },
      { box: '4', label: 'Federal income tax withheld', pattern: /^federal\s+(?:income\s+)?tax\s+(?:withheld|withholding)$/i, extract: true },
      { box: '5', label: 'Section 199A dividends', pattern: /^section\s+199a/i, extract: false },
      { box: '6', label: 'Investment expenses', pattern: /^investment\s+expenses$/i, extract: false },
      { box: '7', label: 'Foreign tax paid', pattern: /^foreign\s+tax\s+paid$/i, extract: false },
      { box: '8', label: 'Foreign country or U.S. possession', pattern: /^foreign\s+country/i, extract: false },
      { box: '9', label: 'Cash liquidation distributions', pattern: /^cash\s+liquidation/i, extract: false },
      { box: '10', label: 'Noncash liquidation distributions', pattern: /^noncash\s+liquidation/i, extract: false },
      { box: '11', label: 'FATCA filing requirement', pattern: /^fatca/i, extract: false },
      { box: '12', label: 'Exempt-interest dividends', pattern: /^exempt[- ]?interest\s+dividends$/i, extract: false },
      { box: '13', label: 'Specified private activity bond interest dividends', pattern: /^specified\s+private\s+activity/i, extract: false },
      { box: '14', label: 'State', pattern: /^state$/i, extract: false },
      { box: '15', label: 'State identification no.', pattern: /^state\s+(?:identification|id)/i, extract: false },
      { box: '16', label: 'State tax withheld', pattern: /^state\s+tax\s+withheld$/i, extract: false },
    ],
  },
  '1099-NEC': {
    formType: '1099-NEC',
    boxes: [
      { box: '1', label: 'Nonemployee compensation', pattern: /^non[- ]?employee\s+compensation$/i, extract: true },
      { box: '2', label: 'Payer made direct sales totaling $5,000 or more', pattern: /^payer\s+made\s+direct\s+sales/i, extract: false },
      { box: '4', label: 'Federal income tax withheld', pattern: /^federal\s+(?:income\s+)?tax\s+(?:withheld|withholding)$/i, extract: true },
      { box: '5', label: 'State tax withheld', pattern: /^state\s+tax\s+withheld$/i, extract: false },
      { box: '6', label: "State/Payer's state no.", pattern: /^state\/payer/i, extract: false },
      { box: '7', label: 'State income', pattern: /^state\s+income$/i, extract: false },
    ],
  },
};

import type { RedactionCategory } from './types.ts';

/**
 * Closed box-anchor label definitions for spatial mask proposals.
 * Mask proposals ONLY — never used by `outputWitness.ts` or `assurance.ts`.
 */

export interface AnchorRule {
  readonly id: string;
  readonly category: RedactionCategory;
  readonly phrases: readonly string[];
  readonly isIssuerSide: boolean;
  readonly allowAddressBelow: boolean;
  readonly allowSingleWordName?: boolean;
  readonly multiRowColumn?: boolean;
}

export const ANCHOR_RULES: readonly AnchorRule[] = [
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
      'if the qualifying person is a child but not your dependent',
      'enter the child s name',
      'and full name here',
      'name see instructions and attach statement if required',
      'designee s name',
      'designee s',
      'preparer s name',
      'preparers name',
      'paid preparer s name',
      'prepared for',
      'name s shown on return',
      'names shown on return',
      'name shown on return',
      'pay to the order of',
      'to the order of',
      'order of',
      'payable to',
      'pay to',
      'payee',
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
      'address or description of property securing mortgage',
      'address or description of property securing',
      'address or description of property',
      'address of property securing mortgage',
      'address of property securing',
      'description of property securing',
      'property securing mortgage',
      'property securing',
      'property address',
      'address of property',
      'street address including apt no',
      'street address',
      'recipient s street address',
      'employee s address',
      'mailing address',
      'home address',
      'residence',
      'residential address',
      'recipient address',
    ],
    isIssuerSide: false,
    allowAddressBelow: false,
  },
  {
    id: 'recipient_apt',
    category: 'STREET_ADDRESS',
    phrases: [
      'apt no',
      'apt number',
      'apartment no',
      'apartment number',
      'unit no',
      'unit number',
    ],
    isIssuerSide: false,
    allowAddressBelow: false,
  },
  {
    id: 'pin_number',
    category: 'ACCOUNT_NUMBER',
    phrases: [
      'identity protection pin',
      'protection pin enter it here',
      'protection pin',
      'personal identification number pin',
      'number pin',
      'ip pin',
    ],
    isIssuerSide: false,
    allowAddressBelow: false,
    multiRowColumn: false,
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

export function normLabel(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9#]+/g, ' ').replace(/\s+/g, ' ').trim();
}

export function matchAnchorRule(
  segText: string,
  ocrUsed = false,
): { readonly rule: AnchorRule; readonly matchedPhrase: string; readonly hasInlineColon: boolean } | null {
  const norm = normLabel(segText);
  if (norm.length < 3) return null;
  const paddedNorm = ` ${norm} `;
  for (const rule of ANCHOR_RULES) {
    for (const phrase of rule.phrases) {
      const wordMatch = paddedNorm.includes(` ${phrase} `);
      const ocrGluedMatch = ocrUsed && phrase.length >= 10 && norm.includes(phrase);
      if (wordMatch || ocrGluedMatch) {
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

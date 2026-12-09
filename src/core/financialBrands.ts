// Empirically verified financial institution brand allowlist and legal-entity suffix guard, a data table.
// Probed against Mozilla/smart-pii-redactor-v1-onnx (model_q4.onnx) across 728 institutions, 44 boutique
// person-named firms, and 70 adversarial taxpayers/grantor trusts.

/**
 * Empirically verified multi-word financial institutions that Mozilla/smart-pii-redactor-v1-onnx
 * (model_q4.onnx) mis-tags as PERSON or STREET_ADDRESS in tax-form header contexts.
 *
 * Invariant: EVERY entry has >= 2 tokens (ZERO bare surnames like "morgan", "marcus", "baird").
 * Pair with hasLegalEntitySuffix() for unfamiliar boutique firms and retain existing non-person
 * single-word brand trademarks (e.g. "jpmorgan", "vanguard", "coinbase") in a separate set if needed.
 */
export const CONFIRMED_NER_FINANCIAL_INSTITUTION_PHRASES: readonly string[] = [
  // --- US Wirehouses, Brokerages & Clearing Firms (69) ---
  'a.g. edwards',
  'ag edwards',
  'alex brown',
  'alex. brown',
  'b riley',
  'b. riley',
  'b.c. ziegler',
  'baird private wealth management',
  'baird wealth',
  'bc ziegler',
  'bear stearns',
  'benjamin f edwards',
  'benjamin f. edwards',
  'bernstein private wealth',
  'bny pershing',
  'cambridge investment research',
  'cantor fitzgerald',
  'cetera financial',
  'charles schwab',
  'commonwealth financial network',
  'd.a. davidson',
  'da davidson',
  'dain rauscher',
  'dean witter',
  'donaldson lufkin & jenrette',
  'drexel burnham',
  'edward d jones',
  'edward d. jones & co.',
  'edward d. jones & co. l.p.',
  'edward jones',
  'hilliard lyons',
  'j.j.b. hilliard',
  'j.p. morgan',
  'janney montgomery scott',
  'jjb hilliard',
  'jp morgan',
  'jpmorgan chase',
  'kidder peabody',
  'legg mason',
  'lehman brothers',
  'marcus by goldman sachs',
  'merrill edge',
  'merrill lynch',
  'merrill lynch pierce fenner & smith',
  'morgan stanley',
  'morgan stanley smith barney',
  'oppenheimer & co.',
  'osaic wealth',
  'piper jaffray',
  'piper sandler',
  'raymond james',
  'robert w baird',
  'robert w. baird',
  'salomon smith barney',
  'sanford c bernstein',
  'sanford c. bernstein',
  'schwab one',
  'smith barney',
  'stephens inc.',
  'stephens investment management',
  'stifel financial',
  'stifel independent advisors',
  'stifel nicolaus',
  'td ameritrade',
  'td cowen',
  'ubs painewebber',
  'wedbush morgan',
  'wells fargo',
  'william blair',
  // --- Asset Managers, Mutual Funds & Wealth Managers (53) ---
  'abbot downing',
  'alti tiedemann',
  'alti tiedemann global',
  'artisan partners',
  'baillie gifford',
  'baron capital',
  'baron funds',
  'bny mellon',
  'brown advisory',
  'brown brothers harriman',
  'brown capital management',
  'bryn mawr trust',
  'calamos advisors',
  'davis advisors',
  'davis selected advisers',
  'eaton vance',
  'edelman financial engines',
  'fayez sarofim',
  'federated hermes',
  'first manhattan',
  'frank russell',
  'franklin resources',
  'franklin templeton',
  'grantham mayo van otterloo',
  'harding loevner',
  'harris associates',
  'janus capital',
  'janus henderson',
  'janus henderson investors',
  'jensen investment management',
  'kayne anderson',
  'kayne anderson rudnick',
  'laird norton',
  'loomis sayles',
  'lord abbett',
  'mariner wealth advisors',
  'mellon bank',
  'neuberger berman',
  'nicholas funds',
  'o\'shaughnessy asset management',
  'rockefeller capital management',
  'ruane cunniff',
  'ruane cunniff & goldfarb',
  'sands capital',
  'sands capital management',
  'shelby cullom davis',
  't rowe price',
  't. rowe price',
  'tiedemann advisors',
  'tweedy browne',
  'weitz investment management',
  'wetherby asset management',
  'william o\'neil',
  // --- Investment Banks, Elite Boutiques & PE/VC/Hedge Fund K-1 Issuers (39) ---
  'andreessen horowitz',
  'bain capital',
  'balyasny asset management',
  'clayton dubilier & rice',
  'd.e. shaw',
  'de shaw',
  'draper fisher jurvetson',
  'edmond de rothschild',
  'elliott management',
  'forstmann little',
  'francisco partners',
  'guggenheim partners',
  'hellman & friedman',
  'houlihan lokey',
  'j.c. flowers',
  'j.h. whitney',
  'jane street',
  'jc flowers',
  'jh whitney',
  'keefe bruyette & woods',
  'khosla ventures',
  'kleiner perkins',
  'kohlberg kravis roberts',
  'lazard asset management',
  'lazard freres',
  'lazard partners',
  'leonard green & partners',
  'macquarie capital',
  'madison dearborn',
  'perella weinberg',
  'rothschild asset management',
  'sandler o\'neill',
  'schonfeld strategic advisors',
  'thoma bravo',
  'thomas h lee partners',
  'thomas h. lee partners',
  'tudor investment',
  'warburg pincus',
  'welsh carson anderson & stowe',
  // --- US National, Regional & Community Banks (22) ---
  'bell bank',
  'bmo harris',
  'bok financial',
  'bremer bank',
  'burke & herbert',
  'busey bank',
  'byline bank',
  'cadence bank',
  'comerica bank',
  'frost bank',
  'fulton bank',
  'hancock whitney',
  'jefferson bank',
  'kearny bank',
  'luther burbank savings',
  'nicolet national bank',
  'renasant bank',
  'sandy spring bank',
  'simmons bank',
  'umpqua bank',
  'wafd bank',
  'webster bank',
  // --- Mortgage Servicers & GSEs (Form 1098) (26) ---
  'carrington mortgage',
  'carrington mortgage services',
  'cenlar fsb',
  'dovenmuehle mortgage',
  'everett financial',
  'fannie mae',
  'fay servicing',
  'freddie mac',
  'freedom mortgage',
  'ginnie mae',
  'guild mortgage',
  'guild mortgage company',
  'lennar mortgage',
  'mr cooper',
  'mr. cooper',
  'nationstar mortgage',
  'phh mortgage',
  'pulte mortgage',
  'quicken loans',
  'rocket mortgage',
  'roundpoint mortgage',
  'rushmore loan management',
  'shea mortgage',
  'shellpoint mortgage',
  'shellpoint mortgage servicing',
  'toll brothers mortgage',
  // --- Student Loan Servicers & Lenders (Form 1098-E) (5) ---
  'fedloan servicing',
  'heartland ecsi',
  'laurel road', // STREET_ADDRESS FP
  'nelnet servicing',
  'sallie mae',
  // --- Retirement, Pension, Annuity & Life Insurance (Form 1099-R / 5498) (29) ---
  'allianz life',
  'athene annuity',
  'berkshire hathaway',
  'brighthouse financial',
  'corebridge financial',
  'gerber life',
  'guardian life',
  'horace mann',
  'jackson national',
  'jackson national life',
  'john hancock',
  'john hancock life',
  'john hancock retirement',
  'lafayette life',
  'lincoln financial',
  'lincoln national',
  'lincoln national life',
  'nationwide financial',
  'nationwide retirement',
  'northwestern mutual',
  'pacific life',
  'penn mutual',
  'principal life',
  'symetra life',
  'the hartford',
  'thrivent financial',
  'transamerica retirement',
  'voya financial',
  'voya retirement',
  // --- HSA / FSA / Benefits Custodians (Form 1099-SA / 5498-SA) (4) ---
  'chard snyder',
  'inspira financial',
  'navia benefit solutions',
  'wex health',
  // --- Payroll, PEO, Equity & Transfer Agents (W-2 / 3921 / 3922) (1) ---
  'mellon investor services',
  // --- Accounting, CPA, Tax Prep & Insurance Brokerage Firms (62) ---
  'anchin block & anchin',
  'andersen tax',
  'arthur andersen',
  'arthur j gallagher',
  'arthur j. gallagher',
  'baker tilly',
  'baker tilly us',
  'bdo usa',
  'bennett thrasher',
  'berkowitz pollack brant',
  'brown & brown',
  'cherry bekaert',
  'citrin cooperman',
  'clark nuber',
  'clifton larson allen',
  'cohn reznick',
  'cohnreznick llp',
  'crowe horwath',
  'crowe llp',
  'deloitte & touche',
  'deloitte tax',
  'dixon hughes goodman',
  'doeren mayhew',
  'eide bailly',
  'eisner amper',
  'eisneramper llp',
  'elliott davis',
  'ernst & young',
  'forvis mazars',
  'frank rimerman',
  'frazier & deeter',
  'gallagher benefit services',
  'grant thornton',
  'green hasson janks',
  'guy carpenter',
  'holthouse carlin & van trigt',
  'jackson hewitt',
  'katz sapper & miller',
  'kaufman rossin',
  'marcum llp',
  'marks paneth',
  'marsh & mclennan',
  'marsh mclennan',
  'mauldin & jenkins',
  'mayer hoffman mccann',
  'miller kaplan',
  'moss adams',
  'o\'connor davies',
  'oliver wyman',
  'pkf o\'connor davies',
  'plante moran',
  'prager metis',
  'rubin brown',
  'ryan specialty',
  'squar milner',
  'towers watson',
  'warren averett',
  'weaver and tidwell',
  'whitley penn',
  'willis towers watson',
  'windham brannon',
  'wipfli llp',
  // --- Expat & International Private Banks & Brokerages (CH/UK/EU/CA/AU/SG/HK/JP) (63) ---
  'a.j. bell',
  'aj bell',
  'arbuthnot latham',
  'bank j. safra sarasin',
  'bank julius baer',
  'bell potter',
  'berenberg bank',
  'bethmann bank',
  'bmo nesbitt burns',
  'brewin dolphin',
  'brooks macdonald',
  'brown shipley',
  'c hoare',
  'c. hoare',
  'canaccord genuity',
  'cazenove capital',
  'charles stanley',
  'cibc wood gundy',
  'close brothers',
  'dbs vickers',
  'degroof petercam',
  'evelyn partners',
  'forsyth barr',
  'hang seng bank',
  'hargreaves lansdown',
  'hauck aufhauser lampe',
  'j safra sarasin',
  'j. safra sarasin',
  'joh berenberg',
  'joh. berenberg',
  'julius baer',
  'kleinwort hambros',
  'kotak mahindra',
  'lombard odier',
  'm.m. warburg',
  'macquarie bank',
  'macquarie private bank',
  'maerki baumann',
  'maybank kim eng',
  'merck finck',
  'metzler bank',
  'mm warburg',
  'nesbitt burns',
  'oddo bhf',
  'ord minnett',
  'panmure gordon',
  'peel hunt',
  'quilter cheviot',
  'rathbone brothers',
  'rbc brewin dolphin',
  'richardson wealth',
  'sal oppenheim',
  'sal. oppenheim',
  'saxo bank',
  'shaw and partners',
  'smbc nikko',
  'smith & williamson',
  'stonehage fleming',
  'tilney smith & williamson',
  'uob kay hian',
  'van lanschot kempen',
  'wing lung bank',
  'wood gundy',
  // --- Street-Word / Place-Word Financial Institutions (STREET_ADDRESS & PERSON) (4) ---
  'fifth third',
  'hudson river trading',
  'park avenue securities', // STREET_ADDRESS FP
  'sixth street',
  // --- Consumer Banks, Fintech & 1099-K / 1099-DA Issuers (6) ---
  'ally bank',
  'barclays us',
  'e*trade from morgan stanley',
  'sofi bank',
  'swan bitcoin',
  'truist bank',
];

export const SAFE_SINGLE_TOKEN_FINANCIAL_BRANDS: readonly string[] = [
  'jpmorgan', 'vanguard', 'fidelity', 'robinhood', 'ameritrade', 'etrade',
  'e*trade', 'citibank', 'citigroup', 'barclays', 'wealthfront', 'betterment',
  'altruist', 'webull', 'tastytrade', 'firstrade', 'coinbase', 'kraken',
  'paypal', 'venmo', 'payoneer', 'revolut', 'paychex', 'adp',
  'gusto', 'rippling', 'workday', 'trinet', 'justworks', 'paylocity',
  'paycor', 'ceridian', 'dayforce', 'frankcrum', 'intuit', 'quickbooks',
  'computershare', 'equiniti', 'broadridge', 'angellist', 'shareworks', 'solium',
  'carta', 'massmutual', 'transamerica', 'prudential', 'metlife', 'nationwide',
  'woodmenlife', 'tiaa-cref', 'healthequity', 'wageworks', 'benefitwallet', 'payflex',
  'pennymac', 'loancare', 'shellpoint', 'newrez', 'cenlar', 'ocwen',
  'nelnet', 'mohela', 'edfinancial', 'aidvantage', 'navient', 'keybank',
  'suntrust', 'townebank', 'wesbanco', 'comerica', 'wintrust', 'flagstar',
  'arvest', 'zions', 'cliftonlarsonallen', 'eisneramper', 'cohnreznick', 'withumsmith+brown',
  'rubinbrown', 'singerlewak', 'pricewaterhousecoopers', 'swissquote', 'scotiamcleod', 'alliancebernstein',
  'painewebber', 'oppenheimerfunds',
];

export const GOV_AND_TAX_AGENCY_PHRASES: readonly string[] = [
  'internal revenue service',
  'social security administration',
  'department of the treasury',
  'franchise tax board',
  'charles schwab & co',
  'charles schwab bank',
  'fidelity investments',
  'fidelity brokerage',
  'national financial services',
  'vanguard marketing',
  'interactive brokers',
  'robinhood securities',
  'bofa securities',
  'bank of america',
  'ubs financial',
  'principal financial',
  'pershing llc',
  'apex clearing',
  'gemini trust',
  'american stock transfer',
];

/**
 * Tier 1: Unambiguous legal-entity suffixes (never a human surname or personal living trust).
 * Safe to run at 2D line-segment level in protect.ts / ner.ts (NOT just on the stripped NER span!).
 * P0-5: N.A., S.A., P.C., L.P. require dots (never bare "NA"/"SA" colliding with "KIM NA" / "ANA SA")
 * or a preceding corporate noun, and never apply when recipient-anchored.
 */
const TIER1_LEGAL_ENTITY_SUFFIX_RE =
  /(?:^|[\s,])(?:l\.?\s*l\.?\s*c\.?|l\.?\s*l\.?\s*p\.?|p\.?\s*l\.?\s*l\.?\s*c\.?|inc\.?|incorporated|corp\.?|corporation|ltd\.?|limited|p\.?\s*l\.?\s*c\.?|f\.?\s*s\.?\s*b\.?|s\.?\s*s\.?\s*b\.?|gmbh|pty\.?\s+ltd\.?|pte\.?\s+ltd\.?|&\s*co\.?|&\s*company|&\s*cie\.?|&\s*sons?|credit\s+union|securities|advisors|advisers|financial|investments|partners|partnership|management|insurance|mortgage|clearing|brokerage|mutual|funds|bancorp|bancshares|holdings|servicing|lending|ventures|associates|cpas?|solutions|technologies|systems|company)\s*$/i;

const DOTTED_OR_CORP_INITIALISM_SUFFIX_RE =
  /(?:(?:^|[\s,])(?:n\.\s*a\.|s\.\s*a\.|p\.\s*c\.|l\.\s*p\.)|(?:bank|trust|national|federal|partners|capital|group|fund|holdings|advisors|advisers|management|securities|financial|co\.|company|&\s*co\.?)\s+(?:n\.?\s*a\.?|s\.?\s*a\.?|p\.?\s*c\.?|l\.?\s*p\.?))\s*$/i;

/**
 * Tier 2: Entity suffixes with rare surname ("Sarah Bank", "David Co") or personal-trust collision risk.
 * Require trailing period on "Co." (never bare "Co"), and apply ONLY when NOT recipient-anchored.
 */
const TIER2_PAYER_ENTITY_SUFFIX_RE =
  /(?:^|[\s,])(?:bank|(?:bank|national|federal|financial|company|state|northern|wilmington|bessemer|gemini)\s+trust|capital|group|wealth|advisory|realty|savings|services)\s*$/i;

/** Personal grantor trusts / estates and individual credentials MUST still be redacted. */
const PERSONAL_TRUST_OR_ESTATE_RE =
  /\b(?:revocable|irrevocable|living|family\s+trust|grantor|testamentary|charitable\s+trust|special\s+needs\s+trust|ttee|trustee|fbo|u\/a|dtd|estate\s+of)\b/i;
const PERSONAL_CREDENTIAL_RE =
  /,\s*(?:cpa|md|phd|esq\.?|dds|do|rn|jd|cfa|cfp|jr\.?|sr\.?|ii|iii|iv)\s*$/i;

export function hasLegalEntitySuffix(segmentText: string, isRecipientAnchored = false): boolean {
  const trimmed = segmentText.trim().replace(/\s+(?:EIN|FEIN|TIN|Tax\s+ID|Employer\s+ID|Payer(?:'s)?\s+TIN)\b.*$/i, '').replace(/[;:]+$/, '').trim();
  if (trimmed.split(/\s+/).filter(Boolean).length < 2) return false;
  if (PERSONAL_TRUST_OR_ESTATE_RE.test(trimmed)) return false;
  if (PERSONAL_CREDENTIAL_RE.test(trimmed)) return false;
  if (/(?:&|Partners|Bank|Group)\s+(?:[A-Za-z]+\s+)?AG$/.test(trimmed)) return true;
  if (TIER1_LEGAL_ENTITY_SUFFIX_RE.test(trimmed)) return true;
  if (!isRecipientAnchored && DOTTED_OR_CORP_INITIALISM_SUFFIX_RE.test(trimmed)) return true;
  return !isRecipientAnchored && TIER2_PAYER_ENTITY_SUFFIX_RE.test(trimmed);
}

const CORPORATE_OR_INSTITUTION_NOUN_RE =
  /\b(?:bank|bancorp|capital|advisors|advisers|management|securities|mortgage|financial|trust|fund|funds|group|partners|partnership|ventures|investments|investment|services|servicing|life|insurance|mutual|retirement|clearing|brokerage|holdings|solutions|tax|wealth|savings|lending|trading|research|network|engines|advisory|health|benefits|benefit|company|co|inc|llc|llp|lp|ltd|fsb|usa|global|us|private|national|investor|asset|strategic|bitcoin|loans|independent|specialty|one|edge|direct|credit|union)\b/i;

const STREET_WORD_BRAND_RE = /\b(?:street|road|avenue|lane|drive|boulevard|court|way|place|third)\b/i;

/**
 * Generated at module load from CONFIRMED_NER_FINANCIAL_INSTITUTION_PHRASES (P0-5):
 * Two- or three-token alphabetic brand phrases with no corporate/financial noun
 * (e.g. "alex brown", "edward jones", "raymond james", "john hancock", "william blair")
 * plus street-word brand phrases ("sixth street", "laurel road", "jane street", "fifth third").
 * These require issuer corroboration (issuer anchor, legal suffix, EIN, or form header)
 * before protecting or marking issuer-owned.
 */
export const PERSON_SHAPED_BRANDS: ReadonlySet<string> = new Set(
  CONFIRMED_NER_FINANCIAL_INSTITUTION_PHRASES.map((p) => p.toLowerCase().trim()).filter((phrase) => {
    if (phrase.includes('&') || phrase.includes('*') || phrase.includes("'")) return false;
    if (CORPORATE_OR_INSTITUTION_NOUN_RE.test(phrase)) return false;
    const toks = phrase.replace(/\./g, '').split(/\s+/).filter(Boolean);
    if (toks.length < 2 || toks.length > 3) return false;
    return toks.every((t) => /^[a-z]+$/.test(t));
  }),
);

export const STREET_SHAPED_BRANDS: ReadonlySet<string> = new Set(
  CONFIRMED_NER_FINANCIAL_INSTITUTION_PHRASES.map((p) => p.toLowerCase().trim()).filter(
    (phrase) => !CORPORATE_OR_INSTITUTION_NOUN_RE.test(phrase) && STREET_WORD_BRAND_RE.test(phrase),
  ),
);

export function isAmbiguousBrandPhrase(normalizedPhrase: string): boolean {
  const nodot = normalizedPhrase.replace(/\.(?=\s|$)/g, '').replace(/\s+/g, ' ').trim();
  return (
    PERSON_SHAPED_BRANDS.has(normalizedPhrase) ||
    PERSON_SHAPED_BRANDS.has(nodot) ||
    STREET_SHAPED_BRANDS.has(normalizedPhrase) ||
    STREET_SHAPED_BRANDS.has(nodot)
  );
}

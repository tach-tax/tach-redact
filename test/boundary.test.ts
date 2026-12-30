import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC_DIR = resolve(import.meta.dirname, '../src');
const CORE_DIR = resolve(import.meta.dirname, '../src/core');
const BROWSER_DIR = resolve(import.meta.dirname, '../src/browser');

const FORBIDDEN_CORE_IMPORTS: readonly RegExp[] = [
  /from\s+['"]node:/,
  /from\s+['"](?:fs|path|os|process|child_process|crypto|buffer|url|stream|util|http|https|net|tls|worker_threads)['"]/,
  /from\s+['"]onnxruntime-node['"]/,
  /from\s+['"]@napi-rs\/canvas['"]/,
  /from\s+['"]tesseract\.js['"]/,
  /from\s+['"]\.\.\/cli\//,
];

const FORBIDDEN_BROWSER_IMPORTS: readonly RegExp[] = [
  /from\s+['"]node:/,
  /from\s+['"](?:fs|path|os|process|child_process|crypto|buffer|url|stream|util|http|https|net|tls|worker_threads)['"]/,
  /from\s+['"]onnxruntime-node['"]/,
  /from\s+['"]@napi-rs\/canvas['"]/,
  /from\s+['"]\.\.\/cli\//,
];

const FORBIDDEN_GLOBALS: readonly RegExp[] = [
  /\bprocess\.env\b/,
  /\bprocess\.cwd\b/,
  /\bBuffer\.from\b/,
  /\bBuffer\.alloc\b/,
];

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listTsFiles(full));
    else if (name.endsWith('.ts')) out.push(full);
  }
  return out.sort();
}

/** Strips line and block comments cleanly while preserving string literals. */
function stripTsComments(src: string): string {
  let out = '';
  let i = 0;
  let quote: string | null = null;
  while (i < src.length) {
    const ch = src[i]!;
    const next = src[i + 1];
    if (quote !== null) {
      out += ch;
      if (ch === '\\' && next !== undefined) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      i += 2;
      out += ' ';
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** Extracts static imports/exports, dynamic imports, imported bindings, and property accesses outside comments. */
function collectModuleDependencies(filePath: string): {
  readonly runtimeSpecifiers: readonly string[];
  readonly specifiers: readonly string[];
  readonly importedNames: readonly string[];
  readonly propertyAccesses: readonly string[];
} {
  const code = stripTsComments(readFileSync(filePath, 'utf8'));
  const runtimeSpecifiers: string[] = [];
  const specifiers: string[] = [];
  const importedNames: string[] = [];
  const propertyAccesses: string[] = [];

  // Static import / export ... from '...'
  for (const m of code.matchAll(/\b(?:import|export)\s+(type\s+)?([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g)) {
    const isTypeOnly = m[1] !== undefined;
    const clause = m[2] ?? '';
    const spec = m[3]!;
    specifiers.push(spec);
    if (!isTypeOnly) runtimeSpecifiers.push(spec);
    for (const brace of clause.matchAll(/\{([^}]*)\}/g)) {
      for (const item of (brace[1] ?? '').split(',')) {
        const cleaned = item.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]?.trim();
        if (cleaned && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(cleaned)) importedNames.push(cleaned);
      }
    }
  }
  // Side-effect import '...'
  for (const m of code.matchAll(/\bimport\s+['"]([^'"]+)['"]/g)) {
    specifiers.push(m[1]!);
    runtimeSpecifiers.push(m[1]!);
  }
  // Dynamic import('...')
  for (const m of code.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    specifiers.push(m[1]!);
    runtimeSpecifiers.push(m[1]!);
  }
  // Property accesses (.foo) outside string literals
  const noStrings = code.replace(/(["'`])(?:\\[\s\S]|(?!\1)[^\\])*\1/g, '""');
  for (const m of noStrings.matchAll(/\.([A-Za-z_$][A-Za-z0-9_$]*)\b/g)) {
    propertyAccesses.push(m[1]!);
  }
  return { runtimeSpecifiers, specifiers, importedNames, propertyAccesses };
}

describe('@tach-tax/redact v0.4.0 architectural hard boundaries (AST-enforced)', () => {
  it('outputWitness.ts, outputAudit.ts, and pdfStructure.ts NEVER transitively import detector, zoning, protection-policy, or exemption modules, and enforce output-only data boundaries', () => {
    const forbiddenModules = [
      'patterns',
      'spatial',
      'labelRules',
      'protect',
      'propagate',
      'ner',
      'financialBrands',
      'forms',
      'ledger',
      'burn',
      'ocr.ts',
      'pageZones',
      'visualRules',
      'tokenClass',
      'disclosurePolicy',
    ];

    // Full transitive RUNTIME import closure (BFS) from each witness entrypoint.
    const collectTransitive = (startFile: string): string[] => {
      const visited = new Set<string>();
      const queue: string[] = [startFile];
      const allSpecs: string[] = [];
      while (queue.length > 0) {
        const cur = queue.shift()!;
        if (visited.has(cur)) continue;
        visited.add(cur);
        const { runtimeSpecifiers } = collectModuleDependencies(cur);
        for (const spec of runtimeSpecifiers) {
          allSpecs.push(`${basename(cur)} -> ${spec}`);
          if (spec.startsWith('./') || spec.startsWith('../')) {
            const next = resolve(cur, '..', spec);
            if (!visited.has(next) && statSync(next, { throwIfNoEntry: false })?.isFile()) {
              queue.push(next);
            }
          }
        }
      }
      return allSpecs;
    };

    for (const witnessFile of ['outputWitness.ts', 'outputAudit.ts', 'pdfStructure.ts']) {
      const fullPath = join(CORE_DIR, witnessFile);
      const closure = collectTransitive(fullPath);
      const violations: string[] = [];
      for (const edge of closure) {
        const lower = edge.toLowerCase();
        for (const forbidden of forbiddenModules) {
          if (lower.includes(forbidden.toLowerCase())) {
            violations.push(`${witnessFile} transitively imports forbidden module (${edge}, matched "${forbidden}")`);
          }
        }
      }
      expect(violations).toEqual([]);
    }

    // Strict data-boundary check: witness interfaces must NOT accept detector spans, redactedValues, or burner expectations!
    const witnessSrc = stripTsComments(readFileSync(join(CORE_DIR, 'outputWitness.ts'), 'utf8'));
    const auditSrc = stripTsComments(readFileSync(join(CORE_DIR, 'outputAudit.ts'), 'utf8'));
    expect(witnessSrc).not.toMatch(/\bredactedValues\b|\bapprovedSpans\b|\bexpectedPreservedProtectedTokens\b/);
    expect(auditSrc).not.toMatch(/\bapprovedSpans\b|\bRedactionSpan\b|\bexpectedPreservedProtectedTokens\b|\bvisibleInputProtectedTokens\b/);
  });

  it('assurance.ts takes ZERO coordinates and ZERO layout geometry (AST-enforced)', () => {
    const assurancePath = join(CORE_DIR, 'assurance.ts');
    const { specifiers, importedNames, propertyAccesses } = collectModuleDependencies(assurancePath);

    // Must not import geometry, spatial, forms, or any coordinate type
    for (const spec of specifiers) {
      expect(spec).not.toMatch(/geometry|spatial|forms|pageZones|visualRules|burn|protect|patterns|labelRules/i);
    }
    for (const name of importedNames) {
      expect(name).not.toMatch(/BBox|PublicRedactionBox|PageFormInstance|ExpectedPersonRow|TextLine|LineSegment/);
    }
    for (const prop of propertyAccesses) {
      expect(['bbox', 'normalizedBBox', 'yMin', 'yMax', 'xMin', 'xMax', 'boxes', 'formsByPage']).not.toContain(prop);
    }
  });

  it('ZERO pageZones.ts, visualRules.ts, or legacy coupled audit.ts files exist in src/', () => {
    const allFiles = listTsFiles(SRC_DIR).map((f) => basename(f));
    expect(allFiles).not.toContain('pageZones.ts');
    expect(allFiles).not.toContain('visualRules.ts');
    expect(allFiles).not.toContain('audit.ts');
  });

  it('every new/rewritten v0.4.0 module stays small and deep (< 500 lines)', () => {
    const boundedModules = [
      'src/core/captions.ts',
      'src/core/tokenClass.ts',
      'src/core/ledger.ts',
      'src/core/forms.ts',
      'src/core/labelRules.ts',
      'src/core/pdfStructure.ts',
      'src/core/outputWitness.ts',
      'src/core/witnessChecks.ts',
      'src/core/outputAudit.ts',
      'src/core/assurance.ts',
      'src/core/finalize.ts',
      'src/core/workerProtocol.ts',
      'src/core/pipeline.ts',
      'src/core/moneySyntax.ts',
      'src/core/amountOwnership.ts',
      'src/core/signInk.ts',
      'src/core/amountReconciliation.ts',
      'src/core/displayedAmount.ts',
      'src/core/yearRoles.ts',
      'src/core/formManifests.ts',
      'src/core/manifestAnchors.ts',
      'src/core/formCells.ts',
      'src/core/prepare.ts',
      'src/core/formFooters.ts',
      'src/cli/fsSafety.ts',
    ];
    for (const rel of boundedModules) {
      const lines = readFileSync(resolve(import.meta.dirname, '..', rel), 'utf8').split('\n').length;
      expect(lines, `${rel} exceeded 500-line budget (${lines} lines)`).toBeLessThanOrEqual(500);
    }
  });
});

describe('@tach-tax/redact runtime-neutral browser boundary', () => {
  it('src/core imports ZERO Node built-ins or Node-only native packages', () => {
    const files = listTsFiles(CORE_DIR);
    expect(files.length).toBeGreaterThanOrEqual(8);

    const violations: string[] = [];
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      for (const re of FORBIDDEN_CORE_IMPORTS) {
        if (re.test(content)) violations.push(`${file}: matched forbidden import ${re.source}`);
      }
      for (const re of FORBIDDEN_GLOBALS) {
        if (re.test(content)) violations.push(`${file}: matched forbidden Node global ${re.source}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it('src/browser imports ZERO Node built-ins or Node-only native packages', () => {
    const files = listTsFiles(BROWSER_DIR);
    expect(files.length).toBeGreaterThanOrEqual(5);

    const violations: string[] = [];
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      for (const re of FORBIDDEN_BROWSER_IMPORTS) {
        if (re.test(content)) violations.push(`${file}: matched forbidden import ${re.source}`);
      }
      for (const re of FORBIDDEN_GLOBALS) {
        if (re.test(content)) violations.push(`${file}: matched forbidden Node global ${re.source}`);
      }
    }
    expect(violations).toEqual([]);
  });
});

describe('@tach-tax/redact core/browser zero-network invariant', () => {
  it('forbids direct network calls (fetch, XMLHttpRequest, WebSocket, sendBeacon) in src/core and src/browser', () => {
    const coreFiles = listTsFiles(CORE_DIR);
    const browserFiles = listTsFiles(BROWSER_DIR);
    const forbidden = /\b(?:fetch\s*\(|XMLHttpRequest|WebSocket|sendBeacon)\b/;
    const hits: string[] = [];
    for (const file of [...coreFiles, ...browserFiles]) {
      const src = readFileSync(file, 'utf8');
      if (forbidden.test(src)) hits.push(file);
    }
    expect(hits).toEqual([]);
  });
});

it('keeps the OCR contract free of runtime dependencies and engine imports', () => {
  const source = readFileSync(join(CORE_DIR, 'ocrEngine.ts'), 'utf8');
  expect(source).not.toMatch(/\bimport(?!\s+type\b)|\bexport\s+(?:\*|\{)[^;]*\bfrom\b/);
  expect(source).not.toMatch(/tesseract|@pdf-lib\/upng/i);
});

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { basename, join, resolve } from 'node:path';
import { parseSync } from 'rolldown/utils';
import { describe, expect, it } from 'vitest';

const SRC_DIR = resolve(import.meta.dirname, '../src');
const CORE_DIR = resolve(import.meta.dirname, '../src/core');
const BROWSER_DIR = resolve(import.meta.dirname, '../src/browser');

const NODE_BUILTINS = new Set<string>(builtinModules.flatMap((m) => [m, `node:${m}`]));
const FORBIDDEN_CORE_PACKAGES = new Set<string>([
  'onnxruntime-node',
  '@napi-rs/canvas',
  'tesseract.js',
]);
const FORBIDDEN_BROWSER_PACKAGES = new Set<string>([
  'onnxruntime-node',
  '@napi-rs/canvas',
]);
const FORBIDDEN_NODE_GLOBALS = new Set<string>([
  'process',
  'Buffer',
  '__dirname',
  '__filename',
  'require',
]);
const FORBIDDEN_NETWORK_GLOBALS = new Set<string>([
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'sendBeacon',
  'EventSource',
  'WebTransport',
]);

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listTsFiles(full));
    else if (name.endsWith('.ts')) out.push(full);
  }
  return out.sort();
}

interface AstNode {
  readonly type?: string;
  readonly [key: string]: unknown;
}

function walkAst(node: unknown, parent: AstNode | null, parentKey: string, visit: (n: AstNode, p: AstNode | null, k: string) => void): void {
  if (node === null || node === undefined || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walkAst(item, parent, parentKey, visit);
    return;
  }
  const astNode = node as AstNode;
  if (typeof astNode.type === 'string') {
    visit(astNode, parent, parentKey);
  }
  for (const [k, v] of Object.entries(astNode)) {
    if (k === 'type' || k === 'start' || k === 'end') continue;
    walkAst(v, typeof astNode.type === 'string' ? astNode : parent, k, visit);
  }
}

export interface ModuleAstInfo {
  readonly runtimeSpecifiers: readonly string[];
  readonly specifiers: readonly string[];
  readonly importedNames: readonly string[];
  readonly propertyAccesses: readonly string[];
  readonly identifierRefs: readonly string[];
  readonly memberCalls: readonly string[];
}

/** Real TypeScript AST dependency & reference extractor (immune to minification, whitespace, comments, or string tricks). */
function analyzeModuleAst(filePath: string, sourceOverride?: string): ModuleAstInfo {
  const src = sourceOverride ?? readFileSync(filePath, 'utf8');
  const parsed = parseSync(filePath, src);
  if (parsed.errors.length > 0) {
    throw new Error(`AST parse failed for ${filePath}: ${parsed.errors.map((e) => e.message).join('; ')}`);
  }

  const runtimeSpecifiers: string[] = [];
  const specifiers: string[] = [];
  const importedNames: string[] = [];
  const propertyAccesses: string[] = [];
  const identifierRefs: string[] = [];
  const memberCalls: string[] = [];

  const TS_VALUE_WRAPPER_TYPES = new Set(['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression', 'TSTypeAssertion', 'TSInstantiationExpression']);
  const isTypePosition = (parent: AstNode | null, key: string): boolean => {
    if (parent === null) return false;
    if (parent.type && TS_VALUE_WRAPPER_TYPES.has(parent.type)) return key !== 'expression';
    if (parent.type?.startsWith('TS')) return true;
    if (key === 'typeAnnotation' || key === 'returnType' || key === 'typeParameters' || key === 'typeArguments') return true;
    return false;
  };
  const staticKeyName = (n: AstNode | undefined, computed: boolean): string | null => {
    if (!n) return null;
    if (!computed && n.type === 'Identifier' && typeof n.name === 'string') return n.name;
    if (n.type === 'Literal' && typeof n.value === 'string') return n.value;
    if (n.type === 'TemplateLiteral') {
      const exprs = n.expressions as readonly unknown[] | undefined;
      const quasis = n.quasis as readonly { readonly value?: { readonly cooked?: string; readonly raw?: string } }[] | undefined;
      if ((!exprs || exprs.length === 0) && quasis && quasis.length === 1) return quasis[0]?.value?.cooked ?? quasis[0]?.value?.raw ?? null;
    }
    return null;
  };

  walkAst(parsed.program, null, '', (node, parent, key) => {
    if (node.type === 'ImportDeclaration') {
      const source = (node.source as { readonly value?: unknown } | undefined)?.value;
      if (typeof source === 'string') {
        specifiers.push(source);
        const declTypeOnly = node.importKind === 'type';
        const specs = (node.specifiers as readonly AstNode[] | undefined) ?? [];
        const hasRuntimeSpec = specs.length === 0 || specs.some((sp) => sp.importKind !== 'type');
        if (!declTypeOnly && hasRuntimeSpec) runtimeSpecifiers.push(source);
        for (const sp of specs) {
          const imported = sp.imported as { readonly name?: unknown } | undefined;
          const local = sp.local as { readonly name?: unknown } | undefined;
          if (typeof imported?.name === 'string') importedNames.push(imported.name);
          else if (typeof local?.name === 'string') importedNames.push(local.name);
        }
      }
      return;
    }

    if (node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') {
      const source = (node.source as { readonly value?: unknown } | undefined)?.value;
      if (typeof source === 'string') {
        specifiers.push(source);
        const declTypeOnly = node.exportKind === 'type';
        const specs = (node.specifiers as readonly AstNode[] | undefined) ?? [];
        const hasRuntimeSpec = node.type === 'ExportAllDeclaration' || specs.length === 0 || specs.some((sp) => sp.exportKind !== 'type');
        if (!declTypeOnly && hasRuntimeSpec) runtimeSpecifiers.push(source);
      }
      return;
    }

    if (node.type === 'ImportExpression') {
      const srcNode = node.source as { readonly type?: string; readonly value?: unknown } | undefined;
      const spec = srcNode?.type === 'Literal' && typeof srcNode.value === 'string' ? srcNode.value : '<dynamic>';
      specifiers.push(spec);
      runtimeSpecifiers.push(spec);
      return;
    }

    if (node.type === 'CallExpression') {
      const callee = node.callee as AstNode | undefined;
      if (callee?.type === 'Identifier' && callee.name === 'require') {
        const arg0 = (node.arguments as readonly AstNode[] | undefined)?.[0];
        const spec = arg0?.type === 'Literal' && typeof arg0.value === 'string' ? arg0.value : '<dynamic-require>';
        specifiers.push(spec);
        runtimeSpecifiers.push(spec);
      }
      return;
    }

    if (node.type === 'MemberExpression') {
      const propName = staticKeyName(node.property as AstNode | undefined, node.computed === true);
      let obj = node.object as AstNode | undefined;
      while (obj && (obj.type === 'ParenthesizedExpression' || (obj.type && TS_VALUE_WRAPPER_TYPES.has(obj.type)))) obj = obj.expression as AstNode | undefined;
      if (propName !== null) {
        propertyAccesses.push(propName);
        if (obj?.type === 'Identifier' && typeof obj.name === 'string') {
          memberCalls.push(`${obj.name}.${propName}`);
        }
      }
      return;
    }

    if (node.type === 'Property' && parent?.type === 'ObjectPattern') {
      const keyName = staticKeyName(node.key as AstNode | undefined, node.computed === true);
      if (keyName !== null) propertyAccesses.push(keyName);
      return;
    }

    if (node.type === 'Identifier' && typeof node.name === 'string') {
      if (isTypePosition(parent, key)) return;
      if (
        (parent?.type === 'MemberExpression' && key === 'property' && parent.computed !== true) ||
        (parent?.type === 'Property' && key === 'key' && parent.computed !== true) ||
        (parent?.type === 'PropertyDefinition' && key === 'key' && parent.computed !== true) ||
        (parent?.type === 'MethodDefinition' && key === 'key' && parent.computed !== true) ||
        (parent?.type === 'ImportSpecifier' || parent?.type === 'ImportDefaultSpecifier' || parent?.type === 'ImportNamespaceSpecifier') ||
        (parent?.type === 'ExportSpecifier') ||
        (parent?.type === 'VariableDeclarator' && key === 'id') ||
        (parent?.type === 'FunctionDeclaration' && key === 'id') ||
        (parent?.type === 'ClassDeclaration' && key === 'id') ||
        (parent?.type === 'LabeledStatement' && key === 'label')
      ) {
        return;
      }
      identifierRefs.push(node.name);
    }
  });

  return { runtimeSpecifiers, specifiers, importedNames, propertyAccesses, identifierRefs, memberCalls };
}

function isForbiddenSpecifier(spec: string, forbiddenPkgs: ReadonlySet<string>): boolean {
  if (spec.startsWith('node:') || NODE_BUILTINS.has(spec)) return true;
  if (forbiddenPkgs.has(spec)) return true;
  if (spec.includes('/cli/') || spec.endsWith('/cli')) return true;
  return false;
}

describe('@tach-tax/redact v0.4.1 architectural hard boundaries (real TypeScript AST-enforced)', () => {
  it('AST network extractor catches computed property access, destructuring, and TSAsExpression casts (Opus P1-9)', () => {
    const computedFetch = analyzeModuleAst('synthetic.ts', "globalThis['fetch']('https://x');");
    expect(computedFetch.propertyAccesses).toContain('fetch');
    const tplFetch = analyzeModuleAst('synthetic.ts', "globalThis[`fetch`]('https://x');");
    expect(tplFetch.propertyAccesses).toContain('fetch');
    const destructFetch = analyzeModuleAst('synthetic.ts', 'const { fetch: f } = globalThis; f(u);');
    expect(destructFetch.propertyAccesses).toContain('fetch');
    const castWs = analyzeModuleAst('synthetic.ts', 'new (WebSocket as typeof globalThis.WebSocket)(u);');
    expect(castWs.identifierRefs).toContain('WebSocket');
  });

  it('AST extractor catches minified/whitespace-free runtime imports while ignoring type-only imports (Astra P1-05)', () => {
    const sample = [
      `import {} from'./patterns.ts';`,
      `import type { RedactionSpan } from './types.ts';`,
      `export { foo } from'./spatial.ts';`,
      `const x = import('./ledger.ts');`,
      `// import './burn.ts';`,
      `const s = "import './protect.ts'";`,
    ].join('\n');
    const ast = analyzeModuleAst('virtual.ts', sample);
    expect(ast.runtimeSpecifiers).toEqual(['./patterns.ts', './spatial.ts', './ledger.ts']);
    expect(ast.specifiers).toEqual(['./patterns.ts', './types.ts', './spatial.ts', './ledger.ts']);
  });

  it('outputWitness.ts, witnessChecks.ts, outputAudit.ts, and pdfStructure.ts NEVER transitively import detector, zoning, protection-policy, or exemption modules, and enforce output-only data boundaries', () => {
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

    const collectTransitive = (startFile: string): string[] => {
      const visited = new Set<string>();
      const queue: string[] = [startFile];
      const allSpecs: string[] = [];
      while (queue.length > 0) {
        const cur = queue.shift()!;
        if (visited.has(cur)) continue;
        visited.add(cur);
        const { runtimeSpecifiers } = analyzeModuleAst(cur);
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

    for (const witnessFile of ['outputWitness.ts', 'witnessChecks.ts', 'outputAudit.ts', 'pdfStructure.ts']) {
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

    const witnessAst = analyzeModuleAst(join(CORE_DIR, 'outputWitness.ts'));
    const auditAst = analyzeModuleAst(join(CORE_DIR, 'outputAudit.ts'));
    for (const forbiddenId of ['redactedValues', 'approvedSpans', 'expectedPreservedProtectedTokens']) {
      expect(witnessAst.identifierRefs).not.toContain(forbiddenId);
      expect(witnessAst.propertyAccesses).not.toContain(forbiddenId);
    }
    for (const forbiddenId of ['approvedSpans', 'RedactionSpan', 'expectedPreservedProtectedTokens', 'visibleInputProtectedTokens']) {
      expect(auditAst.identifierRefs).not.toContain(forbiddenId);
      expect(auditAst.importedNames).not.toContain(forbiddenId);
      expect(auditAst.propertyAccesses).not.toContain(forbiddenId);
    }
  });

  it('assurance.ts takes ZERO coordinates and ZERO layout geometry (AST-enforced)', () => {
    const assurancePath = join(CORE_DIR, 'assurance.ts');
    const { specifiers, importedNames, propertyAccesses } = analyzeModuleAst(assurancePath);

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

  it('every new/rewritten v0.4.x module stays small and deep (<= 500 lines)', () => {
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

describe('@tach-tax/redact runtime-neutral browser boundary (AST-enforced)', () => {
  it('src/core imports ZERO Node built-ins or Node-only native packages and references ZERO Node globals', () => {
    const files = listTsFiles(CORE_DIR);
    expect(files.length).toBeGreaterThanOrEqual(8);

    const violations: string[] = [];
    for (const file of files) {
      const ast = analyzeModuleAst(file);
      for (const spec of ast.specifiers) {
        if (isForbiddenSpecifier(spec, FORBIDDEN_CORE_PACKAGES)) {
          violations.push(`${file}: forbidden import "${spec}"`);
        }
      }
      for (const ref of ast.identifierRefs) {
        if (FORBIDDEN_NODE_GLOBALS.has(ref)) {
          violations.push(`${file}: forbidden Node global "${ref}"`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('src/browser imports ZERO Node built-ins or Node-only native packages and references ZERO Node globals', () => {
    const files = listTsFiles(BROWSER_DIR);
    expect(files.length).toBeGreaterThanOrEqual(5);

    const violations: string[] = [];
    for (const file of files) {
      const ast = analyzeModuleAst(file);
      for (const spec of ast.specifiers) {
        if (isForbiddenSpecifier(spec, FORBIDDEN_BROWSER_PACKAGES)) {
          violations.push(`${file}: forbidden import "${spec}"`);
        }
      }
      for (const ref of ast.identifierRefs) {
        if (FORBIDDEN_NODE_GLOBALS.has(ref)) {
          violations.push(`${file}: forbidden Node global "${ref}"`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});

describe('@tach-tax/redact core/browser zero-network invariant (AST-enforced)', () => {
  it('forbids direct network calls (fetch, XMLHttpRequest, WebSocket, sendBeacon, EventSource, WebTransport) in src/core and src/browser', () => {
    const files = [...listTsFiles(CORE_DIR), ...listTsFiles(BROWSER_DIR)];
    const hits: string[] = [];
    for (const file of files) {
      const ast = analyzeModuleAst(file);
      for (const ref of ast.identifierRefs) {
        if (FORBIDDEN_NETWORK_GLOBALS.has(ref)) hits.push(`${file}: ${ref}`);
      }
      for (const prop of ast.propertyAccesses) {
        if (FORBIDDEN_NETWORK_GLOBALS.has(prop)) hits.push(`${file}: .${prop}`);
      }
    }
    expect(hits).toEqual([]);
  });
});

it('keeps the OCR contract free of runtime dependencies and engine imports (AST-enforced)', () => {
  const ast = analyzeModuleAst(join(CORE_DIR, 'ocrEngine.ts'));
  expect(ast.runtimeSpecifiers).toEqual([]);
  for (const spec of ast.specifiers) {
    expect(spec).not.toMatch(/tesseract|@pdf-lib\/upng/i);
  }
});

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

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
    if (statSync(full).isDirectory()) {
      out.push(...listTsFiles(full));
    } else if (name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out.sort();
}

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

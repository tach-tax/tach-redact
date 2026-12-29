import { paddleCacheDir, paddleFiles } from '../src/cli/paddleAssets.ts';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveModelPaths } from '../src/cli/onnxAdapter.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const DIST_BIN = join(REPO_ROOT, 'dist', 'cli', 'bin.js');
const DIST_CLI_INDEX = join(REPO_ROOT, 'dist', 'cli', 'index.js');

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function hasStrace(): boolean {
  if (process.platform !== 'linux') return false;
  const r = spawnSync('strace', ['-V'], { stdio: 'ignore' });
  return r.status === 0;
}

/**
 * Inspects a strace log of `connect`/`sendto` syscalls and returns any external AF_INET/AF_INET6
 * socket activity (ignoring loopback 127.0.0.1 / ::1 and AF_UNIX/AF_NETLINK).
 */
function findExternalNetworkSyscalls(straceLog: string): string[] {
  const hits: string[] = [];
  for (const line of straceLog.split('\n')) {
    if (!/\b(?:connect|sendto)\(/.test(line)) continue;
    if (!/\bAF_INET6?\b/.test(line)) continue;
    if (/127\.0\.0\.1|::1|0\.0\.0\.0/.test(line)) continue;
    hits.push(line.trim());
  }
  return hits;
}

function writeNetworkTrapPreload(dir: string): string {
  const trapPath = join(dir, 'net-trap.mjs');
  writeFileSync(
    trapPath,
    `
import dns from 'node:dns';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';

const fail = (kind, target) => {
  const msg = '[NET_TRAP] Blocked outbound ' + kind + ': ' + String(target);
  process.stderr.write(msg + '\\n');
  throw new Error(msg);
};

dns.lookup = (host) => fail('dns.lookup', host);
dns.resolve = (host) => fail('dns.resolve', host);
dns.resolve4 = (host) => fail('dns.resolve4', host);
dns.resolve6 = (host) => fail('dns.resolve6', host);
net.Socket.prototype.connect = function (...args) { return fail('net.connect', JSON.stringify(args[0])); };
http.request = (url) => fail('http.request', url);
https.request = (url) => fail('https.request', url);
tls.connect = (opts) => fail('tls.connect', JSON.stringify(opts));
globalThis.fetch = async (url) => fail('fetch', url);
`,
    'utf8',
  );
  return trapPath;
}

async function createMinimalW2Pdf(outPath: string): Promise<void> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  page.drawText('Form W-2 Wage and Tax Statement 2025', { x: 40, y: 740, size: 12, font });
  page.drawText("Employee's social security number: 900-00-1234", { x: 40, y: 700, size: 10, font });
  page.drawText("Employee's name: ALEX EXAMPLE", { x: 40, y: 670, size: 10, font });
  page.drawText('742 Evergreen Terrace', { x: 40, y: 650, size: 10, font });
  page.drawText('Springfield, WA 98101', { x: 40, y: 630, size: 10, font });
  page.drawText('Box 1 Wages: $120,000.00', { x: 40, y: 590, size: 10, font });
  writeFileSync(outPath, await doc.save());
}

function runWithOptionalStrace(
  cmd: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  traceFile: string,
): { readonly status: number | null; readonly stdout: string; readonly stderr: string; readonly externalSyscalls: readonly string[] } {
  const useStrace = hasStrace();
  const proc = useStrace
    ? spawnSync('strace', ['-f', '-e', 'trace=connect,sendto', '-o', traceFile, cmd, ...args], {
        env,
        encoding: 'utf8',
        timeout: 45_000,
      })
    : spawnSync(cmd, args, { env, encoding: 'utf8', timeout: 45_000 });
  const straceOut = useStrace && existsSync(traceFile) ? readFileSync(traceFile, 'utf8') : '';
  return {
    status: proc.status,
    stdout: proc.stdout ?? '',
    stderr: proc.stderr ?? '',
    externalSyscalls: findExternalNetworkSyscalls(straceOut),
  };
}

describe('Zero-network egress & ONNX telemetry hard wall', () => {
  it('built CLI bin.js performs zero outbound network attempts (JS network trap + Linux strace)', async () => {
    expect(existsSync(DIST_BIN)).toBe(true);
    const dir = makeTempDir('tach-redact-zero-net-cli-');
    const inPdf = join(dir, 'in.pdf');
    const outPdf = join(dir, 'out.pdf');
    const traceFile = join(dir, 'cli.strace');
    await createMinimalW2Pdf(inPdf);
    const trap = writeNetworkTrapPreload(dir);

    // Strip ORT_DISABLE_TELEMETRY from parent env so the CLI itself must establish it before loading ORT.
    const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
    delete cleanEnv['ORT_DISABLE_TELEMETRY'];

    const res = runWithOptionalStrace(
      process.execPath,
      ['--import', trap, DIST_BIN, inPdf, '--out', outPdf, '--ocr', 'never', '--no-pixel-verify'],
      cleanEnv,
      traceFile,
    );
    expect(res.stderr).not.toContain('[NET_TRAP]');
    expect(res.externalSyscalls).toEqual([]);
    // Privacy-uncertain review (--no-pixel-verify) exits 3 and withholds output file with zero network calls.
    expect(res.status).toBe(3);
    expect(existsSync(outPdf)).toBe(false);
  }, 45_000);

  it(
    'built CLI verifies and uses cached Paddle assets with no outbound connections', async () => {
      expect(existsSync(paddleFiles('tiny', paddleCacheDir()).det.path)).toBe(true);
      const dir = makeTempDir('tach-redact-zero-net-paddle-');
      const input = join(dir, 'scan.pdf');
      const output = join(dir, 'clean.pdf');
      const doc = await PDFDocument.create();
      const font = await doc.embedFont(StandardFonts.Helvetica);
      const pg = doc.addPage([400, 200]);
      pg.drawText('Form W-2 Wage and Tax Statement 2025', { x: 20, y: 150, font, size: 11 });
      pg.drawText('Employee SSN: 900-00-1234', { x: 20, y: 120, font, size: 11 });
      pg.drawText('Employee Name: Alex Example', { x: 20, y: 95, font, size: 11 });
      pg.drawText('Employee Address: 123 Main Street', { x: 20, y: 70, font, size: 11 });
      pg.drawText('Box 1 Wages: $120,000.00', { x: 20, y: 40, font, size: 11 });
      writeFileSync(input, await doc.save());
      const trap = writeNetworkTrapPreload(dir);
      const env = { ...process.env };
      delete env['ORT_DISABLE_TELEMETRY'];
      for (const [args, expectedStatus] of [
        [['setup', '--check'], 0],
        [[input, '--out', output, '--ocr', 'always'], 0],
      ] as const) {
        const res = runWithOptionalStrace(process.execPath, ['--import', trap, DIST_BIN, ...args], env, join(dir, 'paddle.strace'));
        expect(res.stderr).not.toContain('[NET_TRAP]');
        expect(res.externalSyscalls).toEqual([]);
        expect(res.status, res.stderr).toBe(expectedStatus);
      }
      expect(existsSync(output)).toBe(true);
    },
    90_000,
  );

  it(
    'programmatic NodeOnnxNerAdapter.load() + inference makes zero outbound telemetry attempts',
    () => {
      const model = resolveModelPaths();
      expect(model, 'Real Mozilla NER model must be provisioned (no conditional skip)').not.toBeNull();
      if (model === null) throw new Error('missing NER model');
      const dir = makeTempDir('tach-redact-zero-net-ort-');
      const trap = writeNetworkTrapPreload(dir);
      const traceFile = join(dir, 'ort.strace');
      const script = join(dir, 'run-ort.mjs');
      writeFileSync(
        script,
        `
import { NodeOnnxNerAdapter } from ${JSON.stringify(DIST_CLI_INDEX)};
const ner = await NodeOnnxNerAdapter.load(${JSON.stringify(model.modelPath)}, ${JSON.stringify(model.tokenizerPath)});
const out = await ner.run({
  inputIds: BigInt64Array.from([101n, 2000n, 102n]),
  attentionMask: BigInt64Array.from([1n, 1n, 1n]),
  seqLen: 3,
});
if (out.seqLen !== 3) throw new Error('unexpected seqLen');
await ner.dispose();
console.log('ORT_MAIN_OK');
`,
        'utf8',
      );

      const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
      delete cleanEnv['ORT_DISABLE_TELEMETRY'];

      const res = runWithOptionalStrace(process.execPath, ['--import', trap, script], cleanEnv, traceFile);
      expect(res.status).toBe(0);
      expect(res.stdout).toContain('ORT_MAIN_OK');
      expect(res.stderr).not.toContain('[NET_TRAP]');
      expect(res.externalSyscalls).toEqual([]);
    },
    45_000,
  );

  it('worker_threads fails closed when parent lacks ORT_DISABLE_TELEMETRY=1 (0 network attempts) and succeeds cleanly when parent sets it', async () => {
    const dir = makeTempDir('tach-redact-zero-net-wt-');
    const trap = writeNetworkTrapPreload(dir);
    const model = resolveModelPaths();
    const inPdf = join(dir, 'in.pdf');
    await createMinimalW2Pdf(inPdf);

    // 1. Parent WITHOUT ORT_DISABLE_TELEMETRY: direct NodeOnnxNerAdapter.load() MUST throw fail-closed
    // BEFORE importing onnxruntime-node, and redactPdfBufferNode MUST return nerStatus='unavailable' with 0 connects.
    const refuseScript = join(dir, 'wt-refuse.mjs');
    writeFileSync(
      refuseScript,
      `
import { Worker } from 'node:worker_threads';
const code = \`
  import { parentPort } from 'node:worker_threads';
  import { readFileSync } from 'node:fs';
  import { NodeOnnxNerAdapter, redactPdfBufferNode } from ${JSON.stringify(DIST_CLI_INDEX)};
  let loadError = null;
  try {
    await NodeOnnxNerAdapter.load('/nonexistent/model.onnx', '/nonexistent/tokenizer.json');
  } catch (e) {
    loadError = e instanceof Error ? e.message : String(e);
  }
  const bytes = new Uint8Array(readFileSync(${JSON.stringify(inPdf)}));
  const res = await redactPdfBufferNode(bytes, { enableNer: true, ocrMode: 'never', verifyOutputPixels: false });
  parentPort.postMessage({ loadError, nerStatus: res.report.nerStatus, level: res.report.assurance.level });
\`;
const w = new Worker(code, { eval: true });
w.on('message', (msg) => {
  console.log(JSON.stringify(msg));
});
w.on('error', (err) => { console.error(err); process.exit(1); });
`,
      'utf8',
    );

    const envNoOptOut: NodeJS.ProcessEnv = { ...process.env };
    delete envNoOptOut['ORT_DISABLE_TELEMETRY'];
    const refuseTrace = join(dir, 'wt-refuse.strace');
    const refuseRes = runWithOptionalStrace(process.execPath, ['--import', trap, refuseScript], envNoOptOut, refuseTrace);
    expect(refuseRes.status).toBe(0);
    expect(refuseRes.stderr).not.toContain('[NET_TRAP]');
    expect(refuseRes.externalSyscalls).toEqual([]);
    const parsed = JSON.parse(refuseRes.stdout.trim()) as { loadError: string; nerStatus: string; level: string };
    expect(parsed.loadError).toContain('ORT_DISABLE_TELEMETRY=1');
    expect(parsed.nerStatus).toBe('unavailable');
    expect(parsed.level).toBe('review');

    // 2. Parent WITH ORT_DISABLE_TELEMETRY=1: worker loads & runs ONNX NER unconditionally with 0 network attempts
    expect(model, 'Real Mozilla NER model must be provisioned (no conditional skip)').not.toBeNull();
    if (model === null) throw new Error('missing NER model');
    {
      const allowScript = join(dir, 'wt-allow.mjs');
      writeFileSync(
        allowScript,
        `
import { Worker } from 'node:worker_threads';
const code = \`
  import { parentPort } from 'node:worker_threads';
  import { NodeOnnxNerAdapter } from ${JSON.stringify(DIST_CLI_INDEX)};
  const ner = await NodeOnnxNerAdapter.load(${JSON.stringify(model.modelPath)}, ${JSON.stringify(model.tokenizerPath)});
  const out = await ner.run({
    inputIds: BigInt64Array.from([101n, 2000n, 102n]),
    attentionMask: BigInt64Array.from([1n, 1n, 1n]),
    seqLen: 3,
  });
  await ner.dispose();
  parentPort.postMessage({ ok: out.seqLen === 3 });
\`;
const w = new Worker(code, { eval: true });
w.on('message', (msg) => { console.log(JSON.stringify(msg)); });
w.on('error', (err) => { console.error(err); process.exit(1); });
`,
        'utf8',
      );
      const envWithOptOut: NodeJS.ProcessEnv = { ...process.env, ORT_DISABLE_TELEMETRY: '1' };
      const allowTrace = join(dir, 'wt-allow.strace');
      const allowRes = runWithOptionalStrace(process.execPath, ['--import', trap, allowScript], envWithOptOut, allowTrace);
      expect(allowRes.status).toBe(0);
      expect(JSON.parse(allowRes.stdout.trim())).toEqual({ ok: true });
      expect(allowRes.stderr).not.toContain('[NET_TRAP]');
      expect(allowRes.externalSyscalls).toEqual([]);
    }
  }, 45_000);

  it('dist/core and dist/browser contain zero telemetry hostnames or direct fetch() calls', () => {
    const scanDirs = [join(REPO_ROOT, 'dist', 'core'), join(REPO_ROOT, 'dist', 'browser')];
    const forbidden = [/mobile\.events\.data\.microsoft\.com/i, /vortex\.data\.microsoft\.com/i, /\bfetch\s*\(/];
    let filesScanned = 0;

    for (const root of scanDirs) {
      expect(existsSync(root)).toBe(true);
      for (const entry of readdirSync(root)) {
        const full = join(root, entry);
        if (!statSync(full).isFile() || !entry.endsWith('.js')) continue;
        filesScanned += 1;
        const src = readFileSync(full, 'utf8');
        for (const pat of forbidden) {
          expect(src, `${entry} matched forbidden pattern ${pat}`).not.toMatch(pat);
        }
      }
    }
    expect(filesScanned).toBeGreaterThanOrEqual(15);
  });
});

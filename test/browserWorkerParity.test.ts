import { paddleCacheDir, paddleFiles } from '../src/cli/paddleAssets.ts';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { build as viteBuild } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NodeCanvasAdapter } from '../src/cli/canvasAdapter.ts';
import { NodeTesseractOcrAdapter, resolveOcrDataPath } from '../src/cli/ocrAdapter.ts';
import { resolveModelPaths } from '../src/cli/onnxAdapter.ts';
import { NodePdfJsAdapter } from '../src/cli/pdfjsAdapter.ts';
import { redactPdf } from '../src/core/pipeline.ts';
import type { RedactionReport } from '../src/core/types.ts';
import {
  createPartialOutlinedW2Pdf,
  createSyntheticMultiPage1099BPdf,
  createSyntheticW2Pdf,
} from './helpers/syntheticPdfs.ts';

const require = createRequire(import.meta.url);
const REPO_ROOT = resolve(import.meta.dirname, '..');

function findChromiumExecutable(): string {
  const envChrome = process.env['CHROME_PATH'];
  const candidates: string[] = [];
  if (envChrome !== undefined && envChrome.trim().length > 0) candidates.push(envChrome.trim());
  candidates.push(
    join(homedir(), '.local/bin/chromium'),
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  );
  const pwRoot = join(homedir(), '.cache/ms-playwright');
  if (existsSync(pwRoot)) {
    for (const entry of readdirSync(pwRoot).sort().reverse()) {
      if (entry.startsWith('chromium-')) {
        candidates.push(join(pwRoot, entry, 'chrome-linux64', 'chrome'));
        candidates.push(join(pwRoot, entry, 'chrome-linux', 'chrome'));
      }
    }
  }
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error(
    'Headless Chromium executable not found for browser/worker parity tests. Set CHROME_PATH or install Chromium.',
  );
}

interface CdpClient {
  send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T>;
  close(): Promise<void>;
}

async function connectCdp(wsUrl: string): Promise<CdpClient> {
  const ws = new WebSocket(wsUrl);
  await new Promise<void>((resolveOpen, rejectOpen) => {
    ws.addEventListener('open', () => resolveOpen(), { once: true });
    ws.addEventListener('error', (ev) => rejectOpen(new Error(`CDP WebSocket error: ${String(ev)}`)), { once: true });
  });

  let nextId = 1;
  const pending = new Map<number, { resolve: (val: unknown) => void; reject: (err: Error) => void }>();

  ws.addEventListener('message', (ev) => {
    const raw = typeof ev.data === 'string' ? ev.data : String(ev.data);
    const msg = JSON.parse(raw) as { id?: number; result?: unknown; error?: { message?: string } };
    if (msg.id !== undefined) {
      const slot = pending.get(msg.id);
      if (slot !== undefined) {
        pending.delete(msg.id);
        if (msg.error !== undefined) {
          slot.reject(new Error(msg.error.message ?? 'CDP error'));
        } else {
          slot.resolve(msg.result);
        }
      }
    }
  });

  return {
    send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
      const id = nextId++;
      return new Promise<T>((resolveCall, rejectCall) => {
        pending.set(id, {
          resolve: (v) => resolveCall(v as T),
          reject: rejectCall,
        });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    async close(): Promise<void> {
      ws.close();
    },
  };
}

interface WorkerRunResult {
  readonly responseType: 'result' | 'review' | 'blocked';
  readonly verdict: 'verified' | 'review' | 'blocked';
  readonly privacyUncertain: boolean | null;
  readonly pdfBase64: string;
  readonly report: RedactionReport;
  readonly auditedText: string | null;
  readonly messageKeys: readonly string[];
  readonly beforePreviewBase64: string;
  readonly afterPreviewBase64: string;
}

const HARNESS_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>tach-redact browser worker parity</title></head>
<body>
<script type="module">
  const worker = new Worker('/worker.bundle.mjs', { type: 'module' });
  let readyPromise = null;
  let readyResolve = null;
  let readyReject = null;
  const pendingJobs = new Map();

  worker.addEventListener('message', (ev) => {
    const msg = ev.data;
    if (msg.type === 'ready') {
      readyResolve?.(msg);
      return;
    }
    if (msg.type === 'result' || msg.type === 'review' || msg.type === 'blocked') {
      const slot = pendingJobs.get(msg.jobId);
      if (slot) {
        pendingJobs.delete(msg.jobId);
        slot.resolve(msg);
      }
      return;
    }
    if (msg.type === 'error') {
      if (msg.jobId && pendingJobs.has(msg.jobId)) {
        const slot = pendingJobs.get(msg.jobId);
        pendingJobs.delete(msg.jobId);
        slot.reject(new Error(msg.message));
      } else {
        readyReject?.(new Error(msg.message));
      }
    }
  });
  worker.addEventListener('error', (ev) => {
    const err = new Error('Worker error: ' + (ev.message || String(ev)));
    readyReject?.(err);
    for (const slot of pendingJobs.values()) slot.reject(err);
    pendingJobs.clear();
  });

  function b64ToBuf(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out.buffer;
  }

  function bufToB64(buf) {
    const bytes = new Uint8Array(buf);
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  window.__initWorker = async function initWorker() {
    readyPromise = new Promise((res, rej) => { readyResolve = res; readyReject = rej; });
    const [wasmResp, langResp] = await Promise.all([
      fetch('/tesseract-core-simd-lstm.wasm'),
      fetch('/eng.traineddata'),
    ]);
    const tesseractWasmBytes = await wasmResp.arrayBuffer();
    const tesseractLangBytes = await langResp.arrayBuffer();
    worker.postMessage(
      { type: 'init', tesseractWasmBytes, tesseractLangBytes },
      [tesseractWasmBytes, tesseractLangBytes],
    );
    return await readyPromise;
  };

  window.__initWorkerWithNer = async function initWorkerWithNer() {
    readyPromise = new Promise((res, rej) => { readyResolve = res; readyReject = rej; });
    const [wasmResp, langResp, ortResp, modelResp, tokResp] = await Promise.all([
      fetch('/tesseract-core-simd-lstm.wasm'),
      fetch('/eng.traineddata'),
      fetch('/ort.wasm'),
      fetch('/ner-model.onnx'),
      fetch('/ner-tokenizer.json'),
    ]);
    const tesseractWasmBytes = await wasmResp.arrayBuffer();
    const tesseractLangBytes = await langResp.arrayBuffer();
    const ortWasmBytes = await ortResp.arrayBuffer();
    const nerModelBytes = await modelResp.arrayBuffer();
    const nerTokenizerJson = await tokResp.text();
    worker.postMessage(
      { type: 'init', tesseractWasmBytes, tesseractLangBytes, ortWasmBytes, nerModelBytes, nerTokenizerJson },
      [tesseractWasmBytes, tesseractLangBytes, ortWasmBytes, nerModelBytes],
    );
    return await readyPromise;
  };

  window.__initWorkerCustom = async function initWorkerCustom(payload) {
    readyPromise = new Promise((res, rej) => { readyResolve = res; readyReject = rej; });
    worker.postMessage({ type: 'init', ...payload });
    return await readyPromise;
  };

  window.__runWorkerRedact = async function runWorkerRedact(jobId, pdfB64, opts) {
    const pdfBuf = b64ToBuf(pdfB64);
    const p = new Promise((res, rej) => pendingJobs.set(jobId, { resolve: res, reject: rej }));
    worker.postMessage(
      {
        type: 'redact',
        jobId,
        pdfBytes: pdfBuf,
        ...(opts.redactEin !== undefined ? { redactEin: opts.redactEin } : {}),
        enableNer: opts.enableNer ?? false,
        ocrMode: opts.ocrMode ?? 'auto',
        verifyOutputPixels: opts.verifyOutputPixels ?? true,
      },
      [pdfBuf],
    );
    const msg = await p;
    worker.postMessage({ type: 'dispose_job', jobId });
    const outBuf = msg.pdfBytes || msg.previewPdfBytes || null;
    return {
      responseType: msg.type,
      verdict: msg.verdict,
      privacyUncertain: typeof msg.privacyUncertain === 'boolean' ? msg.privacyUncertain : null,
      pdfBase64: outBuf ? bufToB64(outBuf) : '',
      report: msg.report,
      auditedText: msg.auditedText ?? null,
      messageKeys: Object.keys(msg),
      beforePreviewBase64: msg.beforePreviewPngs?.[0] ? bufToB64(msg.beforePreviewPngs[0]) : '',
      afterPreviewBase64: msg.afterPreviewPngs?.[0] ? bufToB64(msg.afterPreviewPngs[0]) : '',
    };
  };

  window.__measurePreviewInk = async function measurePreviewInk(pngB64, normBox) {
    const buf = b64ToBuf(pngB64);
    const bmp = await createImageBitmap(new Blob([buf], { type: 'image/png' }));
    try {
      const c = new OffscreenCanvas(bmp.width, bmp.height);
      const ctx = c.getContext('2d');
      ctx.drawImage(bmp, 0, 0);
      const x0 = Math.max(0, Math.floor(normBox.x * bmp.width));
      const y0 = Math.max(0, Math.floor(normBox.y * bmp.height));
      const w = Math.max(2, Math.ceil(normBox.w * bmp.width));
      const h = Math.max(2, Math.ceil(normBox.h * bmp.height));
      const data = ctx.getImageData(x0, y0, Math.min(w, bmp.width - x0), Math.min(h, bmp.height - y0)).data;
      let dark = 0;
      const total = data.length / 4;
      for (let i = 0; i < data.length; i += 4) {
        const luma = (77 * data[i] + 150 * data[i + 1] + 29 * data[i + 2]) >> 8;
        if (luma <= 200) dark++;
      }
      return { width: bmp.width, height: bmp.height, inkRatio: total > 0 ? dark / total : 0 };
    } finally {
      bmp.close();
    }
  };
</script>
</body>
</html>`;

describe('Real Headless-Chromium Browser Worker Parity (dist/browser/workerEntry.js)', () => {
  let tmpDir = '';
  let userDataDir = '';
  let server: Server | null = null;
  let chromeProc: ChildProcess | null = null;
  let cdp: CdpClient | null = null;
  let nodeCanvas: NodeCanvasAdapter;
  let nodePdf: NodePdfJsAdapter;
  let nodeOcr: NodeTesseractOcrAdapter;

  async function evalBrowser<T>(expression: string): Promise<T> {
    if (cdp === null) throw new Error('CDP client not connected.');
    const res = await cdp.send<{
      result?: { value?: T; description?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails !== undefined) {
      throw new Error(
        `Browser evaluation failed: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? 'unknown error'}`,
      );
    }
    return res.result?.value as T;
  }

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'tach-redact-browser-parity-'));
    userDataDir = join(tmpDir, 'chrome-profile');
    const workerEntryPath = resolve(REPO_ROOT, 'dist/browser/workerEntry.js');
    if (!existsSync(workerEntryPath)) {
      throw new Error(`Missing built worker artifact ${workerEntryPath}. Run "npm run build" first.`);
    }

    // 1. Bundle the exact shipped dist/browser/workerEntry.js into a standalone ES module worker
    await viteBuild({
      configFile: false,
      logLevel: 'silent',
      build: {
        outDir: tmpDir,
        emptyOutDir: false,
        target: 'es2022',
        minify: false,
        lib: {
          entry: workerEntryPath,
          formats: ['es'],
          fileName: () => 'worker.bundle.mjs',
        },
        rollupOptions: {
          output: { codeSplitting: false },
        },
      },
    });

    const coreDir = dirname(require.resolve('tesseract.js-core/package.json'));
    const wasmBytes = readFileSync(join(coreDir, 'tesseract-core-simd-lstm.wasm'));
    const langPath = resolveOcrDataPath();
    if (langPath === null) {
      throw new Error('Missing local eng.traineddata for browser worker OCR parity test.');
    }
    const langBytes = readFileSync(langPath);
    const workerBundleBytes = readFileSync(join(tmpDir, 'worker.bundle.mjs'));

    const files = paddleFiles('tiny', paddleCacheDir());
    const nerPaths = resolveModelPaths();
    if (nerPaths === null) {
      throw new Error('Missing local Mozilla NER assets for real-model browser parity test.');
    }
    const assets = new Map([
      ['/tiny-det', files.det.path],
      ['/tiny-rec', files.rec.path],
      ['/tiny-yaml', files.recConfig.path],
      ['/ort.wasm', join(REPO_ROOT, 'node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm')],
      ['/ner-model.onnx', nerPaths.modelPath],
      ['/ner-tokenizer.json', nerPaths.tokenizerPath],
    ]);

    // 2. Serve harness HTML, worker bundle, and local Tesseract WASM/traineddata on 127.0.0.1
    server = createServer((req, res) => {
      if (req.url === '/' || req.url === '/index.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(HARNESS_HTML);
      } else if (req.url === '/worker.bundle.mjs') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Content-Security-Policy': "connect-src 'none'" });
        res.end(workerBundleBytes);
      } else if (req.url && assets.has(req.url)) {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(readFileSync(assets.get(req.url)!));
      } else if (req.url === '/tesseract-core-simd-lstm.wasm') {
        res.writeHead(200, { 'Content-Type': 'application/wasm' });
        res.end(wasmBytes);
      } else if (req.url === '/eng.traineddata') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(langBytes);
      } else {
        res.writeHead(404);
        res.end('not found');
      }
    });
    await new Promise<void>((resolveListen) => server!.listen(0, '127.0.0.1', () => resolveListen()));
    const addr = server.address();
    if (addr === null || typeof addr === 'string') throw new Error('Failed to bind local test HTTP server.');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // 3. Launch real headless Chromium with CDP
    const chromeBin = findChromiumExecutable();
    chromeProc = spawn(
      chromeBin,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--remote-debugging-port=0',
        `--user-data-dir=${userDataDir}`,
        'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'], detached: true },
    );

    const browserWsUrl = await new Promise<string>((resolveWs, rejectWs) => {
      let stderrBuf = '';
      const timer = setTimeout(() => rejectWs(new Error(`Timed out waiting for Chromium CDP: ${stderrBuf}`)), 15_000);
      chromeProc!.stderr!.on('data', (chunk: Buffer) => {
        stderrBuf += chunk.toString('utf8');
        const m = /DevTools listening on (ws:\/\/\S+)/.exec(stderrBuf);
        if (m !== null && m[1] !== undefined) {
          clearTimeout(timer);
          resolveWs(m[1]);
        }
      });
      chromeProc!.once('exit', (code) => {
        clearTimeout(timer);
        rejectWs(new Error(`Chromium exited prematurely (code=${String(code)}): ${stderrBuf}`));
      });
    });

    const portMatch = /ws:\/\/127\.0\.0\.1:(\d+)\//.exec(browserWsUrl);
    if (portMatch === null || portMatch[1] === undefined) {
      throw new Error(`Unexpected DevTools URL: ${browserWsUrl}`);
    }
    const debugPort = portMatch[1];
    const targetResp = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
    const targets = (await targetResp.json()) as { type: string; webSocketDebuggerUrl?: string }[];
    const pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl !== undefined);
    if (pageTarget?.webSocketDebuggerUrl === undefined) {
      throw new Error('Could not find Chromium page target.');
    }

    cdp = await connectCdp(pageTarget.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.navigate', { url: `${baseUrl}/index.html` });

    // Wait for page harness globals to attach
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const ready = await evalBrowser<boolean>('typeof window.__initWorker === "function"');
      if (ready) break;
      await new Promise((r) => setTimeout(r, 100));
    }

    const initMsg = await evalBrowser<{ type: string; ocrReady: boolean }>('window.__initWorker()');
    expect(initMsg.type).toBe('ready');
    expect(initMsg.ocrReady).toBe(true);

    nodeCanvas = await NodeCanvasAdapter.create();
    nodePdf = new NodePdfJsAdapter();
    nodeOcr = new NodeTesseractOcrAdapter();
  }, 60_000);

  afterAll(async () => {
    if (nodeOcr !== undefined) await nodeOcr.dispose();
    if (cdp !== null) await cdp.close();
    if (chromeProc !== null && !chromeProc.killed) {
      const exitPromise = new Promise<void>((r) => {
        chromeProc!.once('exit', () => r());
        setTimeout(r, 1500);
      });
      if (chromeProc.pid !== undefined) {
        try {
          process.kill(-chromeProc.pid, 'SIGKILL');
        } catch {
          chromeProc.kill('SIGKILL');
        }
      } else {
        chromeProc.kill('SIGKILL');
      }
      await exitPromise;
    }
    if (server !== null) {
      await new Promise<void>((r) => server!.close(() => r()));
    }
    if (tmpDir.length > 0) {
      try {
        rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
      } catch {
        // Best-effort cleanup of temp Chromium profile directory on CI runners.
      }
    }
  });

  it('shipped worker build renders non-embedded StandardFonts.Helvetica with real dark glyph ink', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('Form W-2 Wage and Tax Statement 2025', { x: 40, y: 740, size: 12, font, color: rgb(0, 0, 0) });
    page.drawText("a Employee's social security number", { x: 40, y: 700, size: 9, font, color: rgb(0, 0, 0) });
    page.drawText('000-00-1234', { x: 40, y: 682, size: 12, font, color: rgb(0, 0, 0) });
    page.drawText("e Employee's name", { x: 40, y: 645, size: 9, font, color: rgb(0, 0, 0) });
    page.drawText('JORDAN M RIVERA', { x: 40, y: 628, size: 11, font, color: rgb(0, 0, 0) });
    page.drawText('742 EVERGREEN TERRACE', { x: 40, y: 612, size: 10, font, color: rgb(0, 0, 0) });
    page.drawText('SEATTLE, WA 98101', { x: 40, y: 596, size: 10, font, color: rgb(0, 0, 0) });
    page.drawText('Box 1 Wages: $94,200.00', { x: 300, y: 682, size: 11, font, color: rgb(0, 0, 0) });
    const pdfBytes = new Uint8Array(await doc.save());

    // 1. Withholding check: enableNer: false -> privacyUncertain: true review -> ZERO PDF, ZERO auditedText, ZERO previews!
    const b64 = Buffer.from(pdfBytes).toString('base64');
    const reviewRes = await evalBrowser<WorkerRunResult>(
      `window.__runWorkerRedact("helvetica-review", ${JSON.stringify(b64)}, { enableNer: false, ocrMode: "auto", verifyOutputPixels: true })`,
    );
    expect(reviewRes.responseType).toBe('review');
    expect(reviewRes.privacyUncertain).toBe(true);
    expect(reviewRes.beforePreviewBase64).toBe('');
    expect(reviewRes.afterPreviewBase64).toBe('');
    expect(reviewRes.pdfBase64).toBe('');
    expect(reviewRes.auditedText).toBeNull();

    // 2. Verified real-model browser run (real NER + real OCR): verifies cleanly AND renders real Helvetica dark glyph ink!
    const nerInit = await evalBrowser<{ type: string; nerReady: boolean; ocrReady: boolean }>('window.__initWorkerWithNer()');
    expect(nerInit.nerReady).toBe(true);
    expect(nerInit.ocrReady).toBe(true);

    const verifiedRes = await evalBrowser<WorkerRunResult>(
      `window.__runWorkerRedact("helvetica-verified", ${JSON.stringify(b64)}, { enableNer: true, ocrMode: "auto", verifyOutputPixels: true })`,
    );
    const ssnBox = verifiedRes.report.boxes.find((b) => b.category === 'SSN');
    expect(ssnBox).toBeDefined();
    expect(verifiedRes.responseType).toBe('result');
    expect(verifiedRes.verdict).toBe('verified');
    expect(verifiedRes.pdfBase64.length).toBeGreaterThan(200);
    expect(verifiedRes.auditedText).toContain('$94,200.00');
    expect(verifiedRes.auditedText).not.toContain('000-00-1234');
    expect(verifiedRes.beforePreviewBase64.length).toBeGreaterThan(100);
    expect(verifiedRes.afterPreviewBase64.length).toBeGreaterThan(100);

    // Measure actual dark glyph pixels on the worker's rendered before-preview PNG inside the Helvetica SSN box!
    const beforeInk = await evalBrowser<{ inkRatio: number }>(
      `window.__measurePreviewInk(${JSON.stringify(verifiedRes.beforePreviewBase64)}, ${JSON.stringify(ssnBox!.normalizedBBox)})`,
    );
    expect(beforeInk.inkRatio).toBeGreaterThan(0.05);

    // Restore standard Tesseract-only worker init for remaining deterministic parity tests.
    await evalBrowser('window.__initWorker()');
  }, 45_000);

  it('produces deep-equal assurance, countsByCategory, formTypesDetected, and matching redaction boxes between real Chromium worker and Node across digital, multi-page, hidden-cover, and partial-outlined synthetics', async () => {
    // Build a hidden-under-rectangle + P0-5 victim W-2 synthetic
    const hiddenDoc = await PDFDocument.create();
    const hp = hiddenDoc.addPage([612, 792]);
    const hf = await hiddenDoc.embedFont(StandardFonts.Helvetica);
    hp.drawText('Form W-2 Wage and Tax Statement 2025', { x: 40, y: 740, size: 12, font: hf });
    hp.drawText("a Employee's social security number", { x: 40, y: 700, size: 9, font: hf });
    hp.drawText('000-00-1234', { x: 40, y: 684, size: 10, font: hf });
    hp.drawText("e Employee's name", { x: 40, y: 650, size: 9, font: hf });
    hp.drawText('GRANT HILL', { x: 40, y: 634, size: 10, font: hf });
    hp.drawText('2024 S MAPLE ST', { x: 40, y: 618, size: 10, font: hf });
    hp.drawText('SEATTLE, WA 98101', { x: 40, y: 602, size: 10, font: hf });
    hp.drawText('Box 1 Wages: $120,000.00', { x: 300, y: 684, size: 10, font: hf });
    hp.drawText('SECRET_UNDER_RECT', { x: 40, y: 420, size: 10, font: hf, color: rgb(0, 0, 0) });
    hp.drawRectangle({ x: 32, y: 412, width: 170, height: 22, color: rgb(0, 0, 0) });
    hp.drawText('HIDDENWAGES', { x: 260, y: 420, size: 10, font: hf, color: rgb(0, 0, 0) });
    hp.drawRectangle({ x: 256, y: 419, width: 110, height: 9, color: rgb(0, 0, 0) });

    const cases: readonly { readonly name: string; readonly bytes: Uint8Array; readonly boxTolPt: number }[] = [
      { name: 'digital_w2', bytes: await createSyntheticW2Pdf(), boxTolPt: 1.5 },
      { name: 'multipage_1099b', bytes: await createSyntheticMultiPage1099BPdf(2), boxTolPt: 1.5 },
      { name: 'p05_and_hidden_cover', bytes: new Uint8Array(await hiddenDoc.save()), boxTolPt: 1.5 },
      { name: 'partial_outlined_fill', bytes: await createPartialOutlinedW2Pdf('fill'), boxTolPt: 4.0 },
    ];

    for (const tc of cases) {
      const nodeRes = await redactPdf(
        tc.bytes,
        { pdf: nodePdf, canvas: nodeCanvas, ocr: nodeOcr },
        { enableNer: false, ocrMode: 'auto', verifyOutputPixels: true },
      );

      const b64 = Buffer.from(tc.bytes).toString('base64');
      const browserRes = await evalBrowser<WorkerRunResult>(
        `window.__runWorkerRedact(${JSON.stringify(tc.name)}, ${JSON.stringify(b64)}, { enableNer: false, ocrMode: "auto", verifyOutputPixels: true })`,
      );

      expect(browserRes.report.assurance, `assurance mismatch on ${tc.name}`).toEqual(nodeRes.report.assurance);
      expect(browserRes.report.countsByCategory, `counts mismatch on ${tc.name}`).toEqual(nodeRes.report.countsByCategory);
      expect(browserRes.report.formTypesDetected, `forms mismatch on ${tc.name}`).toEqual(nodeRes.report.formTypesDetected);
      expect(browserRes.report.ocrPages, `ocrPages mismatch on ${tc.name}`).toEqual(nodeRes.report.ocrPages);
      expect(browserRes.report.selfAudit.passed, `audit mismatch on ${tc.name}`).toBe(nodeRes.report.selfAudit.passed);
      expect(browserRes.report.boxes.length, `box count mismatch on ${tc.name}`).toBe(nodeRes.report.boxes.length);

      for (let i = 0; i < nodeRes.report.boxes.length; i += 1) {
        const nb = nodeRes.report.boxes[i]!;
        const bb = browserRes.report.boxes[i]!;
        expect(bb.category, `box[${i}] category mismatch on ${tc.name}`).toBe(nb.category);
        expect(bb.page, `box[${i}] page mismatch on ${tc.name}`).toBe(nb.page);
        expect(Math.abs(bb.bbox.x - nb.bbox.x), `box[${i}].x drift on ${tc.name}`).toBeLessThanOrEqual(tc.boxTolPt);
        expect(Math.abs(bb.bbox.y - nb.bbox.y), `box[${i}].y drift on ${tc.name}`).toBeLessThanOrEqual(tc.boxTolPt);
        expect(Math.abs(bb.bbox.w - nb.bbox.w), `box[${i}].w drift on ${tc.name}`).toBeLessThanOrEqual(tc.boxTolPt);
        expect(Math.abs(bb.bbox.h - nb.bbox.h), `box[${i}].h drift on ${tc.name}`).toBeLessThanOrEqual(tc.boxTolPt);
      }

      expect(browserRes.messageKeys, `unaudited text on ${tc.name}`).not.toContain('redactedText');
      expect(browserRes.messageKeys, `unaudited text on ${tc.name}`).not.toContain('pageTexts');
      expect(browserRes.verdict, `verdict mismatch on ${tc.name}`).toBe(nodeRes.verdict);
      expect(browserRes.auditedText !== null, `auditedText gate on ${tc.name}`)
        .toBe(nodeRes.verdict === 'verified');
      // Privacy-uncertain review (here enableNer: false) MUST withhold PDF, auditedText, AND previews identically!
      if (nodeRes.verdict === 'review' && nodeRes.privacyUncertain) {
        expect(browserRes.responseType).toBe('review');
        expect(browserRes.privacyUncertain).toBe(true);
        expect(browserRes.pdfBase64).toBe('');
        expect(browserRes.beforePreviewBase64).toBe('');
        expect(browserRes.afterPreviewBase64).toBe('');
      }
    }
  }, 90_000);

  it('withholds blocked outputs (type="blocked", 0 bytes), matches Node on ocrMode="never", and rejects tampered or unverified worker assets via SHA-256', async () => {
    // 1. Node vs Browser parity on ocrMode='never' with default verifyOutputPixels=true
    const digitalBytes = await createSyntheticW2Pdf();
    const nodeNever = await redactPdf(
      digitalBytes,
      { pdf: nodePdf, canvas: nodeCanvas, ocr: nodeOcr },
      { enableNer: false, ocrMode: 'never', verifyOutputPixels: true },
    );
    const browserNever = await evalBrowser<WorkerRunResult>(
      `window.__runWorkerRedact("never-parity", ${JSON.stringify(Buffer.from(digitalBytes).toString('base64'))}, { enableNer: false, ocrMode: "never", verifyOutputPixels: true })`,
    );
    expect(nodeNever.report.selfAudit.pixelVerificationRun).toBe(true);
    expect(browserNever.report.selfAudit.pixelVerificationRun).toBe(true);
    expect(browserNever.report.assurance).toEqual(nodeNever.report.assurance);
    expect(browserNever.responseType).toBe('review');
    expect(browserNever.privacyUncertain).toBe(true);
    expect(browserNever.pdfBase64).toBe('');

    // 2. Blocked job (unscanned image-only PDF with ocrMode='never') MUST return type='blocked' with 0 PDF bytes & empty text
    const scanDoc = await PDFDocument.create();
    const sp = scanDoc.addPage([612, 792]);
    // Embed a simple opaque PNG rectangle with dark strokes so pdf.js sees an image-only scan
    const { createCanvas } = await import('@napi-rs/canvas');
    const c = createCanvas(800, 1000);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 800, 1000);
    ctx.fillStyle = '#000000';
    ctx.font = 'bold 34px sans-serif';
    ctx.fillText('SSN: 900-00-4444', 60, 140);
    sp.drawImage(await scanDoc.embedPng(c.toBuffer('image/png')), { x: 0, y: 0, width: 612, height: 792 });
    const scanBytes = new Uint8Array(await scanDoc.save());

    const blockedRes = await evalBrowser<WorkerRunResult>(
      `window.__runWorkerRedact("blocked-scan", ${JSON.stringify(Buffer.from(scanBytes).toString('base64'))}, { enableNer: false, ocrMode: "never", verifyOutputPixels: false })`,
    );
    expect(blockedRes.responseType).toBe('blocked');
    expect(blockedRes.report.assurance.level).toBe('blocked');
    expect(blockedRes.pdfBase64).toBe('');
    expect(blockedRes.auditedText).toBeNull();
    expect(blockedRes.afterPreviewBase64).toBe('');
    expect(blockedRes.beforePreviewBase64).toBe('');

    // 3. SHA-256 verification rejects tampered OCR assets, missing ortWasmBytes, and 1-byte pdf.js WASM
    const badInit = await evalBrowser<{
      type: string;
      ocrReady: boolean;
      ocrWarning?: string;
      nerReady: boolean;
      nerWarning?: string;
      pdfjsWasmWarning?: string;
    }>(
      `window.__initWorkerCustom({
        tesseractWasmBytes: new Uint8Array([1, 2, 3, 4]).buffer,
        tesseractLangBytes: new Uint8Array([5, 6, 7, 8]).buffer,
        nerModelBytes: new Uint8Array([9, 10, 11, 12]).buffer,
        nerTokenizerJson: "{}",
        pdfjsWasmAssets: { "openjpeg.wasm": new Uint8Array([0]).buffer }
      })`,
    );
    expect(badInit.type).toBe('ready');
    expect(badInit.ocrReady).toBe(false);
    expect(badInit.ocrWarning).toMatch(/SHA-256|integrity/i);
    expect(badInit.nerReady).toBe(false);
    expect(badInit.nerWarning).toMatch(/ortWasmBytes/i);
    expect(badInit.pdfjsWasmWarning).toMatch(/SHA-256|integrity|openjpeg/i);

    // Re-init clean worker assets (WITHOUT pdfjsWasmAssets) and verify a mixed selectable-text + JPXDecode PDF fails closed as blocked!
    const cleanInit = await evalBrowser<{ type: string; ocrReady: boolean }>('window.__initWorker()');
    expect(cleanInit.ocrReady).toBe(true);

    const { PDFName, StandardFonts } = await import('pdf-lib');
    const mixedJpxDoc = await PDFDocument.create();
    const mp = mixedJpxDoc.addPage([612, 792]);
    const mf = await mixedJpxDoc.embedFont(StandardFonts.Helvetica);
    mp.drawText('Form W-2 2025  SSN: 900-00-1234', { x: 40, y: 740, size: 11, font: mf });
    const jpxStream = mixedJpxDoc.context.stream(new Uint8Array([0x00, 0x00, 0x00, 0x0c, 0x6a, 0x50]), {
      Type: 'XObject',
      Subtype: 'Image',
      Width: 100,
      Height: 100,
      ColorSpace: 'DeviceRGB',
      BitsPerComponent: 8,
      Filter: 'JPXDecode',
    });
    const jpxRef = mixedJpxDoc.context.register(jpxStream);
    mp.node.setXObject(PDFName.of('JpxScan'), jpxRef);
    const jpxContent = mixedJpxDoc.context.stream('q 400 0 0 400 40 200 cm /JpxScan Do Q');
    const jpxContentRef = mixedJpxDoc.context.register(jpxContent);
    const existingM = mp.node.Contents();
    if (existingM !== undefined) {
      mp.node.set(PDFName.of('Contents'), mixedJpxDoc.context.obj([existingM, jpxContentRef]));
    }
    const mixedJpxBytes = new Uint8Array(await mixedJpxDoc.save());

    const jpxBlocked = await evalBrowser<WorkerRunResult>(
      `window.__runWorkerRedact("mixed-jpx-no-decoder", ${JSON.stringify(Buffer.from(mixedJpxBytes).toString('base64'))}, { enableNer: false, ocrMode: "auto", verifyOutputPixels: false })`,
    );
    expect(jpxBlocked.responseType).toBe('blocked');
    expect(jpxBlocked.report.assurance.level).toBe('blocked');
    expect(jpxBlocked.report.assurance.reasons.some((r) => r.code === 'IMAGE_DECODE_FAILED')).toBe(true);
    expect(jpxBlocked.pdfBase64).toBe('');
    expect(jpxBlocked.auditedText).toBeNull();
  }, 60_000);

  it(
    'runs preloaded Tiny in Chromium under connect-src none and rejects a changed dictionary', async () => {
      expect(existsSync(paddleFiles('tiny', paddleCacheDir()).det.path)).toBe(true);
      const status = await evalBrowser<{ ocrReady: boolean; ocrWarning?: string }>(`(async () => {
        const [ortWasmBytes,detBytes,recBytes,yml] = await Promise.all(
          ['/ort.wasm','/tiny-det','/tiny-rec','/tiny-yaml'].map(async p => (await fetch(p)).arrayBuffer()));
        window.tiny = { ortWasmBytes, paddleAssets: { variant: 'tiny', detBytes, recBytes, dictText: new TextDecoder().decode(yml) } };
        return window.__initWorkerCustom(window.tiny);
      })()`);
      expect(status.ocrReady, status.ocrWarning).toBe(true);
      const { createCanvas } = await import('@napi-rs/canvas');
      const c = createCanvas(800, 300);
      const ctx = c.getContext('2d');
      ctx.fillStyle = 'white';
      ctx.fillRect(0, 0, 800, 300);
      ctx.fillStyle = 'black';
      ctx.font = '42px DejaVu Sans';
      ctx.fillText('SSN:000-00-1234$85,000', 80, 150);
      const doc = await PDFDocument.create();
      const image = await doc.embedPng(c.toBuffer('image/png'));
      doc.addPage([192, 72]).drawImage(image, { width: 192, height: 72 });
      const scan = Buffer.from(await doc.save()).toString('base64');
      const result = await evalBrowser<WorkerRunResult>(
        `window.__runWorkerRedact("tiny", "${scan}", {ocrMode:"always"})`,
      );
      expect(result.report.countsByCategory.SSN).toBe(1);
      expect(result.responseType).toBe('review');
      expect(result.privacyUncertain).toBe(true);
      expect(result.pdfBase64).toBe('');
      expect(result.auditedText).toBeNull();
      const bad = await evalBrowser<typeof status>(
        `(window.tiny.paddleAssets.dictText += ' ', window.__initWorkerCustom(window.tiny))`,
      );
      expect(bad.ocrReady).toBe(false);
      expect(bad.ocrWarning).toMatch(/SHA-256/);
    },
  );
});

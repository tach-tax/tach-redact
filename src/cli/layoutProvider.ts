import { spawn } from 'node:child_process';
import { parse, resolve } from 'node:path';
import { parseProposals, type AuditedPageView, type LayoutProvider, type TableProposal } from '../core/layout.ts';

export interface StdioLayoutOptions {
  readonly timeoutMs?: number;
  readonly maxStdoutBytes?: number;
}

// Quotes group arguments. No escapes, expansions, redirection or shell interpretation.
function tokenize(command: string): string[] {
  const args: string[] = [];
  const pattern = /\s*(?:"([^"]*)"|'([^']*)'|([^\s'"]+))(?=\s|$)/gy;
  const input = command.trim();
  while (pattern.lastIndex < input.length) {
    const match = pattern.exec(input);
    if (!match) throw new TypeError('Invalid layout command quoting.');
    args.push(match[1] ?? match[2] ?? match[3]!);
  }
  return args;
}

function request(view: AuditedPageView): string {
  const { pageIndex, width, height } = view;
  const number = (n: number) => {
    if (!Number.isFinite(n)) throw new TypeError('Invalid page geometry.');
    return n;
  };
  const survivingBoxes = Array.from(view.survivingBoxes, ({ id, rect: { x, y, w, h } }) => ({
    id: number(id), rect: { x: number(x), y: number(y), w: number(w), h: number(h) },
  }));
  return JSON.stringify({ pageIndex: number(pageIndex), width: number(width), height: number(height), survivingBoxes }) + '\n';
}

export class StdioLayoutProvider implements LayoutProvider {
  readonly #file: string;
  readonly #args: string[];
  readonly #timeout: number;
  readonly #limit: number;

  constructor(command: string | readonly string[], options: StdioLayoutOptions = {}) {
    const [file, ...args] = typeof command === 'string' ? tokenize(command) : command;
    if (!file || file.startsWith('-') || [file, ...args].some(a => a.includes('\0'))) {
      throw new TypeError('Invalid layout command.');
    }
    this.#file = file.includes('/') || file.includes('\\') ? resolve(file) : file;
    this.#args = args;
    this.#timeout = options.timeoutMs ?? 30_000;
    this.#limit = options.maxStdoutBytes ?? 1024 * 1024;
    if (![this.#timeout, this.#limit].every(n => Number.isSafeInteger(n) && n > 0 && n <= 0x7fffffff)) {
      throw new RangeError('Invalid layout provider limits.');
    }
  }

  /** One isolated exchange per page. Do not inherit the working directory or relay diagnostics. */
  async locate(page: AuditedPageView): Promise<readonly TableProposal[]> {
    const input = request(page);
    return new Promise((accept, reject) => {
      const child = spawn(this.#file, this.#args, {
        shell: false, stdio: ['pipe', 'pipe', 'ignore'], cwd: parse(process.cwd()).root,
        env: { PATH: '/usr/local/bin:/usr/bin:/bin', ORT_DISABLE_TELEMETRY: '1' },
        detached: process.platform !== 'win32', windowsHide: true,
      });
      let finished = false;
      const chunks: Buffer[] = [];
      let bytes = 0;
      const fail = (message: string) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        child.stdout.destroy();
        child.stdin.destroy();
        if (child.pid && process.platform !== 'win32') {
          try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already exited */ }
        } else child.kill('SIGKILL');
        reject(new Error(message));
      };
      const timer = setTimeout(() => fail('Layout provider timed out.'), this.#timeout);
      child.on('error', () => fail('Layout provider failed.'));
      child.stdin.on('error', () => fail('Layout provider input failed.'));
      child.stdout.on('error', () => fail('Layout provider output failed.'));
      child.stdout.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > this.#limit) fail('Layout response too large.');
        else chunks.push(chunk);
      });
      child.on('close', code => {
        if (finished) return;
        if (code !== 0) return fail('Layout provider failed.');
        try {
          const output = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)).replace(/\r?\n$/, '');
          if (/[\n\r]/.test(output)) return fail('Expected one layout response.');
          const tables = parseProposals(JSON.parse(output), page.width, page.height);
          finished = true;
          clearTimeout(timer);
          accept(tables);
        } catch {
          fail('Invalid layout response.');
        }
      });
      child.stdin.end(input);
    });
  }
}

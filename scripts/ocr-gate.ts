import { attempts } from './lib/gateOffline.ts';
import { report } from './lib/gateReport.ts';
import type { Score } from './lib/maskGrader.ts';
import { fork } from 'node:child_process';
import { parseArgs } from 'node:util';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { serialize } from 'node:v8';
import { engines, type Engine } from './lib/benchmark.ts';
import { syntheticDocument } from './lib/syntheticCorpus.ts';
import type { Job } from './lib/gateWorker.ts';

const { values } = parseArgs({
  options: {
    docs: { type: 'string', default: '1000' },
    seed: { type: 'string' },
    workers: { type: 'string', default: '2' },
    engines: { type: 'string', default: engines.join(',') },
    out: { type: 'string', default: 'ocr-gate.json' },
    'enforce-gate': { type: 'boolean' },
    'skip-memory': { type: 'boolean' },
  },
});
const docs = Number(values.docs),
  workers = Number(values.workers);
const seed = Number(values.seed ?? (docs >= 1000 ? 0xc0ffee : 42));
const selected = values.engines.split(',') as Engine[];
if (
  ![docs, workers, seed].every(Number.isSafeInteger) ||
  docs < 1 ||
  workers < 1 ||
  seed < 0 ||
  seed > 0xffffffff ||
  !selected.every((e) => engines.includes(e)) ||
  new Set(selected).size !== selected.length
) {
  throw new Error('Expected positive docs/workers, uint32 seed and distinct known engines');
}

const dir = mkdtempSync(join(tmpdir(), 'ocr-gate-'));
const memoryPath = join(dir, 'statement');
const jobs: Job[] = [];
for (let index = values['skip-memory'] ? 0 : -1; index < docs; index++) {
  for (const engine of selected)
    jobs.push({
      engine,
      index,
      seed,
      ...(index < 0 ? { memoryPath } : {}),
    });
}
const rows: Score[] = [];
const abort = new AbortController();
let next = 0;
async function lane() {
  while (next < jobs.length) {
    const isolated = !!jobs[next]!.memoryPath;
    await new Promise<void>((resolve, reject) => {
      const child = fork(new URL('./lib/gateWorker.ts', import.meta.url), [], {
        signal: abort.signal,
        execArgv: ['--experimental-transform-types', '--expose-gc', '--disable-warning=ExperimentalWarning'],
      });
      function dispatch() {
        const job = jobs[next++];
        if (job) child.send(job);
        else child.send(false);
      }
      child.on('error', reject);
      child.on('exit', (code, signal) =>
        code === 0 ? resolve() : reject(new Error('OCR worker failed ' + (signal ?? code))),
      );
      child.on('message', (score: Score) => {
        const done = rows.push(score);
        if (done % 10 === 0 || isolated || done === jobs.length) console.error(done + '/' + jobs.length);
        if (isolated) child.send(false);
        else dispatch();
      });
      dispatch();
    });
  }
}
try {
  if (!values['skip-memory']) writeFileSync(memoryPath, serialize(await syntheticDocument(1099, seed, true)));
  await Promise.all(Array.from({ length: Math.min(workers, jobs.length) }, lane));
  if (rows.length !== jobs.length || attempts) throw new Error('Incomplete or non-local run');
  rows.sort((a, b) => a.spec.index - b.spec.index || selected.indexOf(a.engine) - selected.indexOf(b.engine));
  const summary = report(rows, { docs, seed, workers, selected });
  writeFileSync(values.out, JSON.stringify(summary.json, null, 2) + '\n');
  writeFileSync(values.out.replace(/(\.json)?$/, '.md'), summary.markdown);
  console.log(summary.markdown);
  if (values['enforce-gate'] && !summary.json.pass) process.exitCode = 1;
} finally {
  abort.abort();
  rmSync(dir, { recursive: true, force: true });
}

import { attempts } from './gateOffline.ts';
import { readFileSync } from 'node:fs';
import { deserialize } from 'node:v8';
import { grade } from './maskGrader.ts';
import { initialize, measure, type Engine } from './benchmark.ts';
import { syntheticDocument, type Fixture } from './syntheticCorpus.ts';

export interface Job {
  engine: Engine;
  index: number;
  seed: number;
  memoryPath?: string;
}

const sessions = new Map<Engine, Awaited<ReturnType<typeof initialize>>>();
async function handle(job: Job | false) {
  if (!job) {
    for (const session of sessions.values()) await session.dispose();
    if (attempts) throw new Error('Blocked network attempts: ' + attempts);
    process.disconnect();
    return;
  }
  const { engine, index, seed } = job;
  let session = sessions.get(engine);
  if (!session) {
    session = await initialize(engine);
    sessions.set(engine, session);
    await measure(await syntheticDocument(77, 0xf00d), session.adapters);
  }
  const fixture: Fixture = job.memoryPath
    ? deserialize(readFileSync(job.memoryPath))
    : await syntheticDocument(index, seed);
  if (job.memoryPath) global.gc?.();
  const result = await measure(fixture, session.adapters);
  if (attempts) throw new Error('Blocked network attempts: ' + attempts);
  process.send!(await grade(engine, fixture, result));
}
process.on('message', (job: Job | false) => {
  handle(job).catch((err) => {
    console.error(err);
    process.exit(1);
  });
});

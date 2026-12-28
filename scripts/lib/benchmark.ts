import { createHash } from 'node:crypto';
import { createNodeAdapters } from '../../src/cli/index.ts';
import { redactPdf } from '../../src/core/pipeline.ts';
import type { BBox, PipelineAdapters } from '../../src/core/types.ts';
import type { Fixture } from './syntheticCorpus.ts';

export const engines = ['tesseract', 'paddle-tiny', 'paddle-small'] as const;
export type Engine = (typeof engines)[number];
export interface Paint {
  width: number;
  height: number;
  angle: number;
  bars: BBox[];
}

export async function initialize(engine: Engine) {
  const managed = await createNodeAdapters({
    ocrMode: 'auto',
    enableNer: true,
    ocrEngine: engine === 'tesseract' ? engine : 'paddle',
    variant: engine === 'paddle-tiny' ? 'tiny' : 'small',
  });
  if (!managed.ocrDataAvailable || !managed.modelLoaded) throw new Error('Missing offline OCR or NER assets');
  return managed;
}

export async function measure(fixture: Fixture, adapters: PipelineAdapters) {
  const paint: Paint[] = [];
  const { pdf } = adapters;
  // Observe actual fills, including outward rounding, without trusting proposed
  // report boxes. Each new source render supersedes the previous burn attempt.
  const observed: PipelineAdapters['pdf'] = {
    extractPages: pdf.extractPages.bind(pdf),
    async renderPageToSurface(...args) {
      const rendered = await pdf.renderPageToSurface(...args);
      if (args[0] === fixture.pdf) {
        const s = rendered.surface;
        const frame: Paint = { width: s.width, height: s.height, bars: [], angle: 0 };
        paint[args[1]] = frame;
        const draw = s.drawRedactionBar.bind(s);
        s.drawRedactionBar = (x, y, w, h, label) => {
          frame.bars.push({ x, y, w, h });
          draw(x, y, w, h, label);
        };
        const rotate = s.rotateInPlace?.bind(s);
        if (rotate)
          s.rotateInPlace = (angle) => {
            frame.angle = angle;
            rotate(angle);
          };
      }
      if (fixture.spec.memory) sample();
      return rendered;
    },
  };
  const base = process.memoryUsage();
  let rss = base.rss,
    heap = base.heapUsed;
  function sample() {
    const now = process.memoryUsage();
    rss = Math.max(rss, now.rss);
    heap = Math.max(heap, now.heapUsed);
  }
  const timer = fixture.spec.memory ? setInterval(sample, 10) : undefined;
  const start = performance.now();
  try {
    const result = await redactPdf(fixture.pdf, { ...adapters, pdf: observed });
    const ms = performance.now() - start;
    sample();
    const highWater = process.resourceUsage().maxRSS * 1024;
    return {
      sha256: createHash('sha256').update(fixture.pdf).digest('hex'),
      ms,
      paint,
      memory: fixture.spec.memory
        ? {
            rss: Math.max(highWater, rss) - base.rss,
            heap: heap - base.heapUsed,
            baseRss: base.rss,
            baseHeap: base.heapUsed,
          }
        : null,
      level: result.report.assurance.level,
      reasons: result.report.assurance.reasons.map((r) => r.code),
      forms: result.report.formTypesDetected,
      withheld: !!result.withheld,
      output: result.pdfBytes,
      text: result.redactedText,
      audited: result.verdict === 'verified'
        ? result.audited.pages.map((p) => p.tokens.map((t) => t.text).join(' '))
        : undefined,
    };
  } finally {
    clearInterval(timer);
  }
}
export type Measurement = Awaited<ReturnType<typeof measure>>;

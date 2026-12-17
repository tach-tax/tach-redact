import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createCanvas, GlobalFonts } from '@napi-rs/canvas';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import type { BBox } from '../../src/core/types.ts';

export const corpusVersion = 1;
export const forms = ['W-2', '1099-B', '1099-INT', '1099-DIV', '1099-NEC', '1040', 'RSU supplement'] as const;
export type Form = (typeof forms)[number];
const headings: Record<Form, string[]> = {
  'W-2': ['1 Wages', '2 Federal tax', '3 SS wages'],
  '1099-B': ['1d Proceeds', '1e Cost basis', 'Gain / loss'],
  '1099-INT': ['1 Interest', '3 US bonds', '4 Tax withheld'],
  '1099-DIV': ['1a Ordinary', '1b Qualified', '2a Capital gain'],
  '1099-NEC': ['1 Compensation', '4 Federal tax', '5 State tax'],
  '1040': ['1a Wages', '2b Interest', '25a Withheld'],
  'RSU supplement': ['Sale proceeds', 'Adjusted basis', 'Gain / loss'],
};
const fonts = join(dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json')), 'standard_fonts');
if (!GlobalFonts.registerFromPath(join(fonts, 'LiberationSans-Regular.ttf'), 'GateSans')) {
  throw new Error('Missing pinned PDF.js font');
}

export interface Field {
  category: 'SSN' | 'NAME' | 'STREET_ADDRESS' | 'amount';
  value: string;
  pixels: BBox;
  points: BBox;
  /** Foreground pixel indices, top-left row-major on the 300 dpi scan. */
  ink: Uint32Array;
}
export interface TruthPage {
  width: number;
  height: number;
  fields: Field[];
}
export interface Fixture {
  pdf: Uint8Array;
  pages: TruthPage[];
  spec: ReturnType<typeof describeFixture>;
}

export function describeFixture(index: number, memory = false) {
  const form = memory ? '1099-B' : forms[index % forms.length]!;
  const regime = memory ? 0 : index % 11;
  return {
    index,
    form,
    memory,
    pageCount: memory ? 40 : form === '1099-B' ? 2 + (index % 2) : 1,
    degraded: [1, 4, 7, 9].includes(regime),
    rotation: regime === 2 ? 90 : regime === 4 ? 180 : regime === 6 ? 270 : 0,
    skew: regime === 3 ? 2.5 : regime === 7 ? -2.5 : 0,
    comb: regime === 5 || regime === 9,
    adjacent: regime === 0 || regime === 8 || regime === 9,
    hybrid: !memory && (regime === 8 || regime === 10),
    rows: form === '1099-B' ? 18 : 10,
  };
}

// Mulberry32 with a separate stream per document. Scheduling cannot change the corpus.
function randomStream(seed: number) {
  return (limit: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * limit);
  };
}

function maskFields(
  width: number,
  height: number,
  data: Uint8ClampedArray,
  labels: Pick<Field, 'category' | 'value'>[],
): Field[] {
  const masks = labels.map((): number[] => []);
  for (let i = 0; i < width * height; i++) {
    if (data[4 * i + 3]! < 128) continue;
    // Two channels with wide spacing absorb premultiplied alpha rounding.
    masks[Math.round(data[4 * i]! / 24) + 10 * Math.round(data[4 * i + 1]! / 24) - 1]!.push(i);
  }
  return masks.map((indices, i) => {
    if (!indices.length) throw new Error('Empty synthetic ink mask');
    let x = width,
      y = height,
      right = 0,
      bottom = 0;
    for (const k of indices) {
      const col = k % width,
        row = Math.floor(k / width);
      x = Math.min(x, col);
      y = Math.min(y, row);
      right = Math.max(right, col + 1);
      bottom = Math.max(bottom, row + 1);
    }
    const w = right - x,
      h = bottom - y,
      pt = 72 / 300;
    return {
      ...labels[i]!,
      pixels: { x, y, w, h },
      points: { x: x * pt, y: y * pt, w: w * pt, h: h * pt },
      ink: Uint32Array.from(indices),
    };
  });
}

export async function syntheticDocument(index: number, seed: number, memory = false): Promise<Fixture> {
  const spec = describeFixture(index, memory);
  const random = randomStream(seed ^ Math.imul(index + 1, 0x9e3779b1));
  const doc = await PDFDocument.create({ updateMetadata: false });
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const pages: TruthPage[] = [];
  const used = new Set<string>();
  function amount(loss: boolean) {
    for (;;) {
      const cents = random(9900000) + 1;
      const dollars = String(Math.floor(cents / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
      const value = (loss ? '-' : '') + '$' + dollars + '.' + String(cents % 100).padStart(2, '0');
      if (!used.has(value)) {
        used.add(value);
        return value;
      }
    }
  }

  for (let p = 0; p < spec.pageCount; p++) {
    // A consolidated filing schedule, one recipient (or brokerage lot) per row.
    const wide = 1800,
      tall = spec.rows === 10 ? 1050 : 1500;
    const [width, height] = spec.rotation % 180 ? ([tall, wide] as const) : ([wide, tall] as const);
    const scan = createCanvas(width, height),
      mask = createCanvas(width, height);
    const ctx = scan.getContext('2d'),
      ids = mask.getContext('2d');
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, width, height);
    const size = 34 + random(5);
    for (const c of [ctx, ids]) {
      c.translate(width / 2, height / 2);
      c.rotate(((spec.rotation + spec.skew) * Math.PI) / 180);
      c.translate(-wide / 2, -tall / 2);
      c.font = size + 'px GateSans';
    }
    // Charcoal ink makes unpainted glyphs distinguishable from opaque black burns.
    ctx.fillStyle = spec.degraded ? '#777777' : '#383838';
    const labels: Pick<Field, 'category' | 'value'>[] = [];
    function field(category: Field['category'], value: string, x: number, y: number, comb = false) {
      labels.push({ category, value });
      ids.fillStyle = 'rgb(' + (labels.length % 10) * 24 + ',' + Math.floor(labels.length / 10) * 24 + ',0)';
      for (const c of [ctx, ids]) {
        if (comb) {
          [...value.replaceAll('-', '')].forEach((d, i) => c.fillText(d, x + i * 36, y));
        } else c.fillText(value, x, y);
      }
    }
    const title =
      'Form ' + spec.form + '    2025    ' + (spec.form === '1099-B' ? 'Broker transactions' : 'Tax summary');
    if (!spec.hybrid) ctx.fillText(title, 90, 100);
    ctx.fillText('Recipient:', 90, 147);
    field('NAME', 'AVERY EXAMPLE', 279, 147);
    field('STREET_ADDRESS', '123 TEST STREET', 750, 147);
    ctx.fillText('Page ' + (p + 1) + ' of ' + spec.pageCount, 1450, 100);
    const columns = [615, 1000, 1390];
    ctx.fillText(spec.form === '1099-B' ? 'Taxpayer SSN' : 'Recipient SSN', 100, 196);
    headings[spec.form].forEach((s, i) => ctx.fillText(s, columns[i]!, 196));
    ctx.strokeStyle = '#a3a3a3';
    ctx.lineWidth = 2;
    const pitch = spec.rows === 10 ? 75 : 66;
    for (let i = 0; i < spec.rows; i++) {
      const y = 279 + i * pitch;
      ctx.strokeRect(78, y - 57, 1640, pitch);
      const prefix = ['000', '666', String(900 + random(100))][i % 3]!;
      const ssn =
        prefix + '-' + String(random(100)).padStart(2, '0') + '-' + String(1000 + p * 100 + i + random(8) * 10);
      const tight = spec.adjacent && i === 0;
      if (tight) ctx.fillText('SSN:', 100, y);
      const x = tight ? 100 + ctx.measureText('SSN:').width : 100;
      const value = tight ? '000-00-1234' : ssn;
      const comb = spec.comb && i % 2 === 0;
      if (comb) for (let j = 0; j < 9; j++) ctx.strokeRect(x - 7 + j * 36, y - 38, 36, 48);
      field('SSN', value, x, y, comb);
      for (const [j, col] of columns.entries()) {
        if (tight && j === 0) field('amount', '$85,000', x + ctx.measureText(value).width, y);
        else field('amount', amount(j === 2 && i % 3 === 1), col, y);
      }
    }
    const fields = maskFields(width, height, ids.getImageData(0, 0, width, height).data, labels);
    pages.push({ width, height, fields });
    mask.width = 1;
    if (spec.degraded) {
      const copy = createCanvas(width, height);
      copy.getContext('2d').drawImage(scan, 0, 0);
      ctx.resetTransform();
      ctx.filter = 'blur(1.3px)';
      ctx.drawImage(copy, 0, 0);
      ctx.filter = 'none';
      copy.width = 1;
      const img = ctx.getImageData(0, 0, width, height);
      for (let i = 0; i < img.data.length; i += 4) {
        const noise = random(23) - 11;
        const v = random(1200) === 0 ? 80 : img.data[i]! + noise;
        img.data[i] = img.data[i + 1] = img.data[i + 2] = v;
      }
      ctx.putImageData(img, 0, 0);
    }
    const image = await doc.embedJpg(scan.toBuffer('image/jpeg', spec.degraded ? 43 : 100));
    scan.width = 1;
    const page = doc.addPage([(width * 72) / 300, (height * 72) / 300]);
    page.drawImage(image, { x: 0, y: 0, ...page.getSize() });
    if (spec.hybrid) page.drawText(title, { x: 21.6, y: page.getHeight() - 24, size: 10, font });
  }
  return { spec, pages, pdf: await doc.save() };
}

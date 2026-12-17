import { describe, expect, it } from 'vitest';
import { alignInk, decodeCtc, parseDictionary } from '../src/core/ctc.ts';
import { homography, project, rectify } from '../src/core/perspective.ts';

describe('PP-OCRv6 alignment', () => {
  it.each(['11', '000', '4455'])('collapses adjacent labels before removing blanks in %s', (text) => {
    const dictionary = ['', ...'0123456789'];
    const frames = [...text].flatMap((digit) => [0, Number(digit) + 1, Number(digit) + 1]);
    const scores = Float32Array.from(frames.flatMap((label) => dictionary.map((_, i) => Number(i === label))));
    const result = decodeCtc(scores, dictionary);
    expect(result.map((e) => e.text).join('')).toBe(text);
    expect(result.map((e) => [e.a, e.b])).toEqual([...text].map((_, i) => [3 * i + 1, 3 * i + 3]));
  });

  it('retains post-softmax confidence and normalizes raw logits only on request', () => {
    const dict = ['', '🛅'];
    expect(decodeCtc(new Float32Array([0.1, 0.9]), dict)[0]).toMatchObject({
      start: 0,
      end: 2,
      confidence: expect.closeTo(0.9),
    });
    const logits = new Float32Array([1000, 1000 + Math.log(9)]);
    expect(decodeCtc(logits, dict, 'logits')[0]?.confidence).toBeCloseTo(0.9);
    expect(() => decodeCtc(logits, dict)).toThrow(/post-softmax/);
    expect(() => decodeCtc(new Float32Array([NaN, 1]), dict)).toThrow();
  });

  it('parses scalar quoting and appends exactly one space class', () => {
    const yaml = "  character_dict:\n  - ''''\n  - '-'\n  - 🛅\n";
    expect(parseDictionary(yaml, 5)).toEqual(['', "'", '-', '🛅', ' ']);
    expect(() => parseDictionary(yaml, 4)).toThrow(/length/);
  });

  it('projects all four corners and recovers interior points through a perspective inverse', () => {
    const quad = [
      { x: 10, y: 7 },
      { x: 181, y: 25 },
      { x: 141, y: 92 },
      { x: 27, y: 78 },
    ] as const;
    const { H, Hinv } = homography(quad, 200, 80);
    const corners = [
      [0, 0],
      [200, 0],
      [200, 80],
      [0, 80],
    ] as const;
    for (const [i, p] of quad.entries()) {
      expect(project(H, p.x, p.y).x).toBeCloseTo(corners[i]![0], 9);
      expect(project(H, p.x, p.y).y).toBeCloseTo(corners[i]![1], 9);
    }
    const p = project(H, 50, 51);
    const result = project(Hinv, p.x, p.y);
    expect(result.x).toBeCloseTo(50, 10);
    expect(result.y).toBeCloseTo(51, 10);
  });

  it('refines displaced emissions to disconnected ink, including a detached dot, ignoring grid rules', () => {
    const width = 60,
      height = 24,
      stride = width * 4 + 8;
    const data = new Uint8ClampedArray(height * stride).fill(255);
    function black(x: number, y: number, w: number, h: number) {
      for (let j = y; j < y + h; j++)
        for (let i = x; i < x + w; i++) data.fill(0, j * stride + i * 4, j * stride + i * 4 + 3);
    }
    black(0, 1, width, 1);
    black(6, 6, 16, 14);
    black(27, 5, 4, 3);
    black(27, 11, 4, 9);
    const { image } = rectify({ width, height, stride, data }, [
      { x: 0, y: 0 },
      { x: width, y: 0 },
      { x: width, y: height },
      { x: 0, y: height },
    ]);
    const result = alignInk(
      image,
      2,
      [
        { text: '0', a: 1, b: 2, start: 0, end: 1, confidence: 1 },
        { text: 'i', a: 3, b: 4, start: 1, end: 2, confidence: 1 },
      ],
      { frames: 16, modelWidth: 128, contentWidth: 60, leftPadding: 0 },
    );
    expect(result.map((g) => g.bbox)).toEqual([
      { x: 6, y: 6, w: 16, h: 14 },
      { x: 27, y: 5, w: 4, h: 15 },
    ]);
  });
});

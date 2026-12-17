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

  it('does not shift boxes off by one when a broken glyph plus merged pair yields equal island count', () => {
    const width = 100,
      height = 20,
      stride = width * 4;
    const data = new Uint8ClampedArray(height * stride).fill(255);
    function black(x: number, y: number, w: number, h: number) {
      for (let j = y; j < y + h; j++)
        for (let i = x; i < x + w; i++) data.fill(0, j * stride + i * 4, j * stride + i * 4 + 3);
    }
    // 5 ink islands for 5 glyphs, but NOT 1-to-1:
    // '1' at 5..15, broken 'H' as two islands 25..28 & 31..34, '3' at 45..55, merged '4$' at 60..80
    black(5, 4, 10, 12);
    black(25, 4, 3, 12);
    black(31, 4, 3, 12);
    black(45, 4, 10, 12);
    black(60, 4, 20, 12);
    const result = alignInk(
      { width, height, stride, data },
      0,
      [
        { text: '1', a: 9, b: 11, start: 0, end: 1, confidence: 0.99 },
        { text: 'H', a: 29, b: 31, start: 1, end: 2, confidence: 0.99 },
        { text: '3', a: 49, b: 51, start: 2, end: 3, confidence: 0.99 },
        { text: '4', a: 64, b: 66, start: 3, end: 4, confidence: 0.99 },
        { text: '$', a: 74, b: 76, start: 4, end: 5, confidence: 0.99 },
      ],
      { frames: 100, modelWidth: 100, contentWidth: 100, leftPadding: 0 },
    );
    // '4' MUST land inside 60..80 (never shifted back to '3' at 45..55), and both '4' and '$' MUST be estimated!
    expect(result[3]!.bbox.x).toBeGreaterThanOrEqual(60);
    expect(result[3]!.estimated).toBe(true);
    expect(result[4]!.estimated).toBe(true);
    expect(result[0]!.bbox).toEqual({ x: 5, y: 4, w: 10, h: 12 });
    expect(result[2]!.bbox).toEqual({ x: 45, y: 4, w: 10, h: 12 });
  });
});

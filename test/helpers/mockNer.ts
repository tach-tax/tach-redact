import type { OnnxNerAdapter } from '../../src/core/types.ts';

/**
 * Deterministic test-only mock NER adapter that passes the production dead-NER canary
 * ("Jordan Rivera") while emitting O for synthetic fixture tokens without person names.
 */
export function createCanaryPassMockNer(): OnnxNerAdapter {
  const tokenizerJson = JSON.stringify({
    model: {
      vocab: [
        ['<s>', 0],
        ['<pad>', 0],
        ['</s>', 0],
        ['<unk>', 0],
        ['▁Jordan', 0],
        ['▁Rivera', 0],
      ],
    },
  });
  return {
    tokenizerJson,
    async run({ seqLen, inputIds }) {
      const logits = new Float32Array(seqLen * 5);
      for (let i = 0; i < seqLen; i += 1) {
        const id = inputIds[i];
        if (id === 4n) logits[i * 5 + 1] = 10; // B-PERSON (▁Jordan)
        else if (id === 5n) logits[i * 5 + 2] = 10; // I-PERSON (▁Rivera)
        else logits[i * 5] = 10; // O
      }
      return { logits, seqLen, numLabels: 5 };
    },
  };
}

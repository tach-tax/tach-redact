/**
 * Pure-TypeScript SentencePiece Unigram Viterbi tokenizer for Mozilla/smart-pii-redactor-v1-onnx.
 * Parses HuggingFace tokenizer.json directly (zero Node built-ins, zero external dependencies).
 */

export interface TokenOffset {
  readonly id: number;
  readonly start: number;
  readonly end: number;
  readonly isSpecial: boolean;
}

export interface TokenWindow {
  readonly inputIds: BigInt64Array;
  readonly attentionMask: BigInt64Array;
  readonly seqLen: number;
  readonly offsets: readonly TokenOffset[];
}

interface TrieNode {
  id: number;
  score: number;
  readonly children: Map<string, TrieNode>;
}

function createTrieNode(): TrieNode {
  return { id: -1, score: -Infinity, children: new Map() };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const METASPACE = '\u2581';
const UNK_PENALTY = -100;

export class UnigramTokenizer {
  private readonly root: TrieNode;
  private readonly bosId: number;
  private readonly eosId: number;
  private readonly unkId: number;
  private readonly maxLength: number;
  private readonly stride: number;

  public constructor(tokenizerJson: string, maxLength = 256, stride = 32) {
    const parsed: unknown = JSON.parse(tokenizerJson);
    if (!isRecord(parsed) || !isRecord(parsed['model'])) {
      throw new Error('Invalid tokenizer.json: missing model object');
    }
    const model = parsed['model'];
    const rawVocab = model['vocab'];
    if (!Array.isArray(rawVocab)) {
      throw new Error('Invalid tokenizer.json: missing model.vocab array');
    }

    const unkRaw = model['unk_id'];
    this.unkId = typeof unkRaw === 'number' ? unkRaw : 3;
    this.bosId = 0;
    this.eosId = 2;
    this.maxLength = Math.max(16, maxLength);
    this.stride = Math.max(0, Math.min(stride, this.maxLength - 4));

    const addedTokens = parsed['added_tokens'];
    if (Array.isArray(addedTokens)) {
      for (const item of addedTokens) {
        if (!isRecord(item)) continue;
        const content = item['content'];
        const id = item['id'];
        if (content === '<s>' && typeof id === 'number') this.bosId = id;
        if (content === '</s>' && typeof id === 'number') this.eosId = id;
        if (content === '<unk>' && typeof id === 'number') this.unkId = id;
      }
    }

    this.root = createTrieNode();
    for (let id = 0; id < rawVocab.length; id += 1) {
      const entry: unknown = rawVocab[id];
      if (!Array.isArray(entry) || entry.length < 2) continue;
      const piece: unknown = entry[0];
      const score: unknown = entry[1];
      if (typeof piece !== 'string' || typeof score !== 'number' || piece.length === 0) continue;
      // Skip special bracket tokens from normal Unigram matching.
      if (piece === '<s>' || piece === '</s>' || piece === '<pad>' || piece === '<unk>' || piece === '<mask>') {
        continue;
      }
      let node = this.root;
      for (let c = 0; c < piece.length; c += 1) {
        const ch = piece[c];
        if (ch === undefined) continue;
        let next = node.children.get(ch);
        if (next === undefined) {
          next = createTrieNode();
          node.children.set(ch, next);
        }
        node = next;
      }
      node.id = id;
      node.score = score;
    }
  }

  /** Viterbi-segments a single Metaspace-prefixed word into token IDs with char offsets in the original text. */
  private segmentWord(word: string, wordStart: number): TokenOffset[] {
    const input = `${METASPACE}${word}`;
    const n = input.length;
    const bestScore = new Float64Array(n + 1);
    bestScore.fill(-Infinity);
    bestScore[0] = 0;
    const prevIdx = new Int32Array(n + 1);
    prevIdx.fill(-1);
    const chosenId = new Int32Array(n + 1);
    chosenId.fill(this.unkId);

    for (let i = 0; i < n; i += 1) {
      const base = bestScore[i];
      if (base === undefined || base === -Infinity) continue;
      let node: TrieNode | undefined = this.root;
      let matchedAny = false;
      for (let j = i; j < n; j += 1) {
        const ch = input[j];
        if (ch === undefined) break;
        node = node.children.get(ch);
        if (node === undefined) break;
        if (node.id >= 0) {
          matchedAny = true;
          const cand = base + node.score;
          const cur = bestScore[j + 1] ?? -Infinity;
          if (cand > cur) {
            bestScore[j + 1] = cand;
            prevIdx[j + 1] = i;
            chosenId[j + 1] = node.id;
          }
        }
      }
      if (!matchedAny) {
        const cand = base + UNK_PENALTY;
        const cur = bestScore[i + 1] ?? -Infinity;
        if (cand > cur) {
          bestScore[i + 1] = cand;
          prevIdx[i + 1] = i;
          chosenId[i + 1] = this.unkId;
        }
      }
    }

    const pieces: TokenOffset[] = [];
    let pos = n;
    while (pos > 0) {
      const startPos = prevIdx[pos] ?? 0;
      const id = chosenId[pos] ?? this.unkId;
      const charStart = wordStart + Math.max(0, startPos - 1);
      const charEnd = wordStart + Math.max(0, pos - 1);
      pieces.push({ id, start: charStart, end: charEnd, isSpecial: false });
      pos = startPos >= 0 ? startPos : pos - 1;
    }
    pieces.reverse();
    return pieces;
  }

  public encode(text: string): TokenOffset[] {
    const tokens: TokenOffset[] = [];
    for (const m of text.matchAll(/\S+/g)) {
      const word = m[0];
      const start = m.index ?? 0;
      const wordTokens = this.segmentWord(word, start);
      for (const t of wordTokens) tokens.push(t);
    }
    return tokens;
  }

  /** Encodes text into 256-token sliding windows with stride 32, wrapped in <s> ... </s>. */
  public encodeWindows(text: string): TokenWindow[] {
    const allTokens = this.encode(text);
    if (allTokens.length === 0) return [];

    const maxContent = this.maxLength - 2;
    const step = Math.max(1, maxContent - this.stride);
    const windows: TokenWindow[] = [];

    for (let start = 0; start < allTokens.length; start += step) {
      const slice = allTokens.slice(start, start + maxContent);
      const seqLen = slice.length + 2;
      const inputIds = new BigInt64Array(seqLen);
      const attentionMask = new BigInt64Array(seqLen);
      const offsets: TokenOffset[] = [];

      inputIds[0] = BigInt(this.bosId);
      attentionMask[0] = 1n;
      offsets.push({ id: this.bosId, start: 0, end: 0, isSpecial: true });

      for (let i = 0; i < slice.length; i += 1) {
        const tok = slice[i];
        if (tok === undefined) continue;
        inputIds[i + 1] = BigInt(tok.id);
        attentionMask[i + 1] = 1n;
        offsets.push(tok);
      }

      inputIds[seqLen - 1] = BigInt(this.eosId);
      attentionMask[seqLen - 1] = 1n;
      offsets.push({ id: this.eosId, start: 0, end: 0, isSpecial: true });

      windows.push({ inputIds, attentionMask, seqLen, offsets });
      if (start + maxContent >= allTokens.length) break;
    }
    return windows;
  }
}

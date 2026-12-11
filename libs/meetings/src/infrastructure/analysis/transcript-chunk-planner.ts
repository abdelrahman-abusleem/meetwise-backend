import { createHash } from 'node:crypto';

export interface AnalysisSourceSegment {
  readonly segmentId: string;
  readonly text: string;
}
export interface TranscriptRange {
  readonly segmentId: string;
  // UTF-16 offsets into the unchanged original; boundaries never split a pair.
  readonly start: number;
  readonly end: number;
}
export interface PlannedTranscriptChunk {
  readonly ordinal: number;
  readonly primary: readonly TranscriptRange[];
  readonly context: readonly TranscriptRange[];
  readonly inputTokens: number;
  readonly sourceHash: string;
}
export interface TranscriptChunkLimits {
  readonly maxInputTokens: number;
  readonly maxChunkBytes: number;
  readonly overlapBytes: number;
  readonly maxChunks: number;
  readonly maxCountRequests: number;
}

const isArray: (value: unknown) => boolean = Array.isArray;
const INVALID = 'transcript-chunk-plan-invalid';
const BUDGET = 'transcript-chunk-plan-budget-exceeded';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const hash = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const positive = (value: unknown, max: number): value is number =>
  typeof value === 'number' &&
  Number.isSafeInteger(value) &&
  value > 0 &&
  value <= max;

function boundary(text: string, start: number, bytes: number): number {
  let end = start,
    consumed = 0;
  for (const character of text.slice(start)) {
    const size = Buffer.byteLength(character, 'utf8');
    if (consumed + size > bytes) break;
    consumed += size;
    end += character.length;
  }
  if (end === start) throw new Error(BUDGET);
  // Prefer a speech/word boundary without discarding whitespace or punctuation.
  if (end < text.length) {
    const candidate = text.slice(start, end);
    const matches = [...candidate.matchAll(/[\s.!?؟،؛]/gu)];
    const last = matches.at(-1)?.index;
    if (last !== undefined && last >= candidate.length / 2)
      end = start + last + 1;
  }
  return end;
}

export function materializeTranscriptChunk(
  source: readonly AnalysisSourceSegment[],
  ranges: readonly TranscriptRange[],
): readonly AnalysisSourceSegment[] {
  const originals = new Map(source.map((row) => [row.segmentId, row.text]));
  const combined = new Map<string, { start: number; end: number }>();
  for (const range of ranges) {
    const text = originals.get(range.segmentId);
    if (
      text === undefined ||
      !Number.isSafeInteger(range.start) ||
      !Number.isSafeInteger(range.end) ||
      range.start < 0 ||
      range.end <= range.start ||
      range.end > text.length ||
      /[\uDC00-\uDFFF]/u.test(text[range.start] ?? '') ||
      /[\uD800-\uDBFF]/u.test(text[range.end - 1] ?? '')
    )
      throw new Error(INVALID);
    const previous = combined.get(range.segmentId);
    if (previous && range.start > previous.end) throw new Error(INVALID);
    combined.set(range.segmentId, {
      start: Math.min(previous?.start ?? range.start, range.start),
      end: Math.max(previous?.end ?? range.end, range.end),
    });
  }
  return [...combined].map(([segmentId, range]) => ({
    segmentId,
    text: originals.get(segmentId)!.slice(range.start, range.end),
  }));
}

/** Deterministic speech-boundary planning; the supplied tokenizer counts the
 * exact provider request, including its fixed instructions and response schema.
 * Only original ranges are persisted. No summary becomes evidence. */
export class TranscriptChunkPlanner {
  readonly fingerprint: string;
  constructor(readonly limits: TranscriptChunkLimits) {
    if (
      !limits ||
      !positive(limits.maxInputTokens, 2_000_000) ||
      !positive(limits.maxChunkBytes, 4 * 1024 * 1024) ||
      limits.maxChunkBytes < 32 ||
      !positive(limits.maxChunks, 1000) ||
      !positive(limits.maxCountRequests, 4000) ||
      !Number.isSafeInteger(limits.overlapBytes) ||
      limits.overlapBytes < 0 ||
      limits.overlapBytes > limits.maxChunkBytes / 4
    )
      throw new Error(INVALID);
    this.fingerprint = hash(['transcript-chunk-plan-v1', limits]);
  }

  async plan(
    source: readonly AnalysisSourceSegment[],
    count: (segments: readonly AnalysisSourceSegment[]) => Promise<number>,
  ): Promise<readonly PlannedTranscriptChunk[]> {
    if (!isArray(source) || !source.length || typeof count !== 'function')
      throw new Error(INVALID);
    const seen = new Set<string>();
    const primary: TranscriptRange[][] = [];
    let group: TranscriptRange[] = [],
      used = 0;
    const capacity = this.limits.maxChunkBytes - this.limits.overlapBytes;
    for (const segment of source) {
      if (
        !segment ||
        !UUID.test(segment.segmentId) ||
        seen.has(segment.segmentId) ||
        typeof segment.text !== 'string' ||
        !segment.text.trim() ||
        /[\uD800-\uDFFF]/u.test(
          segment.text.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/gu, ''),
        )
      )
        throw new Error(INVALID);
      seen.add(segment.segmentId);
      for (let start = 0; start < segment.text.length;) {
        const end = boundary(segment.text, start, capacity);
        const size = Buffer.byteLength(segment.text.slice(start, end), 'utf8');
        if (group.length && used + size > capacity) {
          primary.push(group);
          group = [];
          used = 0;
        }
        group.push({ segmentId: segment.segmentId, start, end });
        used += size;
        start = end;
      }
    }
    if (group.length) primary.push(group);
    let countRequests = 0;
    const planned: PlannedTranscriptChunk[] = [];
    const textFor = (range: TranscriptRange) =>
      source.find((x) => x.segmentId === range.segmentId)!.text;
    while (primary.length) {
      if (planned.length >= this.limits.maxChunks) throw new Error(BUDGET);
      const ranges = primary.shift()!;
      let context: TranscriptRange[] = [];
      const previous = planned.at(-1)?.primary.at(-1);
      if (previous && this.limits.overlapBytes) {
        const text = textFor(previous);
        let start = previous.end,
          consumed = 0;
        for (const character of [
          ...text.slice(previous.start, previous.end),
        ].reverse()) {
          const size = Buffer.byteLength(character, 'utf8');
          if (consumed + size > this.limits.overlapBytes) break;
          consumed += size;
          start -= character.length;
        }
        if (start < previous.end) context = [{ ...previous, start }];
      }
      const tokenize = async () => {
        if (++countRequests > this.limits.maxCountRequests)
          throw new Error(BUDGET);
        const tokens = await count(
          materializeTranscriptChunk(source, [...context, ...ranges]),
        );
        if (!Number.isSafeInteger(tokens) || tokens < 1)
          throw new Error(INVALID);
        return tokens;
      };
      let inputTokens = await tokenize();
      if (inputTokens > this.limits.maxInputTokens && context.length) {
        context = [];
        inputTokens = await tokenize();
      }
      if (inputTokens > this.limits.maxInputTokens) {
        if (ranges.length > 1) {
          const mid = Math.ceil(ranges.length / 2);
          primary.unshift(ranges.slice(0, mid), ranges.slice(mid));
        } else {
          const range = ranges[0];
          if (!range) throw new Error(INVALID);
          const text = textFor(range),
            size = Buffer.byteLength(
              text.slice(range.start, range.end),
              'utf8',
            );
          if (size <= 4) throw new Error(BUDGET);
          const end = boundary(text, range.start, Math.floor(size / 2));
          if (end >= range.end) throw new Error(BUDGET);
          primary.unshift([{ ...range, end }], [{ ...range, start: end }]);
        }
        continue;
      }
      const materialized = materializeTranscriptChunk(source, [
        ...context,
        ...ranges,
      ]);
      planned.push(
        Object.freeze({
          ordinal: planned.length,
          primary: ranges,
          context,
          inputTokens,
          sourceHash: hash(materialized),
        }),
      );
    }
    return Object.freeze(planned);
  }
}

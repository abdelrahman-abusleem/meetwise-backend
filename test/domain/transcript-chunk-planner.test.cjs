const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const {
  TranscriptChunkPlanner,
  materializeTranscriptChunk,
} = require('../../libs/meetings/src/infrastructure/analysis/transcript-chunk-planner.ts');
const limits = {
  maxInputTokens: 500,
  maxChunkBytes: 1024,
  overlapBytes: 128,
  maxChunks: 1000,
  maxCountRequests: 4000,
};
const count = async (segments) =>
  50 +
  segments.reduce((sum, row) => sum + Buffer.byteLength(row.text, 'utf8'), 0);

test('four-hour mixed source has complete primary coverage and bounded original overlap', async () => {
  // 2400 six-second speech segments = four hours, without summaries/translations.
  const source = Array.from({ length: 2400 }, (_, i) => ({
    segmentId: randomUUID(),
    text: `مقطع ${i}: نراجع TypeScript API وPostgreSQL؛ preserve customerId and SQL. 😀\n`,
  }));
  const planner = new TranscriptChunkPlanner(limits);
  const chunks = await planner.plan(source, count);
  assert(chunks.length > 1);
  const reconstructed = new Map();
  for (const chunk of chunks) {
    assert(chunk.inputTokens <= limits.maxInputTokens);
    for (const range of chunk.primary) {
      const original = source.find((x) => x.segmentId === range.segmentId).text;
      const prior = reconstructed.get(range.segmentId) || '';
      assert.equal(range.start, prior.length);
      reconstructed.set(
        range.segmentId,
        prior + original.slice(range.start, range.end),
      );
    }
    for (const row of materializeTranscriptChunk(source, [
      ...chunk.context,
      ...chunk.primary,
    ]))
      assert(
        source
          .find((x) => x.segmentId === row.segmentId)
          .text.includes(row.text),
      );
  }
  for (const segment of source)
    assert.equal(reconstructed.get(segment.segmentId), segment.text);
  assert.deepEqual(await planner.plan(source, count), chunks);
});

test('oversized segment splits on Unicode-safe original offsets and exact token count', async () => {
  const source = [
    { segmentId: randomUUID(), text: 'العربية 😀 technicalTerm '.repeat(300) },
  ];
  const chunks = await new TranscriptChunkPlanner(limits).plan(source, count);
  assert(chunks.length > 1);
  assert.equal(
    chunks
      .flatMap((x) => x.primary)
      .map((r) => source[0].text.slice(r.start, r.end))
      .join(''),
    source[0].text,
  );
  for (const chunk of chunks) {
    const rows = materializeTranscriptChunk(source, [
      ...chunk.context,
      ...chunk.primary,
    ]);
    assert.equal(await count(rows), chunk.inputTokens);
    assert(!rows[0].text.includes('\ufffd'));
  }
});

test('invalid sources, tokenizer output and planning budgets fail explicitly', async () => {
  const segment = { segmentId: randomUUID(), text: 'speech '.repeat(100) };
  const planner = new TranscriptChunkPlanner({ ...limits, maxChunks: 1 });
  await assert.rejects(planner.plan([segment], count), /budget-exceeded/);
  await assert.rejects(planner.plan([segment, segment], count), /plan-invalid/);
  await assert.rejects(
    planner.plan([segment], async () => NaN),
    /plan-invalid/,
  );
  await assert.rejects(
    planner.plan([{ ...segment, text: 'invalid\ud800' }], count),
    /plan-invalid/,
  );
  await assert.rejects(
    new TranscriptChunkPlanner({ ...limits, maxCountRequests: 1 }).plan(
      [segment],
      count,
    ),
    /budget-exceeded/,
  );
});

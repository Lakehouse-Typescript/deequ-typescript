import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PercentileDigest, PercentileDigestBuilder } from '../../src/stats/percentile-digest.ts';

test('compression keeps a lone minimum even when all other samples are NaN', () => {
  const builder = new PercentileDigestBuilder(0.01);
  builder.add(7);
  for (let i = 0; i < 200; i++) {
    builder.add(NaN);
  }
  assert.deepEqual(builder.build().percentiles([0, 0.5, 1]), [7, NaN, NaN]);
});

test('a NaN after a full buffer sorts last even after compression and reload', () => {
  const builder = new PercentileDigestBuilder(0.01);
  for (let i = 0; i < 50_000; i++) {
    builder.add(i);
  }
  builder.add(NaN);
  const digest = PercentileDigest.fromBytes(builder.build().toBytes());
  assert.equal(digest.count, 50_001);
  assert.deepEqual(digest.percentiles([0, 1]), [0, NaN]);
});

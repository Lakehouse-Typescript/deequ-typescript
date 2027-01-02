import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { test } from 'node:test';
import { ByteReader, ByteWriter } from '../../src/analyzers/bytes.ts';

test('decoded blocks survive reuse of an offset Buffer', () => {
  const input = Buffer.from([99, 0, 0, 0, 1, 7]).subarray(1);
  const block = new ByteReader(input).block();
  input.fill(42);
  assert.deepEqual([...block], [7]);
});

test('a failed long conversion leaves the writer unchanged', () => {
  const writer = new ByteWriter();
  writer.int(1);
  assert.throws(() => writer.long(1.5), RangeError);
  writer.long(-2n);
  const reader = new ByteReader(writer.finish());
  assert.equal(reader.int(), 1);
  assert.equal(reader.bigLong(), -2n);
});

test('block length and data survive growth across the initial capacity', () => {
  const writer = new ByteWriter();
  writer.block(new Uint8Array(59).fill(3));
  writer.block(Uint8Array.of(4, 5));
  writer.block(new Uint8Array(0));
  const bytes = writer.finish();
  assert.deepEqual([...bytes.slice(63)], [0, 0, 0, 2, 4, 5, 0, 0, 0, 0]);
});

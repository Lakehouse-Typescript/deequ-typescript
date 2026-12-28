import assert from 'node:assert/strict';
import { test } from 'node:test';
import { writeParquet } from 'parquet-typescript';
import { fromParquet, type ParquetReadRangeSource } from '../../src/index.ts';

const rows = [
  { id: 9007199254740993n, note: null },
  { id: 9007199254740994n, note: 'paid' },
];
const bytes = writeParquet(
  [{ name: 'id', type: 'long' }, { name: 'note', type: 'string' }],
  rows,
);

test('uses exact positioned reads for schema discovery, projection and repeated passes', async () => {
  let reads = 0;
  const signal = new AbortController().signal;
  const reader: ParquetReadRangeSource = {
    size: bytes.length,
    readRange(offset, length, active) {
      assert.equal(this, reader);
      assert.ok(active instanceof AbortSignal);
      assert.ok(offset >= 0 && offset + length <= this.size);
      reads++;
      return bytes.subarray(offset, offset + length);
    },
  };
  const data = await fromParquet([reader, bytes], { columns: ['id'], signal });
  assert.equal(reads, 1);
  assert.equal(await data.count(), 4);
  assert.equal(reads, 1);
  const ids = rows.map(({ id }) => ({ id }));
  assert.deepEqual(await data.toRows(), [...ids, ...ids]);
  assert.ok(reads > 1);
  assert.deepEqual(await data.toRows(), [...ids, ...ids]);
});

test('checks size and byte counts and identifies the offending file', async () => {
  for (const size of [-1, 0.1, 2 ** 53]) {
    await assert.rejects(fromParquet({ size, readRange: () => assert.fail() }), {
      code: 'INVALID_ARGUMENT',
    });
  }
  for (const delta of [-1, 1]) {
    await assert.rejects(
      fromParquet({
        name: 'bad.parquet',
        size: bytes.length,
        readRange: async (_offset, length) => new Uint8Array(length + delta),
      }),
      { code: 'IO', message: /^bad.parquet: Expected/ },
    );
  }
});

test('merged discovery reuses footers and honors cancellation between parts', async () => {
  const reads: number[] = [];
  const part = (id: number, controller?: AbortController) => ({
    size: bytes.length,
    readRange(offset: number, length: number) {
      reads.push(id);
      controller?.abort(reason);
      return bytes.subarray(offset, offset + length);
    },
  });
  const reason = new Error('stop merging');
  const data = await fromParquet([part(1), part(2)], { mergeSchema: true });
  assert.deepEqual(reads, [1, 2]);
  assert.equal(await data.count(), 4);
  assert.deepEqual(reads, [1, 2]);
  reads.length = 0;
  const stop = new AbortController();
  await assert.rejects(
    fromParquet([part(1), part(2, stop), part(3)], { mergeSchema: true, signal: stop.signal }),
    (error: unknown) => error === reason,
  );
  assert.deepEqual(reads, [1, 2]);
});

test('preserves cancellation during schema discovery and later passes', async () => {
  const reason = new Error('stop scan');
  const controller = new AbortController();
  const match = (error: unknown) => error === reason;
  const interrupted = {
    size: bytes.length,
    async readRange(_offset: number, _length: number, signal?: AbortSignal): Promise<Uint8Array> {
      controller.abort(reason);
      assert.equal(signal?.reason, reason);
      throw new Error('storage closed');
    },
  };
  await assert.rejects(fromParquet(interrupted, { signal: controller.signal }), match);
  await assert.rejects(fromParquet(bytes, { signal: controller.signal }), match);
  const lifetime = new AbortController();
  const data = await fromParquet(bytes, { signal: lifetime.signal });
  lifetime.abort(reason);
  await assert.rejects(data.count(), match);
  await assert.rejects(data.toRows(), match);
});

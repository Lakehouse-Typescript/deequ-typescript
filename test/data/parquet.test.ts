import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { type ParquetField, writeParquet } from 'parquet-typescript';
import { Dataset } from '../../src/data/dataset.ts';
import { encodeParquet } from '../../src/data/parquet-writer.ts';
import { fromParquet } from '../../src/data/parquet.ts';
import { table } from '../helpers.ts';

const SCHEMA: ParquetField[] = [
  { name: 'id', type: 'long', required: true },
  { name: 'with.dot', type: 'string' },
];

/** A file with ids from `start` up to and without `end`. */
function file(start: number, end: number): Uint8Array {
  const rows = Array.from({ length: end - start }, (_, i) => ({
    id: BigInt(start + i),
    'with.dot': i % 2 === 0 ? `row ${start + i}` : null,
  }));
  return writeParquet(SCHEMA, rows);
}

const ids = async (data: Dataset) => (await data.toRows()).map((row) => row.id);

describe('fromParquet', () => {
  test('reads bytes, blobs and anything with ranges', async () => {
    const bytes = file(0, 3);
    const ranges = {
      size: bytes.length,
      read: async (offset: number, length: number) => bytes.slice(offset, offset + length),
    };
    const copy = new Uint8Array(bytes);
    for (const source of [bytes, copy.buffer, new Blob([copy]), ranges]) {
      const data = await fromParquet(source);
      assert.equal(String(data.schema), 'id BIGINT, `with.dot` STRING');
      assert.deepEqual(await data.toRows(), [
        { id: 0, 'with.dot': 'row 0' },
        { id: 1, 'with.dot': null },
        { id: 2, 'with.dot': 'row 2' },
      ]);
    }
  });

  test('preserves leading U+FEFF in Parquet column names', async () => {
    const fields: ParquetField[] = [
      { name: 'id', type: 'long' },
      { name: '\uFEFFid', type: 'long' },
    ];
    const data = await fromParquet(writeParquet(fields, [{ id: 1n, '\uFEFFid': 2n }]));
    assert.deepEqual(await data.toRows(), [{ id: 1, '\uFEFFid': 2 }]);
  });

  test('gives batches of the wanted size', async () => {
    const data = await fromParquet([file(0, 5), file(5, 5), file(5, 6)], { batchSize: 2 });
    const sizes: number[] = [];
    for await (const batch of data.batches()) {
      sizes.push(batch.length);
    }
    assert.deepEqual(sizes, [2, 2, 1, 1]);
    assert.deepEqual(await ids(data), [0, 1, 2, 3, 4, 5]);
  });

  test('selects columns regardless of case', async () => {
    const data = await fromParquet(file(0, 2), { columns: ['ID'] });
    assert.deepEqual(await data.toRows(), [{ id: 0 }, { id: 1 }]);
    assert.equal(await (await fromParquet(file(0, 2), { columns: [] })).count(), 2);
    await assert.rejects(fromParquet(file(0, 2), { columns: ['other'] }), {
      code: 'NO_SUCH_COLUMN',
      message: 'The Parquet file has no column other, only id, with.dot',
    });
  });

  test('fills columns that a later file lacks with NULL', async () => {
    const other = writeParquet([{ name: 'ID', type: 'long' }], [{ ID: 7n }]);
    const data = await fromParquet([file(0, 1), other]);
    assert.deepEqual((await data.toRows())[1], { id: 7, 'with.dot': null });
  });

  test('fails when files have different types', async () => {
    const other = writeParquet([{ name: 'id', type: 'string' }], [{ id: '7' }]);
    const data = await fromParquet([file(0, 1), other]);
    await assert.rejects(data.count(), {
      code: 'INVALID_DATA',
      message: 'Column id has the type STRING in one Parquet file and BIGINT in the first',
    });
  });

  test('only minds columns without an SQL type when they are read', async () => {
    const schema: ParquetField[] = [
      { name: 'at', type: 'time' },
      { name: 'id', type: 'uuid' },
    ];
    const id = '0f0e0d0c-0b0a-0908-0706-050403020100';
    const bytes = writeParquet(schema, [{ at: 5n, id }]);
    const data = await fromParquet(bytes, { columns: ['id'] });
    assert.deepEqual(await data.toRows(), [{ id }]);
    await assert.rejects(fromParquet(bytes), {
      code: 'UNSUPPORTED',
      message:
        'Column at of the Parquet file has the type INT64 (TIME), which has no counterpart in SQL',
    });
  });

  test('rejects other files', async () => {
    const text = new TextEncoder().encode('id,name\n1,two\n');
    await assert.rejects(fromParquet(text), {
      code: 'INVALID_DATA',
      message: 'This is no Parquet file',
    });
    await assert.rejects(fromParquet(new Uint8Array()), { code: 'INVALID_DATA' });
    await assert.rejects(fromParquet(file(0, 100).subarray(-100)), {
      code: 'INVALID_DATA',
      message: 'The Parquet file is cut off',
    });
  });
});

describe('encodeParquet', () => {
  test('writes some of the rows', async () => {
    const data = table('a DECIMAL(9,9), b MAP<INT, TIMESTAMP>, c TINYINT', [
      ['0.000000001', new Map([[1, null]]), 1],
      ['-0.1', null, null],
      [null, new Map(), 3],
    ]);
    const { vectors } = await data.collect();
    const bytes = await encodeParquet(data.schema.fields, vectors, 1, 3);
    const restored = await fromParquet(bytes);
    assert.equal(String(restored.schema), 'a DECIMAL(9,9), b MAP<INT, TIMESTAMP>, c INT');
    assert.deepEqual(await restored.toRows(), (await data.toRows()).slice(1));
  });

  test('fails for types that files do not have', async () => {
    const data = table('a INT', [[1]]).selectExpr('make_interval(1) AS a');
    const { vectors } = await data.collect();
    await assert.rejects(encodeParquet(data.schema.fields, vectors, 0, 1), {
      code: 'UNSUPPORTED',
      message: 'Values of type INTERVAL cannot be written to Parquet',
    });
  });
});

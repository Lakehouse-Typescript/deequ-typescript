import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  decimal,
  dictionaryFromArray,
  field,
  list,
  RecordBatch,
  recordBatchFromArrays,
  schema,
  struct,
  Table,
  tableFromIPC,
  tableToIPC,
  timestamp,
} from 'arrow-typescript';
import { Check, fromArrow, VerificationSuite, type ArrowSource } from '../../src/index.ts';

const first = 9007199254740992n;
const fields = schema([field('id', 'int64', false), field('city', 'utf8')]);
const sliced = recordBatchFromArrays(
  {
    id: [0n, first, first + 1n, first + 2n, 4n],
    city: dictionaryFromArray(['unused', 'Oslo', null, 'Oslo', 'unused']),
  },
  fields,
).slice(1, 4);
const empty = sliced.slice(0, 0);
const last = recordBatchFromArrays({ id: [7n], city: ['Lima'] }, fields);
const table = new Table(fields, [empty, sliced, empty, last]);
const rows = [
  { id: first, city: 'Oslo' },
  { id: first + 1n, city: null },
  { id: first + 2n, city: 'Oslo' },
  { id: 7, city: 'Lima' },
];

describe('fromArrow', () => {
  test('checks sliced dictionary vectors and preserves adjacent 64-bit IDs across batches', async () => {
    const data = fromArrow<{ id: bigint | number; city: string | null }>(table, { batchSize: 2 });
    assert.equal(String(data.schema), 'id BIGINT NOT NULL, city STRING');
    const sizes = [];
    for await (const batch of data.batches()) sizes.push(batch.length);
    assert.deepEqual(sizes, [2, 1, 1]);
    const result = await new VerificationSuite()
      .onData(data)
      .addCheck(
        new Check('error', 'orders')
          .hasSize((n) => n === 4)
          .isUnique('id')
          .isComplete('id')
          .hasCompleteness('city', (n) => n === 0.75),
      )
      .run();
    assert.equal(result.status, 'success');
    assert.deepEqual(await data.where('id = 9007199254740993').toRows(), [rows[1]]);
    assert.deepEqual(await data.toRows(), rows);
    assert.deepEqual(await fromArrow(sliced).toRows(), rows.slice(0, 3));
  });

  test('reads IPC batches and projects by name in requested order', async () => {
    const input = tableFromIPC(tableToIPC(last, 'stream'));
    const data = fromArrow(input, { columns: ['CITY', 'id'] });
    assert.deepEqual(data.columns, ['city', 'id']);
    assert.deepEqual(await data.toRows(), [rows[3]]);
    assert.deepEqual(await fromArrow(new Table(fields, [])).toRows(), []);
    assert.equal(String(fromArrow(empty).schema), 'id BIGINT NOT NULL, city STRING');
  });

  test('empty projections retain all rows, even with no physical columns', async () => {
    for (const data of [
      fromArrow(table, { columns: [] }),
      fromArrow(table.select([])),
      fromArrow(new RecordBatch(schema([]), [], 4)),
    ]) {
      assert.deepEqual(data.columns, []);
      assert.equal(await data.count(), 4);
      assert.deepEqual(await data.toRows(), [{}, {}, {}, {}]);
    }
  });

  test('the source reads only requested vectors and forwards a bounded range on each pass', async () => {
    const positions: number[] = [];
    const input = {
      schema: fields,
      numRows: 3,
      numCols: 2,
      columns: [
        {
          type: 'int64',
          length: 3,
          get() {
            throw new Error('unused column');
          },
        },
        {
          type: 'utf8',
          length: 3,
          get(i: number) {
            positions.push(i);
            return sliced.columns[1].get(i);
          },
        },
      ],
    };
    const data = fromArrow(input, { batchSize: 2 });
    assert.equal(await data.count(), 3);
    assert.deepEqual(positions, []);
    const result = await new VerificationSuite()
      .onData(data)
      .addCheck(new Check('error', 'projection').hasCompleteness('city', (x) => x === 2 / 3))
      .run();
    assert.equal(result.status, 'success');
    assert.deepEqual(positions, [0, 1, 2]);
    await assert.rejects(data.toRows(), /Arrow column id, row 0: unused column/);
  });

  test('maps primitive widths and protects borrowed binary buffers', async () => {
    const layout = schema([
      field('a', 'int8'),
      field('b', 'uint8'),
      field('c', 'int16'),
      field('d', 'uint16'),
      field('e', 'int32'),
      field('f', 'uint32'),
      field('g', 'uint64'),
      field('h', 'bool'),
      field('i', 'float32'),
      field('j', 'float64'),
      field('k', 'binary'),
      field('l', 'null'),
    ]);
    const input = recordBatchFromArrays(
      {
        a: [-128],
        b: [255],
        c: [-32768],
        d: [65535],
        e: [-2147483648],
        f: [4294967295],
        g: [18446744073709551615n],
        h: [false],
        i: [1.5],
        j: [Math.PI],
        k: [Uint8Array.of(0, 255)],
        l: [null],
      },
      layout,
    );
    const data = fromArrow(input);
    assert.equal(
      String(data.schema),
      'a TINYINT, b SMALLINT, c SMALLINT, d INT, e INT, f BIGINT, g DECIMAL(20,0), h BOOLEAN, i FLOAT, j DOUBLE, k BINARY, l VOID',
    );
    const [row] = await data.toRows();
    assert.deepEqual(row, {
      a: -128,
      b: 255,
      c: -32768,
      d: 65535,
      e: -2147483648,
      f: 4294967295,
      g: '18446744073709551615',
      h: false,
      i: 1.5,
      j: Math.PI,
      k: Uint8Array.of(0, 255),
      l: null,
    });
    row.k[0] = 100;
    assert.deepEqual((await data.toRows())[0].k, Uint8Array.of(0, 255));
  });

  test('keeps decimal coefficients, calendar days, timestamps and nested nulls exact', async () => {
    const layout = schema([
      field('amount', decimal(20, 4)),
      field('qty', decimal(8, -2)),
      field('day', 'date32'),
      field('date', 'date64'),
      field('local', timestamp('ns')),
      field('instant', timestamp('us', 'UTC')),
      field('tags', struct([field('values', list('utf8'))])),
    ]);
    const input = recordBatchFromArrays(
      {
        amount: [12345678901234567890n, null],
        qty: [-13n, 0n],
        day: [-1, 0],
        date: [-86400000n, 0n],
        local: [-1n, 1999n],
        instant: [-1n, 0n],
        tags: [{ values: ['x', null] }, null],
      },
      layout,
    );
    assert.deepEqual(await fromArrow(input).toRows(), [
      {
        amount: '1234567890123456.7890',
        qty: '-1300',
        day: '1969-12-31',
        date: '1969-12-31',
        local: '1969-12-31 23:59:59.999999',
        instant: new Date(-1),
        tags: { values: ['x', null] },
      },
      {
        amount: null,
        qty: '0',
        day: '1970-01-01',
        date: '1970-01-01',
        local: '1970-01-01 00:00:00.000001',
        instant: new Date(0),
        tags: null,
      },
    ]);
  });

  test('reports missing, ambiguous and repeated fields and invalid options', () => {
    assert.throws(() => fromArrow(table, { columns: ['cit'] }), { code: 'NO_SUCH_COLUMN' });
    assert.throws(() => fromArrow(table, { columns: ['city', 'CITY'] }), {
      code: 'INVALID_ARGUMENT',
    });
    assert.throws(() => fromArrow(table, { columns: new Array<string>(1) }), {
      code: 'INVALID_ARGUMENT',
    });
    assert.throws(() => fromArrow(table, { batchSize: 0 }), { code: 'INVALID_ARGUMENT' });
    assert.throws(
      () => fromArrow(recordBatchFromArrays({ name: ['x'], NAME: ['y'] })),
      /Ambiguous Arrow/,
    );
  });

  test('only selected logical types need a SQL equivalent', async () => {
    const input = recordBatchFromArrays(
      { id: [1], elapsed: [42n] },
      schema([field('id', 'int32'), field('elapsed', { kind: 'duration', unit: 'us' })]),
    );
    assert.throws(() => fromArrow(input), { code: 'UNSUPPORTED' });
    assert.deepEqual(await fromArrow(input, { columns: ['id'] }).toRows(), [{ id: 1 }]);
    assert.equal(await fromArrow(input, { columns: [] }).count(), 1);
    assert.throws(() => fromArrow(new Table(schema([field('x', decimal(39, 4, 256))]), [])), {
      code: 'UNSUPPORTED',
    });
  });

  test('structural sources validate dimensions, field identity, nullability and vector types', () => {
    const bad: ArrowSource[] = [
      { ...table, numRows: 100 },
      { ...last, numCols: 9 },
      { ...last, numRows: -1 },
      { ...last, columns: [] },
      { ...last, columns: [last.columns[1], last.columns[0]] },
      { ...table, batches: [recordBatchFromArrays({ id: [2n], city: ['a'] })], numRows: 1 },
      { ...last, columns: [{ type: 'int64', length: 4, get: () => 1n }, last.columns[1]] },
    ];
    for (const input of bad) assert.throws(() => fromArrow(input), { code: 'INVALID_DATA' });
  });

  test('invalid cells fail at their absolute row with the column name', async () => {
    for (const invalid of [null, undefined, 9007199254740992, 2n ** 63n]) {
      const wrong = {
        ...last,
        columns: [{ type: 'int64', length: 1, get: () => invalid }, last.columns[1]],
      };
      const data = fromArrow({ ...table, batches: [sliced, wrong] });
      await assert.rejects(data.toRows(), {
        code: 'INVALID_DATA',
        message: /Arrow column id, row 3/,
      });
    }
  });
});

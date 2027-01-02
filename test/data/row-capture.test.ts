import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Dataset } from '../../src/data/dataset.ts';
import { check, statusesOf } from '../checks/helpers.ts';

const schema = 'id bigint, detail struct<value: bigint>, bytes binary';

function* cursor() {
  const row = { id: 0, detail: { value: 0 }, bytes: Buffer.alloc(1) };
  for (let n = 1; n <= 3; n++) {
    row.id = row.detail.value = row.bytes[0] = n;
    yield row;
  }
  row.id = row.detail.value = row.bytes[0] = 9;
}

it('captures each cursor value before the next read, including the final partial batch', async () => {
  const datasets = [
    Dataset.fromRows(cursor()),
    Dataset.fromRows(cursor(), { schema }),
    ...[1, 2, 4].flatMap((batchSize) => [
      Dataset.fromStream(cursor, { schema, batchSize }),
      Dataset.fromStream(async function* () { yield* cursor(); }, { schema, batchSize }),
    ]),
  ];
  for (const data of datasets) {
    const rows = await data.toRows();
    assert.deepEqual(rows.map(({ id, detail, bytes }) => [id, detail.value, bytes[0]]), [
      [1, 1, 1], [2, 2, 2], [3, 3, 3],
    ]);
    assert.deepEqual(await statusesOf(data, check().isUnique('id')), ['success']);
  }
});

it('captures shared byte views, dates and maps during schema inference', async () => {
  function* events() {
    const bytes = new Uint8Array(new SharedArrayBuffer(1));
    const time = new Date(0);
    const payload = new Map([['key', bytes]]);
    for (const id of [1, 2, 3]) {
      bytes[0] = id;
      time.setTime(id);
      yield { time, payload };
    }
  }
  const data = Dataset.fromRows(events());
  const rows = await data.toRows();
  assert.deepEqual(rows.map(({ time, payload }) => [time.getTime(), payload.get('key')![0]]), [
    [1, 1], [2, 2], [3, 3],
  ]);
});

it('reads class getters once per yielded row and only for selected fields', async () => {
  let reads = 0;
  class Row {
    current = 0;
    get id() {
      reads++;
      return this.current;
    }
    get unused(): string {
      throw new Error('unused field');
    }
  }
  function* records() {
    const row = new Row();
    for (row.current = 1; row.current <= 3; row.current++) yield row;
  }
  const data = Dataset.fromStream(records, { schema: 'id int, unused string' });
  assert.equal(await data.count(), 3);
  assert.equal(reads, 0);
  assert.deepEqual(await data.select('id').toRows(), [{ id: 1 }, { id: 2 }, { id: 3 }]);
  assert.equal(reads, 3);
  const eager = Dataset.fromRows(records(), { schema: 'id int' });
  assert.deepEqual(await eager.toRows(), [{ id: 1 }, { id: 2 }, { id: 3 }]);
  assert.equal(reads, 6);
});

it('keeps binary input and returned rows independent, including nested values', async () => {
  const bytes = Buffer.from([1, 2, 3]).subarray(1);
  const data = Dataset.fromColumns({ bytes: [bytes], list: [[bytes]] });
  bytes.fill(4);
  const [first] = await data.toRows();
  assert.deepEqual([...first.bytes], [2, 3]);
  first.bytes.fill(5);
  first.list[0].fill(6);
  for await (const row of data) {
    assert.deepEqual([...row.bytes], [2, 3]);
    assert.deepEqual([...row.list[0]], [2, 3]);
  }
});

it('treats missing nested fields as NULL in rows and quality checks', async () => {
  const rows: object[] = [{ parent: { constructor: 'A', toString: 'B' } }, { parent: {} }];
  const inferred = Dataset.fromRows(rows);
  for (const data of [inferred, Dataset.fromStream(() => rows, { schema: inferred.schema })]) {
    assert.deepEqual(await data.toRows(), [rows[0], { parent: { constructor: null, toString: null } }]);
    assert.deepEqual(await statusesOf(data, check().isComplete('parent.constructor')), ['error']);
  }
});

it('matches alternate spellings within each row and reads literal column names', async () => {
  const rows: object[] = [
    { constructor: 'A', parent: { ID: 1 }, ['__proto__']: { code: 'uk' } },
    { parent: { id: 2 } },
  ];
  const schema = 'CONSTRUCTOR string, parent struct<id: int>, __proto__ struct<code: string>';
  for (const data of [Dataset.fromRows(rows, { schema }), Dataset.fromStream(() => rows, { schema })]) {
    assert.deepEqual(await data.toRows(), [
      { CONSTRUCTOR: 'A', parent: { id: 1 }, ['__proto__']: { code: 'uk' } },
      { CONSTRUCTOR: null, parent: { id: 2 }, ['__proto__']: null },
    ]);
  }
});

it('materializes long and decimal values consistently in both readers', async () => {
  for (const [input, expected] of [[1n, 1], [2n ** 55n, 2n ** 55n], [2n ** 63n, '9223372036854775808']] as const) {
    const data = Dataset.fromRows([{ id: input }]);
    assert.deepEqual(await data.toRows(), [{ id: expected }]);
    const rows = [];
    for await (const row of data) {
      rows.push(row);
    }
    assert.deepEqual(rows, [{ id: expected }]);
  }
});

export async function columnTypes(names: ('id' | 'city')[]) {
  const data = Dataset.fromRows([{ id: 1n, city: 'Lima' }]);
  const [picked] = await data.select(...names).toRows();
  // @ts-expect-error The list may omit city.
  picked.city.toUpperCase();
  const [row] = await data.select('city', 'id').toRows();
  row.city.toUpperCase();
  // @ts-expect-error A safe long becomes a number.
  void (row.id + 1n);
  for await (const item of data) {
    // @ts-expect-error The iterator uses the same representation as toRows.
    void (item.id + 1n);
  }
  const [renamed] = await data.withColumn('CITY', 'id + 1').toRows();
  // @ts-expect-error The replacement also supplies the output spelling.
  renamed.city.toUpperCase();
  const [changed] = await data.withColumn('city', 'id + 1').toRows();
  // @ts-expect-error The expression replaces the original string.
  changed.city.toUpperCase();
}

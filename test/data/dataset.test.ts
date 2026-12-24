import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Dataset } from '../../src/data/dataset.ts';
import { Size } from '../../src/analyzers/counts.ts';
import { Mean } from '../../src/analyzers/sums.ts';
import { AnalysisRunner } from '../../src/runners/analysis-runner.ts';

interface Item {
  id: number;
  name: string | null;
}

const items: Item[] = [
  { id: 1, name: 'a' },
  { id: 2, name: null },
  { id: 3, name: 'c' },
];

const fails = (code: string, message: RegExp) => (error: unknown) => {
  assert.equal((error as { code: string }).code, code);
  assert.match((error as Error).message, message);
  return true;
};

describe('types found in values', () => {
  const typeOf = (...values: unknown[]) =>
    Dataset.fromRows(values.map((x) => ({ x }))).schema.toString();
  for (const [values, type] of [
    [[1, 2], 'x BIGINT'],
    [[1, 2.5], 'x DOUBLE'],
    [[1n, null], 'x BIGINT'],
    [['a', undefined], 'x STRING'],
    [[true, null], 'x BOOLEAN'],
    [[new Date(0)], 'x TIMESTAMP'],
    [[new Uint8Array(1)], 'x BINARY'],
    [[[1, 2]], 'x ARRAY<BIGINT>'],
    [[{ a: 1, b: 'x' }], 'x STRUCT<a: BIGINT, b: STRING>'],
    [[new Map([['k', 1.5]])], 'x MAP<STRING, DOUBLE>'],
    [[null, null], 'x STRING'],
  ] as const) {
    it(type, () => assert.equal(typeOf(...values), type));
  }

  it('finds columns that only some rows have', async () => {
    const data = Dataset.fromRows<{ a?: number; b?: string }>([{ a: 1 }, { b: 'x' }]);
    assert.deepEqual(data.columns, ['a', 'b']);
    assert.deepEqual(await data.toRows(), [
      { a: 1, b: null },
      { a: null, b: 'x' },
    ]);
  });
});

describe('values of a schema', () => {
  it('come back as they went in', async () => {
    const row = {
      long: 2n ** 60n,
      price: '12.50',
      day: '2024-02-29',
      time: new Date('2024-02-29T10:00:00.123Z'),
      local: '2024-02-29 10:00:00',
      tags: ['a', null],
      point: { x: 1, y: null },
      counts: new Map([['k', 1]]),
      bytes: Uint8Array.of(1, 2),
    };
    const schema =
      'long bigint, price decimal(6,2), day date, time timestamp, local timestamp_ntz, ' +
      'tags array<string>, point struct<x: int, y: int>, counts map<string, int>, bytes binary';
    assert.deepEqual(await Dataset.fromRows([row], { schema }).toRows(), [row]);
  });

  it('are found under names in another case', async () => {
    const data = Dataset.fromRows([{ ID: 1 }], { schema: 'id int' });
    assert.deepEqual(await data.toRows(), [{ id: 1 }]);
  });

  it('that do not fit are reported with column and row', () => {
    assert.throws(
      () => Dataset.fromRows([{ id: 1 }, { id: 'x' }], { schema: { id: 'int' }, batchSize: 1 }),
      fails('INVALID_DATA', /^Column id, row 1: /),
    );
  });
});

describe('columns', () => {
  it('can be given as arrays', async () => {
    const data = Dataset.fromColumns({ id: Int32Array.of(1, 2), name: ['a', null] });
    assert.deepEqual(await data.toRows(), [
      { id: 1, name: 'a' },
      { id: 2, name: null },
    ]);
  });

  it('need the same length', () => {
    assert.throws(
      () => Dataset.fromColumns({ a: [1], b: [1, 2] }),
      fails('INVALID_ARGUMENT', /Column b has 2 values where a has 1/),
    );
  });

  it('missing from the values are an error', () => {
    assert.throws(
      () => Dataset.fromColumns({ a: [1] }, { schema: 'a int, b int' }),
      fails('INVALID_ARGUMENT', /no values for column b/),
    );
  });
});

describe('streams', () => {
  const schema = 'id int, name string';

  it('are opened for every pass', async () => {
    let passes = 0;
    const data = Dataset.fromStream<Item>(
      async function* () {
        passes += 1;
        yield* items;
      },
      { schema, batchSize: 2 },
    );
    assert.equal(passes, 0);
    assert.deepEqual(await data.toRows(), items);
    assert.equal(await data.where('id > 1').count(), 2);
    assert.equal(passes, 2);
  });

  it('give metrics without keeping their rows', async () => {
    const numbers = function* () {
      for (let id = 1; id <= 100_000; id++) {
        yield { id, name: null };
      }
    };
    const data = Dataset.fromStream<Item>(numbers, { schema });
    const context = await AnalysisRunner.onData(data)
      .addAnalyzer(new Size())
      .addAnalyzer(new Mean('id'))
      .run();
    assert.deepEqual(
      context.successMetricsAsRows().map(({ value }) => value),
      [100_000, 50_000.5],
    );
  });

  it('report the row of a bad value', async () => {
    const rows = [{ id: 1 }, { id: 2 }, { id: {} }];
    const data = Dataset.fromStream(() => rows, { schema: 'id int', batchSize: 2 });
    await assert.rejects(data.toRows(), fails('INVALID_DATA', /^Column id, row 2: /));
  });

  it('with no rows are empty', async () => {
    assert.equal(await Dataset.fromStream(() => [], { schema }).count(), 0);
  });
});

describe('transformations', () => {
  const data = Dataset.fromRows(items, { batchSize: 2 });

  it('where keeps rows for which all conditions are true', async () => {
    assert.deepEqual(await data.where('id > 0', "name != 'a'").toRows(), [items[2]]);
    assert.throws(() => data.where(), fails('INVALID_ARGUMENT', /At least one condition/));
    assert.throws(() => data.where('id'), fails('INVALID_SQL', /id must be a condition/));
  });

  it('select and drop choose columns', async () => {
    assert.deepEqual(await data.select('name').limit(1).toRows(), [{ name: 'a' }]);
    assert.deepEqual(data.drop('name', 'other').columns, ['id']);
    assert.throws(() => data.select('nope' as 'id'), fails('NO_SUCH_COLUMN', /nope/));
  });

  it('withColumn adds or replaces a column', async () => {
    const more = data.withColumn('double', 'id * 2').withColumn('id', 'id + 1');
    assert.deepEqual(await more.limit(1).toRows(), [{ id: 2, name: 'a', double: 2 }]);
  });

  it('selectExpr computes columns', async () => {
    const computed = data.selectExpr('id + 1 AS next', 'upper(name)', '*');
    assert.deepEqual(computed.columns, ['next', 'upper(name)', 'id', 'name']);
    assert.deepEqual(await computed.limit(1).toRows(), [
      { next: 2, 'upper(name)': 'A', id: 1, name: 'a' },
    ]);
  });

  it('a star stands for all columns in functions', async () => {
    const texts = await data.selectExpr("concat_ws('-', *) AS text").toRows();
    assert.deepEqual(texts, [{ text: '1-a' }, { text: '2' }, { text: '3-c' }]);
  });

  it('union appends rows', async () => {
    assert.equal(await data.union(data).count(), 6);
    assert.throws(
      () => data.union(data.select('id') as never),
      fails('INVALID_ARGUMENT', /Cannot unite/),
    );
  });

  it('limit cuts within a batch', async () => {
    assert.deepEqual(await data.limit(3).toRows(), items);
    assert.equal(await data.limit(1).count(), 1);
    assert.equal(await data.limit(0).count(), 0);
  });

  it('cache reads the source once', async () => {
    let passes = 0;
    const source = Dataset.fromStream(
      () => {
        passes += 1;
        return items;
      },
      { schema: 'id int, name string' },
    );
    const cached = await source.cache();
    await cached.count();
    await cached.toRows();
    assert.equal(passes, 1);
  });
});

describe('a pass over the data', () => {
  it('reads just the columns it uses', async () => {
    const whole = Dataset.fromRows([{ a: 1, b: 2, c: 'x', d: true }]);
    const batch = await whole.collect();
    const passes: number[][] = [];
    const data = Dataset.fromBatches(whole.schema, (needed) => {
      passes.push([...needed].sort());
      return [{ length: 1, vectors: batch.vectors.map((v, i) => (needed.has(i) ? v : undefined!)) }];
    });
    const passOf = async (action: () => Promise<unknown>) => {
      await action();
      return passes.splice(0);
    };
    assert.deepEqual(await passOf(() => data.count()), [[]]);
    assert.deepEqual(await passOf(() => data.select('c').toRows()), [[2]]);
    assert.deepEqual(await passOf(() => data.where('d').select('a').toRows()), [[0, 3]]);
    assert.deepEqual(await passOf(() => data.withColumn('e', 'b + 1').select('e').toRows()), [[1]]);
    assert.deepEqual(await passOf(() => data.toRows()), [[0, 1, 2, 3]]);
    const analyzers = [new Size(), new Mean('b', { where: 'd' })];
    const metrics = () => AnalysisRunner.onData(data).addAnalyzers(analyzers).run();
    assert.deepEqual(await passOf(metrics), [[1, 3]]);
  });
});

describe('randomSplit', () => {
  const data = Dataset.fromRows(Array.from({ length: 1000 }, (_, id) => ({ id })));

  it('gives every row to one part', async () => {
    const [a, b] = await data.randomSplit([3, 1], 42);
    const ids = [...(await a.toRows()), ...(await b.toRows())].map(({ id }) => id);
    assert.deepEqual(ids.sort((x, y) => x - y), (await data.toRows()).map(({ id }) => id));
    assert.ok(Math.abs((await a.count()) - 750) < 60);
  });

  it('repeats itself for a seed', async () => {
    const [first] = await data.randomSplit([1, 1], 7);
    const [second] = await data.randomSplit([1, 1], 7);
    assert.deepEqual(await first.toRows(), await second.toRows());
  });

  it('splits as Spark does', async () => {
    const parts = await Dataset.fromRows(Array.from({ length: 12 }, (_, id) => ({ id }))).randomSplit(
      [1, 2, 3],
      42,
    );
    const ids = await Promise.all(
      parts.map(async (part) => (await part.toRows()).map(({ id }) => id)),
    );
    assert.deepEqual(ids, [[7], [3, 10], [0, 1, 2, 4, 5, 6, 8, 9, 11]]);
  });

  it('refuses impossible weights', async () => {
    await assert.rejects(data.randomSplit([-1, 2]), fails('INVALID_ARGUMENT', /nonnegative/));
    await assert.rejects(data.randomSplit([0]), fails('INVALID_ARGUMENT', /positive/));
  });
});

describe('options', () => {
  it('have to make sense', () => {
    assert.throws(
      () => Dataset.fromRows(items, { batchSize: 0 }),
      fails('INVALID_ARGUMENT', /batchSize/),
    );
    assert.throws(
      () => Dataset.fromRows(items, { timeZone: 'Mars/Base' }),
      fails('INVALID_ARGUMENT', /Unknown time zone 'Mars\/Base'/),
    );
  });

  it('the time zone decides how SQL reads times', async () => {
    const rows = [{ at: new Date('2024-01-01T00:30:00Z') }];
    const hourIn = async (timeZone: string) =>
      (await Dataset.fromRows(rows, { timeZone }).selectExpr('hour(at) AS h').toRows())[0].h;
    assert.equal(await hourIn('UTC'), 0);
    assert.equal(await hourIn('Asia/Kolkata'), 6);
  });
});

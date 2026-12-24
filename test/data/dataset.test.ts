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

describe('rows', () => {
  it('may spell a name in another case each', async () => {
    const rows = [{ id: 1 }, { ID: 2 }, { Id: 3, name: 'x' }];
    const expected = [
      { id: 1, name: null },
      { id: 2, name: null },
      { id: 3, name: 'x' },
    ];
    const schema = 'id int, name string';
    assert.deepEqual(await Dataset.fromRows<object>(rows, { schema }).toRows(), expected);
    const stream = Dataset.fromStream<object>(() => rows, { schema, batchSize: 1 });
    assert.deepEqual(await stream.toRows(), expected);
  });

  it('can have the names of what all objects inherit', async () => {
    const schema = 'constructor string, toString string';
    assert.deepEqual(
      await Dataset.fromRows<object>([{ constructor: 'a' }, {}], { schema }).toRows(),
      [
        { constructor: 'a', toString: null },
        { constructor: null, toString: null },
      ],
    );
  });

  it('can be objects of a class with getters', async () => {
    class Order {
      get id(): number {
        return 7;
      }
    }
    const data = Dataset.fromRows([new Order()], { schema: { id: 'int' } });
    assert.deepEqual(await data.toRows(), [{ id: 7 }]);
  });

  it('have to be objects', async () => {
    const shape = "but rows are objects like { id: 1, name: 'x' }";
    for (const [rows, what] of [
      [[1, 2], 'Row 0 is 1 (number)'],
      [[{ id: 1 }, null], 'Row 1 is null'],
      [[{ id: 1 }, [2]], 'Row 1 is an array'],
      ['ab', "Row 0 is 'a' (string)"],
    ] as const) {
      const message = `${what}, ${shape}`;
      assert.throws(() => Dataset.fromRows(rows as never), { code: 'INVALID_DATA', message });
      const stream = Dataset.fromStream(() => rows as never, { schema: 'id int' });
      await assert.rejects(stream.count(), { code: 'INVALID_DATA', message });
    }
  });

  it('have to be in an array or another iterable', () => {
    for (const [rows, what] of [
      [Promise.resolve(items), 'a Promise; await it first'],
      [{ id: 1 }, 'an object'],
      [undefined, 'undefined'],
    ] as const) {
      assert.throws(() => Dataset.from(rows as never), {
        code: 'INVALID_ARGUMENT',
        message: `Rows have to be an array or another iterable, not ${what}`,
      });
    }
  });

  it('can be read one after the other', async () => {
    const ids: number[] = [];
    for await (const { id } of Dataset.fromRows(items, { batchSize: 2 })) {
      ids.push(id);
    }
    assert.deepEqual(ids, [1, 2, 3]);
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
    const data = Dataset.fromStream(() => [], { schema });
    assert.deepEqual([await data.count(), await data.toRows()], [0, []]);
  });

  it('that are used up are an error', async () => {
    const generator = items.values();
    const wrapped = items.values();
    for (const open of [() => generator, () => ({ [Symbol.iterator]: () => wrapped })]) {
      const data = Dataset.fromStream(open, { schema });
      assert.deepEqual(await data.toRows(), items);
      const usedUp = fails('INVALID_DATA', /rows of Dataset.fromStream are used up/);
      await assert.rejects(data.count(), usedUp);
    }
    const array = Dataset.fromStream(() => items, { schema });
    assert.deepEqual([await array.count(), await array.toRows()], [3, items]);
  });

  it('need a function that returns rows', async () => {
    assert.throws(
      () => Dataset.fromStream(items as never, { schema }),
      fails('INVALID_ARGUMENT', /needs a function that opens the rows/),
    );
    const data = Dataset.fromStream((async () => items) as never, { schema });
    await assert.rejects(data.count(), {
      code: 'INVALID_ARGUMENT',
      message:
        'The function given to Dataset.fromStream has to return rows, not a Promise; await it first',
    });
  });

  it('can be counted again after an error', async () => {
    let passes = 0;
    const data = Dataset.fromStream(
      function* () {
        passes += 1;
        if (passes === 1) {
          throw new Error('offline');
        }
        yield* items;
      },
      { schema },
    );
    await assert.rejects(data.count(), /offline/);
    assert.deepEqual([await data.count(), await data.count(), passes], [3, 3, 2]);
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
    assert.throws(() => data.select('nam' as 'id'), {
      code: 'NO_SUCH_COLUMN',
      message: 'Input data does not include column nam! Did you mean `name`?',
    });
  });

  it('drop keeps columns whose names only differ in case', () => {
    const twice = Dataset.fromRows([{ id: 1, ID: 2, name: 'x' }]);
    assert.deepEqual(twice.drop('name').columns, ['id', 'ID']);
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

  it('selectExpr takes the fields of a struct', async () => {
    const nested = Dataset.fromRows([{ id: 1, s: { a: 1, t: { b: 'x' } } }, { id: 2, s: null }]);
    assert.deepEqual(await nested.selectExpr('id', 's.*', 's.t.*').toRows(), [
      { id: 1, a: 1, t: { b: 'x' }, b: 'x' },
      { id: 2, a: null, t: null, b: null },
    ]);
    assert.throws(() => nested.selectExpr('id.*'), {
      code: 'INVALID_SQL',
      message: 'id.* needs a struct, not BIGINT',
    });
    assert.throws(() => nested.selectExpr('x.*'), fails('INVALID_SQL', /x/));
  });

  it('a star stands for all columns in functions', async () => {
    const texts = await data.selectExpr("concat_ws('-', *) AS text").toRows();
    assert.deepEqual(texts, [{ text: '1-a' }, { text: '2' }, { text: '3-c' }]);
  });

  it('union appends rows', async () => {
    assert.equal(await data.union(data).count(), 6);
    assert.throws(
      () => data.union(data.select('id') as never),
      fails('INVALID_ARGUMENT', /^Cannot unite 2 columns \(.*\) with 1 columns \(id BIGINT\)$/),
    );
  });

  it('union finds a type for the values of both', async () => {
    const one = Dataset.fromRows([{ n: 1, d: '1.5', at: '2024-01-05', s: { a: 1 }, v: null }], {
      schema: 'n int, d decimal(3,1), at date, s struct<a: int>, v string',
    });
    const other = Dataset.fromRows(
      [{ x: 2n ** 60n, y: '12.345', z: new Date(0), s: { A: 2.5 }, v: 7 }],
      { schema: 'x bigint, y decimal(6,3), z timestamp, s struct<A: double>, v int' },
    );
    const both = one.union(other as never);
    assert.equal(
      String(both.schema),
      'n BIGINT, d DECIMAL(6,3), at TIMESTAMP, s STRUCT<a: DOUBLE>, v STRING',
    );
    assert.deepEqual(await both.toRows(), [
      { n: 1, d: '1.500', at: new Date('2024-01-05'), s: { a: 1 }, v: null },
      { n: 2n ** 60n, d: '12.345', at: new Date(0), s: { a: 2.5 }, v: '7' },
    ]);
    assert.deepEqual(await both.select('v').toRows(), [{ v: null }, { v: '7' }]);
  });

  it('union needs structs with the same fields', () => {
    const struct = (schema: string) => Dataset.fromRows([], { schema });
    assert.throws(() => struct('s struct<a: int>').union(struct('t struct<b: int>')), {
      code: 'INVALID_ARGUMENT',
      message:
        'Cannot unite column s of type STRUCT<a: INT> with column t of type STRUCT<b: INT>',
    });
  });

  it('limit cuts within a batch', async () => {
    assert.deepEqual(await data.limit(3).toRows(), items);
    assert.equal(await data.limit(1).count(), 1);
    assert.equal(await data.limit(0).count(), 0);
    assert.throws(() => data.limit(1.5), {
      code: 'INVALID_ARGUMENT',
      message: 'The limit has to be a whole number of rows, not 1.5',
    });
    assert.throws(() => data.limit(-1), fails('INVALID_ARGUMENT', /not -1/));
  });

  it('limit reads no more than it needs', async () => {
    let read = 0;
    const source = Dataset.fromStream(
      function* () {
        for (const item of items) {
          read += 1;
          yield item;
        }
      },
      { schema: 'id int, name string', batchSize: 1 },
    );
    assert.equal(await source.limit(2).count(), 2);
    assert.equal(read, 2);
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
    await assert.rejects(data.randomSplit([1, Infinity]), fails('INVALID_ARGUMENT', /Infinity/));
    await assert.rejects(data.randomSplit([1], 1.5), {
      code: 'INVALID_ARGUMENT',
      message: 'The seed has to be a whole number, not 1.5',
    });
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

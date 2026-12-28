import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ReferentialIntegrity } from '../../src/comparison/index.ts';
import { Dataset } from '../../src/data/dataset.ts';
import { table, valuesOf } from './tables.ts';

const { subsetCheck, subsetCheckRowLevel } = ReferentialIntegrity;

const people = table('id|name|state', [
  [1, 'John', 'NY'],
  [2, 'Javier', 'WI'],
  [3, 'Helena', 'TX'],
  [3, 'Helena', 'TX'],
]);
const others = table('new_id|name|state', [
  [1, 'John', 'NY'],
  [2, 'Javier', 'WI'],
  [3, 'Helena', 'TX'],
  [5, 'Tyler', 'FL'],
  [6, 'Megan', 'TX'],
]);
const states = table('id|state name|state', [
  [1, 'New York', 'NY'],
  [2, 'Wisconsin', 'WI'],
  [3, 'Texas', 'TX'],
  [4, 'Canada', 'CA'],
]);
const rightStates = table('id|state name|state', [
  [1, 'New York', 'NY'],
  [2, 'Wisconsin', 'WI'],
  [3, 'Texas', 'TX'],
  [4, 'California', 'CA'],
  [5, 'California', 'CA'],
]);

const always = () => true;
const succeeded = (ratio: number) => ({ status: 'succeeded', ratio });

test('subset check: problems with the columns', async () => {
  const problem = async (columns: string[], referenceColumns: string[]) => {
    const result = await subsetCheck(people, columns, others, referenceColumns, always);
    assert.deepEqual(await subsetCheckRowLevel(people, columns, others, referenceColumns), result);
    assert(result.status === 'failed' && result.ratio === 0);
    return result.errorMessage;
  };
  assert.equal(
    await problem([], ['name']),
    'Empty list provided for columns to check from the primary data frame.',
  );
  assert.equal(
    await problem(['name'], []),
    'Empty list provided for columns to check from the reference data frame.',
  );
  assert.equal(
    await problem(['name_foo', 'name_foo'], ['name']),
    'The number of columns to check from the primary data frame must equal the number of ' +
      'columns to check from the reference data frame.',
  );
  assert.equal(
    await problem(['name_foo'], ['name']),
    'Column name_foo does not exist in primary data frame.',
  );
  assert.equal(
    await problem(['name_foo', 'state_foo'], ['name_foo', 'state_foo']),
    'Columns name_foo, state_foo do not exist in primary data frame.',
  );
  assert.equal(
    await problem(['name'], ['name_foo']),
    'Column name_foo does not exist in reference data frame.',
  );
  assert.equal(
    await problem(['name', 'state'], ['name_foo', 'state_foo']),
    'Columns name_foo, state_foo do not exist in reference data frame.',
  );
});

test('subset check: no rows', async () => {
  const empty = people.limit(0);
  assert.deepEqual(await subsetCheck(empty, ['id'], others, ['new_id'], always), {
    status: 'failed',
    errorMessage: 'Primary data frame contains no data.',
    ratio: 0,
  });
  assert.deepEqual(await subsetCheck(people, ['id'], others.limit(0), ['new_id'], always), {
    status: 'succeeded',
    ratio: 0,
  });
});

test('subset check: the ratio', async () => {
  for (const [primary, column, reference, referenceColumn, ratio] of [
    [people, 'id', others, 'new_id', 1],
    [others, 'new_id', people, 'id', 0.6],
    [people, 'name', others, 'name', 1],
    [others, 'name', people, 'name', 0.6],
    [people, 'state', others, 'state', 1],
    [others, 'state', people, 'state', 0.8],
    [people, 'name', others, 'state', 0],
    // Two of four rows have the same missing value; Deequ would count it once.
    [people, 'id', others.where('new_id < 3'), 'new_id', 0.5],
    [people.union(others), 'id', others, 'new_id', 1],
  ] as const) {
    const result = await subsetCheck(primary, [column], reference, [referenceColumn], always);
    assert.deepEqual(result, succeeded(ratio));
  }
  assert.deepEqual(await subsetCheck(others, ['name'], people, ['name'], (r) => r > 0.6), {
    status: 'failed',
    errorMessage: 'Value: 0.6 does not meet the constraint requirement.',
    ratio: 0.6,
  });
});

test('subset check: several columns, dots in names, structs', async () => {
  const columns = ['state name', 'state'];
  const expected = succeeded(0.75);
  assert.deepEqual(await subsetCheck(states, columns, rightStates, columns, always), expected);

  const dotted = (data: typeof states) => data.selectExpr('`state name` AS `state.name`', 'state');
  const names = ['`state.name`', 'state'];
  assert.deepEqual(
    await subsetCheck(dotted(states), names, dotted(rightStates), names, always),
    expected,
  );
  const [left, right] = nestedStates();
  const paths = ['state.stateName', 'state.stateAbbr'] as const;
  assert.deepEqual(await subsetCheck(left, paths, right, paths, always), expected);
});

test('subset check: NULL exists where the reference has one too', async () => {
  const data = table('a', [[1], [null], [3], [3]]);
  const withNull = table('b', [[1], [null]]);
  assert.deepEqual(await subsetCheck(data, ['a'], withNull, ['b'], always), succeeded(0.5));
  const without = table('b', [[1]]);
  assert.deepEqual(await subsetCheck(data, ['a'], without, ['b'], always), succeeded(0.25));
});

test('subset check: numbers are compared to texts as texts', async () => {
  const data = table('a', [[1], [2]]);
  const texts = table('b', [['1'], ['02']]);
  assert.deepEqual(await subsetCheck(data, ['a'], texts, ['b'], always), succeeded(0.5));
});

test('columns that SQL cannot compare', async () => {
  const data = table('a', [[1], [2]]);
  const dates = table('b', [['2024-01-01']], 'b date');
  const problem = (reason: string) => ({
    status: 'failed',
    errorMessage: `Comparison failed due to ${reason}`,
    ratio: 0,
  });
  assert.deepEqual(
    await subsetCheck(data, ['a'], dates, ['b'], always),
    problem('Cannot compare INT with DATE'),
  );
  assert.deepEqual(
    await subsetCheckRowLevel(data, ['a'], dates, ['b']),
    problem('Cannot apply = to INT and DATE'),
  );
  const maps = table('m', [[new Map([['a', 1]])]], 'm map<string,int>');
  const results = [
    await subsetCheck(maps, ['m'], maps, ['m'], always),
    await subsetCheckRowLevel(maps, ['m'], maps, ['m']),
  ];
  assert.deepEqual(results.map(({ status }) => status), ['failed', 'failed']);
});

test('arrays of rows are checked like datasets', async () => {
  const orders = [{ customer: 1 }, { customer: 4 }, { customer: 4 }, { customer: 2 }];
  const customers = [{ id: 1 }, { id: 2 }];
  const result = await subsetCheck(orders, ['customer'], customers, ['id'], always);
  assert.deepEqual(result, succeeded(0.5));
  const rows = await subsetCheckRowLevel(orders, ['customer'], customers, ['id']);
  assert(rows.status === 'succeeded');
  assert.deepEqual(await valuesOf(rows.data, 'outcome'), [true, false, false, true]);
  // @ts-expect-error there is no column `client`
  assert.equal((await subsetCheck(orders, ['client'], customers, ['id'], always)).ratio, 0);
});

const outcomeColumnName = 'row_level_outcome';

test('row level: marks the rows whose values exist', async () => {
  const columns = ['state name', 'state'];
  const options = { outcomeColumnName };
  for (const reference of [rightStates, rightStates.limit(4)]) {
    const result = await subsetCheckRowLevel(states, columns, reference, columns, options);
    assert(result.status === 'succeeded');
    const { data } = result;
    assert.deepEqual(data.columns, ['id', 'state name', 'state', outcomeColumnName]);
    assert.deepEqual(await valuesOf(data, outcomeColumnName), [true, true, true, false]);
    assert.deepEqual(await data.drop(outcomeColumnName).toRows(), await states.toRows());
  }
});

test('row level: structs, also with another order of the fields', async () => {
  const [left, right] = nestedStates();
  const reversed = Dataset.fromRows(
    (await right.toRows()).map(({ state: { stateName, stateAbbr } }) => ({
      state: { stateAbbr, stateName },
    })),
  );
  const paths = ['state.stateName', 'state.stateAbbr'] as const;
  for (const reference of [right as Dataset<any>, reversed]) {
    const result = await subsetCheckRowLevel(left, paths, reference, [...paths]);
    assert(result.status === 'succeeded');
    assert.deepEqual(result.data.columns, ['id', 'state', 'outcome']);
    assert.deepEqual(await valuesOf(result.data, 'outcome'), [true, true, true, false]);
  }
});

test('row level: a NULL never exists', async () => {
  const data = table('a|b', [[1, 1], [null, 1], [2, null], [2, 2]]);
  const result = await subsetCheckRowLevel(data, ['a', 'b'], data, ['a', 'b']);
  assert(result.status === 'succeeded');
  assert.deepEqual(await valuesOf(result.data, 'outcome'), [true, false, false, true]);
});

test('row level: numbers are compared to texts as numbers', async () => {
  const data = table('a', [[1], [2], [3]]);
  const texts = table('b', [['1'], ['01'], ['02'], ['x']]);
  const result = await subsetCheckRowLevel(data, ['a'], texts, ['b']);
  assert(result.status === 'succeeded');
  assert.deepEqual(await valuesOf(result.data, 'outcome'), [true, true, false]);
});

test('row level: numeric codes are checked against the mapped boolean column', async () => {
  const rows = [{ code: 1 }, { code: 0 }, { code: null }];
  const flags = [{ id: 1, enabled: false }];
  const result = await subsetCheckRowLevel(rows, ['code'], flags, ['enabled']);
  assert(result.status === 'succeeded');
  assert.deepEqual(await valuesOf(result.data, 'outcome'), [false, true, false]);
});

test('row level: more columns than Deequ keeps in order, and one column twice', async () => {
  const data = table('a|b|c|d|e', [[1, 2, 3, 4, 5]]);
  const columns = ['a', 'b', 'c', 'd', 'e'];
  const result = await subsetCheckRowLevel(data, columns, data, columns);
  assert(result.status === 'succeeded');
  assert.deepEqual(await valuesOf(result.data, 'outcome'), [true]);
  const twice = await subsetCheckRowLevel(data, ['a', 'b'], data, ['a', 'a']);
  assert(twice.status === 'succeeded');
  assert.deepEqual(await valuesOf(twice.data, 'outcome'), [false]);
});

function nestedStates() {
  const nested = (names: [string, string][]) =>
    Dataset.fromRows(
      names.map(([stateName, stateAbbr], i) => ({ id: i + 1, state: { stateName, stateAbbr } })),
    );
  const same: [string, string][] = [
    ['New York', 'NY'],
    ['Wisconsin', 'WI'],
    ['Texas', 'TX'],
  ];
  return [nested([...same, ['Canada', 'CA']]), nested([...same, ['California', 'CA']])] as const;
}

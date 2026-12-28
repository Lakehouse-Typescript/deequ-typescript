import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DataSynchronization,
  type DatasetMatchFailed,
  type RowLevelSucceeded,
} from '../../src/comparison/index.ts';
import { Dataset } from '../../src/data/dataset.ts';
import { table, valuesOf } from './tables.ts';

const { columnMatch, columnMatchRowLevel } = DataSynchronization;

const PEOPLE = [
  [1, 'John', 'NY'],
  [2, 'Javier', 'WI'],
  [3, 'Helena', 'TX'],
  [4, 'Helena', 'TX'],
  [5, 'Nick', 'FL'],
  [6, 'Molly', 'TX'],
];
const CHANGED = [
  [1, 'John', 'NY'],
  [2, 'Javier', 'WI'],
  [3, 'Helena', 'TX'],
  [4, 'Helena', 'TX'],
  [5, 'Helena', 'FL'],
  [7, 'Megan', 'TX'],
];
const REPEATED = [
  [1, 'John', 'NY'],
  [1, 'Javier', 'WI'],
  [3, 'Helena', 'TX'],
  [4, 'Helena', 'TX'],
  [5, 'Helena', 'FL'],
  [9, 'Nicholas', 'CT'],
  [7, 'Megan', 'TX'],
];
const people = table('id|name|state', PEOPLE);
const changed = table('id|name|state', CHANGED);
const repeated = table('id|name|state', REPEATED);

const matched = (passedCount: number, totalCount = 6) => ({
  status: 'succeeded',
  passedCount,
  totalCount,
});
const failedWith = (errorMessage: string) => ({ status: 'failed', errorMessage });
const always = () => true;

test('column match: rows with a partner that has the same values', async () => {
  const byId = { id: 'id' };
  for (const [compCols, passed] of [
    [{ name: 'name' }, 4],
    [{ state: 'state' }, 5],
    [{ name: 'name', state: 'state' }, 4],
    [undefined, 4],
  ] as const) {
    const ratios: number[] = [];
    const assertion = (ratio: number) => ratios.push(ratio) > 0;
    const result = await columnMatch(people, changed, byId, assertion, { compCols });
    assert.deepEqual(result, matched(passed));
    assert.deepEqual(ratios, [passed / 6]);
    assert.deepEqual(await columnMatch(changed, people, byId, always, { compCols }), result);
  }
});

test('column match: a ratio below the limit', async () => {
  assert.deepEqual(await columnMatch(people, changed, { id: 'id' }, (ratio) => ratio > 0.9), {
    status: 'failed',
    errorMessage:
      'Data Synchronization Comparison Metric Value: 0.6666666666666666 does not meet the ' +
      'constraint requirement.',
    passedCount: 4,
    totalCount: 6,
  });
});

test('column match: the key columns have to be unique in both datasets', async () => {
  const both = { name: 'name', state: 'state' };
  assert.deepEqual(
    await columnMatch(repeated, changed, { id: 'id' }, always, { compCols: both }),
    failedWith(
      'The selected columns are not comparable due to duplicates present in the dataset. ' +
        'Comparison keys must be unique, but in Dataframe 1, there are 6 unique records and 7 ' +
        'rows, and in Dataframe 2, there are 6 unique records and 6 rows, based on the ' +
        'combination of keys {id} in Dataframe 1 and {id} in Dataframe 2',
    ),
  );
  for (const [first, second, keys, compCols] of [
    [people, repeated, { id: 'id' }, both],
    [people, changed, { name: 'name' }, { state: 'state' }],
    [people, changed, { state: 'state' }, { name: 'name' }],
    [people, changed, { state: 'state' }, undefined],
  ] as const) {
    const result = await columnMatch(first, second, keys, always, { compCols });
    assert.equal(result.status, 'failed');
    assert.match('errorMessage' in result ? result.errorMessage : '', /due to duplicates present/);
  }
});

test('column match: no row matches', async () => {
  const others = table('id|name|state', [
    [7, 'Rahul', 'CA'],
    [8, 'Tom', 'MX'],
    [9, 'Tome', 'NM'],
    [10, 'Kyra', 'AZ'],
    [11, 'Jamie', 'NB'],
    [12, 'Andrius', 'ID'],
  ]);
  assert.deepEqual(await columnMatch(people, others, { id: 'id' }, (r) => r >= 0), matched(0));
});

test('column match: datasets of different sizes', async () => {
  const problem = failedWith('The row counts of the two data frames do not match.');
  assert.deepEqual(await columnMatch(people, people.limit(5), { id: 'id' }, always), problem);
});

test('column match: empty datasets', async () => {
  const empty = people.limit(0);
  assert.deepEqual(await columnMatch(empty, empty, { id: 'id' }, (ratio) => ratio >= 0), {
    status: 'failed',
    errorMessage:
      'Data Synchronization Comparison Metric Value: NaN does not meet the constraint requirement.',
    passedCount: 0,
    totalCount: 0,
  });
});

test('column match: NULL equals nothing, not even NULL', async () => {
  const data = table('id|name', [
    [1, 'a'],
    [2, null],
    [null, 'c'],
  ]);
  assert.deepEqual(await columnMatch(data, data, { id: 'id' }, always), matched(1, 3));
});

test('column match: values of different types are compared like in SQL', async () => {
  const numbers = table('id|n', [[1, 5], [2, 6]], 'id int, n int');
  const texts = table('id|n', [['1', 5], ['01', 5]], 'id string, n decimal(10,2)');
  // Both texts are the number 1, and row 1 counts once although it has two partners.
  assert.deepEqual(await columnMatch(numbers, texts, { id: 'id' }, always), matched(1, 2));
});

test('column match: without key columns', async () => {
  const one = table('a', [[1]]);
  assert.deepEqual(await columnMatch(one, one, {}, always), matched(1, 1));
  assert.match(JSON.stringify(await columnMatch(people, people, {}, always)), /1 unique records/);
});

const reference = table('id2|name2|state2', [
  [1, 'John', 'NY'],
  [2, 'Javier', 'WI'],
  [3, 'Helena', 'TX'],
  [4, 'Helena', 'WA'],
  [5, 'Helena', 'FL'],
  [7, 'Megan', 'TX'],
]);

async function outcomes(result: RowLevelSucceeded<any, any> | DatasetMatchFailed) {
  assert(result.status === 'succeeded');
  return valuesOf(result.data, 'outcome');
}

test('row level: marks the rows with a partner', async () => {
  const names = { name: 'name2' };
  const both = { name: 'name2', state: 'state2' };
  for (const [keys, compCols, expected] of [
    [{ id: 'id2' }, names, [true, true, true, true, false, false]],
    [{ id: 'id2' }, both, [true, true, true, false, false, false]],
    [{ id: 'id2', name: 'name2' }, both, [true, true, true, false, false, false]],
  ] as const) {
    const result = await columnMatchRowLevel(people, reference, keys, { compCols });
    assert.deepEqual(await outcomes(result), expected);
    assert(result.status === 'succeeded');
    assert.deepEqual(result.data.columns, ['id', 'name', 'state', 'outcome']);
    assert.deepEqual(await result.data.drop('outcome').toRows(), await people.toRows());
  }
});

test('row level: problems with the columns', async () => {
  const names = { name: 'name2' };
  const problem = async (keys: Record<string, string>, compCols?: Record<string, string>) => {
    const result = await columnMatchRowLevel(people, reference, keys, { compCols });
    return result.status === 'failed' ? result.errorMessage : undefined;
  };
  assert.match(`${await problem(names, names)}`, /^The selected columns are not comparable due to/);
  assert.equal(
    await problem({ id: 'id2' }),
    'Non key columns in the given data frames do not match.',
  );
  assert.equal(await problem({ id: 'id2' }, {}), 'Empty column comparison map provided.');
});

test('row level: structs', async () => {
  const nested = (rows: unknown[][]) =>
    table(
      'id|data',
      rows.map(([id, name, state]) => [id, { name, state }]),
      'id int, data struct<name: string, state: string>',
    );
  const other = nested((await reference.toRows()).map((row) => Object.values(row)));
  const compCols = { data: 'data' };
  const result = await columnMatchRowLevel(nested(PEOPLE), other, { id: 'id' }, { compCols });
  assert.deepEqual(await outcomes(result), [true, true, true, false, false, false]);
  const byField = await columnMatchRowLevel(
    nested(PEOPLE),
    other,
    { id: 'id' },
    { compCols: { 'data.name': 'data.name' } },
  );
  assert.deepEqual(await outcomes(byField), [true, true, true, true, false, false]);
});

test('row level: NULLs are equal in compared columns but not in keys', async () => {
  const left = table('id|a|b', [[1, 'x', null], [2, null, null], [null, 'y', 'y']]);
  const right = table('id|a|b', [[1, null, 'x'], [2, null, null], [null, 'y', 'y']]);
  const result = await columnMatchRowLevel(left, right, { id: 'id' });
  assert.deepEqual(await outcomes(result), [false, true, false]);
});

test('row level: every compared column goes with the one it is mapped to', async () => {
  const left = table('id|a|b', [[1, 10, 20]]);
  const right = table('id|z|y', [[1, 10, 20]]);
  const options = { compCols: { a: 'z', b: 'y' } };
  const result = await columnMatchRowLevel(left, right, { id: 'id' }, options);
  assert.deepEqual(await outcomes(result), [true]);
});

test('row level: one row per row even if several texts are the same number', async () => {
  const numbers = table('id|n', [[1, 5], [2, 5], [3, 5]]);
  const texts = table('id|n', [['1', 5], ['01', 5], ['2', 6]]);
  const result = await columnMatchRowLevel(numbers, texts, { id: 'id' });
  assert.deepEqual(await outcomes(result), [true, false, false]);
});

test('numeric flags stay on their own side when the column order changes', async () => {
  const numbers = [{ id: 1, active: 1 }, { id: 2, active: 0 }, { id: 3, active: 2 }];
  const flags = [{ enabled: false, id: 1 }, { enabled: false, id: 2 }, { enabled: true, id: 3 }];
  const keys = { id: 'id' } as const;
  const options = { compCols: { active: 'enabled' } } as const;
  for (const right of [flags, flags.map(({ id, enabled }) => ({ id, enabled }))]) {
    assert.deepEqual(await columnMatch(numbers, right, keys, always, options), matched(1, 3));
    assert.deepEqual(await outcomes(await columnMatchRowLevel(numbers, right, keys, options)), [
      false, true, false,
    ]);
    const reverse = { compCols: { enabled: 'active' } } as const;
    assert.deepEqual(await columnMatch(right, numbers, keys, always, reverse), matched(1, 3));
  }
});

test('strict keys catch collisions on either side before applying the assertion', async () => {
  const ids = table('id|value', [['01', 'x'], ['1', 'x']]);
  const numbers = table('id|value', [[1, 'x'], [2, 'y']]);
  const keys = { id: 'id' } as const;
  assert.deepEqual(await columnMatch(ids, numbers, keys, always), matched(2, 2));
  for (const [left, right, side] of [[ids, numbers, 1], [numbers, ids, 2]] as const) {
    const options = { strictKeys: true };
    const result = await columnMatch(left, right, keys, () => assert.fail(), options);
    assert(result.status === 'failed');
    assert.match(result.errorMessage, /after SQL type conversion/);
    assert.match(result.errorMessage, new RegExp(`Dataframe ${side}, there are 1 unique records`));
    assert.equal(result.totalCount, undefined);
    assert.deepEqual(await columnMatchRowLevel(left, right, keys, options), result);
  }
});

test('strict keys compare complete tuples and keep NULL keys unmatched', async () => {
  const left = table('tenant|code|name', [[1, '01', 'a'], [0, '1', 'b'], [null, '2', 'c']]);
  const right = table(
    'id|name|active',
    [[1, 'b', false], [1, 'a', true], [2, 'c', null]],
    'id int, name string, active boolean',
  );
  const keys = { tenant: 'active', code: 'id' };
  const options = { strictKeys: true };
  assert.deepEqual(await columnMatch(left, right, keys, always, options), matched(2, 3));
  assert.deepEqual(await outcomes(await columnMatchRowLevel(left, right, keys, options)), [
    true, true, false,
  ]);
  const extra = table('tenant|code|name', [[1, '1', 'd']]);
  const duplicate = await columnMatchRowLevel(left.union(extra), right, keys, options);
  assert(duplicate.status === 'failed');
  assert.match(duplicate.errorMessage, /3 unique records and 4 rows/);
});

test('strict keys detect distinct long IDs that compare as the same double', async () => {
  const left = [{ id: 9007199254740992n }, { id: 9007199254740993n }];
  const right = [{ id: 9007199254740992 }, { id: 2 }];
  const result = await columnMatch(left, right, { id: 'id' }, always, { strictKeys: true });
  assert(result.status === 'failed');
  assert.match(result.errorMessage, /after SQL type conversion/);
});

test('columns that SQL cannot compare', async () => {
  const numbers = table('id|n', [[1, 5]]);
  const dates = table('id|n', [[1, '2024-01-01']], 'id int, n date');
  const cannot = (left: string, right: string) =>
    failedWith(`Comparison failed due to Cannot apply ${left} to INT and ${right}`);
  assert.deepEqual(
    await columnMatchRowLevel(numbers, dates, { id: 'id' }),
    cannot('<=>', 'DATE'),
  );
  assert.deepEqual(
    await columnMatch(numbers, dates, { id: 'id' }, always),
    cannot('=', 'DATE'),
  );
  assert.deepEqual(
    await columnMatchRowLevel(numbers, dates, { id: 'n' }, { compCols: { n: 'id' } }),
    cannot('=', 'DATE'),
  );
  // Repeated keys are reported first.
  const twice = await columnMatchRowLevel(numbers.union(numbers), dates, { id: 'id' });
  assert.match(JSON.stringify(twice), /1 unique records and 2 rows/);
  const maps = table('id|n', [[new Map([['a', 1]]), 5]], 'id map<string,int>, n int');
  const noKey = failedWith('A column of type MAP<STRING, INT> cannot be a key.');
  assert.deepEqual(await columnMatchRowLevel(maps, maps, { id: 'id' }), noKey);
  assert.deepEqual(await columnMatch(maps, maps, { id: 'id' }, always), noKey);
});

test('arrays of rows are compared like datasets', async () => {
  const left = [{ id: 1, city: 'Rome' }, { id: 2, city: 'Oslo' }];
  const right = [{ key: 1, city: 'Rome' }, { key: 2, city: 'Bonn' }];
  assert.deepEqual(await columnMatch(left, right, { id: 'key' }, always), matched(1, 2));
  assert.deepEqual(await outcomes(await columnMatchRowLevel(left, right, { id: 'key' })), [
    true,
    false,
  ]);
  // @ts-expect-error there is no column `ids`
  assert.equal((await columnMatch(left, right, { ids: 'key' }, always)).status, 'failed');
});

test('row level: the outcome replaces a column of the same name', async () => {
  const data = Dataset.fromRows([{ outcome: 'x', id: 1, n: 2 }]);
  const result = await columnMatchRowLevel(data, data, { id: 'id' });
  assert(result.status === 'succeeded');
  const rows: { outcome: boolean; id: number; n: number }[] = await result.data.toRows();
  assert.deepEqual(rows, [{ outcome: true, id: 1, n: 2 }]);
  const renamed = await columnMatchRowLevel(data, data, { id: 'id' }, { outcomeColumnName: 'ok' });
  assert(renamed.status === 'succeeded');
  assert.deepEqual(await renamed.data.select('ok', 'outcome').toRows(), [
    { ok: true, outcome: 'x' },
  ]);
});

test('names: case does not matter', async () => {
  const lower = table('id|name|state', PEOPLE);
  const rows = PEOPLE.map(([id, name, state]) => [
    id,
    name === 'Nick' ? 'Nicholas' : name === 'Molly' ? 'Ms Molly' : name,
    state,
  ]);
  for (const other of [table('ID|Name|State', rows), table('id|Name|State', rows)]) {
    assert.deepEqual(await columnMatch(lower, other, { id: 'id' }, (r) => r >= 0.6), matched(4));
    const result = await columnMatchRowLevel(lower, other, { id: 'id' });
    assert.deepEqual(await outcomes(result), [true, true, true, true, false, false]);
  }
});

test('names: default comparisons exclude the resolved keys after renaming', async () => {
  const left = table('User.ID|REGION|city', [[1, 'eu', 'Rome'], [2, 'eu', 'Bonn']]);
  const right = table('user|area|City', [[2, 'eu', 'Berlin'], [1, 'eu', 'Rome']]);
  const keys = { '`user.id`': 'USER', region: 'area' };
  assert.deepEqual(await columnMatch(left, right, keys, always), matched(1, 2));
  assert.deepEqual(await outcomes(await columnMatchRowLevel(left, right, keys)), [true, false]);
});

test('names: columns that do not exist', async () => {
  const other = table('id|Name|State', PEOPLE);
  const noKey = (place: string, name: string) =>
    failedWith(`The following key columns were not found in the ${place} dataset: ${name}`);
  const noColumn = (place: string, name: string) =>
    failedWith(`The following columns were not found in the ${place} dataset: ${name}`);
  for (const [keys, compCols, expected] of [
    [{ foo: 'bar' }, undefined, noKey('first', 'foo')],
    [{ foo: 'id' }, undefined, noKey('first', 'foo')],
    [{ id: 'bar' }, undefined, noKey('second', 'bar')],
    [{ foo: 'id', id: 'id', bar: 'id' }, undefined, noKey('first', 'foo, bar')],
    [{ id: 'id' }, {}, failedWith('Empty column comparison map provided.')],
    [{ id: 'id' }, { foo: 'bar' }, noColumn('first', 'foo')],
    [{ id: 'id' }, { foo: 'State' }, noColumn('first', 'foo')],
    [{ id: 'id' }, { state: 'bar' }, noColumn('second', 'bar')],
  ] as [Record<string, string>, Record<string, string> | undefined, object][]) {
    assert.deepEqual(await columnMatch(people, other, keys, always, { compCols }), expected);
    assert.deepEqual(await columnMatchRowLevel(people, other, keys, { compCols }), expected);
  }
});

test('names: dots in the name of a column', async () => {
  const left = table('id|a.b', [[1, 'x'], [2, 'y']]);
  const right = table('id|a.b', [[1, 'x'], [2, 'z']]);
  assert.deepEqual(await columnMatch(left, right, { id: 'id' }, always), matched(1, 2));
  const compCols = { '`a.b`': '`a.b`' };
  const result = await columnMatchRowLevel(left, right, { id: 'id' }, { compCols });
  assert.deepEqual(await outcomes(result), [true, false]);
});

test('names: two columns that differ only in case', async () => {
  const data = table('id|a|A', [[1, 2, 3]]);
  const expected = failedWith('Non key columns in the given data frames do not match.');
  const other = table('id|a', [[1, 2]]);
  assert.deepEqual(await columnMatch(data, other, { id: 'id' }, always), expected);
});

test('names: the compiler knows the columns', async () => {
  const left = Dataset.fromRows([{ id: 1, address: { city: 'Rome' } }]);
  const right = Dataset.fromRows([{ key: 1, city: 'Rome' }]);
  const compCols = { 'address.city': 'city' } as const;
  const result = await columnMatch(left, right, { id: 'key' }, always, { compCols });
  assert.deepEqual(result, matched(1, 1));
  // @ts-expect-error there is no column `ids`
  assert.equal((await columnMatch(left, right, { ids: 'key' }, always)).status, 'failed');
  // @ts-expect-error there is no column `id` on the right
  assert.equal((await columnMatch(left, right, { id: 'id' }, always)).status, 'failed');
});

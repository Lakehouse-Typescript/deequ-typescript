import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Dataset } from '../../src/data/dataset.ts';
import { column } from '../helpers.ts';

const FIVE = column('a INT', [0, 1, 2, 3, 4]);
const VALUES = {
  r: [
    0.619189370225301,
    0.5096018842446481,
    0.8325259388871524,
    0.26322809041172357,
    0.6702867696264135,
  ],
  n: [
    -1.773755556110447,
    -0.32537852999017897,
    1.1637571325924414,
    0.7055334021927279,
    0.0474382807384486,
  ],
  id: [0, 1, 2, 3, 4],
};

async function valuesOf(data: Dataset): Promise<Record<keyof typeof VALUES, unknown[]>> {
  const rows = await data.toRows();
  return { r: rows.map(({ r }) => r), n: rows.map(({ n }) => n), id: rows.map(({ id }) => id) };
}

test('random values and row numbers start again with every pass over the data', async () => {
  const drawn = FIVE.selectExpr(
    'rand(42) AS r',
    'randn(7) AS n',
    'monotonically_increasing_id() AS id',
  );
  assert.deepEqual(await valuesOf(drawn), VALUES);
  assert.deepEqual(await valuesOf(drawn), VALUES);
});

test('a random part of the data is the same in every pass', async () => {
  const numbers = column('a INT', Array.from({ length: 1000 }, (_, i) => i));
  const part = numbers.where('rand(1) < 0.5');
  assert.equal(await part.count(), 518);
  assert.equal(await part.count(), 518);
});

test('random values and row numbers go on from batch to batch', async () => {
  const [first, second] = [column('a INT', [0, 1]), column('a INT', [2, 3, 4])];
  const both = Dataset.fromBatches(first.schema, async function* () {
    yield* first.batches();
    yield* second.batches();
  });
  const drawn = both.selectExpr(
    'rand(42) AS r',
    'randn(7) AS n',
    'monotonically_increasing_id() AS id',
  );
  assert.deepEqual(await valuesOf(drawn), VALUES);
});

test('a lambda with random values is computed for every row', async () => {
  const drawn = column('a INT', [0, 1, 2]).selectExpr(
    'transform(array(1, 2), x -> x + rand(7)) AS sums',
    'transform(array(1, 2), x -> exists(array(1), y -> rand(3) < 0.5)) AS checks',
    'transform(array(1), x -> shuffle(sequence(1, 100))) AS shuffled',
  );
  const rows = await drawn.toRows();
  assert.deepEqual(rows.map((row) => row.sums), [
    [1.2818812148488588, 2.4599881903505634],
    [1.7690971666031956, 2.6631414615273217],
    [1.520550428327607, 2.9022833075755767],
  ]);
  assert.deepEqual(rows.map((row) => row.checks), [[true, false], [false, false], [true, true]]);
  assert.notDeepEqual(rows[0].shuffled, rows[1].shuffled);
});

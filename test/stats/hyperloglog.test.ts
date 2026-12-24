import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runSql } from '../../src/data/run-sql.ts';

/** The estimates that Spark gives for `length` different numbers, by the allowed deviation. */
const ESTIMATES = [
  { length: 50, estimates: { 0.39: 51, 0.2: 41, 0.1: 54, 0.05: 50, 0.02: 50 } },
  { length: 1000, estimates: { 0.39: 1044, 0.15: 1061, 0.07: 994, 0.05: 1026, 0.01: 1002 } },
  { length: 9000, estimates: { 0.39: 7468, 0.15: 8803, 0.07: 8567, 0.03: 9171, 0.01: 9082 } },
];

for (const { length, estimates } of ESTIMATES) {
  test(`estimates for ${length} numbers are those of Spark`, async () => {
    const numbers = Array.from({ length }, (_, id) => ({ id }));
    const columns = Object.keys(estimates).map(
      (deviation) => `approx_count_distinct(CAST(id AS INT), ${deviation}) AS \`${deviation}\``,
    );
    const result = await runSql(`SELECT ${columns} FROM numbers`, { numbers });
    assert.deepEqual(await result.toRows(), [estimates]);
  });
}

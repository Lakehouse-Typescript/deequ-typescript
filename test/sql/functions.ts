import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SqlError } from '../../src/errors.ts';
import { table } from '../helpers.ts';

const SCHEMA =
  'n INT, big BIGINT, x DOUBLE, price DECIMAL(10,2), word STRING, text STRING, day DATE, ' +
  'moment TIMESTAMP, list ARRAY<INT>, words ARRAY<STRING>, ages MAP<STRING, INT>';

const ROWS = [
  [
    42,
    9007199254740993n,
    2.5,
    '12.35',
    'Hello',
    'the quick brown fox',
    '2024-02-29',
    '2024-02-29T13:45:06.789Z',
    [3, 1, 2, null, 1],
    ['b', 'a', ''],
    { ann: 31, bob: null },
  ],
  [
    -7,
    -1n,
    -0.5,
    '-0.05',
    'Straße😀',
    ' a,b;;c ',
    '1969-12-31',
    '1969-12-31T23:59:59.5Z',
    [],
    [null, 'é'],
    {},
  ],
  [null, null, null, null, null, null, null, null, null, null, null],
];

type Shown = string | null;

/**
 * Checks expressions over the rows above. The values are those of Spark, cast to strings; a single
 * one stands for all rows.
 */
export function gives(
  cases: Readonly<Record<string, Shown | readonly Shown[]>>,
  timeZone = 'UTC',
): void {
  const data = table(SCHEMA, ROWS, { timeZone });
  for (const [sql, expected] of Object.entries(cases)) {
    test(sql, async () => {
      const rows = await data.selectExpr(`string(${sql}) AS shown`).toRows();
      const shown = rows.map((row) => row.shown);
      assert.deepEqual(shown, Array.isArray(expected) ? expected : ROWS.map(() => expected));
    });
  }
}

/** Checks that expressions are an error in Spark's sense, when they are resolved or run. */
export function fails(expressions: readonly string[]): void {
  const data = table(SCHEMA, ROWS);
  for (const sql of expressions) {
    test(`error: ${sql}`, async () => {
      await assert.rejects(async () => data.selectExpr(sql).toRows(), SqlError);
    });
  }
}

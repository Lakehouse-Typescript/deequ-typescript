import assert from 'node:assert/strict';
import { test } from 'node:test';
import { table } from '../helpers.ts';

/** Equal expressions of a query are computed once, so different ones must not look equal. */
const CASES: readonly (readonly [string, unknown])[] = [
  ["from_csv(s, 'x INT, y INT')", { x: null, y: null }],
  ["from_csv(s, 'x INT, y INT', map('sep', ';'))", { x: 1, y: 2 }],
  ['to_csv(struct(a, s))', '1,1;2'],
  ["to_csv(struct(a, s), map('sep', ';'))", '1;"1;2"'],
  ['to_json(struct(a))', '{"a":1}'],
  ["to_json(struct(a), map('pretty', 'true'))", '{\n  "a" : 1\n}'],
  ['to_json(struct(a AS x))', '{"x":1}'],
  ["to_json(named_struct('y', a))", '{"y":1}'],
  ['substring(s, 1, 2)', '1;'],
  ['substring(s, 2, 2)', ';2'],
  ["startswith(s, '1')", true],
  ["startswith(s, '2')", false],
  ['round(a / 3, 1)', 0.3],
  ['round(a / 3, 2)', 0.33],
  ['sort_array(array(a, 2))', [1, 2]],
  ['sort_array(array(a, 2), false)', [2, 1]],
];

test('calls that differ in a constant argument have their own results', async () => {
  const data = table('a INT, s STRING', [[1, '1;2']]);
  const [row] = await data.selectExpr(...CASES.map(([sql], i) => `${sql} AS c${i}`)).toRows();
  const results = CASES.map(([sql], i) => [sql, row[`c${i}`]]);
  assert.deepEqual(results, CASES);
});

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { table } from '../helpers.ts';
import { gives } from './functions.ts';

describe('results that would be too long fail before they are made', () => {
  const data = table('n INT', [[1]]);
  const cases: Readonly<Record<string, string>> = {
    'space(2000000000)': 'space',
    'repeat(n, 2000000000)': 'repeat',
    "lpad('a', 300000000, '😀')": 'lpad',
    "rpad('😀', 268435445, '😀😀')": 'rpad',
    "lpad('a', 2000000000)": 'lpad',
    "rpad(x'01', 2000000000, x'02')": 'rpad',
    'concat(repeat(n, 500000000), repeat(n, 500000000))': 'concat',
    'concat_ws(space(500000000 * n), 1, 2, 3)': 'concat_ws',
    "array_join(array_repeat(space(500000000 * n), 2), '-')": 'array_join',
    "replace(repeat(n, 1000), '1', space(5000000 * n))": 'replace',
    "format_string('%2000000000d', n)": 'format_string',
    'format_number(n, 2000000000)': 'format_number',
    'array_repeat(n, 2000000000)': 'array_repeat',
    'array_insert(array(n), 2000000000, 1)': 'array_insert',
    'sequence(n, 200000000)': 'sequence',
    'flatten(array_repeat(array_repeat(n, 1000), 100000))': 'flatten',
  };
  for (const [sql, name] of Object.entries(cases)) {
    test(sql, async () => {
      await assert.rejects(data.selectExpr(sql).toRows(), {
        name: 'SqlError',
        message: new RegExp(`^The result of ${name} would be too long`),
      });
    });
  }
});

describe('long results', () => {
  gives({
    "rpad('a', 2000000000, '')": 'a',
    "hex(lpad(x'01', 2000000000, x''))": '01',
    "lpad(repeat('😀a', 100000), 3)": '😀a😀',
    "length(concat_ws(',', transform(sequence(1, 200000), x -> string(x))))": '1288894',
    "length(overlay(cast(repeat('a', 200000) AS binary), x'62', 5))": '200000',
    "length(replace(repeat('ab', 1000000), 'a', 'xyz'))": '4000000',
    "length(format_string('%.400f', 1.5D))": '402',
    // Java writes at most 340 digits behind the point of a double, and 309 before it.
    'length(format_number(1.5D, 400))': '342',
    'length(format_number(7, 400))': '342',
    'length(format_number(1.5BD, 400))': '402',
    "length(format_number(15, repeat('0', 400)))": '309',
  });
});

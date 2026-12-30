import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { DistinctFilter, Grouper } from '../../src/data/grouping.ts';
import {
  arrayOf,
  type DataType,
  DOUBLE,
  INTEGER,
  LONG,
  STRING,
} from '../../src/types/data-type.ts';
import { type Cell, cellAt, type Vector, vectorOf } from '../../src/vector/vector.ts';

/** The group ids of rows that are added in batches of two. */
function groupsOf(types: readonly DataType[], rows: readonly (readonly Cell[])[]) {
  const grouper = new Grouper(types);
  const groups: number[] = [];
  for (let start = 0; start < rows.length; start += 2) {
    const part = rows.slice(start, start + 2);
    const vectors = types.map((type, column) => vectorOf(type, part.map((row) => row[column])));
    groups.push(...grouper.add(vectors, part.length));
  }
  return { grouper, groups, keys: rowsOf(grouper.keys()) };
}

function rowsOf(vectors: readonly Vector[]): Cell[][] {
  return Array.from({ length: vectors[0].length }, (_, row) =>
    vectors.map((vector) => cellAt(vector, row)),
  );
}

describe('Grouper', () => {
  test('numbers groups in the order in which they appear', () => {
    const { groups, keys, grouper } = groupsOf([STRING], [['b'], ['a'], ['b'], ['c'], ['a']]);
    assert.deepEqual(groups, [0, 1, 0, 2, 1]);
    assert.deepEqual(keys, [['b'], ['a'], ['c']]);
    assert.equal(grouper.size, 3);
  });

  test('takes NULL, NaN and both zeros as equal to themselves', () => {
    const rows = [[-0], [null], [Number.NaN], [0], [Number.NaN], [null], [1]];
    const { groups, keys } = groupsOf([DOUBLE], rows);
    assert.deepEqual(groups, [0, 1, 2, 0, 2, 1, 3]);
    assert.deepEqual(keys, [[0], [null], [Number.NaN], [1]]);
  });

  test('finds whole numbers of any size', () => {
    const rows = [[2 ** 40], [9223372036854775807n], [-1], [9223372036854775807n], [2 ** 40]];
    const { groups, keys } = groupsOf([LONG], rows);
    assert.deepEqual(groups, [0, 1, 2, 1, 0]);
    assert.deepEqual(keys, [[2 ** 40], [9223372036854775807n], [-1]]);
  });

  test('groups exact signed longs across mixed vectors, growth and selective lookups', () => {
    const values: Cell[] = [null, 0, -(1n << 63n), (1n << 63n) - 1n];
    for (let i = 1; i <= 4096; i++) {
      values.push(9007199254740991n + BigInt(i));
      if (i % 4 === 0) values.push(i);
    }
    const grouper = new Grouper([LONG]);
    const keys = [vectorOf(LONG, values)];
    const groups = grouper.add(keys, values.length);
    assert.ok(groups.every((group, i) => group === i));
    const mask = Uint8Array.from(values, (_, i) => i % 2);
    const known = grouper.find(keys, values.length, mask);
    assert.ok(known.every((group, i) => group === (mask[i] ? i : -1)));
    assert.deepEqual([...grouper.find([vectorOf(LONG, [0, 4, -1, null])], 4)], [1, 8, -1, 0]);
    assert.deepEqual(rowsOf(grouper.keys()), values.map(value => [value]));
  });

  test('rehashes signed integer keys and doubles with the same equality as Map', () => {
    const rows = [
      -(2 ** 31) - 1, -(2 ** 31), 2 ** 31 - 1, 2 ** 31, 2 ** 32,
      -Infinity, Infinity, NaN, null, -0, 0, 0.5, -0.5, Number.MIN_VALUE,
      ...Array.from({ length: 4096 }, (_, i) => (i - 2048) * 128),
    ];
    const reference = new Map<number | null, number>();
    const expected = rows.map(value => {
      if (!reference.has(value)) reference.set(value, reference.size);
      return reference.get(value)!;
    });
    const grouper = new Grouper([DOUBLE]);
    assert.deepEqual([...grouper.add([vectorOf(DOUBLE, rows)], rows.length)], expected);
    assert.deepEqual([...grouper.find([vectorOf(DOUBLE, rows.reverse())], rows.length)], expected.reverse());
    assert.equal(grouper.size, reference.size);
  });

  test('compares all columns of a row', () => {
    const rows = [[1, 'a', null], [1, 'a', [1]], [1, null, null], [1, 'a', [1]], [1, 'a', null]];
    const { groups, keys } = groupsOf([INTEGER, STRING, arrayOf(INTEGER)], rows);
    assert.deepEqual(groups, [0, 1, 2, 1, 0]);
    assert.deepEqual(keys, rows.slice(0, 3));
  });

  test('puts all rows into one group when there are no columns', () => {
    const grouper = new Grouper([]);
    assert.deepEqual([...grouper.add([], 3)], [0, 0, 0]);
    assert.equal(grouper.size, 1);
  });

  test('finds known groups without adding new ones', () => {
    const { grouper } = groupsOf([STRING], [['a'], ['b']]);
    const found = grouper.find([vectorOf(STRING, ['b', 'x', 'a'])], 3);
    assert.deepEqual([...found], [1, -1, 0]);
    assert.equal(grouper.size, 2);
  });

  test('copes with a million different keys', () => {
    const length = 1_000_000;
    const numbers = vectorOf(INTEGER, Array.from({ length }, (_, i) => (i * 7919) % length));
    const grouper = new Grouper([INTEGER, INTEGER]);
    const groups = grouper.add([numbers, numbers], length);
    assert.equal(grouper.size, length);
    assert.ok(groups.every((group, row) => group === row));
  });
});

test('DistinctFilter keeps the first row of every value in a group', () => {
  const filter = new DistinctFilter([STRING], true);
  const groups = Int32Array.of(0, 0, 1, 1, 0);
  const values = vectorOf(STRING, ['a', 'a', 'a', 'b', 'c']);
  assert.deepEqual([...filter.firsts(groups, [values])], [0, -1, 1, 1, 0]);
  assert.deepEqual([...filter.firsts(groups, [values])], [-1, -1, -1, -1, -1]);
});

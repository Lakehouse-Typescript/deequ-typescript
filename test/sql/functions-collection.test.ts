import { describe } from 'node:test';
import { fails, gives } from './functions.ts';

describe('arrays', () => {
  gives({
    'array(n, 1.5)': ['[42.0, 1.5]', '[-7.0, 1.5]', '[null, 1.5]'],
    'array()': '[]',
    'size(list)': ['5', '0', '-1'],
    'cardinality(ages)': ['2', '0', '-1'],
    'array_size(words)': ['3', '2', null],
    'array_contains(list, 3)': ['true', 'false', null],
    'array_contains(list, 9)': [null, 'false', null],
    "array_position(words, 'a')": ['2', '0', null],
    'array_remove(list, 1)': ['[3, 2, null]', '[]', null],
    'array_append(list, n)': ['[3, 1, 2, null, 1, 42]', '[-7]', null],
    'array_prepend(words, word)': ['[Hello, b, a, ]', '[Straße😀, null, é]', null],
    'array_insert(list, 2, 9)': ['[3, 9, 1, 2, null, 1]', '[null, 9]', null],
    'array_insert(list, -1, 9)': ['[3, 1, 2, null, 1, 9]', '[9]', null],
    'array_insert(array(1), 4, 9)': '[1, null, null, 9]',
    'array_compact(list)': ['[3, 1, 2, 1]', '[]', null],
    'array_repeat(word, 2)': ['[Hello, Hello]', '[Straße😀, Straße😀]', '[null, null]'],
    'array_distinct(list)': ['[3, 1, 2, null]', '[]', null],
    'array_union(list, array(1, 7))': ['[3, 1, 2, null, 7]', '[1, 7]', null],
    'array_except(list, array(1))': ['[3, 2, null]', '[]', null],
    'array_intersect(list, array(1, NULL))': ['[1, null]', '[]', null],
    'arrays_overlap(list, array(7))': [null, 'false', null],
    'arrays_overlap(list, array(2))': ['true', 'false', null],
    "array_join(words, '|')": ['b|a|', 'é', null],
    "array_join(words, '|', '-')": ['b|a|', '-|é', null],
    'array_min(list)': ['1', null, null],
    'array_max(words)': ['b', 'é', null],
    'sort_array(list)': ['[null, 1, 1, 2, 3]', '[]', null],
    'sort_array(list, false)': ['[3, 2, 1, 1, null]', '[]', null],
    'array_sort(list)': ['[1, 1, 2, 3, null]', '[]', null],
    'slice(list, 2, 2)': ['[1, 2]', '[]', null],
    'slice(list, -2, 5)': ['[null, 1]', '[]', null],
    'flatten(array(list, list))': ['[3, 1, 2, null, 1, 3, 1, 2, null, 1]', '[]', null],
    'flatten(array(array(1), NULL))': null,
    'get(list, 0)': ['3', null, null],
    'get(list, 9)': null,
    'list[1]': ['1', null, null],
    'element_at(array(1, 2), -1)': '2',
    'try_element_at(list, 9)': null,
    'arrays_zip(list, words)': [
      '[{3, b}, {1, a}, {2, }, {null, null}, {1, null}]',
      '[{null, null}, {null, é}]',
      null,
    ],
    'reverse(list)': ['[1, null, 2, 1, 3]', '[]', null],
    'typeof(arrays_zip(list, words))': 'array<struct<list:int,words:string>>',
    'shuffle(array(1))': '[1]',
  });
  fails([
    'element_at(array(1), 0)',
    'slice(list, 0, 1)',
    "array_contains(list, 'a')",
    'array_repeat(1, 2147483647)',
    'array_union(list, words)',
  ]);
});

describe('sequences', () => {
  gives({
    'sequence(1, 4)': '[1, 2, 3, 4]',
    'sequence(5, 1, -2)': '[5, 3, 1]',
    'sequence(n, n)': ['[42]', '[-7]', null],
    "sequence(DATE '2024-01-31', DATE '2024-04-30', INTERVAL 1 MONTH)":
      '[2024-01-31, 2024-02-29, 2024-03-31, 2024-04-30]',
    "sequence(TIMESTAMP '2024-01-01 00:00:00', TIMESTAMP '2024-01-01 12:00:00', INTERVAL 6 HOURS)":
      '[2024-01-01 00:00:00, 2024-01-01 06:00:00, 2024-01-01 12:00:00]',
    "sequence(DATE '2024-01-02', DATE '2024-01-01')": '[2024-01-02, 2024-01-01]',
  });
  fails([
    'sequence(1, 5, -1)',
    'sequence(1, 5, 0)',
    "sequence('a', 'b')",
  ]);
});

describe('maps and structs', () => {
  gives({
    "map('a', 1, 'b', n)": ['{a -> 1, b -> 42}', '{a -> 1, b -> -7}', '{a -> 1, b -> null}'],
    'map_keys(ages)': ['[ann, bob]', '[]', null],
    'map_values(ages)': ['[31, null]', '[]', null],
    'map_entries(ages)': ['[{ann, 31}, {bob, null}]', '[]', null],
    "map_concat(ages, map('eve', 1))": ['{ann -> 31, bob -> null, eve -> 1}', '{eve -> 1}', null],
    "map_from_arrays(array(1, 2), array('x', 'y'))": '{1 -> x, 2 -> y}',
    "map_from_entries(array(struct(1, 'x'), struct(2, NULL)))": '{1 -> x, 2 -> null}',
    "str_to_map('a:1,b:2,c')": '{a -> 1, b -> 2, c -> null}',
    "str_to_map('a=1;b=2', ';', '=')": '{a -> 1, b -> 2}',
    "map_contains_key(ages, 'bob')": ['true', 'false', null],
    "element_at(ages, 'ann')": ['31', null, null],
    "ages['ann']": ['31', null, null],
    "ages['zoe']": null,
    'struct(n, word)': ['{42, Hello}', '{-7, Straße😀}', '{null, null}'],
    "named_struct('a', n, 'b', x).b": ['2.5', '-0.5', null],
    'typeof(struct(n, x + 1, word AS w))': 'struct<n:int,col2:double,w:string>',
  });
  fails([
    "map('a')",
    'map(NULL, 1)',
    "map('a', 1, 'a', 2)",
    'map_from_arrays(array(1), array(1, 2))',
    "named_struct('a')",
  ]);
});

describe('lambdas', () => {
  gives({
    'transform(list, x -> x + 1)': ['[4, 2, 3, null, 2]', '[]', null],
    'transform(list, (x, i) -> x * i + n)': ['[42, 43, 46, null, 46]', '[]', null],
    'transform(words, w -> concat(w, word))': [
      '[bHello, aHello, Hello]',
      '[null, éStraße😀]',
      null,
    ],
    'filter(list, x -> x > 1)': ['[3, 2]', '[]', null],
    'filter(list, (x, i) -> i < 2)': ['[3, 1]', '[]', null],
    'exists(list, x -> x > 2)': ['true', 'false', null],
    'exists(list, x -> x > 9)': [null, 'false', null],
    'forall(list, x -> x > 0)': [null, 'true', null],
    'forall(list, x -> x > 1)': ['false', 'true', null],
    'aggregate(list, 0, (a, x) -> a + coalesce(x, 0))': ['7', '0', null],
    'aggregate(list, 0, (a, x) -> a + coalesce(x, 0), a -> a * 10)': ['70', '0', null],
    'reduce(words, word, (a, w) -> concat(w, a))': ['abHello', null, null],
    'zip_with(list, words, (a, b) -> concat(a, b))': [
      '[3b, 1a, 2, null, null]',
      '[null, null]',
      null,
    ],
    'array_sort(list, (a, b) -> CASE WHEN a < b THEN 1 WHEN a > b THEN -1 ELSE 0 END)': [
      '[3, 2, 1, null, 1]',
      '[]',
      null,
    ],
    'map_filter(ages, (k, v) -> v > 30)': ['{ann -> 31}', '{}', null],
    'transform_keys(ages, (k, v) -> upper(k))': ['{ANN -> 31, BOB -> null}', '{}', null],
    'transform_values(ages, (k, v) -> v + 1)': ['{ann -> 32, bob -> null}', '{}', null],
    "map_zip_with(ages, map('ann', 1), (k, a, b) -> a + b)": [
      '{ann -> 32, bob -> null}',
      '{ann -> null}',
      null,
    ],
    'transform(array(1, 2), x -> transform(array(10, 20), y -> x + y + n))': [
      '[[53, 63], [54, 64]]',
      '[[4, 14], [5, 15]]',
      '[[null, null], [null, null]]',
    ],
    'transform(list, x -> if(x > 1, element_at(list, x - 1), 0))': [
      '[1, 0, 3, 0, 0]',
      '[]',
      null,
    ],
  });
  fails([
    'transform(list, (a, b, c) -> a)',
    'transform(n, x -> x)',
    'filter(list, x -> x + 1)',
    "aggregate(list, 0, (a, x) -> 'a')",
    'transform_keys(map(1, 2, 3, 4), (k, v) -> 1)',
  ]);
});

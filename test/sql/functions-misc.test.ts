import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { table } from '../helpers.ts';
import { fails, gives } from './functions.ts';

describe('hashes', () => {
  gives({
    'hash(n)': ['29417773', '-1618159745', '42'],
    'hash(word)': ['825079905', '782323789', '42'],
    'hash(n, big, x, price)': ['-1163518859', '-1226083977', '42'],
    'hash(list)': ['1266370305', '42', '42'],
    'hash(day, moment)': ['2035225993', '724685977', '42'],
    'hash(NULL)': '42',
    'hash(struct(n, word))': ['-698875323', '1570578468', '42'],
    'xxhash64(n)': ['-387659249110444264', '4987848727247274714', '42'],
    'xxhash64(word, x)': ['-4648349995464635058', '8728026716422231778', '42'],
    'xxhash64(text)': ['6882318601984224800', '-1861677705999669510', '42'],
    'md5(word)': ['8b1a9953c4611296a827abf8c47804d7', '58c639fb27e11575779eb1cb0f66b8c3', null],
    'sha1(word)': [
      'f7ff9e8b7bb2e09b70935a5d785e0cc5d9d0abf0',
      'fffa9e7e938586141f55b83f98378e5c84eabe11',
      null,
    ],
    'sha2(word, 256)': [
      '185f8db32271fe25f561a6fc938b2e264306ec304eda518007d1764826381969',
      '7b28e3f7ff73155f7a69aa9ba70668936810a798c4c617dd0f5bd7537163a99c',
      null,
    ],
    'sha2(word, 0)': [
      '185f8db32271fe25f561a6fc938b2e264306ec304eda518007d1764826381969',
      '7b28e3f7ff73155f7a69aa9ba70668936810a798c4c617dd0f5bd7537163a99c',
      null,
    ],
    'length(sha2(word, 384))': ['96', '96', null],
    "sha2(word, 512) LIKE '3615f80c%5315f315'": ['false', 'false', null],
    'sha2(word, 1)': null,
    'crc32(word)': ['4157704578', '3547584440', null],
    'hash(-0D) = hash(0D)': 'true',
  });
  fails([
    'hash()',
    'hash(ages)',
    'md5(list)',
  ]);
});

describe('conditions', () => {
  gives({
    'if(n > 0, word, text)': ['Hello', ' a,b;;c ', null],
    'coalesce(n, 0)': ['42', '-7', '0'],
    "nvl(word, 'none')": ['Hello', 'Straße😀', 'none'],
    'ifnull(x, 1)': ['2.5', '-0.5', '1.0'],
    "nvl2(n, 'yes', 'no')": ['yes', 'yes', 'no'],
    'nullif(n, 42)': [null, '-7', null],
    "nanvl(double('NaN'), 1)": '1.0',
    'isnull(n)': ['false', 'false', 'true'],
    'isnotnull(n)': ['true', 'true', 'false'],
    'isnan(x)': 'false',
    'equal_null(n, NULL)': ['false', 'false', 'true'],
    "CASE n WHEN 42 THEN 'a' WHEN -7 THEN 'b' ELSE 'c' END": ['a', 'b', 'c'],
  });
  fails([
    'if(n, 1, 2)',
    'coalesce()',
  ]);
});

describe('errors that no row runs into', () => {
  gives({
    "if(n IS NULL OR n < 99, size(list), raise_error('no'))": ['5', '0', '-1'],
    'CASE WHEN n > 0 THEN size(sequence(1, n)) WHEN n < 0 THEN size(sequence(1, n, -1)) END': [
      '42',
      '9',
      null,
    ],
    "coalesce(word, if(n = 0, raise_error('no'), 'none'))": ['Hello', 'Straße😀', 'none'],
    'n > 0 AND size(sequence(1, n, 1)) = 42': ['true', 'false', 'false'],
    'n IS NULL OR n < 0 OR size(sequence(1, n, 1)) = 42': 'true',
    'transform(list, x -> if(x > 9, assert_true(false), x))': ['[3, 1, 2, null, 1]', '[]', null],
  });
  fails([
    "if(n > 0, raise_error('no'), 1)",
    "coalesce(word, raise_error('no'))",
    "n > 0 AND raise_error('no')",
  ]);
});

describe('casts and checks', () => {
  gives({
    'int(x)': ['2', '0', null],
    'string(price)': ['12.35', '-0.05', null],
    "double('1e3')": '1000.0',
    "boolean('yes')": 'true',
    "date('2024-02-29')": '2024-02-29',
    'decimal(x)': ['3', '-1', null],
    'bigint(n)': ['42', '-7', null],
    'tinyint(300)': '44',
    'assert_true(n IS NULL OR n < 100)': null,
    'length(uuid())': '36',
    'spark_partition_id()': '0',
    'input_file_name()': '',
    'typeof(monotonically_increasing_id())': 'bigint',
    'typeof(price)': 'decimal(10,2)',
    'typeof(ages)': 'map<string,int>',
    'bitmap_bucket_number(n)': ['1', '0', null],
    'bitmap_bit_position(n)': ['41', '7', null],
    "bitmap_count(x'0103')": '3',
    'current_catalog()': 'spark_catalog',
    'current_database()': 'default',
  });
  fails([
    "raise_error('no')",
    'assert_true(n > 0)',
    'int(list)',
    'foo(1)',
  ]);
});

describe('messages about calls that are not possible', () => {
  const data = table('s STRING, n INT', [['a', 1]]);
  const cases: Readonly<Record<string, string>> = {
    'upper()': 'upper takes 1 argument, not 0',
    'coalesce()': 'coalesce takes at least 1 argument, not 0',
    'repeat(s)': 'repeat takes 2 arguments, not 1',
    'upper(sum(n))': 'The aggregate sum is not possible in an expression for single rows',
    'approx_count_distinct(s) > 1':
      'The aggregate approx_count_distinct is not possible in an expression for single rows',
    'row_number()':
      'The window function row_number is not possible in an expression for single rows',
    'lenght(s)': 'Cannot resolve the function `lenght`. Did you mean `length`?',
    'aes_encrypt(s)': 'Cannot resolve the function `aes_encrypt`',
  };
  for (const [sql, message] of Object.entries(cases)) {
    test(sql, () => {
      assert.throws(() => data.selectExpr(sql), { name: 'SqlError', message });
    });
  }
});

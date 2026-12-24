import { describe } from 'node:test';
import { fails, gives } from './functions.ts';

describe('reading single values', () => {
  gives({
    [`get_json_object('{"a":[1,{"c":"x"},2.50],"d":"y","e":null,"f.g":true}', '$.a[0]')`]: '1',
    [`get_json_object('{"a":[1,{"c":"x"},2.50],"d":"y","e":null,"f.g":true}', '$.a[1].c')`]: 'x',
    [`get_json_object('{"a":[1,{"c":"x"},2.50],"d":"y","e":null,"f.g":true}', '$.a')`]:
      '[1,{"c":"x"},2.5]',
    [`get_json_object('{"a":[1,{"c":"x"},2.50],"d":"y","e":null,"f.g":true}', '$.d')`]: 'y',
    [`get_json_object('{"a":[1,{"c":"x"},2.50],"d":"y","e":null,"f.g":true}', '$.e')`]: null,
    'get_json_object(\'{"a":[1,{"c":"x"},2.50],"d":"y","e":null,"f.g":true}\', \'$[\\\'f.g\\\']\')':
      'true',
    [`get_json_object('{"a":[1,{"c":"x"},2.50],"d":"y","e":null,"f.g":true}', '$.a[*]')`]:
      '[1,{"c":"x"},2.5]',
    [`get_json_object('{"a":[1,{"c":"x"},2.50],"d":"y","e":null,"f.g":true}', '$.a[*].c')`]:
      '"x"',
    [`get_json_object('{"a":[1,{"c":"x"},2.50],"d":"y","e":null,"f.g":true}', '$.a[9]')`]: null,
    [`get_json_object('{"a":[1,{"c":"x"},2.50],"d":"y","e":null,"f.g":true}', 'a')`]: null,
    [`get_json_object('[{"a":1},{"a":2}]', '$[*].a')`]: '[1,2]',
    [`get_json_object('{"a":', '$.a')`]: null,
    [`get_json_object('{"a":1} rest', '$.a')`]: '1',
    "json_array_length('[1, [2, 3], 4]')": '3',
    "json_array_length('{}')": null,
    [`json_object_keys('{"a":1,"b":{"c":2}}')`]: '[a, b]',
    "json_object_keys('[1]')": null,
  });
  fails([
    'json_array_length(1)',
    "get_json_object(n, '$.a')",
  ]);
});

describe('reading structs, arrays and maps', () => {
  gives({
    [`from_json('{"a":1,"b":"x","c":[1,2]}', 'a INT, b STRING, c ARRAY<DOUBLE>')`]:
      '{1, x, [1.0, 2.0]}',
    [`from_json('{"a":"x","b":7}', 'a INT, b STRING')`]: '{null, 7}',
    [`from_json('{"a":"x"}', 'a INT, _corrupt_record STRING')`]: '{null, {"a":"x"}}',
    [`from_json('{"a":1', 'a INT')`]: '{null}',
    "from_json('', 'a INT')": null,
    "from_json('[1, 2]', 'ARRAY<INT>')": '[1, 2]',
    [`from_json('{"a":1}', 'ARRAY<STRUCT<a: INT>>')`]: '[{1}]',
    [`from_json('{"a":1,"b":2}', 'MAP<STRING, INT>')`]: '{a -> 1, b -> 2}',
    [`from_json('{"a":1.5e3,"b":"NaN","c":12345.678}', 'a DOUBLE, b FLOAT, c DECIMAL(6,1)')`]:
      '{1500.0, NaN, 12345.7}',
    [`from_json('{"a":"2024-02-29","b":"2024-02-29T10:00:00Z"}', 'a DATE, b TIMESTAMP')`]:
      '{2024-02-29, 2024-02-29 10:00:00}',
    [`from_json('{"a":"29.02.2024"}', 'a DATE', map('dateFormat', 'dd.MM.yyyy'))`]:
      '{2024-02-29}',
    [`from_json('{"a":"AQI="}', 'a BINARY').a = x'0102'`]: 'true',
    "from_json('{a:1}', 'a INT', map('allowUnquotedFieldNames', 'true'))": '{1}',
    [`from_json('{"a":{"x":1.0}}', 'a STRING')`]: '{{"x":1.0}}',
    "from_json(word, 'a INT')": ['{null}', '{null}', null],
    [`from_json('{"a":1}', schema_of_json('{"a":1}'))`]: '{1}',
  });
  fails([
    "from_json('{}', 'INT')",
    "from_json('{}', word)",
    `from_json('{"a":"x"}', 'a INT', map('mode', 'FAILFAST'))`,
    "from_json('{}', 'MAP<INT, INT>')",
  ]);
});

describe('schemas', () => {
  gives({
    [`schema_of_json('{"b":1,"a":[1.5,2],"c d":null}')`]:
      'STRUCT<a: ARRAY<DOUBLE>, b: BIGINT, `c d`: STRING>',
    [`schema_of_json('[{"a":1},{"b":"x"}]')`]: 'ARRAY<STRUCT<a: BIGINT, b: STRING>>',
    [`schema_of_json('[1,"a"]')`]: 'ARRAY<STRING>',
    "schema_of_json('12345678901234567890')": 'DECIMAL(20,0)',
    "schema_of_json('1.5', map('prefersDecimal', 'true'))": 'DECIMAL(2,1)',
  });
  fails([
    'schema_of_json(word)',
    "schema_of_json('{')",
    'schema_of_json(NULL)',
  ]);
});

describe('writing', () => {
  gives({
    'to_json(struct(n, x, word, day))': [
      '{"n":42,"x":2.5,"word":"Hello","day":"2024-02-29"}',
      '{"n":-7,"x":-0.5,"word":"Straße😀","day":"1969-12-31"}',
      '{}',
    ],
    "to_json(struct(n), map('ignoreNullFields', 'false'))": [
      '{"n":42}',
      '{"n":-7}',
      '{"n":null}',
    ],
    'to_json(list)': ['[3,1,2,null,1]', '[]', null],
    'to_json(ages)': ['{"ann":31,"bob":null}', '{}', null],
    "to_json(struct(moment, price, double('NaN') AS nan))": [
      '{"moment":"2024-02-29T13:45:06.789Z","price":12.35,"nan":"NaN"}',
      '{"moment":"1969-12-31T23:59:59.500Z","price":-0.05,"nan":"NaN"}',
      '{"nan":"NaN"}',
    ],
    "to_json(struct('a\"b\\n\\\\' AS s, true AS b, x'0102' AS bin))":
      '{"s":"a\\"b\\n\\\\","b":true,"bin":"AQI="}',
    'to_json(array(struct(1 AS a), NULL))': '[{"a":1},null]',
    "to_json(struct(moment), map('timestampFormat', 'dd/MM/yyyy HH:mm'))": [
      '{"moment":"29/02/2024 13:45"}',
      '{"moment":"31/12/1969 23:59"}',
      '{}',
    ],
    "to_json(struct(array(1, 2) AS a), map('pretty', 'true'))": '{\n  "a" : [ 1, 2 ]\n}',
  });
  fails([
    'to_json(n)',
    'to_json(word)',
  ]);
});

describe('CSV', () => {
  gives({
    [`from_csv('1,"a,b",x', 'a INT, b STRING, c STRING')`]: '{1, a,b, x}',
    "from_csv('1;;2024-02-29', 'a INT, b STRING, c DATE', map('sep', ';'))":
      '{1, null, 2024-02-29}',
    "from_csv('x,y', 'a INT, b STRING, _corrupt_record STRING')": '{null, y, x,y}',
    "from_csv(' 1.5 ,\t2.5\t', 'a DOUBLE, b FLOAT')": '{1.5, 2.5}',
    "from_csv(concat('1', repeat(' ', 90000), 'x'), 'a DOUBLE')": '{null}',
    "length(to_csv(named_struct('a', concat(' 1', repeat(' ', 90000), 'x '))))": '90002',
    "from_csv(text, 'a STRING, b STRING')": ['{the quick brown fox, null}', '{ a, b;;c }', null],
    'to_csv(struct(n, word, text, day))': [
      '42,Hello,the quick brown fox,2024-02-29',
      '-7,Straße😀,"a,b;;c",1969-12-31',
      ',,,',
    ],
    [`to_csv(struct('a,b', 'say "hi"', '', NULL))`]: '"a,b","say \\"hi\\"","",',
    "to_csv(struct(n, moment), map('sep', '|', 'timestampFormat', 'HH:mm'))": [
      '42|13:45',
      '-7|23:59',
      '|',
    ],
    "schema_of_csv('1,a,2.5,2024-02-29,true')":
      'STRUCT<_c0: INT, _c1: STRING, _c2: DOUBLE, _c3: DATE, _c4: BOOLEAN>',
  });
  fails([
    "from_csv('1', 'INT')",
    'to_csv(list)',
    'schema_of_csv(word)',
  ]);
});

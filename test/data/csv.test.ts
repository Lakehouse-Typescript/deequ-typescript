import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { type CsvOptions, CsvReader, type CsvRecord } from '../../src/data/csv.ts';
import { Dataset } from '../../src/data/dataset.ts';

/** The records of a text that arrives in pieces of a size. */
function records(text: string, options: CsvOptions = {}, size = Math.max(text.length, 1)) {
  const found: [line: number, ...CsvRecord][] = [];
  const reader = new CsvReader(options, 'the text', (record, line) =>
    found.push([line, ...record]),
  );
  for (let at = 0; at < text.length; at += size) {
    reader.push(text.slice(at, at + size));
  }
  reader.end();
  return found;
}

const typesOf = (...values: string[]) =>
  String(Dataset.fromCsv(['x', ...values.map((value) => `"${value}"`)].join('\n')).schema);

describe('CsvReader', () => {
  it('rejects line breaks as delimiters', () => {
    for (const delimiter of ['\r', '\n']) {
      assert.throws(() => records('one\ntwo\n', { delimiter }), /delimiter cannot be a line break/);
    }
  });

  it('counts split CRLF only within the same quoted field', () => {
    const text = '"a\r\nb\r","\nc\r""\nd"\nnext';
    for (let size = 1; size <= text.length; size++) {
      assert.deepEqual(records(text, {}, size), [
        [1, 'a\r\nb\r', '\nc\r"\nd'],
        [7, 'next'],
      ]);
    }
  });

  const TEXT = [
    '\ufeffa,b,c\r\n',
    '1,"x, ""y""",\n',
    '\n',
    '2,"line\nbreak\r\nand \\"more\\"" ,3\r',
    '"ends in \\\\","not \\n","\\\\"\n',
    '"in"side,"",x"y"\r\n',
    ' "z",,',
  ].join('');
  const RECORDS = [
    [1, 'a', 'b', 'c'],
    [2, '1', 'x, "y"', null],
    [4, '2', 'line\nbreak\r\nand "more"', '3'],
    [7, 'ends in \\', 'not \\n', '\\'],
    [8, '"in"side', '', 'x"y"'],
    [9, ' "z"', null, null],
  ];

  it('splits records and values', () => {
    assert.deepEqual(records(TEXT), RECORDS);
  });

  it('gives the same however the text is cut', () => {
    for (let size = 1; size < 20; size++) {
      assert.deepEqual(records(TEXT, {}, size), RECORDS, `pieces of ${size}`);
    }
  });

  it('takes other characters', () => {
    const options = { delimiter: '\t', quote: "'", escape: '^' };
    const found = records("'a^'b'\t'^^'\n'c''d' \t\"e\"\t^", options, 3);
    assert.deepEqual(found, [
      [1, "a'b", '^'],
      [2, "c'd", '"e"', '^'],
    ]);
    assert.deepEqual(records('"a,b"', { quote: '' }), [[1, '"a', 'b"']]);
    assert.deepEqual(records('"a\\","b"', { escape: '' }), [[1, 'a\\', 'b']]);
    assert.throws(() => records('a', { delimiter: '||' }), { code: 'INVALID_ARGUMENT' });
  });

  it('reads long quoted values that arrive in many pieces', () => {
    const value = 'some "words" and \\ more\n'.repeat(20_000);
    const text = `"${value.replaceAll('"', '""')}",1`;
    assert.deepEqual(records(text, {}, 100), [[1, value, '1']]);
  });

  it('tells where a quote was opened that is never closed', () => {
    assert.throws(() => records('a\n"b\nc"\nd,"e\nf\n'), {
      code: 'INVALID_DATA',
      message: 'The quote in line 4 of the text is never closed',
    });
  });
});

describe('the types of CSV columns', () => {
  for (const [values, type] of [
    [['1', '-5', '+7'], 'INT'],
    [['1', '2147483648'], 'BIGINT'],
    [['2147483648', '1'], 'BIGINT'],
    [['5', '9223372036854775808'], 'DECIMAL(19,0)'],
    [['9223372036854775807', '9223372036854775808'], 'DECIMAL(20,0)'],
    [['9223372036854775808', '9223372036854775807'], 'DECIMAL(19,0)'],
    [['9'.repeat(38)], 'DECIMAL(38,0)'],
    [['9'.repeat(39)], 'DOUBLE'],
    [['9223372036854775808', '1.5'], 'DOUBLE'],
    [['1', '1.5'], 'DOUBLE'],
    [['1', ' 5'], 'DOUBLE'],
    [['1e3', 'NaN', '-Inf'], 'DOUBLE'],
    [['nan'], 'STRING'],
    [['1,234'], 'STRING'],
    [['2024-01-05'], 'DATE'],
    [['2024-02-30'], 'STRING'],
    [['2024-01-05', '2024-01-06 10:00:00'], 'TIMESTAMP'],
    [['2024-01-05 10:00:00', '2024-01-06'], 'TIMESTAMP'],
    [['2024-01-05 10:00:00 Europe/Paris'], 'TIMESTAMP'],
    [['2024-01-05 note'], 'STRING'],
    [['12:30'], 'STRING'],
    [['true', 'FALSE'], 'BOOLEAN'],
    [['true', '1'], 'STRING'],
    [['1', 'x', '2'], 'STRING'],
    [['', ''], 'STRING'],
    [['', '3'], 'INT'],
  ] as const) {
    it(`${type} for ${values.join(' and ').slice(0, 60)}`, () => {
      assert.equal(typesOf(...values), `x ${type}`);
    });
  }

  it('keep whole numbers beyond 64 bits exact', async () => {
    const data = Dataset.fromCsv('id\n12345678901234567890\n7');
    assert.deepEqual(await data.toRows(), [{ id: '12345678901234567890' }, { id: '7' }]);
  });

  it('are all strings if wanted', async () => {
    const data = Dataset.fromCsv('a,b\n1,\n', { inferSchema: false });
    assert.equal(String(data.schema), 'a STRING, b STRING');
    assert.deepEqual(await data.toRows(), [{ a: '1', b: null }]);
  });
});

describe('the header of CSV', () => {
  it('gives names, numbered where they are missing or occur twice', async () => {
    const data = Dataset.fromCsv('a,b,A,,-\n1,2,3,4,5\n', { nullValue: '-' });
    assert.deepEqual(await data.toRows(), [{ a0: 1, b: 2, A2: 3, _c3: 4, _c4: 5 }]);
  });

  it('keeps literal names available when numbering duplicate or missing headers', async () => {
    const text = 'a,A,a0,A0_1,,_C4,-,_c6\n1,2,3,4,5,6,7,8\n2,1,3,4,6,,8,9';
    const data = Dataset.fromCsv(text, { nullValue: '-' });
    assert.deepEqual(data.columns, ['a0_2', 'A1', 'a0', 'A0_1', '_c4_1', '_C4', '_c6_1', '_c6']);
    assert.deepEqual((await data.toRows()).map(Object.values), [
      [1, 2, 3, 4, 5, 6, 7, 8],
      [2, 1, 3, 4, 6, null, 8, 9],
    ]);
    const projected = Dataset.fromCsv(text, { schema: { a0: 'int', _c4: 'int' } });
    assert.deepEqual(await projected.toRows(), [{ a0: 3, _c4: 6 }, { a0: 3, _c4: null }]);
  });

  it('is matched with the names of a schema', async () => {
    const data = Dataset.fromCsv('name,Age,id\nAnn,31,1\n', { schema: { id: 'int', age: 'int' } });
    assert.deepEqual(await data.toRows(), [{ id: 1, age: 31 }]);
    assert.throws(() => Dataset.fromCsv('name,age\n', { schema: 'nam string, age int' }), {
      code: 'NO_SUCH_COLUMN',
      message:
        'The header of the CSV text has no column nam, only name, age. Did you mean `name`?',
    });
  });

  it('can be missing', async () => {
    const options = { header: false };
    assert.deepEqual(await Dataset.fromCsv('1,x\n', options).toRows(), [{ _c0: 1, _c1: 'x' }]);
    const data = Dataset.fromCsv('1,x\n', { ...options, schema: 'id int, name string' });
    assert.deepEqual(await data.toRows(), [{ id: 1, name: 'x' }]);
  });

  it('is enough for a dataset without rows', async () => {
    const data = Dataset.fromCsv('a,b');
    assert.equal(String(data.schema), 'a STRING, b STRING');
    assert.equal(await data.count(), 0);
    assert.deepEqual(Dataset.fromCsv('').columns, []);
  });
});

describe('the values of CSV', () => {
  const schema = 'id int, price double, day date, ok boolean, note string';
  const text = [
    'id,price,day,ok,note',
    '1,2.5,2024-01-05,true,"a\nb"',
    '2,abc,2024-02-30,yes,',
    '1.5,,,,""',
    '3',
    '4,5,2024-01-06,FALSE,x,more',
  ].join('\n');

  it('have to fit their types', () => {
    const given = { schema: 'id int, price decimal(4,2)' };
    for (const [rows, message] of [
      [
        '1,2\n2,abc',
        "Line 3 of the CSV text, column price: 'abc' is no value of type DECIMAL(4,2)",
      ],
      ['1,123.4', "Line 2 of the CSV text, column price: '123.4' is no value of type DECIMAL(4,2)"],
      ['1.5,2', "Line 2 of the CSV text, column id: '1.5' is no value of type INT"],
      [' 1,2', "Line 2 of the CSV text, column id: ' 1' is no value of type INT"],
      ['1,2\n\n3', 'Line 4 of the CSV text has 1 value instead of 2'],
      ['1,2,3', 'Line 2 of the CSV text has 3 values instead of 2'],
    ] as const) {
      const read = () => Dataset.fromCsv(`id,price\n${rows}`, given);
      assert.throws(read, { code: 'INVALID_DATA', message });
    }
    assert.throws(() => Dataset.fromCsv('a,b\n1,2\n3'), {
      message: 'Line 3 of the CSV text has 1 value instead of 2',
    });
    assert.throws(() => Dataset.fromCsv('1\n', { header: false, schema: 'a int, b int' }), {
      message: 'Line 1 of the CSV text has 1 value instead of 2',
    });
  });

  it('become NULL in permissive mode, as in Spark', async () => {
    const data = Dataset.fromCsv(text, { schema, mode: 'permissive' });
    const nothing = { id: null, price: null, day: null, ok: null, note: null };
    assert.deepEqual(await data.toRows(), [
      { id: 1, price: 2.5, day: '2024-01-05', ok: true, note: 'a\nb' },
      { ...nothing, id: 2 },
      { ...nothing, note: '' },
      { ...nothing, id: 3 },
      { id: 4, price: 5, day: '2024-01-06', ok: false, note: 'x' },
    ]);
  });

  it('can have a text of their own for NULL', async () => {
    const options = { schema: 'a int, b string', nullValue: 'NA' };
    assert.deepEqual(await Dataset.fromCsv('a,b\nNA,NA\n,""\n', options).toRows(), [
      { a: null, b: null },
      { a: null, b: '' },
    ]);
  });

  it('are read in the time zone of the dataset', async () => {
    const data = Dataset.fromCsv('at\n2024-07-01 10:00:00\n', { timeZone: 'Europe/Berlin' });
    assert.deepEqual(await data.toRows(), [{ at: new Date('2024-07-01T08:00:00Z') }]);
  });

  it('come in batches of the wanted size', async () => {
    const sizes: number[] = [];
    for await (const batch of Dataset.fromCsv('a\n1\n2\n3\n', { batchSize: 2 }).batches()) {
      sizes.push(batch.length);
    }
    assert.deepEqual(sizes, [2, 1]);
  });
});

describe('the options of CSV', () => {
  it('have to make sense', () => {
    for (const [options, message] of [
      [{ mode: 'X' }, "The mode of a CSV file is 'failfast' or 'permissive', not 'X'"],
      [{ batchSize: 0 }, 'batchSize must be a positive integer'],
      [{ schema: 'a int, a string' }, 'The schema has two columns named a'],
    ] as const) {
      const read = () => Dataset.fromCsv('a\n1\n', options as CsvOptions);
      assert.throws(read, { code: 'INVALID_ARGUMENT', message });
    }
    assert.throws(() => Dataset.fromCsv('a\n1\n', { schema: { a: 'array<int>' } }), {
      code: 'UNSUPPORTED',
      message: 'Column a of type ARRAY<INT> cannot be read from CSV',
    });
  });

  it('give the type of the rows', async () => {
    const data = Dataset.fromCsv('id,name,day\n1,x,2024-01-05', {
      schema: { id: 'int', name: 'string', day: 'DATE' },
    });
    const [row] = await data.select('id', 'name', 'day').toRows();
    const { id, name, day }: { id: number | null; name: string | null; day: string | null } = row;
    assert.deepEqual([id, name, day], [1, 'x', '2024-01-05']);
    // @ts-expect-error There is no such column.
    assert.throws(() => data.select('names'), { code: 'NO_SUCH_COLUMN' });
    const typed: Dataset<{ a: number }> = Dataset.fromCsv<{ a: number }>('a\n1');
    assert.deepEqual(await typed.toRows(), [{ a: 1 }]);
  });
});

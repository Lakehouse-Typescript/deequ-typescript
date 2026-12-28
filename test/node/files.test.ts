import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { writeParquet } from 'parquet-typescript';
import { Completeness } from '../../src/analyzers/counts.ts';
import { Dataset } from '../../src/data/dataset.ts';
import { readCsvFile } from '../../src/node/csv-file.ts';
import { writeTextFile } from '../../src/node/files.ts';
import { readParquetFile } from '../../src/node/parquet-file.ts';
import { valueOf } from '../helpers.ts';
import { fixture, temporaryFolders } from './files.ts';

const newFolder = temporaryFolders();

/** What Spark has written into the fixtures. */
const ROWS = [
  { item: '1', att1: 'a', count: 17, price: 1.3 },
  { item: '2', att1: null, count: 12, price: 76 },
  { item: '3', att1: 'b', count: 15, price: 89 },
  { item: '4', att1: 'b', count: 12, price: 12.7 },
  { item: '5', att1: null, count: 1, price: 1 },
  { item: '6', att1: 'a', count: 21, price: 78 },
  { item: '7', att1: null, count: 12, price: 0 },
];

describe('writeTextFile', () => {
  test('ends the text with a new line and creates folders', async () => {
    const path = join(await newFolder(), 'a', 'metrics.json');
    await writeTextFile(path, '[]');
    assert.equal(await readFile(path, 'utf8'), '[]\n');
  });

  test('only replaces a file if allowed', async () => {
    const folder = await newFolder();
    const path = join(folder, 'metrics.json');
    await writeTextFile(path, 'one');
    await assert.rejects(writeTextFile(path, 'two'), {
      code: 'IO',
      message: `${path} already exists; overwrite: true replaces it`,
    });
    assert.equal(await readFile(path, 'utf8'), 'one\n');
    await writeFile(join(folder, '.metrics.json.crc'), 'crc');
    await writeTextFile(pathToFileURL(path), 'two', { overwrite: true });
    assert.equal(await readFile(path, 'utf8'), 'two\n');
    assert.deepEqual(await readdir(folder), ['metrics.json']);
  });
});

describe('readCsvFile', () => {
  test('reads a folder that Spark has written', async () => {
    const data = await readCsvFile(fixture('table.csv'), {
      schema: 'item STRING, att1 STRING, count INT, price DOUBLE',
    });
    const rows = await data.toRows();
    assert.deepEqual(
      rows.sort((a, b) => Number(a.item) - Number(b.item)),
      ROWS,
    );
    assert.equal(await data.count(), 7);
  });

  test('finds the types like Dataset.fromCsv', async () => {
    const lines = Array.from({ length: 30_000 }, (_, i) => `${i},"x, ""${i}""\n",${i / 2},ü`);
    const text = `\ufeffid,text,half,last\r\n${lines.join('\r\n')}\r\n29999999999,,,`;
    const folder = await newFolder();
    await writeFile(join(folder, 'data.csv'), text);
    await writeFile(join(folder, 'data.csv.gz'), gzipSync(text));
    const expected = Dataset.fromCsv(text);
    for (const name of ['data.csv', 'data.csv.gz']) {
      const data = await readCsvFile(join(folder, name));
      assert.equal(String(data.schema), 'id BIGINT, text STRING, half DOUBLE, last STRING');
      assert.ok(data.schema.equals(expected.schema));
      assert.deepEqual(await data.toRows(), await expected.toRows());
      assert.equal(await valueOf(new Completeness('text'), data), 30_000 / 30_001);
    }
  });

  test('reads the options', async () => {
    const path = join(await newFolder(), 'data.csv');
    await writeFile(path, "1;'a;b';-\n2;-;x");
    const data = await readCsvFile(path, {
      header: false,
      delimiter: ';',
      quote: "'",
      nullValue: '-',
      inferSchema: false,
      batchSize: 1,
    });
    assert.deepEqual(await data.toRows(), [
      { _c0: '1', _c1: 'a;b', _c2: null },
      { _c0: '2', _c1: null, _c2: 'x' },
    ]);
  });

  test('puts files together by the names in their headers', async () => {
    const folder = await newFolder();
    await writeFile(join(folder, 'part-0.csv'), 'id,name\n1,a\n');
    await writeFile(join(folder, 'part-1.csv'), '');
    await writeFile(join(folder, 'part-2.csv'), 'name,more,ID\nb,x,2.5\n');
    const data = await readCsvFile(folder);
    assert.equal(String(data.schema), 'id DOUBLE, name STRING');
    const rows = [
      { id: 1, name: 'a' },
      { id: 2.5, name: 'b' },
    ];
    assert.deepEqual(await data.toRows(), rows);
    const typed = await readCsvFile(folder, { schema: { name: 'string', id: 'double' } });
    const { id }: { id: number | null } = (await typed.toRows())[1];
    assert.equal(id, 2.5);
    await writeFile(join(folder, 'part-3.csv'), 'id\n3\n');
    const path = join(folder, 'part-3.csv');
    await assert.rejects(readCsvFile(folder), {
      code: 'NO_SUCH_COLUMN',
      message: `The header of ${path} has no column name, only id`,
    });
  });

  test('names file and line of a value that does not fit', async () => {
    const path = join(await newFolder(), 'orders.csv');
    await writeFile(path, 'id,price\n1,2\n2,abc\n3\n');
    const schema = { id: 'int', price: 'double' } as const;
    const data = await readCsvFile(path, { schema });
    await assert.rejects(data.toRows(), {
      code: 'INVALID_DATA',
      message: `Line 3 of ${path}, column price: 'abc' is no value of type DOUBLE`,
    });
    await assert.rejects(data.count(), {
      code: 'INVALID_DATA',
      message: `Line 3 of ${path}, column price: 'abc' is no value of type DOUBLE`,
    });
    const permissive = await readCsvFile(path, { schema, mode: 'permissive' });
    assert.deepEqual(await permissive.toRows(), [
      { id: 1, price: 2 },
      { id: 2, price: null },
      { id: 3, price: null },
    ]);
    await assert.rejects(readCsvFile(path, { schema: 'id int, tags array<int>' }), {
      code: 'UNSUPPORTED',
    });
  });

  test('validates row width even when counting without reading vectors', async () => {
    const path = join(await newFolder(), 'orders.csv');
    await writeFile(path, 'id,price\n1,2\n2,4\n3\n');
    const data = await readCsvFile(path, { schema: 'id int, price double' });
    await assert.rejects(data.count(), {
      code: 'INVALID_DATA',
      message: `Line 4 of ${path} has 1 value instead of 2`,
    });
  });

  test('validates the declared schema for counts, projections and quality checks', async () => {
    const path = join(await newFolder(), 'orders.csv.gz');
    const text = 'note,Price,ID\nfirst,1.25,1\nsecond,NA,2\nlast,free,3\n';
    await writeFile(path, gzipSync(text));
    const options = {
      schema: { id: 'int', price: 'decimal(10,2)', note: 'string' },
      batchSize: 1,
      nullValue: 'NA',
    } as const;
    const message = (file: string) =>
      `Line 4 of ${file}, column price: 'free' is no value of type DECIMAL(10,2)`;
    assert.throws(() => Dataset.fromCsv(text, options), {
      code: 'INVALID_DATA',
      message: message('the CSV text'),
    });
    const expected = { code: 'INVALID_DATA', message: message(path) };
    const data = await readCsvFile(path, options);
    await assert.rejects(data.count(), expected);
    await assert.rejects(data.select('note', 'id').toRows(), expected);
    await assert.rejects(valueOf(new Completeness('id'), data), expected);
    const strict = await readCsvFile(path, { ...options, mode: 'failfast' });
    await assert.rejects(strict.select('id').toRows(), expected);

    const subset = await readCsvFile(path, { schema: { id: 'int' } });
    assert.deepEqual(await subset.toRows(), [{ id: 1 }, { id: 2 }, { id: 3 }]);
    const permissive = await readCsvFile(path, { ...options, mode: 'permissive' });
    assert.equal(await permissive.count(), 3);
    assert.deepEqual(await permissive.select('note', 'id').toRows(), [
      { note: 'first', id: 1 },
      { note: 'second', id: 2 },
      { note: 'last', id: 3 },
    ]);
    assert.deepEqual(await permissive.toRows(), await Dataset.fromCsv(text, {
      ...options, mode: 'permissive',
    }).toRows());
  });

  test('names a file that cannot be unpacked', async () => {
    const path = join(await newFolder(), 'data.csv.gz');
    await writeFile(path, 'id\n1\n');
    await assert.rejects(readCsvFile(path), {
      code: 'INVALID_DATA',
      message: `Cannot unpack ${path}: incorrect header check`,
    });
  });

  test('gives no rows for an empty file', async () => {
    const path = join(await newFolder(), 'data.csv');
    await writeFile(path, '');
    const data = await readCsvFile(path);
    assert.deepEqual([data.columns, await data.count()], [[], 0]);
  });
});

describe('reading a path without data', () => {
  test('fails with a clear error', async () => {
    const folder = await newFolder();
    const missing = join(folder, 'missing');
    await assert.rejects(readCsvFile(missing), {
      code: 'IO',
      message: `There is no file ${missing}`,
    });
    await writeFile(join(folder, '_SUCCESS'), '');
    await assert.rejects(readParquetFile(folder), {
      code: 'IO',
      message: `There are no files with data in ${folder}`,
    });
    await mkdir(join(folder, 'year=2020'));
    await assert.rejects(readParquetFile(folder), {
      code: 'UNSUPPORTED',
      message: `${folder} contains folders; only files can be read`,
    });
  });
});

describe('readParquetFile', () => {
  test('merges a folder with a column introduced in the second part', async () => {
    const folder = await newFolder();
    const id = { name: 'id', type: 'long' } as const;
    await writeFile(join(folder, 'part-1'), writeParquet([id], [{ id: 1n }]));
    await writeFile(join(folder, 'part-2'), writeParquet(
      [id, { name: 'email', type: 'string' }], [{ id: 2n, email: 'new@example.org' }],
    ));
    const data = await readParquetFile(folder, { mergeSchema: true, columns: ['email'] });
    assert.deepEqual(await data.toRows(), [{ email: null }, { email: 'new@example.org' }]);
  });

  test('preserves cancellation before and during file discovery', async () => {
    const missing = join(await newFolder(), 'missing.parquet');
    const reason = new Error('stop discovery');
    const cancelled = (error: unknown) => error === reason;
    await assert.rejects(readParquetFile(missing, { signal: AbortSignal.abort(reason) }), cancelled);
    const controller = new AbortController();
    const pending = readParquetFile(missing, { signal: controller.signal });
    controller.abort(reason);
    await assert.rejects(pending, cancelled);
  });

  test('reads all types of a folder that Spark has written', async () => {
    const data = await readParquetFile(fixture('types.parquet'));
    assert.equal(
      String(data.schema),
      '`a.b c` INT, tiny TINYINT, small SMALLINT, big BIGINT, flag BOOLEAN, real FLOAT, ' +
        'dbl DOUBLE, dec DECIMAL(10,2), huge DECIMAL(38,3), text STRING, bytes BINARY, ' +
        'day DATE, at TIMESTAMP, local TIMESTAMP_NTZ, list ARRAY<INT>, map MAP<STRING, BIGINT>, ' +
        'struct STRUCT<x: INT, y: ARRAY<STRING>>',
    );
    const rows = await data.toRows();
    const nothing = Object.fromEntries(data.columns.map((name) => [name, null]));
    assert.deepEqual(
      rows.sort((a, b) => Number(a['a.b c']) - Number(b['a.b c'])),
      [
        nothing,
        {
          'a.b c': 1,
          tiny: -128,
          small: 32767,
          big: 9007199254740993n,
          flag: true,
          real: Math.fround(0.1),
          dbl: 1e300,
          dec: '-12.50',
          huge: '12345678901234567890123456789012345.678',
          text: 'Zürich 😀',
          bytes: new Uint8Array([0, 255]),
          day: '1969-12-31',
          at: new Date('2017-10-14T10:10:10.123Z'),
          local: '2017-10-14 10:10:10.123456',
          list: [1, null],
          map: new Map<string, number | null>([
            ['a', 1],
            ['b', null],
          ]),
          struct: { x: 1, y: ['z'] },
        },
        {
          ...nothing,
          'a.b c': 3,
          text: '',
          list: [],
          map: new Map(),
          struct: { x: null, y: null },
        },
      ],
    );
  });

  test('reads a column of which pyarrow knows no type', async () => {
    const data = await readParquetFile(fixture('null-column.parquet'));
    assert.equal(String(data.schema), 'id BIGINT, empty INT');
    assert.deepEqual(await data.where('empty IS NOT NULL').toRows(), []);
  });

  test('names the file in errors', async () => {
    const path = join(await newFolder(), 'data.parquet');
    await writeFile(path, 'id,name\n1,a\n2,b\n');
    await assert.rejects(readParquetFile(path), {
      code: 'INVALID_DATA',
      message: `${path}: This is no Parquet file`,
    });
  });

  test('can be used for several passes', async () => {
    const data = await readParquetFile(fixture('types.parquet'), { columns: ['BIG'] });
    assert.deepEqual(data.columns, ['big']);
    assert.equal(await data.count(), 3);
    assert.equal(await valueOf(new Completeness('big'), data), 1 / 3);
    assert.equal(await data.where('big > 1').count(), 1);
  });
});

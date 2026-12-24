import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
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

  test('can be used for several passes', async () => {
    const data = await readParquetFile(fixture('types.parquet'), { columns: ['BIG'] });
    assert.deepEqual(data.columns, ['big']);
    assert.equal(await data.count(), 3);
    assert.equal(await valueOf(new Completeness('big'), data), 1 / 3);
    assert.equal(await data.where('big > 1').count(), 1);
  });
});

# Data

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [Features](../FEATURES.md) · [Guide](../GUIDE.md)

[Objects and columns](#objects-and-columns) · [Large data](#large-data) · [CSV](#csv) · [Arrow](#arrow) · [Parquet](#parquet) · [Transformations](#transformations) · [Time zones](#time-zones)

A `Dataset` is an immutable table with typed columns. Methods such as `where` return a new
dataset, and rows are read when a result is needed. Checks, metrics and profiles take a dataset or
simply an array of objects.

## Objects and columns

```ts
import { Dataset } from 'deequ-typescript';

const orders = Dataset.fromRows([
  { id: 1, amount: 12.5, tags: ['new'], created: new Date('2024-05-01T10:00:00Z') },
  { id: 2, amount: 7, tags: [], created: new Date('2024-05-02T11:30:00Z') },
  { id: 3, amount: null, tags: ['paid', 'gift'], created: null },
]);
console.log(String(orders.schema));

const readings = Dataset.fromColumns({
  sensor: ['a', 'a', 'b'],
  value: Float64Array.of(20.5, 21, 19.75),
});
console.log(await readings.count());
```

```text
id BIGINT, amount DOUBLE, tags ARRAY<STRING>, created TIMESTAMP
3
```

Types are found by looking at all values: whole numbers become `bigint`, other numbers `double`,
`Date` objects `timestamp`, and a column with values of different kinds holds text. A `schema` says
what you want instead, as SQL such as `'id int, price decimal(10,2)'` or as an object:

```ts
const priced = Dataset.fromRows([{ id: 1, price: '12.50', day: '2024-05-01' }], {
  schema: { id: 'int', price: 'decimal(10,2)', day: 'date' },
});
console.log(String(priced.schema));
```

```text
id INT, price DECIMAL(10,2), day DATE
```

| Column type                  | Values that go in                       | Values that come out                 |
| ---------------------------- | --------------------------------------- | ------------------------------------ |
| `tinyint`, `smallint`, `int` | whole numbers that fit                  | number                               |
| `bigint`                     | numbers and bigints                     | number, or bigint beyond 2^53        |
| `float`, `double`            | numbers                                 | number                               |
| `decimal(p,s)`               | text such as `'12.50'`, number, bigint  | text with all digits: `'12.50'`      |
| `string`                     | text; other values are written as text  | string                               |
| `boolean`                    | booleans                                | boolean                              |
| `date`                       | text such as `'2024-05-01'`, `Date`     | text                                 |
| `timestamp`                  | `Date`, text, microseconds as bigint    | `Date`                               |
| `timestamp_ntz`              | the same                                | text such as `'2024-05-01 10:00:00'` |
| `binary`                     | `Uint8Array`                            | `Uint8Array`                         |
| `array<t>`                   | arrays, typed arrays                    | array                                |
| `map<k, v>`                  | `Map`, plain objects                    | `Map`                                |
| `struct<a: t, …>`            | objects                                 | object                               |

`null`, `undefined` and missing properties are NULL, and NULL comes out as `null`. So an optional
field `note?: string` is `string | null` in the rows of `toRows()`. For type mismatches,
the error identifies both the column and the row.

`toRows()` gives all rows at once, a loop one after the other:

```ts
for await (const { id, price } of priced) {
  console.log(id, price);
}
```

```text
1 12.50
```

## Large data

`fromStream` reads the rows anew for every pass and holds one batch of them in memory at a time:

```ts
import { AnalysisRunner, Dataset, Mean, Size } from 'deequ-typescript';

const numbers = Dataset.fromStream(
  async function* () {
    for (let n = 1; n <= 1_000_000; n++) {
      yield { n };
    }
  },
  { schema: 'n bigint' },
);
const metrics = await AnalysisRunner.onData(numbers)
  .addAnalyzers([new Size(), new Mean('n')])
  .run();
console.log(metrics.metric(new Mean('n'))?.get());
```

```text
500000.5
```

The function is called for every pass and opens the rows from the start each time, for example with
a new query of a database. A cursor can reuse the same object for every row. Both `fromStream`
and `fromRows` capture each value before the cursor advances, including nested objects and binary
data. Each `toRows()` call returns independent copies of the bytes.

A pass reads just the columns it needs, including when reading files. Use `await data.cache()`
to keep the data in memory for faster repeated passes.

## CSV

```ts
import { Dataset } from 'deequ-typescript';
import { readCsvFile, writeTextFile } from 'deequ-typescript/node';

await writeTextFile('.docs-check/people.csv', 'name,age,joined\nAnn,31,2024-05-01\nBob,,2024-06-15\n');
const people = await readCsvFile('.docs-check/people.csv');
console.log(String(people.schema));
console.log(await people.where('age IS NULL').toRows());

const text = Dataset.fromCsv('a;b\n1;x\n2;-', { delimiter: ';', nullValue: '-' });
console.log(await text.toRows());
```

```text
name STRING, age INT, joined DATE
[ { name: 'Bob', age: null, joined: '2024-06-15' } ]
[ { a: 1, b: 'x' }, { a: 2, b: null } ]
```

Unique header names keep their spelling. Repeated names get their zero-based position, and blank
headers get names like `_c0`. If a generated name is already taken, the reader adds a suffix.
For example, `a,a,a0` becomes `a0_1,a1,a0`, so a check on `a0` reads the third column.

`readCsvFile` takes a file, a compressed file ending in `.gz`, or a folder as Spark writes it. It
finds the types by the rules of Spark, reading the whole file once. A `schema` saves this pass. The
columns of the file are matched with it by their names, in any order and regardless of case, and
columns that it leaves out are skipped. When it is an object, it also gives the type of the rows:

```ts
await writeTextFile('.docs-check/orders.csv', 'Price,Id,Note\n12.50,1,x\nfree,2,y\n3', {
  overwrite: true,
});
const schema = { id: 'int', price: 'decimal(10,2)' } as const;
const strict = await readCsvFile('.docs-check/orders.csv', { schema });
await strict.toRows().catch((error) => console.log(error.message));

const lenient = await readCsvFile('.docs-check/orders.csv', { schema, mode: 'permissive' });
const [first]: { id: number | null; price: string | null }[] = await lenient.toRows();
console.log(first, await lenient.count());
```

```text
Line 3 of .docs-check/orders.csv, column price: 'free' is no value of type DECIMAL(10,2)
{ id: 1, price: '12.50' } 3
```

The default reader validates every field in the dataset schema and the width of every row it
reads, including during counts and checks on a single column. To validate a subset of fields,
pass a schema with just those columns.
For Spark-style recovery, choose `mode: 'permissive'`. The reader substitutes NULL for a type
mismatch, pads short rows with NULL and trims extra fields. Use `isComplete` to count populated values.

Other details of the format:

- An unquoted empty field represents NULL and `""` represents empty text. Use `nullValue` to name another text
  for NULL. Quotes in quotes are doubled or follow a backslash.
- Blank headers receive positional names such as `_c0` and `_c1`. The reader also adds the position
  to names that occur more than once: `a,b,a` gives `a0`, `b` and `a2`.
- Whole numbers become `int`, `bigint` or, beyond 64 bits, `decimal`, so that they keep all their
  digits. `12:30` and `1,234` stay text.

## Arrow

Pass a `RecordBatch` or `Table` from `arrow-typescript` to `fromArrow`. A query engine
can return this data directly. To build a batch for this example, install both packages.

```sh
npm install deequ-typescript arrow-typescript
```

```ts
import { field, recordBatchFromArrays, schema } from 'arrow-typescript';
import { Check, type Dataset, fromArrow, VerificationSuite } from 'deequ-typescript';

const page = recordBatchFromArrays(
  { id: [9007199254740992n, 9007199254740993n], city: ['Oslo', null] },
  schema([field('id', 'int64', false), field('city', 'utf8')]),
);
const orders: Dataset = fromArrow(page);
const result = await new VerificationSuite()
  .onData(orders)
  .addCheck(new Check('error', 'orders').isUnique('id').hasCompleteness('city', n => n === 0.5))
  .run();
console.log(String(orders.schema));
console.log(result.status);
```

```text
id BIGINT NOT NULL, city STRING
success
```

Keep the Arrow input unchanged while using the dataset. Each pass reads the vectors
needed by its checks in batches of up to 8192 rows. Set `batchSize` to tune that limit.
Slices, dictionary values and tables with several batches use the same path.
`fromArrow(page, { columns: ['city', 'id'] })` selects columns in the requested
order. Names match regardless of case. An empty selection keeps the row count.

Arrow signed integers map to their SQL widths. Unsigned integers widen to the next
signed type, with `uint64` stored as `DECIMAL(20,0)`. Decimals retain their exact value
when the resulting SQL precision fits 38 digits. A negative scale expands the whole
number. Arrow timestamps with a time zone become `TIMESTAMP` and local timestamps
become `TIMESTAMP_NTZ`. Nanoseconds round down to microseconds.

The reader also handles booleans, floating point values, strings, binary values, dates,
nulls, lists and structs. Use `columns` to select supported fields from a wider schema.
Selecting a type such as a union, map, duration or time of day raises `UNSUPPORTED`.
Malformed values report `INVALID_DATA` with the column name and row position when read.

## Parquet

Parquet files need the package `parquet-typescript` next to this one:

```sh
npm install parquet-typescript
```

```js
import { fromParquet } from 'deequ-typescript';
import { readParquetFile } from 'deequ-typescript/node';

// a file, or a folder of files as Spark writes it
const orders = await readParquetFile('warehouse/orders', { columns: ['id', 'amount'] });

// in the browser: bytes, blobs, or anything that can read ranges
const upload = await fromParquet(fileInput.files[0]);
```

`fromParquet` also takes a file's byte `size` and a `readRange(offset, length, signal?)` method
on the same object. The method returns exactly the requested bytes as a `Uint8Array` or a
promise. The existing `read(offset, length, signal?)` method works too. An optional `name`
identifies the file in error messages.

```js
import { fromParquet } from 'deequ-typescript';
import { Operator } from 'opendal-typescript';

const store = new Operator('fs', { root: './warehouse' });
try {
  const source = await store.openRangeSource('orders.parquet');
  const orders = await fromParquet(source, { columns: ['id', 'amount'] });
  console.log(await orders.count());
} finally {
  await store.close();
}
```

Deequ reads the schema when you call `fromParquet` and loads columns on each pass. Keep the source
open until your checks finish. Pass `{ signal }` to `fromParquet` to cancel schema discovery and
later passes together.

### Check columns added over time

By default, the first file defines the dataset schema. Pass `mergeSchema: true` to
`fromParquet` or `readParquetFile` to discover top-level columns across all file footers.
For example, when a newer part introduces `email`, earlier rows contribute NULL to its
completeness check.

```ts
import { Completeness, Dataset, fromParquet } from 'deequ-typescript';
import { writeParquet } from 'parquet-typescript';

const id = { name: 'id', type: 'long' } as const;
const first = writeParquet([id], [{ id: 1n }]);
const next = writeParquet([id, { name: 'email', type: 'string' }], [
  { id: 2n, email: 'sam@example.org' },
]);
const people: Dataset = await fromParquet([first, next], { mergeSchema: true });
console.log(people.columns);
console.log((await new Completeness('email').calculate(people)).get());
```

```text
[ 'id', 'email' ]
0.5
```

Names match regardless of case and keep their first spelling and order. Use `columns` to
choose fields and their order. Each selected name must identify a single field per file,
with the same SQL type wherever it appears, including the structure of nested values.
Deequ checks these types during discovery and reuses the footers on subsequent passes.

The row type is up to you: `readParquetFile<Order>(path)` gives a `Dataset<Order>`, and the same
goes for `readCsvFile`. Otherwise a row can have any columns.

## Transformations

Conditions and columns are written in [Spark SQL](sql.md):

```ts
import { Dataset } from 'deequ-typescript';

const orders = Dataset.fromRows([
  { id: 1, price: 2.5, amount: 4, country: 'DE' },
  { id: 2, price: 10, amount: 1, country: 'US' },
  { id: 3, price: 1.5, amount: 20, country: 'DE' },
]);
const german = orders.where("country = 'DE'").withColumn('total', 'price * amount');
console.log(await german.select('id', 'total').toRows());
console.log(await orders.selectExpr('upper(country) AS code', 'round(price) AS rounded').toRows());
```

```text
[ { id: 1, total: 10 }, { id: 3, total: 30 } ]
[
  { code: 'DE', rounded: 3 },
  { code: 'US', rounded: 10 },
  { code: 'DE', rounded: 2 }
]
```

There are also `drop`, `limit`, `cache`, `randomSplit` and `union`, which puts columns together by
their position and finds a type for the values of both sides. `selectExpr('user.*')` turns the
fields of a struct into columns.

## Time zones

Timestamps are moments in time. The `timeZone` of a dataset decides which clock SQL sees; it is UTC
by default:

```ts
import { Dataset } from 'deequ-typescript';

const rows = [{ at: new Date('2024-07-01T22:30:00Z') }];
for (const timeZone of ['UTC', 'Europe/Berlin']) {
  const data = Dataset.fromRows(rows, { timeZone });
  console.log(await data.selectExpr('CAST(at AS STRING) AS clock', 'to_date(at) AS day').toRows());
}
```

```text
[ { clock: '2024-07-01 22:30:00', day: '2024-07-01' } ]
[ { clock: '2024-07-02 00:30:00', day: '2024-07-02' } ]
```

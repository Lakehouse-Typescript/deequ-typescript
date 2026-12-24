# Data

A `Dataset` is a table with typed columns. It never changes: methods such as `where` return a new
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

Types are found by looking at all values. A `schema` says what you want instead, as SQL or as an
object:

```ts
const priced = Dataset.fromRows([{ id: 1, price: '12.50', day: '2024-05-01' }], {
  schema: { id: 'int', price: 'decimal(10,2)', day: 'date' },
});
console.log(String(priced.schema));
```

```text
id INT, price DECIMAL(10,2), day DATE
```

| Column type                          | Values in JavaScript                               |
| ------------------------------------ | -------------------------------------------------- |
| `tinyint`, `smallint`, `int`         | number                                             |
| `bigint`                             | number, or bigint beyond the safe integers         |
| `float`, `double`                    | number                                             |
| `decimal(p,s)`                       | text such as `'12.50'`; numbers and bigints go in  |
| `string`, `boolean`                  | string, boolean                                    |
| `date`                               | text such as `'2024-05-01'`; `Date` goes in        |
| `timestamp`                          | `Date`; text such as `'2024-05-01 10:00:00'` goes in |
| `timestamp_ntz`                      | text such as `'2024-05-01 10:00:00'`               |
| `binary`                             | `Uint8Array`                                       |
| `array<t>`, `map<k, v>`, `struct<…>` | array, `Map` (plain objects go in), object         |

`null` and `undefined` are both NULL.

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

The files below work the same way. A pass reads the columns that it needs; `await data.cache()`
keeps everything in memory, which is faster when there are several passes.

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

`readCsvFile` takes a file, a compressed file ending in `.gz`, or a folder as Spark writes it. With
a `schema` the file is read once less, because the types are known.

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

`fromParquet` also takes an object with a `size` and a function `read(offset, length)`, which is
all it takes to read from object storage.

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

There are also `drop`, `union`, `limit`, `cache` and `randomSplit`.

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

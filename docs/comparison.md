# Comparing datasets

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [Features](../FEATURES.md) · [Guide](../GUIDE.md)

[Rows that match](#rows-that-match) · [References](#references) · [Row counts and schemas](#row-counts-and-schemas) · [Distributions](#distributions) · [Texts that fit a schema](#texts-that-fit-a-schema)

## Rows that match

`DataSynchronization` pairs the rows of two datasets by key and compares the other columns. All
functions on this page take arrays of objects as well as datasets:

```ts
import { DataSynchronization, Dataset } from 'deequ-typescript';

const source = Dataset.fromRows([
  { id: 1, name: 'Ann', city: 'Berlin' },
  { id: 2, name: 'Bob', city: 'Hanoi' },
  { id: 3, name: 'Cem', city: 'Izmir' },
]);
const copy = Dataset.fromRows([
  { user: 1, name: 'Ann', city: 'Berlin' },
  { user: 2, name: 'Bob', city: 'Hue' },
  { user: 3, name: 'Cem', city: 'Izmir' },
]);

const match = await DataSynchronization.columnMatch(source, copy, { id: 'user' }, (r) => r >= 0.9);
console.log(match);

const rows = await DataSynchronization.columnMatchRowLevel(source, copy, { id: 'user' });
if (rows.status === 'succeeded') {
  console.log(await rows.data.where('NOT outcome').toRows());
}
```

```text
{
  status: 'failed',
  errorMessage: 'Data Synchronization Comparison Metric Value: 0.6666666666666666 does not meet the constraint requirement.',
  passedCount: 2,
  totalCount: 3
}
[ { id: 2, name: 'Bob', city: 'Hanoi', outcome: false } ]
```

The third argument maps the key columns of the first dataset to those of the second. `compCols` in
the options does the same for the columns to compare; by default all others are compared.
`passedCount` is the number of rows of the first dataset that have an equal partner.

For one-to-one reconciliation, set `strictKeys: true` to check that the keys in each dataset
stay unique after SQL type conversion. For example, when matching text IDs against integers,
`'01'` and `'1'` both become `1`. By default, each dataset checks uniqueness in its original
types. Both comparison methods and `doesDatasetMatch` accept the option.

```ts
const incoming = [{ id: '01' }, { id: '02' }];
const stored = [{ user: 1 }, { user: 2 }];
const verified = await DataSynchronization.columnMatch(
  incoming, stored, { id: 'user' }, (ratio) => ratio === 1, { strictKeys: true },
);
console.log(verified);
```

```text
{ status: 'succeeded', passedCount: 2, totalCount: 2 }
```

The status `failed` also covers input mismatches. Look in `errorMessage` for details such as
the required key column or the row count of each dataset.

The same comparison as part of a check is `doesDatasetMatch`:

```ts
import { Check, VerificationSuite } from 'deequ-typescript';

const check = new Check('error', 'the copy is up to date').doesDatasetMatch(
  copy,
  { id: 'user' },
  (ratio) => ratio >= 0.6,
  { matchColumnMappings: { city: 'city' } },
);
console.log((await new VerificationSuite().onData(source).addCheck(check).run()).status);
```

```text
success
```

## References

`ReferentialIntegrity` looks up values in another dataset:

```ts
import { ReferentialIntegrity } from 'deequ-typescript';

const orders = Dataset.fromRows([{ customer: 1 }, { customer: 2 }, { customer: 4 }, { customer: 1 }]);
console.log(
  await ReferentialIntegrity.subsetCheck(orders, ['customer'], source, ['id'], (r) => r === 1),
);
```

```text
{
  status: 'failed',
  errorMessage: 'Value: 0.75 does not meet the constraint requirement.',
  ratio: 0.75
}
```

The ratio is the share of rows whose values exist in the other dataset, here three of four.
`subsetCheckRowLevel` adds a column that says it for every row.

## Row counts and schemas

```ts
import { RowCountMatch, SchemaMatch } from 'deequ-typescript';

console.log(await RowCountMatch.matchRowCounts(source, copy, (ratio) => ratio === 1));
console.log(await SchemaMatch.matchSchema(source, copy, (ratio) => ratio === 1));
```

```text
{ status: 'succeeded', ratio: 1 }
{
  status: 'failed',
  errorMessage: '66.67% of columns passed the threshold',
  ratio: 0.6666666666666666
}
```

## Distributions

`Distance` tells how much the values of a column have changed, for example since yesterday. It
compares the metrics of `Histogram` for categories and those of `KLLSketch` for numbers:

```ts
import { AnalysisRunner, Dataset, Distance, Histogram, KLLSketch } from 'deequ-typescript';

const day = (web: number, shop: number, price: number) =>
  Dataset.fromRows([
    ...Array.from({ length: web }, (_, i) => ({ channel: 'web', price: price + (i % 50) })),
    ...Array.from({ length: shop }, (_, i) => ({ channel: 'shop', price: price + (i % 50) })),
  ]);
const [channels, prices] = [new Histogram('channel'), new KLLSketch('price')];
const metricsOf = (data: Dataset<{ channel: string; price: number }>) =>
  AnalysisRunner.onData(data).addAnalyzers([channels, prices]).run();
const yesterday = await metricsOf(day(600, 400, 10));
const today = await metricsOf(day(560, 440, 20));

const [before, after] = [yesterday, today].map((metrics) => metrics.metric(channels)!.get());
console.log(Distance.categoricalDistance(before, after, { correctForSampleSize: false }).toFixed(6));
console.log(Distance.categoricalDistance(before, after, { method: 'chi-square' }).toFixed(6));

const [cheap, dear] = [yesterday, today].map((metrics) => metrics.metric(prices)!.get());
console.log(Distance.numericalDistance(cheap, dear).toFixed(6));
```

```text
0.040000
0.010827
0.119502
```

By default the result is the largest difference between shares, less the difference that samples
of this size show by chance. With `method: 'chi-square'` it is the probability of such samples if
nothing has changed. `populationStabilityIndex` compares the counts of the same buckets in two
samples.

## Texts that fit a schema

`RowLevelSchemaValidator` splits a table of texts, such as a CSV file, into rows that fit a schema
and rows to look at. The valid rows have the types of the schema:

```ts
import { RowLevelSchema, RowLevelSchemaValidator } from 'deequ-typescript';

const schema = new RowLevelSchema()
  .withIntColumn('id', { isNullable: false, minValue: 1 })
  .withStringColumn('name', { maxLength: 10, matches: /^[A-Z]/ })
  .withTimestampColumn('joined', { mask: 'yyyy-MM-dd HH:mm:ss' });

const { validRows, invalidRows } = await RowLevelSchemaValidator.validate(
  Dataset.fromRows([
    { id: '1', name: 'Ann', joined: '2024-05-01 10:00:00' },
    { id: '2', name: 'bob', joined: '2024-05-01 11:00:00' },
    { id: 'three', name: 'Cem', joined: null },
  ]),
  schema,
);
console.log(await validRows.toRows());
console.log(await invalidRows.toRows());
```

```text
[ { id: 1, name: 'Ann', joined: 2024-05-01T10:00:00.000Z } ]
[
  { id: '2', name: 'bob', joined: '2024-05-01 11:00:00' },
  { id: 'three', name: 'Cem', joined: null }
]
```

Columns accept NULL by default. Set `isNullable: false` to require a value. `matches` takes a regular
expression of JavaScript or, as a string, one of Java.

# Comparing datasets

## Rows that match

`DataSynchronization` pairs the rows of two datasets by key and compares the other columns:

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

## Texts that fit a schema

`RowLevelSchemaValidator` splits a table of texts, such as a CSV file, into rows that fit a schema
and rows to look at. The valid rows have the types of the schema:

```ts
import { RowLevelSchema, RowLevelSchemaValidator } from 'deequ-typescript';

const schema = new RowLevelSchema()
  .withIntColumn('id', { isNullable: false, minValue: 1 })
  .withStringColumn('name', { maxLength: 10, matches: '^[A-Z]' })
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

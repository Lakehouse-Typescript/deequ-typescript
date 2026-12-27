# Deequ TypeScript — Data quality checks and profiling

Profile datasets, validate constraints, and detect anomalies with Deequ data quality checks in TypeScript. Use AWS Glue DQDL rules or build checks from suggested constraints. The batch engine supports Spark SQL in Node.js and browsers and follows [Deequ](https://github.com/awslabs/deequ), Amazon’s data quality library.

[Quick start](#quick-start) · [Features](https://github.com/Lakehouse-Typescript/deequ-typescript/blob/main/FEATURES.md) · [Overview](#what-is-inside) · [Guides](#guides) ·
[Performance](#speed) · [Numeric precision](#check-numeric-precision) · [Development](#development) · [License](#license)

## Quick start

Use Node.js 22.15 or later.

```sh
npm install deequ-typescript
```

Save this example as `items.mts` and run `node --experimental-strip-types items.mts`.
Item 3 starts with `name: null`. The report measures name completeness across all rows and again for items with views.

```ts
import { Check, Dataset, VerificationSuite } from 'deequ-typescript';

interface Item {
  id: number;
  name: string | null;
  priority: 'high' | 'low' | null;
  numViews: number;
}

const items = Dataset.fromRows<Item>([
  { id: 1, name: 'Thingy A', priority: 'high', numViews: 0 },
  { id: 2, name: 'Thingy B', priority: null, numViews: 0 },
  { id: 3, name: null, priority: 'low', numViews: 5 },
  { id: 4, name: 'Thingy D', priority: 'low', numViews: 10 },
  { id: 5, name: 'Thingy E', priority: 'high', numViews: 12 },
]);

const result = await new VerificationSuite()
  .onData(items)
  .addCheck(
    new Check('error', 'items')
      .hasSize((size) => size === 5)
      .isUnique('id')
      .isComplete('name')
      .isContainedIn('priority', ['high', 'low'])
      .hasCompleteness('name', (share) => share >= 0.9, {
        where: 'numViews > 0',
        hint: 'names come from the catalog',
      }),
  )
  .run();

console.log(result.status);
for (const { constraint, message } of result.failures) {
  console.log(`${constraint}: ${message}`);
}
```

```text
error
CompletenessConstraint(Completeness(name,None,None)): Value: 0.8 does not meet the constraint requirement!
CompletenessConstraint(Completeness(name,Some(numViews > 0),None)): Value: 0.6666666666666666 does not meet the constraint requirement! names come from the catalog
```

Four of five rows have names (80%). Among the three rows with views, two
have names (about 67%). Both checks point to item 3. Give it a name and
run the same check again to see the status change to `success`.

Use the `where` option for checks on a subset. Here it changes the denominator
for just the final check. The size, uniqueness and whole-table completeness
checks still see all five items.

The compiler knows the columns of `Item`: `isComplete('nmae')` is a type error.

The same rules in DQDL, for example from a file that is shared with AWS Glue:

```ts
import { Dataset } from 'deequ-typescript';
import { EvaluateDataQuality } from 'deequ-typescript/dqdl';

const items = [
  { id: 1, name: 'Thingy A', priority: 'high' },
  { id: 2, name: null, priority: 'low' },
];
const outcomes = await EvaluateDataQuality.process(
  Dataset.fromRows(items),
  `Rules = [
     RowCount = 2,
     IsUnique "id",
     IsComplete "name",
     ColumnValues "priority" in ["high", "low"]
   ]`,
);
for (const { rule, outcome } of outcomes) {
  console.log(outcome, String(rule));
}
```

```text
passed RowCount = 2
passed IsUnique "id"
failed IsComplete "name"
passed ColumnValues "priority" in ["high","low"]
```

## What is inside

- **Checks**: more than 50 kinds of constraints, with SQL conditions such as
  `satisfies('price * amount < 1000', 'order value')`, and outcomes for every row.
- **Metrics**: Deequ's analyzers, computed together in one pass over the data. Their states can be
  saved and merged, so that metrics of growing or partitioned data stay up to date.
- **Profiles and suggestions**: what is in each column, and which checks fit it.
- **Anomaly detection**: checks that compare a metric with its history in a repository.
- **DQDL**: rules for tables, columns, rows and other datasets, composite rules, labels and variables.
- **Comparison** of datasets: matching rows, referential integrity, row counts and schemas.
- **Data** from objects, columns, streams, CSV and Parquet, in memory or read in batches.
- **Exchange with Deequ**: metric and state files can be read by Deequ on Spark, and the other way
  round.

Names, metrics and messages are those of Deequ 2.1.0, and SQL follows Spark 3.5. Deequ's own test
cases are part of the test suite, and results are compared with the original on random data.

## Guides

- [Features](FEATURES.md)
- [Data](docs/data.md): objects, columns, streams, CSV and Parquet files, types and time zones
- [Checks](docs/checks.md): all constraints, conditions, row-level results
- [Metrics](docs/metrics.md): analyzers, states, repositories, analyzers of your own
- [Profiles and suggestions](docs/profiles.md)
- [Anomaly detection](docs/anomalies.md)
- [DQDL rules](docs/dqdl.md)
- [Comparing datasets](docs/comparison.md)
- [SQL](docs/sql.md): what conditions and queries can contain
- [Use Deequ checks across TypeScript, Scala and Python](docs/from-deequ.md)

The folder [examples](https://github.com/Lakehouse-Typescript/deequ-typescript/tree/main/examples) holds Deequ's examples as TypeScript programs.

## Speed

Each run processes 5 million rows and six columns on a four-core cloud machine. Node.js 22 and
Deequ on Spark 3.5.8 read the same Parquet files. Spark uses four threads. The table shows the
best time in seconds across several runs, with timing starting after Spark initialization.

| Work                                 | From memory | From Parquet | Deequ on Spark |
| ------------------------------------ | ----------: | -----------: | -------------: |
| 12 metrics in one pass               |         0.9 |          3.0 |            1.1 |
| E-mail pattern                       |         0.7 |          2.0 |            1.1 |
| Median and KLL sketch                |         0.8 |          1.8 |            5.0 |
| Uniqueness, entropy, distinct counts |         5.5 |          7.2 |            3.3 |
| Profile of all columns               |         3.5 |         10.1 |           93.1 |
| 7 DQDL rules                         |         1.0 |          3.2 |            0.8 |

## Handle errors

Import `DeequError` and `isDeequError` from `deequ-typescript` or
`deequ-typescript/errors`. Use `isDeequError(error, 'INVALID_SQL')` to narrow
a caught value and its `code` in TypeScript. The guard checks the error class
and the exact code.

## Development

```sh
npm install
npm test
npm run typecheck
npm run lint
npm run docs:check
```

`npm run docs:check` runs every code block of these pages and compares what it prints.

### Check numeric precision

Use consecutive long values above 2⁵³ and a 38-digit decimal to exercise
exact aggregation. The fixtures also cover signed zero, NaN and the range of
a squared double.

```sh
node --experimental-strip-types --test test/analyzers/numeric-limits.test.ts
```

## License

Apache-2.0. This package is derived from [Deequ](https://github.com/awslabs/deequ) and
[DQDL](https://github.com/awslabs/dqdl) by Amazon, Apache Spark and Breeze; see [NOTICE](NOTICE).
"Deequ" and "AWS Glue" are names of Amazon's products; this is an independent project.

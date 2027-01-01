# Metrics

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [Features](../FEATURES.md) · [Guide](../GUIDE.md)

An analyzer computes one metric. `AnalysisRunner` computes many of them together:

```ts
import {
  AnalysisRunner,
  Completeness,
  Correlation,
  Dataset,
  Entropy,
  Mean,
  Size,
} from 'deequ-typescript';

const trips = Dataset.fromRows([
  { city: 'Berlin', distance: 3.2, fare: 9.5 },
  { city: 'Berlin', distance: 7.9, fare: 19 },
  { city: 'Hanoi', distance: 5.1, fare: 4 },
  { city: null, distance: 1.4, fare: 5 },
]);
const context = await AnalysisRunner.onData(trips)
  .addAnalyzers([
    new Size(),
    new Completeness('city'),
    new Entropy('city'),
    new Correlation('distance', 'fare'),
    new Mean('fare', { where: "city = 'Berlin'" }),
  ])
  .run();

console.table(context.successMetricsAsRows());

const mean = context.metric(new Mean('fare', { where: "city = 'Berlin'" }));
console.log(mean?.get());
```

```text
┌─────────┬───────────────┬─────────────────┬─────────────────────────────────┬────────────────────┐
│ (index) │ entity        │ instance        │ name                            │ value              │
├─────────┼───────────────┼─────────────────┼─────────────────────────────────┼────────────────────┤
│ 0       │ 'Dataset'     │ '*'             │ 'Size'                          │ 4                  │
│ 1       │ 'Column'      │ 'city'          │ 'Completeness'                  │ 0.75               │
│ 2       │ 'Column'      │ 'city'          │ 'Entropy'                       │ 0.6365141682948128 │
│ 3       │ 'Multicolumn' │ 'distance,fare' │ 'Correlation'                   │ 0.7512298222800116 │
│ 4       │ 'Column'      │ 'fare'          │ "Mean (where: city = 'Berlin')" │ 14.25              │
└─────────┴───────────────┴─────────────────┴─────────────────────────────────┴────────────────────┘
14.25
```

A metric is a success with a `value` or a failure with an `error`; `get()` returns the value or
throws the error. A failed metric leaves the others as they are:

```ts
const { allMetrics } = await AnalysisRunner.onData(trips).addAnalyzer(new Mean('city')).run();
for (const metric of allMetrics) {
  console.log(metric.success ? metric.value : `${metric.error.code}: ${metric.error.message}`);
}
```

```text
WRONG_COLUMN_TYPE: Expected type of column city to be one of (ByteType,ShortType,IntegerType,LongType,FloatType,DoubleType,DecimalType), but found StringType instead!
```

## Analyzers

| Analyzer                                                               | Metric                           |
| ---------------------------------------------------------------------- | -------------------------------- |
| `Size`, `ColumnCount`, `ColumnExists`                                  | rows and columns                 |
| `Completeness`, `Compliance`, `PatternMatch`                           | shares of rows                   |
| `Uniqueness`, `Distinctness`, `UniqueValueRatio`, `CountDistinct`, `DuplicateRowCount` | how often values occur |
| `ApproxCountDistinct`                                                  | distinct values with HyperLogLog++ |
| `Minimum`, `Maximum`, `Range`, `Mean`, `Sum`, `RatioOfSums`, `ZerosCount` | numbers                       |
| `StandardDeviation`, `Variance`, `Skewness`, `Kurtosis`, `Correlation` | moments                          |
| `ApproxQuantile`, `ApproxQuantiles`, `ExactQuantile`, `InterquartileRange` | quantiles                    |
| `MinLength`, `MaxLength`                                               | lengths of texts                 |
| `Entropy`, `MutualInformation`                                         | information in nats              |
| `Histogram`, `HistogramBinned`, `KLLSketch`, `DataType`                | distributions                    |
| `CustomSql`, `CustomAggregator`, `DatasetMatchAnalyzer`                | your own numbers                 |

Most of them take a `where` condition in their options.

`ApproxQuantile`, `ApproxQuantiles` and SQL's `percentile_approx` and `approx_percentile`
skip NULLs and count NaNs. They sort `-0` before `+0` and NaN after positive infinity,
including when merging partitions. For example, the approximate median of `[7, NaN]` is 7.

## States: metrics of growing data

A metric is computed from a state that can be merged. Save the states of each part of the data, and
combine them to compute metrics for the whole dataset in one pass over the saved states.

```ts
import { AnalysisRunner, Dataset, InMemoryStateProvider, Mean, Uniqueness } from 'deequ-typescript';

const analyzers = [new Mean('price'), new Uniqueness('id')];
const monday = Dataset.fromRows([{ id: 1, price: 10 }, { id: 2, price: 20 }]);
const tuesday = Dataset.fromRows([{ id: 2, price: 60 }]);

const states = new InMemoryStateProvider();
await AnalysisRunner.onData(monday).addAnalyzers(analyzers).saveStatesWith(states).run();

const both = await AnalysisRunner.onData(tuesday)
  .addAnalyzers(analyzers)
  .aggregateWith(states)
  .run();
console.log(both.metric(analyzers[0])?.get(), both.metric(analyzers[1])?.get());
```

```text
30 0.3333333333333333
```

An empty provider starts a new series. If only some requested states exist, `aggregateWith`
throws `MISSING_STATES` before updating the provider. Use
`aggregateWith(states, { allowMissingStates: true })` to deliberately combine metrics that cover
different periods.

With one provider for each partition, `AnalysisRunner.runOnAggregatedStates(schema, analyzers,
providers)` merges all of them, and `new VerificationSuite().runOnAggregatedStates(schema, checks,
providers)` evaluates checks on the result. When a partition changes, only its states are computed
again. Each partition must supply every requested state. Analyzers that share frequencies need
only one copy of that state per partition. Schema checks work directly from the schema. With
`allowMissingStates: true`, different metrics may cover different subsets of the partitions.

A partition can contribute to a metric even when its individual result is undefined. For example,
`RatioOfSums` keeps a sum from either column until both are available. For `Compliance`, rows
with a NULL predicate count towards the total. Two NULLs followed by one true give a share of
1/3. If every predicate is NULL the metric still fails with `EMPTY_STATE`.

`InMemoryStateProvider` keeps integer and decimal sums exact across partitions. The final
metrics are JavaScript numbers. `FileSystemStateProvider` from `deequ-typescript/node` uses
Deequ's file format, which rounds totals to double precision. Keep `RatioOfSums` and
standalone `Compliance` states with all-NULL predicates in memory. To save a combined
`Compliance` state, merge it with a state that contains at least one true or false predicate.

### Upgrading saved checks

If you saved approximate quantile states for data with NaNs or a mix of `-0` and `+0`,
recompute them from the original partitions. Older states may have lost the minimum or
stored samples out of order.

Frequency analyzers keep a column named `last, first` separate from the pair `['last', 'first']`.
Pattern checks also track the regular expression engine and its flags. Use a Java pattern string
such as `'^.$'` to share state with Scala, or a JavaScript expression such as `/^.$/u` to use
JavaScript's Unicode matching rules.

JavaScript regular expressions and frequency checks on empty or comma-containing column names
use new state filenames. The same applies to pattern checks on comma-containing names and Java
patterns containing the filter separator `,Some(`. When upgrading, replay the original partitions with a
fresh state prefix and save the new metrics under a fresh result key. This also refreshes any
checks that previously shared a result because their display names matched.

## Repositories: metrics over time

```ts
import { Check, Dataset, InMemoryMetricsRepository, VerificationSuite } from 'deequ-typescript';

const repository = new InMemoryMetricsRepository();
for (const [day, names] of [
  ['2024-05-01', ['Ann', 'Bob']],
  ['2024-05-02', ['Ann', null, 'Cem', 'Dee']],
] as const) {
  await new VerificationSuite()
    .onData(Dataset.fromRows(names.map((name) => ({ name })), { schema: 'name string' }))
    .addCheck(new Check('error', 'people').isComplete('name'))
    .useRepository(repository)
    .saveOrAppendResult({ dataSetDate: Date.parse(day), tags: { source: 'crm' } })
    .run();
}
const rows = await repository
  .load()
  .withTagValues({ source: 'crm' })
  .after(Date.parse('2024-05-02'))
  .getSuccessMetricsAsRows();
console.log(rows);
```

```text
[
  {
    entity: 'Column',
    instance: 'name',
    name: 'Completeness',
    value: 0.75,
    dataset_date: 1714608000000,
    source: 'crm'
  }
]
```

`FileSystemMetricsRepository` from `deequ-typescript/node` keeps the results in a JSON file in
Deequ's format, which covers the metrics that Deequ stores. For a database, implement
`MetricsRepository` with its three methods `save`, `loadByKey` and `load`; an optional `append` merges
results in one step when several runs end at the same time. `serializeAnalysisResults` and
`deserializeAnalysisResults` turn results into text and back.

`reuseExistingResultsForKey(key)` takes metrics from the repository that are already there. The
history of a metric is also what [anomaly detection](anomalies.md) looks at.

## A metric of your own

`CustomSql` takes a query that returns one number. The data is the table `primary`, and other
datasets can be joined:

```ts
import {
  AggregatedMetricState,
  AnalysisRunner,
  CustomAggregator,
  CustomSql,
  Dataset,
} from 'deequ-typescript';

const visits = Dataset.fromRows([
  { page: 'home', seconds: 12 },
  { page: 'docs', seconds: 48 },
  { page: 'home', seconds: 20 },
]);
const pages = [{ page: 'home' }, { page: 'docs' }, { page: 'blog' }];

const unseen = new CustomSql(
  'SELECT count(*) FROM pages WHERE page NOT IN (SELECT page FROM primary)',
  { tables: { pages }, disambiguator: 'pages without visits' },
);
console.log((await unseen.calculate(visits)).get());
```

```text
1
```

`CustomAggregator` reports several shares at once. Its function gets the dataset and returns counts
and the total:

```ts
const timePerPage = new CustomAggregator<{ page: string; seconds: number }>(async (data) => {
  const counts: Record<string, number> = {};
  let total = 0;
  for (const { page, seconds } of await data.toRows()) {
    counts[page] = (counts[page] ?? 0) + seconds;
    total += seconds;
  }
  return new AggregatedMetricState(counts, total);
}, 'TimePerPage', 'page');

const seen = await AnalysisRunner.onData(visits).addAnalyzer(timePerPage).run();
console.log(seen.metric(timePerPage)?.get());
```

```text
Map(2) { 'home' => 0.4, 'docs' => 0.6 }
```

For anything else, extend `Analyzer`: `computeStateFrom` turns data into a state,
`computeMetricFrom` turns a state into a metric, and the `sum` of two states is what makes a metric
mergeable.

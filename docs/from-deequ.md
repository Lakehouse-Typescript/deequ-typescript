# Use Deequ checks across TypeScript, Scala and Python

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [Features](../FEATURES.md) · [Guide](../GUIDE.md)

Classes, methods and metrics have the names that you know. Overloads and `Option` arguments of Scala
have become objects with named options, and results are promises.

```scala
VerificationSuite()
  .onData(df)
  .addCheck(
    Check(CheckLevel.Error, "items")
      .hasSize(_ == 5)
      .isComplete("name").where("id > 2")
      .hasCompleteness("name", _ >= 0.8, Some("from the catalog"))
      .isContainedIn("priority", Array("high", "low")))
  .run()
```

```ts
import { Check, Dataset, VerificationSuite } from 'deequ-typescript';

const items = Dataset.fromRows([
  { id: 1, name: 'A', priority: 'high' },
  { id: 2, name: null, priority: 'low' },
  { id: 3, name: 'C', priority: 'low' },
  { id: 4, name: 'D', priority: 'high' },
  { id: 5, name: 'E', priority: 'low' },
]);

const { status } = await new VerificationSuite()
  .onData(items)
  .addCheck(
    new Check('error', 'items')
      .hasSize((size) => size === 5)
      .isComplete('name', { where: 'id > 2' })
      .hasCompleteness('name', (share) => share >= 0.8, { hint: 'from the catalog' })
      .isContainedIn('priority', ['high', 'low']),
  )
  .run();
console.log(status);
```

```text
success
```

| Scala                                                | TypeScript                                              |
| ---------------------------------------------------- | ------------------------------------------------------- |
| `CheckLevel.Error`, `CheckStatus.Warning`            | `'error'`, `'warning'`                                  |
| `ConstrainableDataTypes.Integral`                    | `'integral'`                                            |
| `Mean("price", where = Some("id > 2"))`              | `new Mean('price', { where: 'id > 2' })`                |
| `Uniqueness(Seq("a", "b"))`                          | `new Uniqueness(['a', 'b'])`                            |
| `context.metric(Mean("price")).get.value.get`        | `context.metric(new Mean('price'))?.get()`              |
| `Success(value)`, `Failure(exception)`               | `{ success: true, value }`, `{ success: false, error }` |
| `successMetricsAsDataFrame(spark, context)`          | `context.successMetricsAsRows()`                        |
| `VerificationResult.rowLevelResultsAsDataFrame(...)` | `result.rowLevelResultsAsDataset(data)`                 |
| `spark.read.option("header", true).csv(path)`          | `await readCsvFile(path)`                               |
| `spark.read.parquet(path)`                           | `await readParquetFile(path)`                           |
| `ResultKey(time, Map("tag" -> "value"))`             | `{ dataSetDate: time, tags: { tag: 'value' } }`         |
| `HdfsStateProvider(spark, path)`                     | `new FileSystemStateProvider(path)`                     |
| `FileSystemMetricsRepository(spark, path)`           | `new FileSystemMetricsRepository(path)`                 |
| `HoltWinters(MetricInterval.Daily, SeriesSeasonality.Weekly)` | `new HoltWinters({ metricsInterval: 'daily', seriesSeasonality: 'weekly' })` |
| `RateOfChangeStrategy(...)`                          | `new AbsoluteChangeStrategy({ ... })`                   |
| `withKLLProfiling().setKLLParameters(Some(parameters))` | `withKLLProfiling(parameters)`                       |
| `Distance.numericalDistance(sketch1, sketch2)`       | `Distance.numericalDistance(metric1.get(), metric2.get())` |
| exceptions such as `NoSuchColumnException`           | `DeequError` with a `code` such as `'NO_SUCH_COLUMN'`   |

## Files

The two libraries read each other's files:

- **Metrics**: `FileSystemMetricsRepository` reads and writes Deequ's JSON.
- **States**: `FileSystemStateProvider` uses the binary formats and file names of
  `HdfsStateProvider`, so a job on Spark can save states of big partitions and a Node.js service can
  merge them. States of grouping analyzers are Parquet files and need `parquet-typescript`.
- **Rulesets**: DQDL text is the same everywhere, and `Range`, `InterquartileRange`, `Skewness`,
  `Kurtosis` and `ZerosCount` are rules as well.

## Refinements

Values, names and messages follow Deequ 2.1.0. In some places this package goes a step further:

- **Each constraint stands on its own.** A syntax or type error applies to its own constraint.
  Evaluation continues for all the others.
- **`where` works everywhere**, also when a single grouping analyzer is computed. Saved states are
  kept apart by it, histograms and data types give shares of the selected rows, and an empty selection
  has size 0. A `where` in the options and a `.where()` behind it both apply.
- **Profiles cover every type**, including lists, maps, structs, dates, timestamps and `tinyint`.
- **Suggestions describe the data.** `HasMean` suggests the mean and `HasMaxLength` shows the
  length; value lists are quoted properly and hold next to NULLs. The default rule set is
  `Rules.DEFAULT`.
- **Comparisons compare values**, as SQL does. They support columns with different names and tables
  that consist of keys only, and explain any differences in the input schemas. `subsetCheck` gives the
  share of rows with a match, `columnMatch` counts rows with a partner.
- **Anomaly checks explain themselves**: the message ends with what the strategy found. A deviation
  factor of null leaves a side open, and Holt-Winters looks past rounding errors.
- **Row-level results** also cover constraints that count duplicates, metrics that come from a
  repository and filters with empty results. Two checks with the same description are combined.
- **DQDL rules** always have an outcome. Thresholds apply to all conditions of `ColumnValues`,
  `IsPrimaryKey` checks completeness for every column of the key, and messages use symbols such as
  `>=`. A mistake in a ruleset comes with its line and column.
- **Row-level schemas** accept NULL in a nullable column that has a minimum, keep fractions of
  seconds and take regular expressions of JavaScript.
- **CSV files are read strictly.** The reader matches columns by name and reports each type
  mismatch with its line and column. Choose `mode: 'permissive'` to read that value as NULL,
  as Spark does. Whole numbers beyond 64 bits keep all their digits.
- **SQL** reads the doubled quote in `'O''Brien'` as a quote. `rand(42)` gives the same rows in every
  pass over the data, regular expressions such as `(a+)+b` finish on every text, and casts to and
  from intervals return NULL on a type mismatch, like other casts.
- **States** of a column whose type has changed keep all values, sums of `bigint` columns grow
  beyond 64 bits, and `runOnAggregatedStates` asks for a state from every provider.
- **Fields of nested objects** such as `address.city` can be checked like columns, and an unknown
  column comes with the name that was probably meant.
- **`isContainedIn`** with an empty list allows only NULL.
- **`CustomSql`** can read other datasets with `tables`.
- **Results are the same in every run**, including the order of ties and the data behind
  `isCheckApplicableToData`.

Sums of floating-point numbers and quantile sketches depend on the order of the rows, so their last
digits can vary as they do between two runs on Spark. `sin`, `cos` and `tan` are those of JavaScript
and can have another last digit.

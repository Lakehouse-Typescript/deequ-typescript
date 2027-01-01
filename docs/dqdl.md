# DQDL rules

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [Features](../FEATURES.md) · [Guide](../GUIDE.md)

DQDL, the Data Quality Definition Language, is what AWS Glue Data Quality uses. Rulesets are plain
text, so they can live next to the data and be shared with Glue.

```ts
import { Dataset } from 'deequ-typescript';
import { EvaluateDataQuality, ruleOutcomesAsRows } from 'deequ-typescript/dqdl';

const orders = Dataset.fromRows([
  { id: 1, customer: 7, status: 'open', price: 10 },
  { id: 2, customer: 8, status: 'paid', price: 250 },
  { id: 3, customer: 9, status: 'lost', price: 30 },
]);
const customers = [{ id: 7 }, { id: 8 }];

const outcomes = await EvaluateDataQuality.process(
  orders,
  `Rules = [
     IsPrimaryKey "id",
     ColumnValues "status" in ["open", "paid"] with threshold >= 0.6,
     Mean "price" between 5 and 50,
     ReferentialIntegrity "customer" "customers.id" >= 0.9,
     (RowCount > 0) and (IsComplete "price")
   ]`,
  { additionalDataSources: { customers } },
);
for (const { rule, outcome, failureReason = '' } of outcomes) {
  console.log(outcome, String(rule), failureReason);
}
```

```text
passed IsPrimaryKey "id" 
passed ColumnValues "status" in ["open","paid"] with threshold >= 0.6 
failed Mean "price" between 5 and 50 Value: 96.66666666666667 does not meet the constraint requirement!
failed ReferentialIntegrity "customer" "customers.id" >= 0.9 Value: 0.6666666666666666 does not meet the constraint requirement.
passed (RowCount > 0) AND (IsComplete "price")
```

Outcomes follow the order of the ruleset. Each rule reports its own result, including a
`failed` status and a reason for evaluation errors such as an unknown column. `evaluatedMetrics` holds the
numbers behind an outcome, and `ruleOutcomesAsRows` gives the table that Glue shows:

```ts
console.log(ruleOutcomesAsRows(outcomes)[2]);
```

```text
{
  Rule: 'Mean "price" between 5 and 50',
  Outcome: 'Failed',
  FailureReason: 'Value: 96.66666666666667 does not meet the constraint requirement!',
  EvaluatedMetrics: { 'Column.price.Mean': 96.66666666666667 }
}
```

## Outcomes for single rows

```ts
const { rowLevelOutcomes } = await EvaluateDataQuality.processRows(
  orders,
  'Rules = [ ColumnValues "status" in ["open", "paid"], ColumnValues "price" < 100, RowCount > 2 ]',
);
console.log((await rowLevelOutcomes.toRows())[1]);
```

```text
{
  id: 2,
  customer: 8,
  status: 'paid',
  price: 250,
  DataQualityRulesPass: [ 'ColumnValues "status" in ["open","paid"]' ],
  DataQualityRulesFail: [ 'ColumnValues "price" < 100' ],
  DataQualityRulesSkip: [ 'RowCount > 2' ],
  DataQualityEvaluationResult: 'Failed'
}
```

`DataQualityRulesSkip` has the rules that judge the data as a whole. If the data already has columns
with one of these four names, the outcomes replace them.

## Rules

| Rules                                                                 | About                          |
| --------------------------------------------------------------------- | ------------------------------ |
| `RowCount`, `ColumnCount`, `DuplicateRowCount`                        | size                           |
| `ColumnExists`, `ColumnNamesMatchPattern`, `ColumnDataType`           | columns and their types        |
| `IsComplete`, `Completeness`                                          | missing values                 |
| `IsUnique`, `Uniqueness`, `IsPrimaryKey`, `UniqueValueRatio`, `DistinctValuesCount` | uniqueness       |
| `ColumnValues`, `ColumnLength`                                        | single values                  |
| `Mean`, `Sum`, `StandardDeviation`, `Variance`, `Entropy`, `ColumnCorrelation` | statistics            |
| `Range`, `InterquartileRange`, `Skewness`, `Kurtosis`, `ZerosCount`   | additional descriptive statistics |
| `DataFreshness`                                                       | the age of dates               |
| `CustomSql`                                                           | a query over the table `primary` |
| `RowCountMatch`, `SchemaMatch`, `ReferentialIntegrity`, `DatasetMatch`, `AggregateMatch` | other datasets |

Rules can be combined with `and` and `or`, limited with `where "..."`, labelled with
`labels = [...]`, and loosened with `with threshold`. Each of the combined rules stands in
parentheses, as in `(IsUnique "a") and (IsUnique "b")`. Rulesets can declare variables and default
labels.

**Exact numbers.** Use `bigint` for 64-bit IDs and decimal strings with a `DECIMAL` schema for
amounts. Write the digits directly in the rule. For example,
`ColumnValues "id" = 9007199254740993` matches that ID alone, even when the preceding ID is
also present. Comparisons, lists and ranges use the same precision for row outcomes and
`with threshold`. The `Minimum` and `Maximum` metrics report JavaScript numbers, which can round
large values. The rule evaluates the original values.

**Dates.** Date conditions compare calendar days. The time of day is ignored and
`now()` is the day of the evaluation in UTC. In a list of dates, a text such as `"10:30"` means a
time of today, so it stands for today as well. `CustomSql` can compare times.

**Missing values** count toward the total row count for `between 0 and 10`. Only values in
the range contribute to the passing count. Use `where "price is not null"` to evaluate populated rows.

**Other datasets** can have any name but `primary`, which stands for the data itself.

### Rules that use files or prior runs

The parser reads and writes every rule. The following checks require additional inputs.

- `FileFreshness`, `FileMatch`, `FileSize` and `FileUniqueness` look at files in S3.
- `DetectAnomalies`, and functions as in `RowCount > avg(last(3))`, need the results of earlier
  runs. [Anomaly checks](anomalies.md) do that with a repository.

The dataset evaluator marks these rules as failed and explains why in `failureReason`.
Pass named datasets in `additionalDataSources`. The evaluator skips the `Analyzers`,
`Metadata` and `DataSources` sections.

## Reading and writing rulesets

`DQDLParser` reads rulesets, and `String(ruleset)` writes them back:

```ts
import { DQDLParser } from 'deequ-typescript/dqdl';

const ruleset = new DQDLParser().parse(`
  allowed = ["open", "paid"]
  Rules = [
    ColumnValues "status" in $allowed labels = ["team" = "sales"],
    Completeness "price" > 0.95 where "status = 'paid'"
  ]
`);
for (const { ruleType, parameters, condition } of ruleset.rules) {
  console.log(ruleType, parameters, String(condition));
}
console.log(String(ruleset));
```

```text
ColumnValues { TargetColumn: 'status' } in $allowed
Completeness { TargetColumn: 'price' } > 0.95
allowed = ["open", "paid"]

Rules = [
    ColumnValues "status" in $allowed labels=["team"="sales"],
    Completeness "price" > 0.95 where "status = 'paid'"
]
```

Syntax errors identify the exact line and column to edit.

```ts
try {
  new DQDLParser().parse('Rules = [\n  RowCount > 1,\n  IsUniqe "id"\n]');
} catch (error) {
  console.log((error as Error).message);
}
```

```text
Parsing Error: line 3:2 There is no rule type 'IsUniqe'. Did you mean 'IsUnique'?
```

Rules can also be built in code. `EvaluateDataQuality` takes a `DQRuleset` or an array of rules in
place of a text, and their text can be read again:

```ts
import { DQRule, NumberBasedCondition } from 'deequ-typescript/dqdl';

const rules = ['id', 'price'].map(
  (name) =>
    new DQRule('Completeness', {
      parameters: { TargetColumn: name },
      condition: new NumberBasedCondition('>', [0.95]),
    }),
);
for (const { rule, outcome } of await EvaluateDataQuality.process(orders, rules)) {
  console.log(outcome, String(rule));
}
```

```text
passed Completeness "id" > 0.95
passed Completeness "price" > 0.95
```

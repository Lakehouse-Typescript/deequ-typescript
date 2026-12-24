# DQDL rules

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

There is one outcome for each rule, in the order of the ruleset. A rule that cannot be evaluated,
for example because a column does not exist, has failed and says why. `evaluatedMetrics` holds the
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

## Rules

| Rules                                                                 | About                          |
| --------------------------------------------------------------------- | ------------------------------ |
| `RowCount`, `ColumnCount`, `DuplicateRowCount`                        | size                           |
| `ColumnExists`, `ColumnNamesMatchPattern`, `ColumnDataType`           | columns and their types        |
| `IsComplete`, `Completeness`                                          | missing values                 |
| `IsUnique`, `Uniqueness`, `IsPrimaryKey`, `UniqueValueRatio`, `DistinctValuesCount` | uniqueness       |
| `ColumnValues`, `ColumnLength`                                        | single values                  |
| `Mean`, `Sum`, `StandardDeviation`, `Variance`, `Entropy`, `ColumnCorrelation` | statistics            |
| `DataFreshness`                                                       | the age of dates               |
| `CustomSql`                                                           | a query over the table `primary` |
| `RowCountMatch`, `SchemaMatch`, `ReferentialIntegrity`, `DatasetMatch`, `AggregateMatch` | other datasets |

Rules can be combined with `and` and `or`, limited with `where "..."`, labelled with
`labels = [...]`, and loosened with `with threshold`. Rulesets can declare variables, default labels,
analyzers and metadata.

## Reading and writing rulesets

`DQDLParser` reads every ruleset of the language, including the file and anomaly rules of Glue, and
`String(ruleset)` writes it back:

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

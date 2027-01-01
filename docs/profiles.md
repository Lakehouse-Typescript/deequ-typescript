# Profiles and suggestions

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [Features](../FEATURES.md) · [Guide](../GUIDE.md)

## Column profiles

`ColumnProfilerRunner` finds out what is in the columns of a dataset. Texts that look like numbers
or booleans get statistics as well, which makes it a good start with raw data:

```ts
import { ColumnProfilerRunner, Dataset } from 'deequ-typescript';

const shipments = Dataset.fromRows([
  { item: 'chair', weight: '4.5', status: 'sent', signed: 'true' },
  { item: 'table', weight: '12', status: 'sent', signed: null },
  { item: 'lamp', weight: '1.25', status: 'open', signed: 'false' },
  { item: 'shelf', weight: null, status: 'sent', signed: 'true' },
]);
const { profiles, numRecords } = await new ColumnProfilerRunner().onData(shipments).run();

console.log(numRecords);
for (const { column, dataType, completeness, approximateNumDistinctValues } of profiles.values()) {
  console.log(column, dataType, completeness, approximateNumDistinctValues);
}
const weight = profiles.get('weight');
if (weight?.kind === 'numeric') {
  console.log(weight.minimum, weight.maximum, weight.mean);
}
console.log(profiles.get('status')?.histogram?.values);
```

```text
4
item string 1 4
weight fractional 0.75 3
status string 1 2
signed boolean 0.75 2
1.25 12 5.916666666666667
Map(2) {
  'sent' => { absolute: 3, ratio: 0.75 },
  'open' => { absolute: 1, ratio: 0.25 }
}
```

The `dataType` is `integral`, `fractional`, `boolean`, `string`, `date`, `timestamp` or `unknown`,
where `unknown` stands for binary data, nested values and texts that are all NULL. Every column gets
its completeness and number of distinct values, so lists, maps and structs have a profile too.

The runner has options for the rest:

- `restrictToColumns(['weight'])` limits the work to some columns.
- `withLowCardinalityHistogramThreshold(20)` sets up to how many distinct values a column gets a
  histogram; the default is 120.
- `withKLLProfiling()` adds KLL sketches and percentiles; `withKLLProfiling({ sketchSize: 4096 })`
  makes them more precise.
- `setPredefinedTypes({ weight: 'fractional' })` states types that are known.
- `useRepository`, `reuseExistingResultsForKey` and `saveOrAppendResult` work as for
  [metrics](metrics.md).

`profilesAsJson()` of the result writes Deequ's JSON, which calls dates `Unknown` and timestamps
`String`.

## Suggested constraints

`ConstraintSuggestionRunner` profiles the data and derives constraints that it satisfies:

```ts
import { ConstraintSuggestionRunner } from 'deequ-typescript';

const suggestions = await new ConstraintSuggestionRunner().onData(shipments).run();

for (const { description, codeForConstraint } of suggestions.allSuggestions) {
  console.log(`${description}\n  ${codeForConstraint}`);
}
```

```text
'item' is not null
  .isComplete("item")
'weight' has less than 68% missing values
  .hasCompleteness("weight", (value) => value >= 0.32, { hint: "It should be above 0.32!" })
'weight' has type Numeric
  .hasDataType("weight", "numeric")
'weight' has no negative values
  .isNonNegative("weight")
'status' is not null
  .isComplete("status")
'signed' has less than 68% missing values
  .hasCompleteness("signed", (value) => value >= 0.32, { hint: "It should be above 0.32!" })
'signed' has type Boolean
  .hasDataType("signed", "boolean")
```

Each suggestion has the `constraint` itself, which can go right into a check:

```ts
import { Check, VerificationSuite } from 'deequ-typescript';

const constraints = suggestions.allSuggestions.map(({ constraint }) => constraint);
const check = new Check('warning', 'suggested', constraints);
const { status } = await new VerificationSuite().onData(shipments).addCheck(check).run();
console.log(status);
```

```text
success
```

The run applies `Rules.DEFAULT` unless `addConstraintRules` names others, for example
`addConstraintRules(Rules.EXTENDED)`:

| Rule set              | Suggests                                                              |
| --------------------- | --------------------------------------------------------------------- |
| `Rules.DEFAULT`       | completeness, types, value lists, non-negative numbers                |
| `Rules.STRING`        | minimum and maximum lengths                                           |
| `Rules.NUMERICAL`     | minimum, maximum, mean and standard deviation                         |
| `Rules.COMMON`        | uniqueness                                                            |
| `Rules.EXTENDED`      | all of them                                                           |

A rule of your own extends `ConstraintRule` with `shouldBeApplied` and `candidate`.

`useTrainTestSplitWithTestsetRatio(0.1)` derives the constraints from 90 % of the rows and tries
them on the rest; `verificationResult` then tells how they did. The options of the profiler, such as
`restrictToColumns` and `useRepository`, work here as well.

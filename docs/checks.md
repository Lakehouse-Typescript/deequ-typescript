# Checks

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [Features](../FEATURES.md) · [Guide](../GUIDE.md)

[Constraints](#constraints) · [Outcomes for single rows](#outcomes-for-single-rows) · [Which checks fit a dataset](#which-checks-fit-a-dataset) · [Define constraints before loading data](#define-constraints-before-loading-data)

A `Check` has a level, a description and constraints. `VerificationSuite` finds out which metrics
the constraints need, computes them together and evaluates the constraints.

```ts
import { Check, Dataset, VerificationSuite } from 'deequ-typescript';

interface Order {
  id: number;
  status: 'open' | 'paid' | null;
  price: number;
  discount: number;
  email: string | null;
}

const orders = Dataset.fromRows<Order>([
  { id: 1, status: 'open', price: 10, discount: 0, email: 'ann@example.com' },
  { id: 2, status: 'paid', price: 25, discount: 5, email: 'bob@example.com' },
  { id: 3, status: 'paid', price: 8, discount: 9, email: 'not an address' },
  { id: 4, status: null, price: 12, discount: 0, email: null },
]);

const check = new Check('error', 'orders')
  .isPrimaryKey('id')
  .hasCompleteness('status', (share) => share >= 0.7)
  .isLessThanOrEqualTo('discount', 'price')
  .containsEmail('email', (share) => share >= 0.9, { where: 'email IS NOT NULL' })
  .satisfies("status <> 'paid' OR price > 0", 'paid orders have a price');

const result = await new VerificationSuite().onData(orders).addCheck(check).run();
for (const { status, constraint, message = '' } of result.checkResults.get(check)!.constraintResults) {
  console.log(status, String(constraint), message);
}
```

```text
success UniquenessConstraint(Uniqueness(List(id),None,None)) 
success CompletenessConstraint(Completeness(status,None,None)) 
failure ComplianceConstraint(Compliance(discount is less than or equal to price,discount <= price,None,List(discount, price),None)) Value: 0.75 does not meet the constraint requirement!
failure containsEmail(email) Value: 0.6666666666666666 does not meet the constraint requirement!
success ComplianceConstraint(Compliance(paid orders have a price,status <> 'paid' OR price > 0,None,List(),None))
```

- `result.status` is `'success'`, `'warning'` or `'error'`, the worst status of all checks. A
  failed check has the status of its level.
- `result.failures` holds the constraints that failed, each with its `check`.
- `result.checkResults` maps each check to its results.
- `checkResultsAsRows()`, `checkResultsAsJson()`, `successMetricsAsRows()` and
  `successMetricsAsJson()` give tables in Deequ's format.
- `result.openLineageAssertions()` gives one assertion per constraint for the OpenLineage
  `dataQualityAssertions` input facet. Pass a list of checks to select their results.
  Each assertion keeps the check level as severity. A verdict produces `pass` or `fail`, and an
  evaluation error produces `error`. A filter that leaves the assertion with zero observations
  reports `skip` while the local check remains successful. A measured zero is a real value.
- `console.log(result)` and `JSON.stringify(result)` show the status, every constraint and all
  metrics.

For OpenLineage, `actual` contains the scalar passed to the assertion as text, including counts
picked from a histogram. The description carries the constraint message. Checks on different
columns can share a name. Checks that share both a name and a column use the metric name and,
for repeated metrics, a sequence number. Selecting a subset keeps the same case names.

With `data-contracts-typescript`, pass `assertions: result.openLineageAssertions()` in the
options to `toOpenLineage` to include these checks alongside the contract rules for one snapshot.

An assertion is a function of the metric that returns a boolean. Constraints like `isComplete` that
come with an assertion of their own accept another one as well.

## Constraints

Every constraint takes an options object at the end. `where` limits it to some rows, which can also
be written behind it as in Deequ: `.isComplete('email').where("status = 'paid'")`. `hint` is added to
the message of a failure.

| Size and shape                               | Holds when                                              |
| -------------------------------------------- | ------------------------------------------------------- |
| `hasSize(f)`                                 | the number of rows satisfies `f`                        |
| `hasColumnCount(f)`, `hasColumn(name)`       | the columns are as expected                             |

| Missing values                               |                                                         |
| -------------------------------------------- | ------------------------------------------------------- |
| `isComplete(c)`, `hasCompleteness(c, f)`     | all rows, or a share of them, have a value              |
| `areComplete(cs)`, `haveCompleteness(cs, f)` | rows have values in all of these columns                |
| `areAnyComplete(cs)`, `haveAnyCompleteness(cs, f)` | rows have a value in at least one of the columns  |

| Uniqueness                                   |                                                         |
| -------------------------------------------- | ------------------------------------------------------- |
| `isUnique(c)`, `areUnique(cs)`, `hasUniqueness(cs, f)` | values occur exactly once                     |
| `isPrimaryKey(cs)`                           | unique keys. Add `areComplete(cs)` to require every part |
| `hasDistinctness(cs, f)`                     | distinct values, relative to all rows                   |
| `hasUniqueValueRatio(cs, f)`                 | values that occur once, relative to distinct values     |
| `hasDuplicateRowCount(cs, f)`                | the number of rows that occur more than once            |
| `hasNumberOfDistinctValues(c, f)`, `hasApproxCountDistinct(c, f)` | exact and fast approximate counts  |

| Values                                       |                                                         |
| -------------------------------------------- | ------------------------------------------------------- |
| `isContainedIn(c, values)`, `isContainedIn(c, { lowerBound, upperBound })` | values are in a list or within bounds |
| `isNonNegative(c)`, `isPositive(c)`          | numbers are at least, or above, zero                    |
| `isLessThan(a, b)`, `isLessThanOrEqualTo(a, b)`, `isGreaterThan(a, b)`, `isGreaterThanOrEqualTo(a, b)` | two columns compare as stated in each row |
| `satisfies(condition, name, f)`              | an SQL condition is true                                |
| `hasPattern(c, pattern, f)`                  | texts match a regular expression                        |
| `containsEmail(c)`, `containsURL(c)`, `containsCreditCardNumber(c)`, `containsSocialSecurityNumber(c)` | texts look like it |
| `hasDataType(c, type, f)`                    | texts can be read as a type                             |
| `customSql(query, f)`                        | the single number that a query returns satisfies `f`    |

| Statistics                                   |                                                         |
| -------------------------------------------- | ------------------------------------------------------- |
| `hasMin`, `hasMax`, `hasRange`, `hasMean`, `hasSum`, `hasStandardDeviation`, `hasVariance`, `hasSkewness`, `hasKurtosis`, `hasZerosCount` | statistics of a numeric column |
| `hasMinLength(c, f)`, `hasMaxLength(c, f)`   | the length of texts                                     |
| `hasApproxQuantile(c, q, f)`, `hasExactQuantile(c, q, f)`, `hasInterquartileRange(c, f)` | quantiles   |
| `hasEntropy(c, f)`, `hasMutualInformation(a, b, f)`, `hasCorrelation(a, b, f)` | information and correlation |
| `hasHistogramValues(c, f)`, `hasHistogramBinnedValues(c, f)`, `kllSketchSatisfies(c, f)` | the distribution of values |

`doesDatasetMatch` compares with another dataset; see [Comparing datasets](comparison.md).

Uniqueness, distinctness and entropy look at the rows with a value in at least one of the columns, and
pattern checks count NULL as a nonmatch.

A column can be a field of a nested object, such as `isComplete('address.city')`. Names with spaces,
dots or other special characters work as they are; in [SQL conditions](sql.md) they stand in
backticks.

## Outcomes for single rows

```ts
const rows = await result.rowLevelResultsAsDataset(orders);
console.log(await rows.select('id', 'orders').toRows());
```

```text
[
  { id: 1, orders: true },
  { id: 2, orders: true },
  { id: 3, orders: false },
  { id: 4, orders: false }
]
```

Each check adds a boolean column. A row gets `true` when it satisfies every row-level constraint.
Dataset-wide constraints such as `hasSize` contribute to the overall result separately.
A constraint evaluation error, such as a column type mismatch, gives every row `false`.
Use `filteredRow` for rows outside the `where` selection and `nullBehavior` for NULL values.

## Which checks fit a dataset

`isCheckApplicableToData` tells from the columns alone whether a check can be evaluated, before
there is any data:

```ts
const applicability = await new VerificationSuite().isCheckApplicableToData(
  new Check('error', 'typo').isComplete('statuss').hasMean('email', (mean) => mean > 0),
  'id int, status string, price double, discount double, email string',
);
for (const { name, error } of applicability.failures) {
  console.log(`${name}: ${error.message}`);
}
```

```text
CompletenessConstraint(Completeness(statuss,None,None)): Input data does not include column statuss! Did you mean status?
MeanConstraint(Mean(email,None)): Expected type of column email to be one of (ByteType,ShortType,IntegerType,LongType,FloatType,DoubleType,DecimalType), but found StringType instead!
```

## Define constraints before loading data

Checks can be written before the rows are known. The compiler collects the columns that a check
reads and compares them when the check meets its data:

```ts
import { Check, Dataset, VerificationSuite } from 'deequ-typescript';

const naming = new Check('warning', 'naming').isComplete('name').hasMinLength('name', (n) => n > 1);

const { status } = await new VerificationSuite()
  .onData(Dataset.fromRows([{ name: 'Ann' }, { name: 'Bob' }]))
  .addCheck(naming)
  // or in place, where the editor offers the names of the columns
  .addCheck('error', 'people', (check) => check.isUnique('name'))
  .run();
console.log(status);
```

```text
success
```

The default `Check` type accepts any column names. Use it to build checks from a list of names.

```ts
function complete(columns: readonly string[]): Check {
  let check: Check = new Check('error', 'complete');
  for (const column of columns) {
    check = check.isComplete(column);
  }
  return check;
}

console.log(complete(['id', 'name']).columns);
```

```text
[ 'id', 'name' ]
```

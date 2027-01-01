# SQL

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [Features](../FEATURES.md) · [Guide](../GUIDE.md)

Conditions, new columns and queries are written in Spark SQL. The engine is part of this package and
follows Spark 3.5 with ANSI mode off, down to the results of overflows, casts and NULLs.

## Conditions and columns

`where` options, `satisfies`, `Dataset.where`, `withColumn` and `selectExpr` take expressions:

```ts
import { Dataset } from 'deequ-typescript';

const events = Dataset.fromRows([
  { id: 1, user: { name: 'Ann', age: 31 }, tags: ['a', 'b'], at: new Date('2024-05-01T10:00:00Z') },
  { id: 2, user: { name: 'bob', age: null }, tags: [], at: new Date('2024-05-04T09:30:00Z') },
]);
console.log(await events.where("user.name RLIKE '^[A-Z]' AND size(tags) > 1").count());
console.log(
  await events
    .selectExpr(
      'initcap(user.name) AS name',
      'coalesce(user.age, -1) AS age',
      "CASE WHEN dayofweek(at) IN (1, 7) THEN 'weekend' ELSE 'weekday' END AS day",
      "transform(tags, tag -> concat('#', tag)) AS tags",
      "date_format(at + INTERVAL 1 DAY, 'dd.MM.yyyy') AS next",
    )
    .toRows(),
);
```

```text
1
[
  {
    name: 'Ann',
    age: 31,
    day: 'weekday',
    tags: [ '#a', '#b' ],
    next: '02.05.2024'
  },
  {
    name: 'Bob',
    age: -1,
    day: 'weekend',
    tags: [],
    next: '05.05.2024'
  }
]
```

There are

- operators: arithmetic, also with dates and intervals as in `day + 2 * INTERVAL 1 WEEK` or
  `delivered - ordered <= INTERVAL 3 DAYS`, comparison, `<=>`, `AND`, `OR`, `NOT`, `IN`, `BETWEEN`,
  `LIKE`, `ILIKE`, `RLIKE`, `LIKE ANY`, `IS NULL`, `IS DISTINCT FROM`, `CASE`, `CAST`, `TRY_CAST`,
  `::`, `||`, bitwise operators, lambdas, and access to elements and fields;
- literals: numbers of every type, texts, dates, timestamps, intervals and binary values;
- about 600 functions for texts, numbers, dates, arrays, maps, structs, JSON, CSV, URLs, hashes and
  regular expressions. Regular expressions are those of Java.

Names with special characters go into backticks: `` `unit price` > 0 ``. Quotes in a text are
doubled or follow a backslash: `name = 'O''Brien'`.

## Queries

`runSql` runs a SELECT statement over datasets and arrays, and `CustomSql` checks what one returns:

```ts
import { runSql } from 'deequ-typescript';

const orders = [
  { customer: 1, month: '2024-04', amount: 20 },
  { customer: 1, month: '2024-05', amount: 35 },
  { customer: 2, month: '2024-04', amount: 50 },
  { customer: 2, month: '2024-05', amount: 10 },
];
const customers = [{ id: 1, name: 'Ann' }, { id: 2, name: 'Bob' }];

const changes = await runSql(
  `WITH monthly AS (
     SELECT customer, month, sum(amount) AS total FROM orders GROUP BY customer, month
   )
   SELECT name, month, total - lag(total) OVER (PARTITION BY customer ORDER BY month) AS change
   FROM monthly JOIN customers ON customer = id
   ORDER BY name, month`,
  { orders, customers },
);
console.table(await changes.where('change IS NOT NULL').toRows());
```

```text
┌─────────┬───────┬───────────┬────────┐
│ (index) │ name  │ month     │ change │
├─────────┼───────┼───────────┼────────┤
│ 0       │ 'Ann' │ '2024-05' │ 15     │
│ 1       │ 'Bob' │ '2024-05' │ -40    │
└─────────┴───────┴───────────┴────────┘
```

Queries can have all kinds of joins, subqueries anywhere, common table expressions, `GROUP BY` with
`ROLLUP`, `CUBE` and `GROUPING SETS`, `HAVING`, window functions,
`UNION`, `INTERSECT`, `EXCEPT`, `ORDER BY`, `LIMIT` and `OFFSET`.

## Errors

For syntax or schema errors, catch `SqlError` with the code `INVALID_SQL`. Its message
identifies the location and suggests a matching name when one is available.

```ts
import { SqlError } from 'deequ-typescript';

for (const condition of ['id >', 'idd > 1', "size(id) > 1"]) {
  try {
    events.where(condition);
  } catch (error) {
    console.log((error as SqlError).message);
  }
}
```

```text
Syntax error at line 1, position 4: Unexpected end of input
id >
    ^
Cannot resolve the column `idd`. Did you mean `id`?
Argument 1 of size cannot be of type BIGINT
```

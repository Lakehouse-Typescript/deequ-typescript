# Deequ benchmarks and development

[Project overview](README.md) · [Quick start](README.md#quick-start) · [Features](FEATURES.md)

[Development](#development) · [Numeric precision](#check-numeric-precision)

## Benchmark results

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

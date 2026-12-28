# Deequ TypeScript — Data quality checks and profiling

Check the quality of JavaScript data, CSV files and Parquet datasets with TypeScript or AWS Glue DQDL rules. Profile columns, suggest constraints and compare metrics over time in Node.js or a browser.

[`deequ-typescript` on npm](https://www.npmjs.com/package/deequ-typescript) · [Features](https://github.com/Lakehouse-Typescript/deequ-typescript/blob/main/FEATURES.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs)

## Quick start

Use Node.js 22.15+ and install the package.

```sh
npm install deequ-typescript
```

Save this as `items.mts` and run `node --experimental-strip-types items.mts`. These checks verify the row count, unique IDs and complete product names.

```ts
import { Check, Dataset, VerificationSuite } from 'deequ-typescript';

const items = Dataset.fromRows([
  { id: 1, name: 'Notebook' },
  { id: 2, name: 'Pencil' },
]);

const result = await new VerificationSuite()
  .onData(items)
  .addCheck(
    new Check('error', 'catalog')
      .hasSize((size) => size === 2)
      .isUnique('id')
      .isComplete('name'),
  )
  .run();

console.log(result.status);
```

```text
success
```

Use a `where` condition to check a subset of rows. For example, `hasCompleteness('name', share => share >= 0.9, { where: 'id > 1' })` evaluates names only for products with IDs above 1.

## Guides

[Data sources](docs/data.md) · [Checks](docs/checks.md) · [Metrics](docs/metrics.md) · [Profiles](docs/profiles.md) · [Anomaly detection](docs/anomalies.md) · [DQDL rules](docs/dqdl.md) · [Benchmarks and development](https://github.com/Lakehouse-Typescript/deequ-typescript/blob/main/GUIDE.md)

This independent project builds on [Deequ](https://github.com/awslabs/deequ) and [DQDL](https://github.com/awslabs/dqdl) by Amazon, Apache Spark and Breeze. See [cross-language examples](docs/from-deequ.md) for use with Spark.

[Apache 2.0](LICENSE) · [NOTICE](NOTICE)

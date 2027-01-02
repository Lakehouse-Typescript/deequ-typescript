# Deequ TypeScript - Profile datasets and automate data quality checks

Check for unique IDs and complete product names in JavaScript data, Arrow tables, CSV or Parquet. Write rules in TypeScript or AWS Glue’s Data Quality Definition Language (DQDL). You can also profile columns, suggest constraints and track metrics over time in Node.js or a browser.

Node.js 22.15+ · [`deequ-typescript` on npm](https://www.npmjs.com/package/deequ-typescript) · [Quick start](#quick-start) · [Install from source](#install-from-source) · [Verify a query result](#verify-a-query-result) · [Features](https://github.com/Lakehouse-Typescript/deequ-typescript/blob/main/FEATURES.md) · [Guide](https://github.com/Lakehouse-Typescript/deequ-typescript/blob/main/GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE) · [Notice](NOTICE)

## Quick start

Run a data quality check on a catalog of two products.

```sh
npm install deequ-typescript
```

Save this as `items.mts` and run `node --experimental-strip-types items.mts`.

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

All three rules pass. There are exactly two rows, each ID is unique and both products have names.

### Check a subset of rows

For a larger catalog, suppose at least 90% of products with IDs above 1 need a name. Use `hasCompleteness('name', share => share >= 0.9, { where: 'id > 1' })`. The `where` clause selects the products before the check calculates the share.

## Verify a query result

In the [portable orders example](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs/blob/main/docs/guides/portable-orders.md), Deequ checks three IDs for uniqueness and all three town names for completeness. Compare the exact result with the distinct counts from two sketches.

## Run the example locally

From the repository root, run `npm run demo` after installing dependencies to try the [local example](examples/basic.ts). Review the sample catalog. Four of five products have names and two descriptions include a URL.

## Install from source

Run these commands from the repository root to test the package in a temporary project. The final command prints `Check`, confirming that the installed package exports it.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
(cd "$app" && node --input-type=module -e "import { Check } from 'deequ-typescript'; console.log(Check.name)")
```

## Guides

[Data sources](docs/data.md) · [Checks](docs/checks.md) · [Metrics](docs/metrics.md) · [Profiles](docs/profiles.md) · [Anomaly detection](docs/anomalies.md) · [DQDL rules](docs/dqdl.md) · [Benchmarks and development](https://github.com/Lakehouse-Typescript/deequ-typescript/blob/main/GUIDE.md)

This independent project builds on [Deequ](https://github.com/awslabs/deequ) and [DQDL](https://github.com/awslabs/dqdl) by Amazon, Apache Spark and Breeze. See [cross-language examples](docs/from-deequ.md) for use with Spark.

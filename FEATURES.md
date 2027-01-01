# Deequ TypeScript features

[Project overview](README.md) · [Quick start](README.md#quick-start) · [Guide](GUIDE.md)

## Check a dataset

- [Define constraints](docs/checks.md) for completeness, uniqueness, allowed values and relationships between columns.
- [Evaluate DQDL rules](docs/dqdl.md) and inspect outcomes for a dataset or an individual row.
- [Compare datasets](docs/comparison.md) by key, row count, schema or referential integrity.

## Track data quality over time

- [Profile columns](docs/profiles.md) and generate suggested constraints.
- [Compute and merge metrics](docs/metrics.md) for batches or partitions, then store results for later runs.
- [Detect anomalies](docs/anomalies.md) by comparing a metric with its history.

## Connect data and tools

- [Read rows, columns, streams and CSV](docs/data.md) in JavaScript. For Parquet files in Node.js, install `parquet-typescript` alongside `deequ-typescript`.
- [Check Arrow tables and record batches](docs/data.md#arrow) directly, including sliced and dictionary-encoded columns.
- [Apply Spark SQL conditions](docs/sql.md) to the rows in a check.
- [Use Deequ across languages](docs/from-deequ.md) and exchange metrics and states with Spark.

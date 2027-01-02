export { Dataset, type AnyRow, type ColumnName, type DatasetOptions } from './data/dataset.ts';
export { fromArrow, type ArrowOptions, type ArrowSource } from './data/arrow.ts';
export type { ColumnPath } from './data/column-path.ts';
export type { CsvOptions } from './data/csv.ts';
export {
  fromParquet,
  type ParquetOptions,
  type ParquetReadRangeSource,
  type ParquetSource,
  type RangeSource,
} from './data/parquet.ts';
export { runSql, type Tables } from './data/run-sql.ts';
export {
  type RowOf,
  Schema,
  type SchemaColumns,
  type SchemaInput,
} from './types/schema.ts';
export type { DataType as ColumnType, Field } from './types/data-type.ts';
export { DeequError, type DeequErrorCode, SqlError, isSqlError } from './errors.ts';

export {
  type AnomalyCheckConfig,
  type AggregatedVerificationOptions,
  type VerificationRunBuilder,
  VerificationSuite,
} from './verification/suite.ts';
export type { CheckFailure, CheckResultRow, OpenLineageAssertion, VerificationResult } from './verification/result.ts';
export type {
  AnalyzersApplicability,
  ApplicabilityFailure,
  CheckApplicability,
} from './verification/applicability.ts';
export * from './checks/index.ts';
export * from './constraints/index.ts';
export * from './analyzers/index.ts';
export * from './metrics/index.ts';

export {
  type AggregatedStatesOptions,
  type AnalysisRunBuilder,
  AnalysisRunner,
} from './runners/analysis-runner.ts';
export {
  AnalyzerContext,
  type FailedMetricRow,
  type MetricRow,
} from './runners/analyzer-context.ts';
export { InMemoryStateProvider } from './states/in-memory.ts';
export * from './repository/index.ts';
export * from './anomaly/index.ts';
export {
  type CategoricalDistanceOptions,
  type CategoryCounts,
  type ChiSquareOptions,
  Distance,
  type LInfinityOptions,
  type SampleSizeOptions,
} from './stats/distance.ts';

export * from './profiles/index.ts';
export * from './suggestions/index.ts';
export * from './comparison/index.ts';
export * from './schema/index.ts';
export { isDeequError } from './error-catalog.ts';
export type { TimeZone } from './sql/datetime.ts';
export type { SimpleType, DecimalType, ArrayType, MapType, StructType, IntervalType } from './types/data-type.ts';

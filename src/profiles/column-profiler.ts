import { ApproxCountDistinct } from '../analyzers/approx-count-distinct.ts';
import { Completeness, Compliance, Size } from '../analyzers/counts.ts';
import {
  DATA_TYPE_INSTANCES,
  DataType,
  DataTypeHistogram,
  type DataTypeInstance,
} from '../analyzers/data-type.ts';
import { Maximum, MaxLength, Minimum, MinLength, Range } from '../analyzers/extremes.ts';
import { distributionOf, Histogram } from '../analyzers/histogram.ts';
import { type KLLParameters, KLLSketch } from '../analyzers/kll-sketch.ts';
import { InterquartileRange } from '../analyzers/quantiles.ts';
import { columnOf } from '../analyzers/scan.ts';
import { Kurtosis, Skewness, StandardDeviation, Variance } from '../analyzers/spread.ts';
import { Mean, Sum, ZerosCount } from '../analyzers/sums.ts';
import type { ColumnName, Dataset } from '../data/dataset.ts';
import { DeequError, require } from '../errors.ts';
import { type Distribution, histogramMetric } from '../metrics/distribution.ts';
import type { BucketDistribution, KLLMetric } from '../metrics/kll.ts';
import { succeeded } from '../metrics/metric.ts';
import {
  type AnalysisRunOptions,
  runAnalyzers,
  saveOrAppend,
} from '../runners/analysis-runner.ts';
import { AnalyzerContext } from '../runners/analyzer-context.ts';
import { castTo, Scope } from '../sql/expression.ts';
import { sqlName, unquoted } from '../sql/quote.ts';
import {
  type DataType as ColumnType,
  DOUBLE,
  type Field,
  isIntegral,
  isNumeric as isNumericType,
  LONG,
} from '../types/data-type.ts';
import {
  type ColumnProfile,
  type ColumnProfileFields,
  ColumnProfiles,
  type InferredDataType,
  type NumericColumnProfile,
  type ProfiledDataType,
  type StringColumnProfile,
} from './column-profile.ts';

/** Columns with at most this many distinct values get a histogram by default. */
export const DEFAULT_CARDINALITY_THRESHOLD = 120;

/** Types to take for granted, by column. */
export type PredefinedTypes<Column extends string = string> = Readonly<
  Partial<Record<Column, ProfiledDataType>>
>;

const PROFILED_DATA_TYPES: readonly ProfiledDataType[] = [
  ...DATA_TYPE_INSTANCES.map(lowerCase),
  'date',
  'timestamp',
];

/** Which columns a run profiles, how, and where it stores the metrics. */
export interface ColumnProfilerOptions<Column extends string = string>
  extends Pick<
    AnalysisRunOptions,
    | 'repository'
    | 'reuseExistingResultsForKey'
    | 'failIfResultsMissing'
    | 'saveOrAppendResultsWithKey'
  > {
  /** The columns to profile. Default: all. */
  readonly restrictToColumns?: readonly Column[];
  /** Columns with at most this many distinct values get a histogram. Default: 120. */
  readonly lowCardinalityHistogramThreshold?: number;
  /** Whether to sketch the distribution of numeric columns. Default: false. */
  readonly kllProfiling?: boolean;
  /** The size and precision of the sketches. */
  readonly kllParameters?: KLLParameters;
  /** Types to take for granted instead of looking at the values. */
  readonly predefinedTypes?: PredefinedTypes<Column>;
}

/** What the first pass over the data finds out about a column. */
interface GeneralStatistics {
  readonly name: string;
  readonly type: ColumnType;
  readonly fields: ColumnProfileFields;
  readonly lengths: Pick<StringColumnProfile, 'minLength' | 'maxLength'>;
}

type NumericStatistics = Omit<NumericColumnProfile, keyof ColumnProfileFields | 'kind'>;

/** The analyzers of the second pass that compute a single number. */
const NUMERIC_ANALYZERS = {
  zerosCount: ZerosCount,
  mean: Mean,
  maximum: Maximum,
  minimum: Minimum,
  range: Range,
  interquartileRange: InterquartileRange,
  sum: Sum,
  stdDev: StandardDeviation,
  variance: Variance,
  skewness: Skewness,
  kurtosis: Kurtosis,
} as const;

const NULL_AS_EMPTY = { nullBehavior: 'empty-string' } as const;

/**
 * Profiles the columns of a dataset in up to three passes: general statistics first, then those of
 * numeric columns, and last the histograms of columns with few distinct values.
 */
export async function profileColumns<Row extends object>(
  data: Dataset<Row>,
  options: ColumnProfilerOptions<ColumnName<Row>> = {},
): Promise<ColumnProfiles<ColumnName<Row>>> {
  const { numRecords, columns } = await generalStatistics(data, options);
  const numbers = await numericStatistics(data, columns, options);
  const histograms = await columnHistograms(data, columns, options);
  const profiles = columns.map(({ name, fields, lengths }) => {
    const { column } = fields;
    const profile = createProfile(
      { ...fields, ...defined({ histogram: histograms.get(column) }) },
      lengths,
      numbers.get(column),
    );
    return [name as ColumnName<Row>, profile] as const;
  });
  return new ColumnProfiles(new Map(profiles), numRecords);
}

async function generalStatistics(
  data: Dataset<any>,
  options: ColumnProfilerOptions,
): Promise<{ numRecords: number; columns: GeneralStatistics[] }> {
  const find = (column: string): Field => {
    const field = data.schema.field(unquoted(column));
    require(field !== undefined, `Unable to find column ${column}`);
    return field;
  };
  const wanted = options.restrictToColumns?.map(find);
  const predefined = predefinedByField(options.predefinedTypes, find);
  const columns = data.schema.fields
    .filter((field) => wanted?.includes(field) ?? true)
    .map((field) => {
      const { name, type } = field;
      const column = sqlName(name);
      return {
        name,
        type,
        column,
        completeness: completenessOf(column, type),
        predefined: predefined.get(field),
        isInferred: type.name === 'string' && !predefined.has(field),
      };
    });
  const size = new Size();
  const metrics = await runAnalyzers(
    data,
    [
      size,
      ...columns.flatMap(({ column, completeness, isInferred }) => [
        completeness,
        new ApproxCountDistinct(column),
        ...(isInferred
          ? [
              new DataType(column),
              new MinLength(column, NULL_AS_EMPTY),
              new MaxLength(column, NULL_AS_EMPTY),
            ]
          : []),
      ]),
    ],
    runOptions(options),
  );
  const numRecords = metrics.metric(size)!.get();
  if (numRecords === 0) {
    throw new DeequError('EMPTY_STATE', 'There are no rows to profile.');
  }
  return {
    numRecords,
    columns: columns.map(({ name, type, column, completeness, predefined, isInferred }) => {
      const kinds = isInferred ? metrics.metric(new DataType(column))!.get() : undefined;
      const inferred = kinds && lowerCase(DataTypeHistogram.determineType(kinds));
      const fields = {
        column,
        completeness: metrics.metric(completeness)!.get(),
        approximateNumDistinctValues: metrics.metric(new ApproxCountDistinct(column))!.get(),
        dataType: predefined ?? inferred ?? knownType(type),
        isDataTypeInferred: isInferred,
        ...(isNested(type) && { isNested: true as const }),
        ...(kinds && { typeCounts: typeCounts(kinds) }),
      };
      const lengths = defined({
        minLength: metrics.metric(new MinLength(column, NULL_AS_EMPTY))?.value,
        maxLength: metrics.metric(new MaxLength(column, NULL_AS_EMPTY))?.value,
      });
      return { name, type, fields, lengths };
    }),
  };
}

function predefinedByField(
  types: PredefinedTypes = {},
  find: (column: string) => Field,
): ReadonlyMap<Field, ProfiledDataType> {
  const entries = Object.entries(types).flatMap(([column, type]) => {
    if (type === undefined) {
      return [];
    }
    require(
      PROFILED_DATA_TYPES.includes(type),
      `Column ${column} cannot have the type ${type}, only ${PROFILED_DATA_TYPES.join(', ')}`,
    );
    return [[find(column), type] as const];
  });
  return new Map(entries);
}

function isNested({ name }: ColumnType): boolean {
  return name === 'array' || name === 'map' || name === 'struct';
}

/** Computes the share of rows with a value, also for nested columns, which Completeness refuses. */
function completenessOf(column: string, type: ColumnType): Completeness | Compliance<string> {
  return isNested(type)
    ? new Compliance(`'${column}' is not null`, `${column} IS NOT NULL`, { columns: [column] })
    : new Completeness(column);
}

function runOptions(options: ColumnProfilerOptions): AnalysisRunOptions {
  const { repository, reuseExistingResultsForKey, failIfResultsMissing } = options;
  const { saveOrAppendResultsWithKey } = options;
  return {
    repository,
    reuseExistingResultsForKey,
    failIfResultsMissing,
    saveOrAppendResultsWithKey,
  };
}

function lowerCase(type: DataTypeInstance): InferredDataType {
  return type.toLowerCase() as InferredDataType;
}

function knownType(type: ColumnType): ProfiledDataType {
  switch (type.name) {
    case 'byte':
    case 'short':
    case 'integer':
    case 'long':
      return 'integral';
    case 'decimal':
    case 'float':
    case 'double':
      return 'fractional';
    case 'boolean':
      return 'boolean';
    case 'date':
      return 'date';
    case 'timestamp':
    case 'timestamp_ntz':
      return 'timestamp';
    default:
      return 'unknown';
  }
}

function typeCounts(kinds: Distribution): Readonly<Record<InferredDataType, number>> {
  return Object.fromEntries(
    DATA_TYPE_INSTANCES.map((kind) => [lowerCase(kind), kinds.get(kind).absolute]),
  ) as Record<InferredDataType, number>;
}

/** Computes the statistics of numeric columns; texts that look like numbers are read as such. */
async function numericStatistics(
  data: Dataset<any>,
  columns: readonly GeneralStatistics[],
  options: ColumnProfilerOptions,
): Promise<ReadonlyMap<string, NumericStatistics>> {
  const numeric = columns.filter(({ fields }) => isNumeric(fields.dataType));
  const numbers = data.withColumns(
    numeric
      .filter(({ type, fields: { dataType } }) =>
        dataType === 'integral' ? !isIntegral(type) : !isNumericType(type),
      )
      .map(({ name, fields: { column, dataType } }) => {
        const type = dataType === 'integral' ? LONG : DOUBLE;
        return { name, expression: castTo(columnOf(data, column), type, data.timeZone) };
      }),
  );
  const analyzers = numeric.map(({ fields: { column } }) => ({
    column,
    statistics: Object.entries(NUMERIC_ANALYZERS).map(
      ([name, NumericAnalyzer]) => [name, new NumericAnalyzer(column)] as const,
    ),
    sketch: options.kllProfiling ? new KLLSketch(column, options.kllParameters) : undefined,
  }));
  const metrics = await runAnalyzers(
    numbers,
    analyzers.flatMap(({ statistics, sketch }) => [
      ...statistics.map(([, analyzer]) => analyzer),
      ...(sketch === undefined ? [] : [sketch]),
    ]),
    runOptions(options),
  );
  return new Map(
    analyzers.map(({ column, statistics, sketch }) => {
      const kll = sketch && distributionIn(metrics.metric(sketch));
      const percentiles = kll && Float64Array.from(kll.computePercentiles()).sort();
      const values = Object.fromEntries(
        statistics.map(([name, analyzer]) => [name, metrics.metric(analyzer)?.value]),
      );
      return [
        column,
        defined({ ...values, kll, approxPercentiles: percentiles && [...percentiles] }),
      ];
    }),
  );
}

/** The value of a sketch, if the column has numbers; throws when the parameters are wrong. */
function distributionIn(metric: KLLMetric | undefined): BucketDistribution | undefined {
  if (metric?.error?.code === 'ILLEGAL_ANALYZER_PARAMETER') {
    throw metric.error;
  }
  return metric?.value;
}

function isNumeric(type: ProfiledDataType): boolean {
  return type === 'integral' || type === 'fractional';
}

async function columnHistograms(
  data: Dataset<any>,
  columns: readonly GeneralStatistics[],
  options: ColumnProfilerOptions,
): Promise<ReadonlyMap<string, Distribution>> {
  const threshold = options.lowCardinalityHistogramThreshold ?? DEFAULT_CARDINALITY_THRESHOLD;
  const analyzers = columns
    .filter((column) => hasHistogram(column, threshold))
    .map(({ fields }) => new Histogram(fields.column));
  const { repository, reuseExistingResultsForKey: reuseKey } = options;
  const stored =
    (reuseKey === undefined ? undefined : await repository?.loadByKey(reuseKey)) ??
    AnalyzerContext.empty;
  const missing = analyzers.filter((analyzer) => !stored.metric(analyzer)?.success);
  if (missing.length > 0 && options.failIfResultsMissing) {
    throw new DeequError(
      'REUSING_NOT_POSSIBLE_RESULTS_MISSING',
      'Could not find all necessary results in the MetricsRepository, the calculation of the ' +
        'histograms for these columns would be required: ' +
        missing.map(({ column }) => column).join(', '),
    );
  }
  const metrics = stored
    .filter((analyzer) => analyzers.some(({ key }) => key === analyzer.key))
    .merge(await computeHistograms(data, missing));
  await saveOrAppend(metrics, repository, options.saveOrAppendResultsWithKey);
  return new Map(
    analyzers.map((analyzer) => [analyzer.column, metrics.metric(analyzer)!.get()] as const),
  );
}

function hasHistogram({ type, fields }: GeneralStatistics, threshold: number): boolean {
  switch (type.name) {
    case 'string':
    case 'boolean':
    case 'double':
    case 'float':
    case 'byte':
    case 'short':
    case 'integer':
    case 'long':
      return fields.dataType !== 'unknown' && fields.approximateNumDistinctValues <= threshold;
    default:
      return false;
  }
}

/** Computes histograms that keep the details of all values, however many there are. */
async function computeHistograms(
  data: Dataset<any>,
  analyzers: readonly Histogram[],
): Promise<AnalyzerContext> {
  if (analyzers.length === 0) {
    return AnalyzerContext.empty;
  }
  const source = data.readingUsedColumns();
  const scans = analyzers.map((analyzer) => analyzer.scan(source));
  for await (const batch of source.batches()) {
    const scope = new Scope(batch);
    scans.forEach((scan) => scan.update(scope));
  }
  return new AnalyzerContext(
    analyzers.map((analyzer, i) => {
      const { column } = analyzer;
      const distribution = distributionOf(scans[i].result()!, column);
      return [analyzer, histogramMetric(column, succeeded(distribution))];
    }),
  );
}

function createProfile(
  fields: ColumnProfileFields,
  lengths: GeneralStatistics['lengths'],
  numbers: NumericStatistics | undefined,
): ColumnProfile {
  switch (fields.dataType) {
    case 'integral':
    case 'fractional':
      return { kind: 'numeric', ...fields, ...numbers };
    case 'string':
      return { kind: 'string', ...fields, ...lengths };
    default:
      return { kind: 'standard', ...fields };
  }
}

/** Leaves out the fields without a value. */
function defined<Fields extends object>(fields: Fields): Partial<Fields> {
  return Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  ) as Partial<Fields>;
}

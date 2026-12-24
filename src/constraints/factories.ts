import type { Analyzer, WhereOptions } from '../analyzers/analyzer.ts';
import { ApproxCountDistinct } from '../analyzers/approx-count-distinct.ts';
import { ColumnCount, ColumnExists } from '../analyzers/columns.ts';
import {
  Completeness,
  Compliance,
  type ComplianceOptions,
  PatternMatch,
  patternText,
  Size,
} from '../analyzers/counts.ts';
import { CustomSql, type CustomSqlOptions } from '../analyzers/custom-sql.ts';
import { DataType, type DataTypeInstance } from '../analyzers/data-type.ts';
import { Maximum, MaxLength, Minimum, MinLength, Range } from '../analyzers/extremes.ts';
import {
  Distinctness,
  DuplicateRowCount,
  Entropy,
  MutualInformation,
  Uniqueness,
  UniqueValueRatio,
} from '../analyzers/grouping.ts';
import { HistogramBinned } from '../analyzers/histogram-binned.ts';
import { Histogram, type HistogramOptions } from '../analyzers/histogram.ts';
import { type KLLParameters, KLLSketch } from '../analyzers/kll-sketch.ts';
import type { AnalyzerOptions, RowLevelOptions } from '../analyzers/options.ts';
import { ApproxQuantile, ExactQuantile, InterquartileRange } from '../analyzers/quantiles.ts';
import {
  Correlation,
  Kurtosis,
  Skewness,
  StandardDeviation,
  Variance,
} from '../analyzers/spread.ts';
import { Mean, Sum, ZerosCount } from '../analyzers/sums.ts';
import type { Distribution, DistributionBinned } from '../metrics/distribution.ts';
import type { BucketDistribution } from '../metrics/kll.ts';
import type { DoubleMetric, Metric } from '../metrics/metric.ts';
import { AnalysisBasedConstraint, type RowLevelOutcome } from './constraint.ts';

/** Says whether a value is fine. */
export type Assertion<Value = number> = (value: Value) => boolean;

export interface HintOptions {
  /** Added to the message when the constraint fails, to say what it means. */
  readonly hint?: string;
}

export interface ConstraintOptions extends WhereOptions, HintOptions {}

/** Kinds of values for `dataTypeConstraint`; `numeric` stands for integral and fractional. */
export type ConstrainableDataType =
  | 'null'
  | 'fractional'
  | 'integral'
  | 'boolean'
  | 'string'
  | 'numeric';

type NumberConstraint<Column extends string> = AnalysisBasedConstraint<number, number, Column>;

/** Asserts on the number an analyzer computes. */
function numberConstraint<Column extends string>(
  name: string,
  analyzer: Analyzer<any, DoubleMetric, Column>,
  assertion: Assertion,
  { hint }: HintOptions = {},
  rowLevel?: RowLevelOutcome,
): NumberConstraint<Column> {
  return new AnalysisBasedConstraint(analyzer, assertion, {
    name: `${name}(${analyzer})`,
    hint,
    rowLevel,
  });
}

/** Asserts on a number of rows, bins or columns, which messages show without decimals. */
function countConstraint<Value, Column extends string>(
  name: string,
  analyzer: Analyzer<any, Metric<Value>, Column>,
  valuePicker: (value: Value) => number,
  assertion: Assertion,
  { hint }: HintOptions = {},
  rowLevel?: RowLevelOutcome,
): AnalysisBasedConstraint<Value, number, Column> {
  return new AnalysisBasedConstraint(analyzer, assertion, {
    name: `${name}(${analyzer})`,
    valuePicker,
    format: String,
    hint,
    rowLevel,
  });
}

function rowsOf(columns: string | readonly string[]): RowLevelOutcome {
  const columnName = typeof columns === 'string' ? columns : columns[0];
  return { columnName, whenMissing: 'skip' };
}

export function sizeConstraint(
  assertion: Assertion,
  options?: ConstraintOptions,
): NumberConstraint<never> {
  return countConstraint('SizeConstraint', new Size(options), Math.trunc, assertion, options);
}

export function columnCountConstraint(
  assertion: Assertion,
  options?: HintOptions,
): NumberConstraint<never> {
  const analyzer = new ColumnCount();
  return countConstraint('ColumnCountConstraint', analyzer, Math.trunc, assertion, options);
}

export function zerosCountConstraint<Column extends string>(
  column: Column,
  assertion: Assertion,
  options?: ConstraintOptions,
): NumberConstraint<Column> {
  const analyzer = new ZerosCount(column, options);
  return countConstraint('ZerosCountConstraint', analyzer, Math.trunc, assertion, options);
}

export function duplicateRowCountConstraint<Column extends string>(
  columns: Column | readonly Column[],
  assertion: Assertion,
  options?: ConstraintOptions,
): NumberConstraint<Column> {
  return countConstraint(
    'DuplicateRowCountConstraint',
    new DuplicateRowCount(columns, options),
    Math.trunc,
    assertion,
    options,
    columns.length === 0 ? undefined : rowsOf(columns),
  );
}

export function histogramConstraint<Column extends string>(
  column: Column,
  assertion: Assertion<Distribution>,
  options: HistogramOptions<Column> & HintOptions = {},
): AnalysisBasedConstraint<Distribution, Distribution, Column> {
  const analyzer = new Histogram(column, options);
  const name = `HistogramConstraint(${analyzer})`;
  return new AnalysisBasedConstraint(analyzer, assertion, { name, hint: options.hint });
}

export function histogramBinConstraint<Column extends string>(
  column: Column,
  assertion: Assertion,
  options?: HistogramOptions<Column> & HintOptions,
): AnalysisBasedConstraint<Distribution, number, Column> {
  return countConstraint(
    'HistogramBinConstraint',
    new Histogram(column, options),
    (distribution) => distribution.numberOfBins,
    assertion,
    options,
  );
}

export interface BinOptions extends ConstraintOptions {
  /** Into how many intervals of equal width the numbers are sorted. Default: 10. */
  readonly binCount?: number;
  /** The bounds of the intervals, instead of `binCount`. */
  readonly customEdges?: readonly number[];
}

const DEFAULT_BIN_COUNT = 10;

function binnedHistogram<Column extends string>(
  column: Column,
  { binCount = DEFAULT_BIN_COUNT, customEdges, where }: BinOptions,
): HistogramBinned<Column> {
  return new HistogramBinned(
    column,
    customEdges === undefined ? { binCount, where } : { customEdges, where },
  );
}

export function histogramBinnedConstraint<Column extends string>(
  column: Column,
  assertion: Assertion<DistributionBinned>,
  options: BinOptions = {},
): AnalysisBasedConstraint<DistributionBinned, DistributionBinned, Column> {
  const analyzer = binnedHistogram(column, options);
  const name = `HistogramBinnedConstraint(${analyzer})`;
  return new AnalysisBasedConstraint(analyzer, assertion, { name, hint: options.hint });
}

export function histogramBinnedBinConstraint<Column extends string>(
  column: Column,
  assertion: Assertion,
  options: BinOptions = {},
): AnalysisBasedConstraint<DistributionBinned, number, Column> {
  return countConstraint(
    'HistogramBinnedBinConstraint',
    binnedHistogram(column, options),
    (distribution) => distribution.numberOfBins,
    assertion,
    options,
  );
}

export function completenessConstraint<Column extends string>(
  column: Column,
  assertion: Assertion,
  options?: ConstraintOptions & RowLevelOptions,
): NumberConstraint<Column> {
  const analyzer = new Completeness(column, options);
  return numberConstraint('CompletenessConstraint', analyzer, assertion, options, {
    columnName: `Completeness-${column}`,
    whenMissing: 'fail',
  });
}

export function uniquenessConstraint<Column extends string>(
  columns: Column | readonly Column[],
  assertion: Assertion,
  options?: ConstraintOptions & RowLevelOptions,
): NumberConstraint<Column> {
  const analyzer = new Uniqueness(columns, options);
  return numberConstraint('UniquenessConstraint', analyzer, assertion, options, rowsOf(columns));
}

export function distinctnessConstraint<Column extends string>(
  columns: Column | readonly Column[],
  assertion: Assertion,
  options?: ConstraintOptions,
): NumberConstraint<Column> {
  const analyzer = new Distinctness(columns, options);
  return numberConstraint('DistinctnessConstraint', analyzer, assertion, options);
}

export function uniqueValueRatioConstraint<Column extends string>(
  columns: Column | readonly Column[],
  assertion: Assertion,
  options: ConstraintOptions & RowLevelOptions = {},
): NumberConstraint<Column> {
  const analyzer = new UniqueValueRatio(columns, options);
  return new AnalysisBasedConstraint(analyzer, assertion, {
    // Deequ leaves out the last parenthesis, too; the names of constraints should agree.
    name: `UniqueValueRatioConstraint(${analyzer}`,
    hint: options.hint,
    rowLevel: rowsOf(columns),
  });
}

/** @param name what the condition is called in metrics and results */
export function complianceConstraint<Column extends string = never>(
  name: string,
  condition: string,
  assertion: Assertion,
  options?: ComplianceOptions<Column> & HintOptions,
): NumberConstraint<Column> {
  const analyzer = new Compliance<Column>(name, condition, options);
  return numberConstraint('ComplianceConstraint', analyzer, assertion, options, {
    columnName: `ColumnsCompliance-${condition}`,
    whenMissing: 'fail',
  });
}

export function patternMatchConstraint<Column extends string>(
  column: Column,
  pattern: string | RegExp,
  assertion: Assertion,
  options: ConstraintOptions & RowLevelOptions & { readonly name?: string } = {},
): NumberConstraint<Column> {
  return new AnalysisBasedConstraint(new PatternMatch(column, pattern, options), assertion, {
    name: options.name ?? `PatternMatchConstraint(${column}, ${patternText(pattern)})`,
    hint: options.hint,
    rowLevel: { columnName: `ColumnPattern-${column}`, whenMissing: 'fail' },
  });
}

export function entropyConstraint<Column extends string>(
  column: Column,
  assertion: Assertion,
  options?: ConstraintOptions,
): NumberConstraint<Column> {
  const analyzer = new Entropy(column, options);
  return numberConstraint('EntropyConstraint', analyzer, assertion, options);
}

export function mutualInformationConstraint<Column extends string>(
  columnA: Column,
  columnB: Column,
  assertion: Assertion,
  options?: ConstraintOptions,
): NumberConstraint<Column> {
  const analyzer = new MutualInformation([columnA, columnB], options);
  return numberConstraint('MutualInformationConstraint', analyzer, assertion, options);
}

export function approxQuantileConstraint<Column extends string>(
  column: Column,
  quantile: number,
  assertion: Assertion,
  options?: ConstraintOptions,
): NumberConstraint<Column> {
  const analyzer = new ApproxQuantile(column, quantile, { where: options?.where });
  return numberConstraint('ApproxQuantileConstraint', analyzer, assertion, options);
}

export function exactQuantileConstraint<Column extends string>(
  column: Column,
  quantile: number,
  assertion: Assertion,
  options?: ConstraintOptions,
): NumberConstraint<Column> {
  const analyzer = new ExactQuantile(column, quantile, options);
  return numberConstraint('ExactQuantileConstraint', analyzer, assertion, options);
}

function assertedRows(columnName: string, assertion: Assertion): RowLevelOutcome {
  return { columnName, whenMissing: 'fail', assertion };
}

export function maxLengthConstraint<Column extends string>(
  column: Column,
  assertion: Assertion,
  options?: ConstraintOptions & AnalyzerOptions,
): NumberConstraint<Column> {
  const rows = assertedRows(`ColumnLength-${column}`, assertion);
  const analyzer = new MaxLength(column, options);
  return numberConstraint('MaxLengthConstraint', analyzer, assertion, options, rows);
}

export function minLengthConstraint<Column extends string>(
  column: Column,
  assertion: Assertion,
  options?: ConstraintOptions & AnalyzerOptions,
): NumberConstraint<Column> {
  const rows = assertedRows(`ColumnLength-${column}`, assertion);
  const analyzer = new MinLength(column, options);
  return numberConstraint('MinLengthConstraint', analyzer, assertion, options, rows);
}

export function minConstraint<Column extends string>(
  column: Column,
  assertion: Assertion,
  options?: ConstraintOptions & AnalyzerOptions,
): NumberConstraint<Column> {
  const rows = assertedRows(`ColumnMax-${column}`, assertion);
  const analyzer = new Minimum(column, options);
  return numberConstraint('MinimumConstraint', analyzer, assertion, options, rows);
}

export function maxConstraint<Column extends string>(
  column: Column,
  assertion: Assertion,
  options?: ConstraintOptions & AnalyzerOptions,
): NumberConstraint<Column> {
  const rows = assertedRows(`ColumnMax-${column}`, assertion);
  const analyzer = new Maximum(column, options);
  return numberConstraint('MaximumConstraint', analyzer, assertion, options, rows);
}

export function rangeConstraint<Column extends string>(
  column: Column,
  assertion: Assertion,
  options?: ConstraintOptions,
): NumberConstraint<Column> {
  return numberConstraint('RangeConstraint', new Range(column, options), assertion, options);
}

export function interquartileRangeConstraint<Column extends string>(
  column: Column,
  assertion: Assertion,
  options?: ConstraintOptions,
): NumberConstraint<Column> {
  const analyzer = new InterquartileRange(column, options);
  return numberConstraint('InterquartileRangeConstraint', analyzer, assertion, options);
}

export function meanConstraint<Column extends string>(
  column: Column,
  assertion: Assertion,
  options?: ConstraintOptions,
): NumberConstraint<Column> {
  return numberConstraint('MeanConstraint', new Mean(column, options), assertion, options);
}

export function sumConstraint<Column extends string>(
  column: Column,
  assertion: Assertion,
  options?: ConstraintOptions,
): NumberConstraint<Column> {
  return numberConstraint('SumConstraint', new Sum(column, options), assertion, options);
}

export function columnExistsConstraint(
  column: string,
  options: HintOptions = {},
): NumberConstraint<never> {
  return new AnalysisBasedConstraint(new ColumnExists(column), (exists) => exists === 1, {
    name: `ColumnExistsConstraint(${column})`,
    hint: options.hint,
  });
}

export function standardDeviationConstraint<Column extends string>(
  column: Column,
  assertion: Assertion,
  options?: ConstraintOptions,
): NumberConstraint<Column> {
  const analyzer = new StandardDeviation(column, options);
  return numberConstraint('StandardDeviationConstraint', analyzer, assertion, options);
}

export function varianceConstraint<Column extends string>(
  column: Column,
  assertion: Assertion,
  options?: ConstraintOptions,
): NumberConstraint<Column> {
  return numberConstraint('VarianceConstraint', new Variance(column, options), assertion, options);
}

export function skewnessConstraint<Column extends string>(
  column: Column,
  assertion: Assertion,
  options?: ConstraintOptions,
): NumberConstraint<Column> {
  return numberConstraint('SkewnessConstraint', new Skewness(column, options), assertion, options);
}

export function kurtosisConstraint<Column extends string>(
  column: Column,
  assertion: Assertion,
  options?: ConstraintOptions,
): NumberConstraint<Column> {
  return numberConstraint('KurtosisConstraint', new Kurtosis(column, options), assertion, options);
}

export function approxCountDistinctConstraint<Column extends string>(
  column: Column,
  assertion: Assertion,
  options?: ConstraintOptions,
): NumberConstraint<Column> {
  const analyzer = new ApproxCountDistinct(column, options);
  return numberConstraint('ApproxCountDistinctConstraint', analyzer, assertion, options);
}

export function correlationConstraint<Column extends string>(
  columnA: Column,
  columnB: Column,
  assertion: Assertion,
  options?: ConstraintOptions,
): NumberConstraint<Column> {
  const analyzer = new Correlation(columnA, columnB, options);
  return numberConstraint('CorrelationConstraint', analyzer, assertion, options);
}

/** Asserts on the share of values that look like a type. */
export function dataTypeConstraint<Column extends string>(
  column: Column,
  dataType: ConstrainableDataType,
  assertion: Assertion,
  options?: ConstraintOptions,
): AnalysisBasedConstraint<Distribution, number, Column> {
  return new AnalysisBasedConstraint(new DataType(column, options), assertion, {
    valuePicker: (distribution) => shareOfType(distribution, dataType),
    hint: options?.hint,
  });
}

const TYPE_NAMES = {
  fractional: 'Fractional',
  integral: 'Integral',
  boolean: 'Boolean',
  string: 'String',
} as const;

function shareOfType(distribution: Distribution, dataType: ConstrainableDataType): number {
  if (dataType === 'null') {
    return distribution.values.get('Unknown')?.ratio ?? 0;
  }
  const count = (name: DataTypeInstance) => distribution.values.get(name)?.absolute ?? 0;
  const known = Object.values(TYPE_NAMES).reduce((sum, name) => sum + count(name), 0);
  const share = (name: DataTypeInstance) => (count(name) === 0 ? 0 : count(name) / known);
  return dataType === 'numeric'
    ? share('Fractional') + share('Integral')
    : share(TYPE_NAMES[dataType]);
}

/** Asserts on the approximate distribution of a column. */
export function kllConstraint<Column extends string>(
  column: Column,
  assertion: Assertion<BucketDistribution>,
  options: KLLParameters & HintOptions = {},
): AnalysisBasedConstraint<BucketDistribution, BucketDistribution, Column> {
  const { hint, ...parameters } = options;
  const isDefault = Object.values(parameters).every((value) => value === undefined);
  const analyzer = new KLLSketch(column, isDefault ? undefined : parameters);
  return new AnalysisBasedConstraint(analyzer, assertion, {
    name: `kllSketchConstraint(${analyzer})`,
    hint,
  });
}

/** Asserts on the single number that a SELECT statement returns. */
export function customSqlConstraint(
  expression: string,
  assertion: Assertion,
  options: CustomSqlOptions & HintOptions = {},
): NumberConstraint<never> {
  return new AnalysisBasedConstraint(new CustomSql(expression, options), assertion, {
    hint: options.hint,
  });
}

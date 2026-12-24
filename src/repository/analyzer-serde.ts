import type { Analyzer, WhereOptions } from '../analyzers/analyzer.ts';
import { ApproxCountDistinct } from '../analyzers/approx-count-distinct.ts';
import {
  Completeness,
  Compliance,
  flagsOf,
  PatternMatch,
  patternText,
  Size,
} from '../analyzers/counts.ts';
import { DataType } from '../analyzers/data-type.ts';
import { Maximum, MaxLength, Minimum, MinLength, Range } from '../analyzers/extremes.ts';
import {
  CountDistinct,
  Distinctness,
  DuplicateRowCount,
  Entropy,
  MutualInformation,
  Uniqueness,
  UniqueValueRatio,
} from '../analyzers/grouping.ts';
import { HistogramBinned } from '../analyzers/histogram-binned.ts';
import {
  Histogram,
  type HistogramAggregate,
  type HistogramBaseOptions,
} from '../analyzers/histogram.ts';
import { KLLSketch } from '../analyzers/kll-sketch.ts';
import type { AnalyzerOptions, FilteredRowOutcome, NullBehavior } from '../analyzers/options.ts';
import {
  ApproxQuantile,
  ApproxQuantiles,
  ExactQuantile,
  InterquartileRange,
} from '../analyzers/quantiles.ts';
import { double } from '../analyzers/scala-text.ts';
import {
  Correlation,
  Kurtosis,
  Skewness,
  StandardDeviation,
  Variance,
} from '../analyzers/spread.ts';
import { Mean, RatioOfSums, Sum, ZerosCount } from '../analyzers/sums.ts';
import { DeequError } from '../errors.ts';
import { JsonDouble, type JsonFields, type JsonReader } from './json.ts';

/** How the settings of a kind of analyzer are stored. */
interface AnalyzerFormat<A extends Analyzer = any> {
  readonly name: string;
  readonly type: new (...settings: any[]) => A;
  readonly write: (analyzer: A) => JsonFields;
  readonly read: (json: JsonReader) => A;
}

function format<A extends Analyzer>(
  name: string,
  type: new (...settings: any[]) => A,
  write: (analyzer: A) => JsonFields,
  read: (json: JsonReader) => A,
): AnalyzerFormat<A> {
  return { name, type, write, read };
}

/** The format of an analyzer of one column that takes a condition and nothing else. */
function columnFormat<A extends Analyzer & { readonly column: string }>(
  name: string,
  type: new (column: string, options: WhereOptions) => A,
): AnalyzerFormat<A> {
  return format(
    name,
    type,
    ({ column, where }) => ({ column, where }),
    (json) => new type(json.text('column'), readWhere(json)),
  );
}

type WithOptions = Analyzer & AnalyzerOptions;

/** The format of an analyzer of one column that also takes options for NULLs and row results. */
function columnOptionsFormat<A extends WithOptions & { readonly column: string }>(
  name: string,
  type: new (column: string, options: WhereOptions & AnalyzerOptions) => A,
): AnalyzerFormat<A> {
  return format(
    name,
    type,
    (analyzer) => ({
      column: analyzer.column,
      where: analyzer.where,
      analyzerOptions: writeOptions(analyzer),
    }),
    (json) => new type(json.text('column'), { ...readWhere(json), ...readOptions(json) }),
  );
}

/**
 * The format of an analyzer of several columns. Deequ leaves out the condition of most of them,
 * but reads files that have one.
 */
function columnsFormat<A extends WithOptions>(
  name: string,
  type: new (columns: string[], options: WhereOptions & AnalyzerOptions) => A,
): AnalyzerFormat<A> {
  return format(
    name,
    type,
    (analyzer) => ({
      columns: analyzer.columns,
      where: analyzer.where,
      analyzerOptions: writeOptions(analyzer),
    }),
    (json) => new type(json.texts('columns'), { ...readWhere(json), ...readOptions(json) }),
  );
}

const FORMATS: readonly AnalyzerFormat[] = [
  format(
    'Size',
    Size,
    ({ where }) => ({ where }),
    (json) => new Size(readWhere(json)),
  ),
  columnFormat('ZerosCount', ZerosCount),
  columnOptionsFormat('Completeness', Completeness),
  format<Compliance<string>>(
    'Compliance',
    Compliance,
    (analyzer) => ({
      where: analyzer.where,
      instance: analyzer.instance,
      predicate: analyzer.predicate,
      columns: analyzer.columns,
      analyzerOptions: writeOptions(analyzer),
    }),
    (json) =>
      new Compliance(json.text('instance'), json.text('predicate'), {
        ...readWhere(json),
        ...readOptions(json),
        columns: json.has('columns') ? json.texts('columns') : [],
      }),
  ),
  format(
    'PatternMatch',
    PatternMatch,
    (analyzer) => ({
      column: analyzer.column,
      where: analyzer.where,
      pattern: patternText(analyzer.pattern),
      analyzerOptions: writeOptions(analyzer),
      // Not known to Deequ, which reads the pattern as a Java one.
      regExp: analyzer.pattern instanceof RegExp ? regExpFields(analyzer.pattern) : undefined,
    }),
    (json) =>
      new PatternMatch(json.text('column'), readPattern(json), {
        ...readWhere(json),
        ...readOptions(json),
      }),
  ),
  columnFormat('Sum', Sum),
  format(
    'RatioOfSums',
    RatioOfSums,
    ({ numerator, denominator, where }) => ({ numerator, denominator, where }),
    (json) => new RatioOfSums(json.text('numerator'), json.text('denominator'), readWhere(json)),
  ),
  columnFormat('Mean', Mean),
  columnOptionsFormat('Minimum', Minimum),
  columnOptionsFormat('Maximum', Maximum),
  columnOptionsFormat('MinLength', MinLength),
  columnOptionsFormat('MaxLength', MaxLength),
  columnFormat('Range', Range),
  columnFormat('InterquartileRange', InterquartileRange),
  columnsFormat('CountDistinct', CountDistinct),
  columnsFormat('Distinctness', Distinctness),
  columnFormat('Entropy', Entropy),
  columnsFormat('MutualInformation', MutualInformation),
  columnsFormat('UniqueValueRatio', UniqueValueRatio),
  columnsFormat('Uniqueness', Uniqueness),
  columnsFormat('DuplicateRowCount', DuplicateRowCount),
  format('Histogram', Histogram, writeHistogram, readHistogram),
  format('HistogramBinned', HistogramBinned, writeHistogramBinned, readHistogramBinned),
  columnFormat('DataType', DataType),
  columnFormat('ApproxCountDistinct', ApproxCountDistinct),
  format(
    'Correlation',
    Correlation,
    ({ firstColumn, secondColumn, where }) => ({ firstColumn, secondColumn, where }),
    (json) =>
      new Correlation(json.text('firstColumn'), json.text('secondColumn'), readWhere(json)),
  ),
  columnFormat('StandardDeviation', StandardDeviation),
  columnFormat('Variance', Variance),
  columnFormat('Skewness', Skewness),
  columnFormat('Kurtosis', Kurtosis),
  format(
    'ApproxQuantile',
    ApproxQuantile,
    ({ column, quantile, relativeError, where }) => ({
      column,
      quantile: new JsonDouble(quantile),
      relativeError: new JsonDouble(relativeError),
      where,
    }),
    (json) =>
      new ApproxQuantile(json.text('column'), json.number('quantile'), {
        relativeError: json.number('relativeError'),
        ...readWhere(json),
      }),
  ),
  format(
    'ApproxQuantiles',
    ApproxQuantiles,
    ({ column, quantiles, relativeError }) => ({
      column,
      quantiles: quantiles.map(double).join(','),
      relativeError: new JsonDouble(relativeError),
    }),
    (json) => {
      const quantiles = json.text('quantiles').split(',').filter(Boolean).map(Number);
      const relativeError = json.number('relativeError');
      return new ApproxQuantiles(json.text('column'), quantiles, { relativeError });
    },
  ),
  format(
    'ExactQuantile',
    ExactQuantile,
    ({ column, quantile, where }) => ({ column, quantile: new JsonDouble(quantile), where }),
    (json) => new ExactQuantile(json.text('column'), json.number('quantile'), readWhere(json)),
  ),
  format('KLLSketch', KLLSketch, writeKllSketch, readKllSketch),
];

/** What a JavaScript pattern needs besides its text to be created again. */
function regExpFields(pattern: RegExp): JsonFields {
  return { source: pattern.source, flags: flagsOf(pattern) };
}

function readPattern(json: JsonReader): string | RegExp {
  if (!json.has('regExp')) {
    return json.text('pattern');
  }
  const fields = json.object('regExp');
  return new RegExp(fields.text('source'), fields.text('flags'));
}

const BY_NAME = new Map(FORMATS.map((item) => [item.name, item]));
const BY_TYPE = new Map<unknown, AnalyzerFormat>(FORMATS.map((item) => [item.type, item]));

/** Writes the settings of an analyzer in the format of Deequ. */
export function writeAnalyzer(analyzer: Analyzer): JsonFields {
  const known = BY_TYPE.get(analyzer.constructor);
  if (known === undefined) {
    throw new DeequError(
      'UNSUPPORTED',
      `Unable to serialize analyzer ${analyzer}: Deequ has no format for it.`,
    );
  }
  return { analyzerName: known.name, ...known.write(analyzer) };
}

/** Creates the analyzer whose settings were stored. */
export function readAnalyzer(json: JsonReader): Analyzer {
  const name = json.text('analyzerName');
  const known = BY_NAME.get(name);
  if (known === undefined) {
    throw new DeequError('INVALID_DATA', `Unable to deserialize analyzer ${name}.`);
  }
  return known.read(json);
}

function readWhere(json: JsonReader): WhereOptions {
  return { where: json.optionalText('where') };
}

const NULL_BEHAVIORS: Readonly<Record<string, NullBehavior>> = {
  Ignore: 'ignore',
  EmptyString: 'empty-string',
  Fail: 'fail',
};
const FILTERED_ROWS: Readonly<Record<string, FilteredRowOutcome>> = { TRUE: 'true', NULL: 'null' };

function writeOptions({ nullBehavior, filteredRow }: AnalyzerOptions): JsonFields | undefined {
  return nullBehavior === undefined && filteredRow === undefined
    ? undefined
    : {
        nullBehavior: nameOf(NULL_BEHAVIORS, nullBehavior ?? 'ignore'),
        filteredRow: nameOf(FILTERED_ROWS, filteredRow ?? 'true'),
      };
}

function readOptions(json: JsonReader): AnalyzerOptions {
  if (!json.has('analyzerOptions')) {
    return {};
  }
  const options = json.object('analyzerOptions');
  return {
    nullBehavior: valueOf(NULL_BEHAVIORS, options.optionalText('nullBehavior')),
    filteredRow: valueOf(FILTERED_ROWS, options.optionalText('filteredRow')),
  };
}

function nameOf<Value>(names: Readonly<Record<string, Value>>, value: Value): string {
  return Object.keys(names).find((name) => names[name] === value)!;
}

function valueOf<Value>(
  names: Readonly<Record<string, Value>>,
  name: string | undefined,
): Value | undefined {
  if (name !== undefined && !Object.hasOwn(names, name)) {
    throw new DeequError('INVALID_DATA', `Unknown analyzer option ${name}`);
  }
  return name === undefined ? undefined : names[name];
}

/** The settings that Deequ knows for histograms but does not store in full. */
function writeHistogramBase(analyzer: {
  readonly aggregate: HistogramAggregate;
  readonly computeFrequenciesAsRatio: boolean;
}): JsonFields {
  const { aggregate, computeFrequenciesAsRatio } = analyzer;
  return {
    aggregateFunction: aggregate === 'count' ? undefined : 'sum',
    aggregateColumn: aggregate === 'count' ? undefined : aggregate.sum,
    computeFrequenciesAsRatio: computeFrequenciesAsRatio ? undefined : false,
  };
}

function readHistogramBase(json: JsonReader): HistogramBaseOptions {
  const aggregateFunction = json.optionalText('aggregateFunction') ?? 'count';
  if (aggregateFunction !== 'count' && aggregateFunction !== 'sum') {
    throw new DeequError('INVALID_DATA', `Unknown aggregate function ${aggregateFunction}`);
  }
  return {
    ...readWhere(json),
    aggregate: aggregateFunction === 'sum' ? { sum: json.text('aggregateColumn') } : 'count',
    computeFrequenciesAsRatio: json.optionalBoolean('computeFrequenciesAsRatio'),
  };
}

function writeHistogram(analyzer: Histogram): JsonFields {
  if (analyzer.binningFunction !== undefined) {
    throw new DeequError(
      'UNSUPPORTED',
      `Unable to serialize analyzer ${analyzer}: a binningFunction cannot be stored.`,
    );
  }
  const { column, maxDetailBins, where } = analyzer;
  return { column, maxDetailBins, where, ...writeHistogramBase(analyzer) };
}

function readHistogram(json: JsonReader): Histogram {
  return new Histogram(json.text('column'), {
    maxDetailBins: json.optionalNumber('maxDetailBins'),
    ...readHistogramBase(json),
  });
}

function writeHistogramBinned(analyzer: HistogramBinned): JsonFields {
  const { column, binCount, customEdges, includeOverflowBins, where } = analyzer;
  return {
    column,
    binCount,
    customEdges: customEdges?.map((edge) => new JsonDouble(edge)),
    includeOverflowBins: includeOverflowBins ? true : undefined,
    where,
    ...writeHistogramBase(analyzer),
  };
}

function readHistogramBinned(json: JsonReader): HistogramBinned {
  return new HistogramBinned(json.text('column'), {
    binCount: json.optionalNumber('binCount'),
    customEdges: json.has('customEdges') ? json.numbers('customEdges') : undefined,
    includeOverflowBins: json.optionalBoolean('includeOverflowBins'),
    ...readHistogramBase(json),
  });
}

function writeKllSketch(analyzer: KLLSketch): JsonFields {
  const { column, parameters, sketchSize, shrinkingFactor, numberOfBuckets } = analyzer;
  return parameters === undefined
    ? { column }
    : {
        column,
        sketchSize,
        shrinkingFactor: new JsonDouble(shrinkingFactor),
        numberOfBuckets,
      };
}

function readKllSketch(json: JsonReader): KLLSketch {
  const fields = ['sketchSize', 'shrinkingFactor', 'numberOfBuckets'];
  return new KLLSketch(
    json.text('column'),
    fields.every((field) => json.has(field))
      ? {
          sketchSize: json.number('sketchSize'),
          shrinkingFactor: json.number('shrinkingFactor'),
          numberOfBuckets: json.number('numberOfBuckets'),
        }
      : undefined,
  );
}

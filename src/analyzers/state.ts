import { DeequError, require } from '../errors.ts';
import { compareNumbers } from '../sql/compare.ts';
import {
  type CoMoments,
  correlationDivisor,
  mergeCoMoments,
  mergeMoments,
  type Moments,
} from '../stats/moments.ts';
import type { HyperLogLog } from '../stats/hyperloglog.ts';
import type { KllSketch } from '../stats/kll.ts';
import type { PercentileDigest } from '../stats/percentile-digest.ts';
import { addTotals, asDouble, type Total } from '../stats/sums.ts';
import type { ByteReader, ByteWriter } from './bytes.ts';

/**
 * What an analyzer keeps of the data it has seen. The states of two datasets can be combined
 * into the state of both, without the data.
 */
export interface State<S> {
  sum(other: S): S;
}

/** Some states still contribute to a merge even when they have no metric on their own. */
export interface DoubleValuedState<S, Value extends number | undefined = number> extends State<S> {
  metricValue(): Value;
}

/** Writes a state to bytes and reads it again; the layout is the one of Deequ. */
export interface StateCodec<S> {
  write(state: S, out: ByteWriter): void;
  read(input: ByteReader): S;
}

export class NumMatches implements DoubleValuedState<NumMatches> {
  readonly numMatches: number;

  constructor(numMatches: number) {
    this.numMatches = numMatches;
  }

  sum(other: NumMatches): NumMatches {
    return new NumMatches(this.numMatches + other.numMatches);
  }

  metricValue(): number {
    return this.numMatches;
  }

  static readonly codec: StateCodec<NumMatches> = {
    write: (state, out) => out.long(state.numMatches),
    read: (input) => new NumMatches(input.long()),
  };
}

export class NumMatchesAndCount implements DoubleValuedState<NumMatchesAndCount, number | undefined> {
  readonly numMatches: number;
  readonly count: number;
  readonly hasKnown: boolean;

  constructor(numMatches: number, count: number, hasKnown = true) {
    this.numMatches = numMatches;
    this.count = count;
    this.hasKnown = hasKnown;
  }

  sum(other: NumMatchesAndCount): NumMatchesAndCount {
    return new NumMatchesAndCount(
      this.numMatches + other.numMatches,
      this.count + other.count,
      this.hasKnown || other.hasKnown,
    );
  }

  metricValue(): number | undefined {
    if (!this.hasKnown) return undefined;
    return this.count === 0 ? NaN : this.numMatches / this.count;
  }

  static readonly codec: StateCodec<NumMatchesAndCount> = {
    write: (state, out) => {
      if (!state.hasKnown) {
        throw new DeequError(
          'UNSUPPORTED',
          'Deequ files cannot distinguish all NULL predicates from all false. ' +
            'Use InMemoryStateProvider to merge this partition.',
        );
      }
      out.long(state.numMatches);
      out.long(state.count);
    },
    read: (input) => new NumMatchesAndCount(input.long(), input.long()),
  };
}

export class MinState implements DoubleValuedState<MinState> {
  readonly minValue: number;

  constructor(minValue: number) {
    this.minValue = minValue;
  }

  sum(other: MinState): MinState {
    return compareNumbers(this.minValue, other.minValue) <= 0 ? this : other;
  }

  metricValue(): number {
    return this.minValue;
  }

  static readonly codec: StateCodec<MinState> = {
    write: (state, out) => out.double(state.minValue),
    read: (input) => new MinState(input.double()),
  };
}

export class MaxState implements DoubleValuedState<MaxState> {
  readonly maxValue: number;

  constructor(maxValue: number) {
    this.maxValue = maxValue;
  }

  sum(other: MaxState): MaxState {
    return compareNumbers(this.maxValue, other.maxValue) >= 0 ? this : other;
  }

  metricValue(): number {
    return this.maxValue;
  }

  static readonly codec: StateCodec<MaxState> = {
    write: (state, out) => out.double(state.maxValue),
    read: (input) => new MaxState(input.double()),
  };
}

export class RangeState implements DoubleValuedState<RangeState> {
  readonly minValue: number;
  readonly maxValue: number;

  constructor(minValue: number, maxValue: number) {
    this.minValue = minValue;
    this.maxValue = maxValue;
  }

  sum(other: RangeState): RangeState {
    return new RangeState(
      compareNumbers(this.minValue, other.minValue) <= 0 ? this.minValue : other.minValue,
      compareNumbers(this.maxValue, other.maxValue) >= 0 ? this.maxValue : other.maxValue,
    );
  }

  metricValue(): number {
    return this.maxValue - this.minValue;
  }

  static readonly codec: StateCodec<RangeState> = {
    write: (state, out) => {
      out.double(state.minValue);
      out.double(state.maxValue);
    },
    read: (input) => new RangeState(input.double(), input.double()),
  };
}

/** Deequ writes totals as doubles. Never save an overflowing decimal as a valid result. */
function writeTotal(out: ByteWriter, total: number | undefined): void {
  if (total === undefined) {
    throw new DeequError('EMPTY_STATE', 'The decimal sum exceeds its precision.');
  }
  out.double(total);
}

export class SumState implements DoubleValuedState<SumState, number | undefined> {
  readonly #total: Total;
  readonly total: number | undefined;

  constructor(total: Total) {
    this.#total = total;
    this.total = asDouble(total);
  }

  sum(other: SumState): SumState {
    return new SumState(addTotals(this.#total, other.#total));
  }

  metricValue(): number | undefined {
    return this.total;
  }

  static readonly codec: StateCodec<SumState> = {
    write: (state, out) => writeTotal(out, state.total),
    read: (input) => new SumState(input.double()),
  };
}

export class MeanState implements DoubleValuedState<MeanState, number | undefined> {
  readonly #total: Total;
  readonly total: number | undefined;
  readonly count: number;

  constructor(total: Total, count: number) {
    this.#total = total;
    this.total = asDouble(total);
    this.count = count;
  }

  sum(other: MeanState): MeanState {
    return new MeanState(addTotals(this.#total, other.#total), this.count + other.count);
  }

  metricValue(): number | undefined {
    if (this.count === 0) return NaN;
    return this.total === undefined ? undefined : this.total / this.count;
  }

  static readonly codec: StateCodec<MeanState> = {
    write: (state, out) => {
      writeTotal(out, state.total);
      out.long(state.count);
    },
    read: (input) => new MeanState(input.double(), input.long()),
  };
}

export class RatioOfSumsState implements DoubleValuedState<RatioOfSumsState, number | undefined> {
  readonly #above: Total | undefined;
  readonly #below: Total | undefined;
  readonly numerator: number | undefined;
  readonly denominator: number | undefined;

  constructor(numerator: Total | undefined, denominator: Total | undefined) {
    this.#above = numerator;
    this.#below = denominator;
    this.numerator = asDouble(numerator);
    this.denominator = asDouble(denominator);
  }

  sum(other: RatioOfSumsState): RatioOfSumsState {
    const add = (a: Total | undefined, b: Total | undefined) =>
      a === undefined || b === undefined ? a ?? b : addTotals(a, b);
    return new RatioOfSumsState(add(this.#above, other.#above), add(this.#below, other.#below));
  }

  metricValue(): number | undefined {
    const { numerator, denominator } = this;
    return numerator === undefined || denominator === undefined
      ? undefined
      : numerator / denominator;
  }
}

/** Reads and writes the first moments in the order in which they build on each other. */
function momentsCodec<S extends { readonly moments: Moments }>(
  fields: readonly (keyof Moments)[],
  create: (moments: Moments) => S,
): StateCodec<S> {
  return {
    write: (state, out) => fields.forEach((field) => out.double(state.moments[field])),
    read: (input) => {
      const moments = { n: 0, avg: 0, m2: 0, m3: 0, m4: 0 };
      fields.forEach((field) => {
        moments[field] = input.double();
      });
      return create(moments);
    },
  };
}

export class VarianceState implements DoubleValuedState<VarianceState> {
  readonly moments: Moments;

  constructor(moments: Moments) {
    require(moments.n > 0, 'Variance is undefined for n = 0.');
    this.moments = moments;
  }

  sum(other: VarianceState): VarianceState {
    return new VarianceState(mergeMoments(this.moments, other.moments));
  }

  metricValue(): number {
    return this.moments.m2 / this.moments.n;
  }

  static readonly codec = momentsCodec(['n', 'avg', 'm2'], (moments) => new VarianceState(moments));
}

export class StandardDeviationState implements DoubleValuedState<StandardDeviationState> {
  readonly moments: Moments;

  constructor(moments: Moments) {
    require(moments.n > 0, 'Standard deviation is undefined for n = 0.');
    this.moments = moments;
  }

  sum(other: StandardDeviationState): StandardDeviationState {
    return new StandardDeviationState(mergeMoments(this.moments, other.moments));
  }

  metricValue(): number {
    return Math.sqrt(this.moments.m2 / this.moments.n);
  }

  static readonly codec = momentsCodec(
    ['n', 'avg', 'm2'],
    (moments) => new StandardDeviationState(moments),
  );
}

export class SkewnessState implements DoubleValuedState<SkewnessState> {
  readonly moments: Moments;

  constructor(moments: Moments) {
    require(moments.n > 0, 'Skewness is undefined for n = 0.');
    this.moments = moments;
  }

  sum(other: SkewnessState): SkewnessState {
    return new SkewnessState(mergeMoments(this.moments, other.moments));
  }

  metricValue(): number {
    const { n, m2, m3 } = this.moments;
    return m2 === 0 ? 0 : (Math.sqrt(n) * m3) / m2 ** 1.5;
  }

  static readonly codec = momentsCodec(
    ['n', 'avg', 'm2', 'm3'],
    (moments) => new SkewnessState(moments),
  );
}

export class KurtosisState implements DoubleValuedState<KurtosisState> {
  readonly moments: Moments;

  constructor(moments: Moments) {
    require(moments.n > 0, 'Kurtosis is undefined for n = 0.');
    this.moments = moments;
  }

  sum(other: KurtosisState): KurtosisState {
    return new KurtosisState(mergeMoments(this.moments, other.moments));
  }

  metricValue(): number {
    const { n, m2, m4 } = this.moments;
    return m2 === 0 ? 0 : (n * m4) / (m2 * m2) - 3;
  }

  static readonly codec = momentsCodec(
    ['n', 'avg', 'm2', 'm3', 'm4'],
    (moments) => new KurtosisState(moments),
  );
}

export class CorrelationState implements DoubleValuedState<CorrelationState> {
  readonly moments: CoMoments;

  constructor(moments: CoMoments) {
    require(moments.n > 0, 'Correlation undefined for n = 0.');
    this.moments = moments;
  }

  sum(other: CorrelationState): CorrelationState {
    return new CorrelationState(mergeCoMoments(this.moments, other.moments));
  }

  metricValue(): number {
    const { ck, xMk, yMk } = this.moments;
    return ck / correlationDivisor(xMk, yMk);
  }

  static readonly codec: StateCodec<CorrelationState> = {
    write: ({ moments }, out) => {
      out.double(moments.n);
      out.double(moments.xAvg);
      out.double(moments.yAvg);
      out.double(moments.ck);
      out.double(moments.xMk);
      out.double(moments.yMk);
    },
    read: (input) =>
      new CorrelationState({
        n: input.double(),
        xAvg: input.double(),
        yAvg: input.double(),
        ck: input.double(),
        xMk: input.double(),
        yMk: input.double(),
      }),
  };
}

export class InterquartileRangeState implements DoubleValuedState<InterquartileRangeState> {
  readonly q1: number;
  readonly q3: number;

  constructor(q1: number, q3: number) {
    this.q1 = q1;
    this.q3 = q3;
  }

  sum(): InterquartileRangeState {
    throw new DeequError(
      'UNSUPPORTED',
      'InterquartileRange states cannot be exactly merged. ' +
        'Use calculate() on the full dataset instead.',
    );
  }

  metricValue(): number {
    return this.q3 - this.q1;
  }

  static readonly codec: StateCodec<InterquartileRangeState> = {
    write: (state, out) => {
      out.double(state.q1);
      out.double(state.q3);
    },
    read: (input) => new InterquartileRangeState(input.double(), input.double()),
  };
}

export class ExactQuantileState implements DoubleValuedState<ExactQuantileState> {
  readonly exactQuantile: number;
  readonly quantile: number;

  constructor(exactQuantile: number, quantile: number) {
    this.exactQuantile = exactQuantile;
    this.quantile = quantile;
  }

  sum(): ExactQuantileState {
    throw new DeequError(
      'UNSUPPORTED',
      'ExactQuantile states cannot be exactly merged. ' +
        'Use calculate() on the full dataset instead.',
    );
  }

  metricValue(): number {
    return this.exactQuantile;
  }
}

export class ApproxQuantileState implements State<ApproxQuantileState> {
  readonly digest: PercentileDigest;

  constructor(digest: PercentileDigest) {
    this.digest = digest;
  }

  sum(other: ApproxQuantileState): ApproxQuantileState {
    return new ApproxQuantileState(this.digest.merge(other.digest));
  }
}

export class ApproxCountDistinctState implements DoubleValuedState<ApproxCountDistinctState> {
  readonly sketch: HyperLogLog;

  constructor(sketch: HyperLogLog) {
    this.sketch = sketch;
  }

  sum(other: ApproxCountDistinctState): ApproxCountDistinctState {
    return new ApproxCountDistinctState(this.sketch.merge(other.sketch));
  }

  metricValue(): number {
    return this.sketch.count();
  }
}

export class KLLState implements State<KLLState> {
  readonly sketch: KllSketch;
  readonly globalMax: number;
  readonly globalMin: number;

  constructor(sketch: KllSketch, globalMax: number, globalMin: number) {
    this.sketch = sketch;
    this.globalMax = globalMax;
    this.globalMin = globalMin;
  }

  sum(other: KLLState): KLLState {
    return new KLLState(
      this.sketch.merge(other.sketch),
      Math.max(this.globalMax, other.globalMax),
      Math.min(this.globalMin, other.globalMin),
    );
  }
}

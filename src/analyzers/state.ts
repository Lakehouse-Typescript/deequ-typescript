import { DeequError, require } from '../errors.ts';
import {
  type CoMoments,
  mergeCoMoments,
  mergeMoments,
  type Moments,
} from '../stats/moments.ts';
import type { HyperLogLog } from '../stats/hyperloglog.ts';
import type { KllSketch } from '../stats/kll.ts';
import type { PercentileDigest } from '../stats/percentile-digest.ts';
import type { ByteReader, ByteWriter } from './bytes.ts';

/**
 * What an analyzer keeps of the data it has seen. The states of two datasets can be combined
 * into the state of both, without the data.
 */
export interface State<S> {
  sum(other: S): S;
}

/** A state from which a single number is computed. */
export interface DoubleValuedState<S> extends State<S> {
  metricValue(): number;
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

export class NumMatchesAndCount implements DoubleValuedState<NumMatchesAndCount> {
  readonly numMatches: number;
  readonly count: number;

  constructor(numMatches: number, count: number) {
    this.numMatches = numMatches;
    this.count = count;
  }

  sum(other: NumMatchesAndCount): NumMatchesAndCount {
    return new NumMatchesAndCount(this.numMatches + other.numMatches, this.count + other.count);
  }

  metricValue(): number {
    return this.count === 0 ? NaN : this.numMatches / this.count;
  }

  static readonly codec: StateCodec<NumMatchesAndCount> = {
    write: (state, out) => {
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
    return new MinState(Math.min(this.minValue, other.minValue));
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
    return new MaxState(Math.max(this.maxValue, other.maxValue));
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
      Math.min(this.minValue, other.minValue),
      Math.max(this.maxValue, other.maxValue),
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

export class SumState implements DoubleValuedState<SumState> {
  readonly total: number;

  constructor(total: number) {
    this.total = total;
  }

  sum(other: SumState): SumState {
    return new SumState(this.total + other.total);
  }

  metricValue(): number {
    return this.total;
  }

  static readonly codec: StateCodec<SumState> = {
    write: (state, out) => out.double(state.total),
    read: (input) => new SumState(input.double()),
  };
}

export class MeanState implements DoubleValuedState<MeanState> {
  readonly total: number;
  readonly count: number;

  constructor(total: number, count: number) {
    this.total = total;
    this.count = count;
  }

  sum(other: MeanState): MeanState {
    return new MeanState(this.total + other.total, this.count + other.count);
  }

  metricValue(): number {
    return this.count === 0 ? NaN : this.total / this.count;
  }

  static readonly codec: StateCodec<MeanState> = {
    write: (state, out) => {
      out.double(state.total);
      out.long(state.count);
    },
    read: (input) => new MeanState(input.double(), input.long()),
  };
}

export class RatioOfSumsState implements DoubleValuedState<RatioOfSumsState> {
  readonly numerator: number;
  readonly denominator: number;

  constructor(numerator: number, denominator: number) {
    this.numerator = numerator;
    this.denominator = denominator;
  }

  sum(other: RatioOfSumsState): RatioOfSumsState {
    return new RatioOfSumsState(
      this.numerator + other.numerator,
      this.denominator + other.denominator,
    );
  }

  metricValue(): number {
    return this.numerator / this.denominator;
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
    return ck / Math.sqrt(xMk * yMk);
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

import { compareDoubles } from './kll.ts';

const COMPRESS_THRESHOLD = 10_000;
const HEAD_SIZE = 50_000;
const SAMPLE_BYTES = 24;
const HEADER_BYTES = 24;

/** Sampled values in ascending order, with what is known about their ranks. */
interface Samples {
  readonly length: number;
  readonly values: Float64Array;
  /** The number of values between a sample and the one before it. */
  readonly gaps: Float64Array;
  /** How much further the rank of a sample can be. */
  readonly deltas: Float64Array;
}

const NO_SAMPLES: Samples = samplesOf(0);

function samplesOf(length: number): Samples {
  return {
    length,
    values: new Float64Array(length),
    gaps: new Float64Array(length),
    deltas: new Float64Array(length),
  };
}

/**
 * Approximate percentiles by the algorithm of Greenwald and Khanna, as Spark's `percentile_approx`
 * computes them. A digest in the stored form cannot take more values, only merge.
 */
export class PercentileDigest {
  readonly relativeError: number;
  readonly count: number;
  readonly #compressThreshold: number;
  readonly #samples: Samples;

  constructor(
    relativeError: number,
    count = 0,
    samples: Samples = NO_SAMPLES,
    compressThreshold = COMPRESS_THRESHOLD,
  ) {
    this.relativeError = relativeError;
    this.count = count;
    this.#samples = samples;
    this.#compressThreshold = compressThreshold;
  }

  merge(other: PercentileDigest): PercentileDigest {
    if (other.count === 0) {
      return this;
    }
    if (this.count === 0) {
      return other;
    }
    const a = this.#samples;
    const b = other.#samples;
    const merged = samplesOf(a.length + b.length);
    const extraA = Math.floor(2 * other.relativeError * other.count);
    const extraB = Math.floor(2 * this.relativeError * this.count);
    let i = 0;
    let j = 0;
    for (let out = 0; out < merged.length; out++) {
      const fromA =
        j === b.length || (i < a.length && compareDoubles(a.values[i], b.values[j]) < 0);
      const bothLeft = i < a.length && j < b.length;
      const source = fromA ? a : b;
      const at = fromA ? i++ : j++;
      const extra = fromA ? (j > 0 ? extraA : 0) : i > 0 ? extraB : 0;
      merged.values[out] = source.values[at];
      merged.gaps[out] = source.gaps[at];
      merged.deltas[out] = source.deltas[at] + (bothLeft ? extra : 0);
    }
    const relativeError = Math.max(this.relativeError, other.relativeError);
    const count = this.count + other.count;
    return new PercentileDigest(
      relativeError,
      count,
      compress(merged, 2 * relativeError * count),
      other.#compressThreshold,
    );
  }

  /** The approximate percentiles for fractions from 0 to 1; empty when no value was added. */
  percentiles(fractions: readonly number[]): number[] {
    const { values, gaps, deltas, length } = this.#samples;
    if (this.count === 0 || length === 0) {
      return [];
    }
    let largest = -Infinity;
    for (let i = 0; i < length; i++) {
      largest = Math.max(largest, deltas[i] + gaps[i]);
    }
    const tolerance = Math.trunc(largest / 2);
    const result = new Array<number>(fractions.length);
    const ascending = fractions.map((_, i) => i).sort((a, b) => fractions[a] - fractions[b]);
    let index = 0;
    let rank = gaps[0];
    for (const position of ascending) {
      const fraction = fractions[position];
      if (fraction <= this.relativeError) {
        result[position] = values[0];
      } else if (fraction >= 1 - this.relativeError) {
        result[position] = values[length - 1];
      } else {
        const wanted = Math.ceil(fraction * this.count);
        while (
          index < length - 1 &&
          (rank + deltas[index] - tolerance > wanted || wanted > rank + tolerance)
        ) {
          index += 1;
          rank += gaps[index];
        }
        result[position] = values[index];
        if (index === length - 1) {
          rank = 0;
        }
      }
    }
    return result;
  }

  /** The byte layout of Spark's percentile digest. */
  toBytes(): Uint8Array {
    const { values, gaps, deltas, length } = this.#samples;
    const bytes = new Uint8Array(HEADER_BYTES + length * SAMPLE_BYTES);
    const view = new DataView(bytes.buffer);
    view.setInt32(0, this.#compressThreshold);
    view.setFloat64(4, this.relativeError);
    view.setBigInt64(12, BigInt(this.count));
    view.setInt32(20, length);
    for (let i = 0; i < length; i++) {
      const at = HEADER_BYTES + i * SAMPLE_BYTES;
      view.setFloat64(at, values[i]);
      view.setBigInt64(at + 8, BigInt(gaps[i]));
      view.setBigInt64(at + 16, BigInt(deltas[i]));
    }
    return bytes;
  }

  static fromBytes(bytes: Uint8Array): PercentileDigest {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const samples = samplesOf(view.getInt32(20));
    for (let i = 0; i < samples.length; i++) {
      const at = HEADER_BYTES + i * SAMPLE_BYTES;
      samples.values[i] = view.getFloat64(at);
      samples.gaps[i] = Number(view.getBigInt64(at + 8));
      samples.deltas[i] = Number(view.getBigInt64(at + 16));
    }
    const count = Number(view.getBigInt64(12));
    return new PercentileDigest(view.getFloat64(4), count, samples, view.getInt32(0));
  }
}

/** Collects values into a {@link PercentileDigest}. */
export class PercentileDigestBuilder {
  readonly #relativeError: number;
  readonly #head = new Float64Array(HEAD_SIZE);
  #headLength = 0;
  #count = 0;
  #samples = NO_SAMPLES;

  constructor(relativeError: number) {
    this.#relativeError = relativeError;
  }

  add(value: number): void {
    this.#head[this.#headLength++] = value;
    if (this.#headLength === HEAD_SIZE) {
      this.#insertHead();
      if (this.#samples.length >= COMPRESS_THRESHOLD) {
        this.#compress();
      }
    }
  }

  build(): PercentileDigest {
    this.#insertHead();
    this.#compress();
    return new PercentileDigest(this.#relativeError, this.#count, this.#samples);
  }

  #compress(): void {
    this.#samples = compress(this.#samples, 2 * this.#relativeError * this.#count);
  }

  #insertHead(): void {
    if (this.#headLength === 0) {
      return;
    }
    const head = this.#head.subarray(0, this.#headLength).sort();
    const old = this.#samples;
    const next = samplesOf(old.length + head.length);
    let at = 0;
    let out = 0;
    const copyOld = () => {
      next.values[out] = old.values[at];
      next.gaps[out] = old.gaps[at];
      next.deltas[out] = old.deltas[at];
      at += 1;
      out += 1;
    };
    for (let i = 0; i < head.length; i++) {
      while (at < old.length && compareDoubles(old.values[at], head[i]) <= 0) {
        copyOld();
      }
      this.#count += 1;
      const isEnd = out === 0 || (at === old.length && i === head.length - 1);
      next.values[out] = head[i];
      next.gaps[out] = 1;
      next.deltas[out] = isEnd ? 0 : Math.floor(2 * this.#relativeError * this.#count);
      out += 1;
    }
    while (at < old.length) {
      copyOld();
    }
    this.#samples = next;
    this.#headLength = 0;
  }
}

/** Joins neighbours as long as the ranks stay within the threshold. */
function compress(samples: Samples, threshold: number): Samples {
  const { values, gaps, deltas, length } = samples;
  // Both endpoints are kept, and a pair of gaps sums to at least two.
  if (length <= 2 || threshold <= 2) {
    return samples;
  }
  const kept = samplesOf(length);
  let start = kept.length;
  const keep = (value: number, gap: number, delta: number) => {
    start -= 1;
    kept.values[start] = value;
    kept.gaps[start] = gap;
    kept.deltas[start] = delta;
  };
  let at = length - 1;
  let gap = gaps[at];
  for (let i = length - 2; i >= 1; i--) {
    if (gaps[i] + gap + deltas[at] < threshold) {
      gap += gaps[i];
    } else {
      keep(values[at], gap, deltas[at]);
      at = i;
      gap = gaps[i];
    }
  }
  keep(values[at], gap, deltas[at]);
  keep(values[0], gaps[0], deltas[0]);
  return {
    length: kept.length - start,
    values: kept.values.slice(start),
    gaps: kept.gaps.slice(start),
    deltas: kept.deltas.slice(start),
  };
}

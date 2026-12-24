import { TABLE_9 } from './hll-table-9.ts';

/** Where the raw estimate of HyperLogLog is off, by how much, and up to where to count zeros. */
export interface BiasTable {
  readonly threshold: number;
  readonly estimates: readonly number[];
  readonly biases: readonly number[];
}

/** The precision of Deequ: 2^9 registers, about 5% error. */
export const DEFAULT_PRECISION = 9;

const REGISTERS_PER_WORD = 10;
const REGISTER_BITS = 6n;
const NEIGHBOURS = 6;

/** Estimates how many different values were added, from their 64-bit hashes. */
export class HyperLogLog {
  readonly precision: number;
  readonly registers: Uint8Array;
  readonly #table: BiasTable | undefined;

  constructor(
    precision = DEFAULT_PRECISION,
    table: BiasTable | undefined = precision === DEFAULT_PRECISION ? TABLE_9 : undefined,
    registers = new Uint8Array(1 << precision),
  ) {
    this.precision = precision;
    this.registers = registers;
    this.#table = table;
  }

  /** Adds a value by the upper and lower half of its hash. */
  add(high: number, low: number): void {
    const p = this.precision;
    const index = high >>> (32 - p);
    const upper = (high << p) | (low >>> (32 - p));
    const lower = (low << p) | (1 << (p - 1));
    const rank = (upper === 0 ? 32 + Math.clz32(lower) : Math.clz32(upper)) + 1;
    if (rank > this.registers[index]) {
      this.registers[index] = rank;
    }
  }

  merge(other: HyperLogLog): HyperLogLog {
    const registers = this.registers.slice();
    for (let i = 0; i < registers.length; i++) {
      registers[i] = Math.max(registers[i], other.registers[i]);
    }
    return new HyperLogLog(this.precision, this.#table, registers);
  }

  /**
   * The estimated number of different values. Spark's own `approx_count_distinct` relies on the
   * number of empty registers for raw estimates up to 2.5 values per register, Deequ does not.
   */
  count(zerosBelow = 0): number {
    const { registers } = this;
    const m = registers.length;
    let inverse = 0;
    let zeros = 0;
    for (const rank of registers) {
      inverse += 2 ** -rank;
      zeros += rank === 0 ? 1 : 0;
    }
    const estimate = (alpha(this.precision) * m * m) / inverse;
    if (zeros > 0) {
      const linear = m * Math.log(m / zeros);
      const { threshold } = this.#table ?? { threshold: 0 };
      if (linear <= threshold || estimate <= zerosBelow * m) {
        return Math.round(linear);
      }
    }
    return Math.round(estimate < 5 * m ? estimate - this.#bias(estimate) : estimate);
  }

  #bias(estimate: number): number {
    if (this.#table === undefined) {
      return 0;
    }
    const { estimates, biases } = this.#table;
    const distance = (i: number) => (estimate - estimates[i]) ** 2;
    let nearest = estimates.findIndex((known) => known >= estimate);
    nearest = nearest < 0 ? estimates.length : nearest;
    let low = Math.max(nearest - NEIGHBOURS + 1, 0);
    let high = Math.min(low + NEIGHBOURS, estimates.length);
    while (high < estimates.length && distance(high) < distance(low)) {
      low += 1;
      high += 1;
    }
    let sum = 0;
    for (let i = low; i < high; i++) {
      sum += biases[i];
    }
    return sum / (high - low);
  }

  /** The registers packed into 64-bit words, ten to a word, as Spark stores them. */
  toWords(): bigint[] {
    const words: bigint[] = [];
    for (let start = 0; start < this.registers.length; start += REGISTERS_PER_WORD) {
      let word = 0n;
      for (let i = Math.min(start + REGISTERS_PER_WORD, this.registers.length) - 1; i >= start; i--) {
        word = (word << REGISTER_BITS) | BigInt(this.registers[i]);
      }
      words.push(word);
    }
    return words;
  }

  /** Reads the 512 registers of a Deequ state from its 52 words. */
  static fromWords(words: readonly bigint[]): HyperLogLog {
    const result = new HyperLogLog();
    result.registers.forEach((_, i) => {
      const word = words[Math.floor(i / REGISTERS_PER_WORD)];
      const shift = BigInt(i % REGISTERS_PER_WORD) * REGISTER_BITS;
      result.registers[i] = Number((word >> shift) & 63n);
    });
    return result;
  }
}

function alpha(precision: number): number {
  switch (precision) {
    case 4:
      return 0.673;
    case 5:
      return 0.697;
    case 6:
      return 0.709;
    default:
      return 0.7213 / (1 + 1.079 / (1 << precision));
  }
}

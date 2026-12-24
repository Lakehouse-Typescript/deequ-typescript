function rotl(value: number, bits: number): number {
  return (value << bits) | (value >>> (32 - bits));
}

/** Scala's `MurmurHash3.bytesHash` of the eight bytes of a long. */
function hashLong(high: number, low: number, seed: number): number {
  let hash = seed;
  for (const word of [swapBytes(high), swapBytes(low)]) {
    const mixed = Math.imul(rotl(Math.imul(word, 0xcc9e2d51), 15), 0x1b873593);
    hash = (Math.imul(rotl(hash ^ mixed, 13), 5) + 0xe6546b64) | 0;
  }
  hash ^= 8;
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b);
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35);
  return hash ^ (hash >>> 16);
}

function swapBytes(word: number): number {
  return (
    (word << 24) | ((word & 0xff00) << 8) | ((word >>> 8) & 0xff00) | (word >>> 24)
  );
}

const ARRAY_SEED = 0x3c074a61;

/** The generator behind Spark's `rand(seed)` and `randomSplit`. */
export class XorShiftRandom {
  #high: number;
  #low: number;
  #gaussian: number | undefined;

  constructor(seed: number | bigint) {
    const bits = BigInt.asIntN(64, BigInt(seed));
    const [high, low] = [Number(bits >> 32n), Number(BigInt.asIntN(32, bits))];
    this.#low = hashLong(high, low, ARRAY_SEED);
    this.#high = hashLong(high, low, this.#low);
  }

  #next(mask: number): number {
    let high = this.#high;
    let low = this.#low;
    high ^= (high << 21) | (low >>> 11);
    low ^= low << 21;
    low ^= high >>> 3;
    high ^= (high << 4) | (low >>> 28);
    low ^= low << 4;
    this.#high = high;
    this.#low = low;
    return low & mask;
  }

  /** A double from 0 up to but not including 1, like `java.util.Random.nextDouble`. */
  nextDouble(): number {
    const high = this.#next(0x3ffffff);
    return (high * 0x8000000 + this.#next(0x7ffffff)) * 2 ** -53;
  }

  /** A normally distributed double, like `java.util.Random.nextGaussian`. */
  nextGaussian(): number {
    if (this.#gaussian !== undefined) {
      const value = this.#gaussian;
      this.#gaussian = undefined;
      return value;
    }
    for (;;) {
      const a = 2 * this.nextDouble() - 1;
      const b = 2 * this.nextDouble() - 1;
      const size = a * a + b * b;
      if (size < 1 && size !== 0) {
        const factor = Math.sqrt((-2 * Math.log(size)) / size);
        this.#gaussian = b * factor;
        return a * factor;
      }
    }
  }
}

/** Follows `java.util.Random`, which Deequ's tests take their series from. */
export class JavaRandom {
  #state: bigint;
  #saved: number | undefined;

  constructor(seed: number) {
    this.#state = BigInt.asUintN(48, BigInt(seed) ^ 0x5deece66dn);
  }

  #next(bits: number): number {
    this.#state = BigInt.asUintN(48, this.#state * 0x5deece66dn + 0xbn);
    return Number(this.#state >> BigInt(48 - bits));
  }

  /** A number from 0 up to the limit, without the limit. */
  nextInt(limit: number): number {
    if ((limit & -limit) === limit) {
      return Math.floor((limit * this.#next(31)) / 2 ** 31);
    }
    for (;;) {
      const bits = this.#next(31);
      const value = bits % limit;
      if (bits - value + (limit - 1) < 2 ** 31) {
        return value;
      }
    }
  }

  /** The order that Scala's `Random.shuffle` gives. */
  shuffle<T>(items: readonly T[]): T[] {
    const result = [...items];
    for (let n = result.length; n >= 2; n--) {
      const k = this.nextInt(n);
      [result[n - 1], result[k]] = [result[k], result[n - 1]];
    }
    return result;
  }

  nextDouble(): number {
    const high = this.#next(26);
    return (high * 2 ** 27 + this.#next(27)) * 2 ** -53;
  }

  nextGaussian(): number {
    const saved = this.#saved;
    if (saved !== undefined) {
      this.#saved = undefined;
      return saved;
    }
    for (;;) {
      const a = 2 * this.nextDouble() - 1;
      const b = 2 * this.nextDouble() - 1;
      const size = a * a + b * b;
      if (size < 1 && size !== 0) {
        const factor = Math.sqrt((-2 * Math.log(size)) / size);
        this.#saved = b * factor;
        return a * factor;
      }
    }
  }
}

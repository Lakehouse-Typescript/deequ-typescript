import { castCell } from '../sql/cast.ts';
import { UTC } from '../sql/datetime.ts';
import { fits } from '../sql/decimal.ts';
import { type DataType, DOUBLE, decimal, isFloating } from '../types/data-type.ts';
import type { Vector } from '../vector/vector.ts';

const SUM_PRECISION = 38;

/** Adds numbers as Spark's `sum` does: integers exactly, and floating-point ones in order. */
export class SumAccumulator {
  readonly #type: DataType;
  readonly #isExact: boolean;
  /** The part of an exact sum that is no longer changed, in units of the last digit. */
  #settled = 0n;
  #running = 0;
  #count = 0;

  constructor(type: DataType) {
    this.#type = type;
    this.#isExact = !isFloating(type);
  }

  /** How many numbers were added. */
  get count(): number {
    return this.#count;
  }

  /** Adds the values of the selected rows; NULLs are left out. */
  add(vector: Vector, selected: Uint8Array | undefined): void {
    const { nulls, length } = vector;
    if (vector.kind === 'bigint') {
      for (let i = 0; i < length; i++) {
        if ((selected === undefined || selected[i] === 1) && (nulls === null || nulls[i] === 0)) {
          this.#settled += vector.values[i];
          this.#count += 1;
        }
      }
      return;
    }
    const values = vector.values as Float64Array;
    const isExact = this.#isExact;
    let running = this.#running;
    let count = 0;
    for (let i = 0; i < length; i++) {
      if ((selected !== undefined && selected[i] === 0) || (nulls !== null && nulls[i] === 1)) {
        continue;
      }
      const value = values[i];
      const next = running + value;
      if (isExact && (next > Number.MAX_SAFE_INTEGER || next < Number.MIN_SAFE_INTEGER)) {
        this.#settled += BigInt(running) + BigInt(value);
        running = 0;
      } else {
        running = next;
      }
      count += 1;
    }
    this.#running = running;
    this.#count += count;
  }

  /** The sum as a double; undefined without any number, or when a decimal sum has no room. */
  toDouble(): number | undefined {
    if (this.#count === 0) {
      return undefined;
    }
    if (!this.#isExact) {
      return this.#running;
    }
    const total = this.#settled + BigInt(this.#running);
    if (this.#type.name !== 'decimal') {
      return Number(BigInt.asIntN(64, total));
    }
    const { precision, scale } = this.#type;
    const type = decimal(Math.min(precision + 10, SUM_PRECISION), scale);
    return fits(total, type.precision)
      ? (castCell(total, type, DOUBLE, UTC) as number)
      : undefined;
  }
}

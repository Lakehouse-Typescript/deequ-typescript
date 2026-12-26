import { fits, pow10, type ParsedDecimal } from '../sql/decimal.ts';
import { type DataType, isFloating, MAX_PRECISION } from '../types/data-type.ts';
import { decimalToDouble, type Vector } from '../vector/vector.ts';

/** Floating-point totals and Deequ files hold doubles. In memory keep exact digits until the end. */
export type Total = number | (ParsedDecimal & { readonly precision?: number });

/** Round once, after all partitions have contributed. An overflowing decimal has no metric. */
export function asDouble(total: Total | undefined): number | undefined {
  if (typeof total !== 'object') return total;
  const { unscaled, scale, precision } = total;
  return precision !== undefined && !fits(unscaled, precision)
    ? undefined
    : decimalToDouble(unscaled, scale);
}

export function addTotals(a: Total, b: Total): Total {
  if (typeof a === 'number' || typeof b === 'number') {
    const value = (t: Total) =>
      typeof t === 'number' ? t : decimalToDouble(t.unscaled, t.scale);
    return value(a) + value(b);
  }
  const scale = Math.max(a.scale, b.scale);
  const unscaled = a.unscaled * pow10(scale - a.scale) + b.unscaled * pow10(scale - b.scale);
  if (a.precision === undefined && b.precision === undefined) return { unscaled, scale };
  // Allow for different decimal scales after a schema change.
  const digits = Math.max(
    (a.precision ?? MAX_PRECISION) - a.scale,
    (b.precision ?? MAX_PRECISION) - b.scale,
  );
  return { unscaled, scale, precision: Math.min(digits + scale, MAX_PRECISION) };
}

/** Adds numbers: integers and decimals exactly, and floating-point ones in order. */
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

  /** The sum, or undefined if no value was added. */
  result(): Total | undefined {
    if (this.#count === 0) {
      return undefined;
    }
    if (!this.#isExact) {
      return this.#running;
    }
    const unscaled = this.#settled + BigInt(this.#running);
    if (this.#type.name !== 'decimal') {
      return { unscaled, scale: 0 };
    }
    const { precision, scale } = this.#type;
    return { unscaled, scale, precision: Math.min(precision + 10, MAX_PRECISION) };
  }
}

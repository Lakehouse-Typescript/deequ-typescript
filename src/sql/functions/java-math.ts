/** Functions whose last digit JavaScript engines calculate differently from Java. */

const DOUBLE = new Float64Array(1);
const WORDS = new Int32Array(DOUBLE.buffer);
const HIGH = new Uint8Array(Uint32Array.of(1).buffer)[0] === 1 ? 1 : 0;

export function highWord(value: number): number {
  DOUBLE[0] = value;
  return WORDS[HIGH];
}

export function fromWords(high: number, low: number): number {
  WORDS[HIGH] = high;
  WORDS[1 - HIGH] = low;
  return DOUBLE[0];
}

/** Multiplies by a power of two, unless the number or the result is too small for full precision. */
export function shift(value: number, exponent: number): number {
  DOUBLE[0] = value;
  WORDS[HIGH] += exponent << 20;
  return DOUBLE[0];
}

/** The cube root as `StrictMath.cbrt` calculates it. */
export function cbrt(value: number): number {
  if (value === 0 || !Number.isFinite(value)) {
    return value;
  }
  const x = Math.abs(value);
  // A first guess that divides the exponent by three.
  let t =
    x < 2 ** -1022
      ? fromWords(Math.trunc(highWord(x * 2 ** 54) / 3) + 696_219_795, 0)
      : fromWords(Math.trunc(highWord(x) / 3) + 715_094_163, 0);
  const s = 19 / 35 + ((t * t) / x) * t;
  t *= 5 / 14 + 45 / 28 / (s + 99 / 70 - 864 / 1225 / s);
  t = fromWords(highWord(t) + 1, 0);
  const r = x / (t * t);
  t += t * ((r - t) / (t + t + r));
  return value < 0 ? -t : t;
}

/** The length of the hypotenuse as `StrictMath.hypot` calculates it. */
export function hypot(x: number, y: number): number {
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    const isInfinite = Math.abs(x) === Infinity || Math.abs(y) === Infinity;
    return isInfinite ? Number.POSITIVE_INFINITY : Number.NaN;
  }
  let a = Math.max(Math.abs(x), Math.abs(y));
  let b = Math.min(Math.abs(x), Math.abs(y));
  if (highWord(a) - highWord(b) > 0x3c00000) {
    return a + b;
  }
  let scale = 1;
  if (a > 2 ** 500) {
    scale = 2 ** 600;
  } else if (b < 2 ** -500) {
    if (b === 0) {
      return a;
    }
    scale = 2 ** -600;
  }
  a /= scale;
  b /= scale;
  const difference = a - b;
  if (difference > b) {
    const a1 = fromWords(highWord(a), 0);
    const a2 = a - a1;
    return Math.sqrt(a1 * a1 - (b * -b - a2 * (a + a1))) * scale;
  }
  const twice = a + a;
  const b1 = fromWords(highWord(b), 0);
  const b2 = b - b1;
  const a1 = fromWords(highWord(a) + 0x00100000, 0);
  const a2 = twice - a1;
  return Math.sqrt(a1 * b1 - (difference * -difference - (a1 * b2 + a2 * b))) * scale;
}

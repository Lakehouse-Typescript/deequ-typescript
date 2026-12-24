import { type DecimalType, decimal, MAX_PRECISION } from '../types/data-type.ts';
import { wideCell } from '../vector/vector.ts';

const POWERS: bigint[] = [1n];
for (let i = 1; i <= 80; i++) {
  POWERS.push(POWERS[i - 1] * 10n);
}

/** A power of ten. */
export function pow10(exponent: number): bigint {
  return POWERS[exponent] ?? 10n ** BigInt(exponent);
}

/** The largest digit count whose integers all are safe JavaScript numbers. */
export const SAFE_DIGITS = 15;

function abs(value: bigint): bigint {
  return value < 0n ? -value : value;
}

/** The number of digits without the sign. */
export function digitCount(value: number | bigint): number {
  return String(value).length - (value < 0 ? 1 : 0);
}

/** Divides and rounds halves away from zero. */
export function divideHalfUp(dividend: bigint, divisor: bigint): bigint {
  const quotient = dividend / divisor;
  const rest = abs(dividend % divisor) * 2n;
  if (rest >= abs(divisor)) {
    return dividend < 0n !== divisor < 0n ? quotient - 1n : quotient + 1n;
  }
  return quotient;
}

/** Whether an unscaled value fits a number of digits. */
export function fits(unscaled: bigint, precision: number): boolean {
  return abs(unscaled) < pow10(precision);
}

/** Moves a value to another scale, rounding halves up; NULL when it has too many digits. */
export function rescale(
  unscaled: number | bigint,
  fromScale: number,
  to: DecimalType,
): number | bigint | null {
  if (typeof unscaled === 'number' && fromScale === to.scale) {
    if (to.precision >= 16 || Math.abs(unscaled) < 10 ** to.precision) {
      return unscaled;
    }
    return null;
  }
  let value = BigInt(unscaled);
  if (to.scale > fromScale) {
    value *= pow10(to.scale - fromScale);
  } else if (to.scale < fromScale) {
    value = divideHalfUp(value, pow10(fromScale - to.scale));
  }
  return fits(value, to.precision) ? wideCell(value) : null;
}

/** Replaces the digits of other scripts, which Java reads as well. */
export function asciiDigits(text: string): string {
  return text.replace(/[^\0-\x7f]/g, (char) => {
    const isDigit = (code: number): boolean => /\p{Nd}/u.test(String.fromCharCode(code));
    const code = char.charCodeAt(0);
    if (!isDigit(code)) {
      return char;
    }
    // The ten digits of a script start at a code that ends in 0 or 6.
    const last = code % 16;
    return String(last < 6 || (last < 10 && isDigit(code - last)) ? last : last - 6);
  });
}

/** A number as `unscaled / 10^scale`. */
export interface ParsedDecimal {
  readonly unscaled: bigint;
  /** Digits after the point; negative for numbers such as 1E+5. */
  readonly scale: number;
}

const NUMBER = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d{1,9}))?$/;

/** Reads what `new BigDecimal(text)` reads, or gives undefined. */
export function parseDecimal(text: string): ParsedDecimal | undefined {
  const match = NUMBER.exec(text);
  if (!match) {
    const ascii = asciiDigits(text);
    return ascii === text ? undefined : parseDecimal(ascii);
  }
  if ((match[2] ?? '') === '' && (match[3] ?? '') === '') {
    return undefined;
  }
  const digits = match[2] + (match[3] ?? '');
  const unscaled = BigInt(digits === '' ? '0' : digits);
  return {
    unscaled: match[1] === '-' ? -unscaled : unscaled,
    scale: (match[3] ?? '').length - Number(match[4] ?? 0),
  };
}

/** Fits a parsed number into a decimal type; NULL when it has too many digits. */
export function toDecimal(value: ParsedDecimal, to: DecimalType): number | bigint | null {
  const shift = to.scale - value.scale;
  let unscaled = value.unscaled;
  if (shift > 0) {
    if (unscaled !== 0n && shift > 2 * MAX_PRECISION) {
      return null;
    }
    unscaled = unscaled === 0n ? 0n : unscaled * pow10(shift);
  } else if (shift < 0) {
    unscaled = -shift > 10_000 ? 0n : divideHalfUp(unscaled, pow10(-shift));
  }
  return fits(unscaled, to.precision) ? wideCell(unscaled) : null;
}

/** Shrinks a result type to 38 digits, keeping at least 6 of them after the point. */
export function adjustPrecisionScale(precision: number, scale: number): DecimalType {
  if (precision <= MAX_PRECISION) {
    return decimal(precision, scale);
  }
  const integerDigits = precision - scale;
  const minimumScale = Math.min(scale, 6);
  return decimal(MAX_PRECISION, Math.max(MAX_PRECISION - integerDigits, minimumScale));
}

/** A decimal type of at most 38 digits. */
export function boundedDecimal(precision: number, scale: number): DecimalType {
  return decimal(Math.min(precision, MAX_PRECISION), Math.min(scale, MAX_PRECISION));
}

/** The type that holds the values of both decimals. */
export function widerDecimal(a: DecimalType, b: DecimalType): DecimalType {
  const scale = Math.max(a.scale, b.scale);
  const integerDigits = Math.max(a.precision - a.scale, b.precision - b.scale);
  return boundedDecimal(integerDigits + scale, scale);
}

import { SqlError } from '../../errors.ts';
import type { DataType } from '../../types/data-type.ts';
import { parseDecimal, pow10 } from '../decimal.ts';
import { divideRounded } from './rounding.ts';

interface Unscaled {
  readonly unscaled: bigint;
  readonly scale: number;
}

/** Java writes no more digits than these, except for decimals. */
const MOST_INTEGER = 309;
const MOST_FRACTION = 340;

/** A number pattern of `java.text.DecimalFormat` such as `#,##0.00`, for the US. */
export class DecimalFormat {
  readonly #type: DataType;
  readonly #minInteger: number;
  readonly #minFraction: number;
  readonly #maxFraction: number;
  readonly #groupSize: number;
  readonly #alwaysHasPoint: boolean;
  readonly #multiplier: number;
  readonly #positive: readonly [string, string];
  readonly #negative: readonly [string, string];

  /** `type` is the type of the numbers to write. */
  constructor(pattern: string, type: DataType) {
    this.#type = type;
    const [prefix, digits, suffix, negative] = splitPattern(pattern);
    const point = digits.indexOf('.');
    const whole = (point < 0 ? digits : digits.slice(0, point)).replaceAll(',', '');
    const fraction = point < 0 ? '' : digits.slice(point + 1);
    if (!/^#*0*$/.test(whole) || !/^0*#*$/.test(fraction) || /,(?:$|\.)/.test(digits)) {
      throw new SqlError(`Malformed number pattern '${pattern}'`);
    }
    let minInteger = whole.replaceAll('#', '').length;
    if (minInteger === 0 && !fraction.includes('0') && point > 0 && whole !== '') {
      minInteger = 1;
    }
    const isDecimal = type.name === 'decimal';
    this.#minInteger = isDecimal ? minInteger : Math.min(minInteger, MOST_INTEGER);
    const mostFraction = isDecimal ? fraction.length : MOST_FRACTION;
    const isOnlyFraction = point === 0 && !digits.includes('0') && fraction !== '';
    const minFraction = isOnlyFraction ? 1 : fraction.replaceAll('#', '').length;
    this.#minFraction = Math.min(minFraction, mostFraction);
    this.#maxFraction = Math.min(fraction.length, mostFraction);
    const comma = digits.lastIndexOf(',');
    this.#groupSize = comma < 0 ? 0 : (point < 0 ? digits.length : point) - comma - 1;
    this.#alwaysHasPoint = point >= 0 && fraction === '';
    this.#multiplier = factorOf(prefix.symbols + suffix.symbols);
    this.#positive = [prefix.text, suffix.text];
    const isSame = negative?.[0] === prefix.text && negative[1] === suffix.text;
    this.#negative = negative && !isSame ? negative : [`-${prefix.text}`, suffix.text];
  }

  format(cell: number | bigint): string {
    const type = this.#type;
    if (type.name === 'double' || type.name === 'float') {
      const value = (cell as number) * this.#multiplier;
      if (value !== value) {
        return 'NaN';
      }
      const isNegative = value < 0 || Object.is(value, -0);
      if (!Number.isFinite(value)) {
        return this.#wrap('∞', isNegative);
      }
      return this.#write(roundHalfEven(Math.abs(value), this.#maxFraction), isNegative);
    }
    const scale = type.name === 'decimal' ? type.scale : 0;
    const unscaled = BigInt(cell) * BigInt(this.#multiplier);
    const size = unscaled < 0n ? -unscaled : unscaled;
    const extra = scale - this.#maxFraction;
    const rounded =
      extra > 0
        ? { unscaled: divideRounded(size, extra, 'half-even'), scale: this.#maxFraction }
        : { unscaled: size, scale };
    return this.#write(rounded, unscaled < 0n);
  }

  #wrap(text: string, isNegative: boolean): string {
    const [prefix, suffix] = isNegative ? this.#negative : this.#positive;
    return prefix + text + suffix;
  }

  #write({ unscaled, scale }: Unscaled, isNegative: boolean): string {
    const digits = String(unscaled).padStart(scale + 1, '0');
    const whole = digits
      .slice(0, digits.length - scale)
      .replace(/^0+/, '')
      .padStart(this.#minInteger, '0');
    const fraction = digits
      .slice(digits.length - scale)
      .replace(/0+$/, '')
      .padEnd(this.#minFraction, '0');
    const shown = whole === '' && fraction === '' ? '0' : whole;
    const hasPoint = fraction !== '' || this.#alwaysHasPoint;
    return this.#wrap(
      `${groupBy(shown, this.#groupSize)}${hasPoint ? '.' : ''}${fraction}`,
      isNegative,
    );
  }
}

function groupBy(digits: string, size: number): string {
  if (size === 0) {
    return digits;
  }
  const parts: string[] = [];
  for (let end = digits.length; end > 0; end -= size) {
    parts.unshift(digits.slice(Math.max(0, end - size), end));
  }
  return parts.join(',');
}

interface Affix {
  readonly text: string;
  /** The characters outside of quotes. */
  readonly symbols: string;
}

function factorOf(symbols: string): number {
  const signs = symbols.replace(/[^%‰]/g, '');
  if (signs.length > 1) {
    throw new SqlError('A number pattern can have only one % or ‰');
  }
  return signs === '%' ? 100 : signs === '‰' ? 1000 : 1;
}

const AFFIX = "(?:'[^']*'|[^'#0,.;])*";
const PATTERN = new RegExp(`^(${AFFIX})([#0,.]*)(${AFFIX})(?:;(${AFFIX})[#0,.]*(${AFFIX}))?$`);

/** Splits a pattern into the text in front, the digits, the text behind and the negative form. */
function splitPattern(pattern: string): [Affix, string, Affix, [string, string]?] {
  const match = PATTERN.exec(pattern);
  if (!match) {
    throw new SqlError(`Malformed number pattern '${pattern}'`);
  }
  const [, before, digits, after, negativeBefore, negativeAfter] = match;
  const suffix = readAffix(after);
  if (suffix.symbols.startsWith('E0')) {
    throw new SqlError(`Exponents in number patterns are not supported: '${pattern}'`);
  }
  const negative: [string, string] | undefined =
    negativeBefore === undefined
      ? undefined
      : [readAffix(negativeBefore).text, readAffix(negativeAfter).text];
  return [readAffix(before), digits, suffix, negative];
}

function readAffix(source: string): Affix {
  const symbols = source.replace(/'[^']*'/g, '');
  const text = source.replace(/'([^']*)'|¤¤|¤/g, (part, quoted: string | undefined) =>
    quoted === undefined ? (part === '¤' ? '$' : 'USD') : quoted === '' ? "'" : quoted,
  );
  return { text, symbols };
}

/** Rounds the shortest digits of a double; a tie depends on its exact binary value. */
function roundHalfEven(value: number, digits: number): Unscaled {
  const parsed = parseDecimal(String(value)) as Unscaled;
  const extra = parsed.scale - digits;
  if (extra <= 0) {
    return parsed.scale >= 0
      ? parsed
      : { unscaled: parsed.unscaled * pow10(-parsed.scale), scale: 0 };
  }
  const divisor = pow10(extra);
  const isTie = (parsed.unscaled % divisor) * 2n === divisor;
  const order = isTie ? compareToExact(value, parsed) : 0;
  return {
    unscaled:
      order === 0
        ? divideRounded(parsed.unscaled, extra, 'half-even')
        : parsed.unscaled / divisor + (order > 0 ? 1n : 0n),
    scale: digits,
  };
}

/** Whether a double is a little more (1) or less (-1) than the decimal number written for it. */
function compareToExact(value: number, { unscaled, scale }: Unscaled): number {
  let mantissa = value;
  let shift = 0;
  while (!Number.isInteger(mantissa)) {
    mantissa *= 2;
    shift++;
  }
  const difference = BigInt(mantissa) * pow10(scale) - (unscaled << BigInt(shift));
  return difference > 0n ? 1 : difference < 0n ? -1 : 0;
}

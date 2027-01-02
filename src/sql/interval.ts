import { SqlError } from '../errors.ts';
import {
  INTERVAL,
  INTERVAL_UNITS,
  intervalKind,
  type IntervalType,
  type IntervalUnit,
  intervalWith,
  sqlTypeName,
} from '../types/data-type.ts';
import { IntervalCell } from '../vector/vector.ts';
import { divideHalfUp, pow10 } from './decimal.ts';

/** Every unit an amount can have, with its size and the unit in the name of the type. */
const UNITS = {
  year: { months: 12, in: 'year' },
  quarter: { months: 3, in: 'month' },
  month: { months: 1, in: 'month' },
  week: { days: 7, in: 'day' },
  day: { days: 1, in: 'day' },
  hour: { micros: 3_600_000_000n, in: 'hour' },
  minute: { micros: 60_000_000n, in: 'minute' },
  second: { micros: 1_000_000n, in: 'second' },
  millisecond: { micros: 1_000n, in: 'second' },
  microsecond: { micros: 1n, in: 'second' },
} as const satisfies Readonly<Record<string, UnitSize>>;

interface UnitSize {
  readonly months?: number;
  readonly days?: number;
  readonly micros?: bigint;
  readonly in: IntervalUnit;
}

export type AmountUnit = keyof typeof UNITS;

/** The unit with a name in the singular or plural, or undefined for any other word. */
export function amountUnit(word: string): AmountUnit | undefined {
  const name = word.toLowerCase().replace(/s$/, '');
  return Object.hasOwn(UNITS, name) ? (name as AmountUnit) : undefined;
}

/** An amount and its unit, as in `3 days`. */
export type UnitAmount = readonly [amount: string, unit: AmountUnit];

/** The sum of some amounts, or undefined if one is not a number or if the sum is too large. */
export function sumOfAmounts(amounts: readonly UnitAmount[]): IntervalCell | undefined {
  let [months, days, micros] = [0n, 0n, 0n];
  for (const [amount, unit] of amounts) {
    const size: UnitSize = UNITS[unit];
    const seconds = unit === 'second' ? readSeconds(amount) : undefined;
    if (seconds !== undefined) {
      micros += seconds;
    } else if (/^[+-]?\d+$/.test(amount)) {
      const value = BigInt(amount);
      if (size.months !== undefined) {
        months += value * BigInt(size.months);
      } else if (size.days !== undefined) {
        days += value * BigInt(size.days);
      } else {
        micros += value * size.micros!;
      }
    } else {
      return undefined;
    }
  }
  const isInRange = fitsIn(32, months) && fitsIn(32, days) && fitsIn(64, micros);
  return isInRange ? new IntervalCell(Number(months), Number(days), micros) : undefined;
}

/** Seconds with up to nine digits after the point, as microseconds. */
function readSeconds(text: string): bigint | undefined {
  const match = /^([+-]?)(\d*)(?:\.(\d{0,9}))?$/.exec(text);
  if (!match || !/\d/.test(text)) {
    return undefined;
  }
  const [, sign, whole, fraction = ''] = match;
  const micros = BigInt(whole + fraction.padEnd(6, '0').slice(0, 6));
  return sign === '-' ? -micros : micros;
}

function fitsIn(bits: number, value: bigint): boolean {
  return BigInt.asIntN(bits, value) === value;
}

/** Reads amounts with their units, as in `1 day 2 hours`. */
export function readAmounts(text: string): UnitAmount[] | undefined {
  const words = text
    .trim()
    .replace(/^interval\s+/i, '')
    .split(/\s+/);
  const amounts: UnitAmount[] = [];
  for (let i = 0; i < words.length; i += 2) {
    const unit = amountUnit(words[i + 1] ?? '');
    if (unit === undefined) {
      return undefined;
    }
    amounts.push([words[i], unit]);
  }
  return amounts;
}

/** The type of the sum of amounts with some units. */
export function typeOfUnits(units: readonly AmountUnit[]): IntervalType {
  return intervalWith(units.map((unit) => UNITS[unit].in));
}

function unitsOf({ from, to }: IntervalType): readonly IntervalUnit[] {
  return INTERVAL_UNITS.slice(INTERVAL_UNITS.indexOf(from), INTERVAL_UNITS.indexOf(to) + 1);
}

/** Whether the values of a type have a unit, as `INTERVAL DAY TO SECOND` has minutes. */
export function hasUnit(type: IntervalType, unit: IntervalUnit): boolean {
  return unitsOf(type).includes(unit);
}

/** The months or, for days and shorter units, the microseconds of a unit. */
function sizeOf(unit: IntervalUnit): bigint {
  const { months, days, micros }: UnitSize = UNITS[unit];
  return micros ?? (days ? MICROS_PER_DAY : BigInt(months ?? 0));
}

const MICROS_PER_DAY = 86_400_000_000n;

/** The length of an interval in months or microseconds, depending on its type. */
export function intervalSize(value: IntervalCell, type: IntervalType): bigint {
  return intervalKind(type) === 'year-month' ? BigInt(value.months) : dayTimeMicros(value);
}

/** The interval with a number of months or microseconds, or undefined if it is too long. */
export function intervalOfSize(size: bigint, type: IntervalType): IntervalCell | undefined {
  if (intervalKind(type) === 'year-month') {
    return fitsIn(32, size) ? new IntervalCell(Number(size), 0, 0n) : undefined;
  }
  return fitsIn(64, size) ? dayTime(size) : undefined;
}

/** Cuts off the units below the smallest one of a type. */
export function truncateInterval(value: IntervalCell, type: IntervalType): IntervalCell {
  const size = intervalSize(value, type);
  return type.to === 'second'
    ? value
    : (intervalOfSize(size - (size % sizeOf(type.to)), type) as IntervalCell);
}

/** The amount of the smallest unit of a type. Seconds have six digits after the point. */
export function amountOfInterval(
  value: IntervalCell,
  type: IntervalType,
): { readonly unscaled: bigint; readonly scale: number } {
  const size = intervalSize(value, type);
  return type.to === 'second'
    ? { unscaled: size, scale: 6 }
    : { unscaled: size / sizeOf(type.to), scale: 0 };
}

/** The interval for an amount of the smallest unit of a type, or undefined if it is too long. */
export function intervalOfAmount(
  unscaled: bigint,
  scale: number,
  type: IntervalType,
): IntervalCell | undefined {
  return intervalOfSize(divideHalfUp(unscaled * sizeOf(type.to), pow10(scale)), type);
}

/** What separates a unit from the one before it. */
const SEPARATORS = { year: '', month: '-', day: '', hour: ' ', minute: ':', second: ':' };

/** The numbers from which a unit behind another one would be more than one of that. */
const LIMITS = { year: 0, month: 12, day: 0, hour: 24, minute: 60, second: 60 };

/** Reads a text such as `1 02:03` or `INTERVAL '1 02:03' DAY TO MINUTE` as a value of a type. */
export function readInterval(text: string, type: IntervalType): IntervalCell | undefined {
  const quoted = /^(interval\s+)([+-]?)'([^']*)'\s+(.+)$/i.exec(text.trim());
  if (quoted && `INTERVAL ${quoted[4].replace(/\s+/g, ' ').toUpperCase()}` !== sqlTypeName(type)) {
    return undefined;
  }
  const units = unitsOf(type);
  const pattern = units.map((unit, i) =>
    [
      i === 0 ? '(\\d+' : `${SEPARATORS[unit]}(\\d{1,2}`,
      unit === 'second' ? '(?:\\.\\d{1,9})?)' : ')',
    ].join(''),
  );
  const match = new RegExp(`^([+-]?)${pattern.join('')}$`).exec(quoted ? quoted[3] : text.trim());
  if (!match) {
    return undefined;
  }
  const [, sign, ...amounts] = match;
  if (amounts.some((amount, i) => i > 0 && Number(amount) >= LIMITS[units[i]])) {
    return undefined;
  }
  const size = amounts
    .map((amount, i) =>
      units[i] === 'second' ? (readSeconds(amount) as bigint) : BigInt(amount) * sizeOf(units[i]),
    )
    .reduce((a, b) => a + b);
  const isNegative = (sign === '-') !== (quoted?.[2] === '-');
  return intervalOfSize(isNegative ? -size : size, type);
}

/** The text of an interval, as a cast to a string gives it. */
export function formatInterval(value: IntervalCell, type: IntervalType): string {
  if (intervalKind(type) === 'calendar') {
    return formatCalendarInterval(value);
  }
  const size = intervalSize(value, type);
  let rest = size < 0n ? -size : size;
  let text = size < 0n ? '-' : '';
  for (const [i, unit] of unitsOf(type).entries()) {
    const isTime = unit === 'hour' || unit === 'minute' || unit === 'second';
    const amount = String(rest / sizeOf(unit)).padStart(isTime ? 2 : 1, '0');
    rest %= sizeOf(unit);
    text += i === 0 ? amount : SEPARATORS[unit] + amount;
  }
  const units = sqlTypeName(type).replace('INTERVAL ', '');
  return `INTERVAL '${text}${fractionOf(rest, type)}' ${units}`;
}

/** The microseconds behind whole seconds, as in `.25`. */
function fractionOf(micros: bigint, { to }: IntervalType): string {
  return to === 'second' && micros !== 0n
    ? `.${String(micros).padStart(6, '0').replace(/0+$/, '')}`
    : '';
}

function formatCalendarInterval({ months, days, microseconds }: IntervalCell): string {
  const minutes = microseconds / 60_000_000n;
  const seconds = microseconds % 60_000_000n;
  const size = seconds < 0n ? -seconds : seconds;
  const amounts: [number | bigint | string, string][] = [
    [Math.trunc(months / 12), 'years'],
    [months % 12, 'months'],
    [days, 'days'],
    [minutes / 60n, 'hours'],
    [minutes % 60n, 'minutes'],
    [
      `${seconds < 0n ? '-' : ''}${size / 1_000_000n}${fractionOf(size % 1_000_000n, INTERVAL)}`,
      'seconds',
    ],
  ];
  const shown = amounts.filter(([amount]) => String(amount) !== '0').map((part) => part.join(' '));
  return shown.length === 0 ? '0 seconds' : shown.join(' ');
}

/** The interval in the other direction. */
/** The sum or difference of two intervals, which must have a size that fits their type. */
export function addIntervals(op: '+' | '-', a: IntervalCell, b: IntervalCell): IntervalCell {
  const second = op === '+' ? b : negateInterval(b);
  const months = a.months + second.months;
  const days = a.days + second.days;
  const micros = a.microseconds + second.microseconds;
  if (months !== (months | 0) || days !== (days | 0) || !fitsIn(64, micros)) {
    throw new SqlError('The interval is too long');
  }
  return new IntervalCell(months, days, micros);
}

export function negateInterval(value: IntervalCell): IntervalCell {
  return new IntervalCell(-value.months || 0, -value.days || 0, -value.microseconds);
}

/** The length of a day-time interval, whose days all have 24 hours. */
export function dayTimeMicros(value: IntervalCell): bigint {
  return BigInt(value.days) * MICROS_PER_DAY + value.microseconds;
}

/** An interval of a number of microseconds. */
export function dayTime(micros: number | bigint): IntervalCell {
  return new IntervalCell(0, 0, BigInt(micros));
}

import { IntervalCell } from '../vector/vector.ts';
import { MICROS_PER_SECOND } from './datetime.ts';

const UNITS: Readonly<Record<string, string>> = {
  YEAR: 'YEAR',
  YEARS: 'YEAR',
  QUARTER: 'QUARTER',
  QUARTERS: 'QUARTER',
  MONTH: 'MONTH',
  MONTHS: 'MONTH',
  WEEK: 'WEEK',
  WEEKS: 'WEEK',
  DAY: 'DAY',
  DAYS: 'DAY',
  HOUR: 'HOUR',
  HOURS: 'HOUR',
  MINUTE: 'MINUTE',
  MINUTES: 'MINUTE',
  SECOND: 'SECOND',
  SECONDS: 'SECOND',
  MILLISECOND: 'MILLISECOND',
  MILLISECONDS: 'MILLISECOND',
  MICROSECOND: 'MICROSECOND',
  MICROSECONDS: 'MICROSECOND',
};

/** The singular, upper case name of a unit, or undefined for any other word. */
export function intervalUnit(word: string): string | undefined {
  return UNITS[word.toUpperCase()];
}

const UNIT_MICROS: Readonly<Record<string, bigint>> = {
  HOUR: 3_600_000_000n,
  MINUTE: 60_000_000n,
  SECOND: 1_000_000n,
  MILLISECOND: 1_000n,
  MICROSECOND: 1n,
};

/** The sum of two intervals, part by part. */
export function addIntervals(a: IntervalCell, b: IntervalCell): IntervalCell {
  return new IntervalCell(a.months + b.months, a.days + b.days, a.microseconds + b.microseconds);
}

/** An amount of one unit. Only seconds may have a fraction. */
export function unitInterval(amount: string, unit: string): IntervalCell | undefined {
  const text = amount.trim();
  if (unit === 'SECOND') {
    const match = /^([+-]?)(\d*)(?:\.(\d{0,9}))?(?:e-(\d+))?$/.exec(text);
    if (!match || (match[2] === '' && (match[3] ?? '') === '')) {
      return undefined;
    }
    const digits = Number(text);
    const micros = match[4]
      ? BigInt(Math.round(digits * MICROS_PER_SECOND))
      : BigInt(match[2] || '0') * 1_000_000n +
        BigInt((match[3] ?? '').padEnd(6, '0').slice(0, 6) || '0');
    return new IntervalCell(0, 0, match[1] === '-' && !match[4] ? -micros : micros);
  }
  if (!/^[+-]?\d+$/.test(text)) {
    return undefined;
  }
  const count = Number(text);
  switch (unit) {
    case 'YEAR':
      return new IntervalCell(count * 12, 0, 0n);
    case 'QUARTER':
      return new IntervalCell(count * 3, 0, 0n);
    case 'MONTH':
      return new IntervalCell(count, 0, 0n);
    case 'WEEK':
      return new IntervalCell(0, count * 7, 0n);
    case 'DAY':
      return new IntervalCell(0, count, 0n);
    default:
      return new IntervalCell(0, 0, BigInt(text) * UNIT_MICROS[unit]);
  }
}

const RANGE_UNITS = ['DAY', 'HOUR', 'MINUTE', 'SECOND'];

/** Parses `1 day 2 hours`, or with a range of units `1-2` (year to month) or `1 02:03:04`. */
export function parseIntervalText(
  text: string,
  from?: string,
  to?: string,
): IntervalCell | undefined {
  if (from !== undefined && to !== undefined) {
    return parseRange(text.trim(), from, to);
  }
  const words = text
    .trim()
    .replace(/^interval\s+/i, '')
    .split(/\s+/);
  if (words.length === 0 || words.length % 2 !== 0) {
    return undefined;
  }
  let sum = new IntervalCell(0, 0, 0n);
  for (let i = 0; i < words.length; i += 2) {
    const unit = intervalUnit(words[i + 1]);
    const part = unit === undefined ? undefined : unitInterval(words[i], unit);
    if (!part) {
      return undefined;
    }
    sum = addIntervals(sum, part);
  }
  return sum;
}

function parseRange(text: string, from: string, to: string): IntervalCell | undefined {
  if (from === 'YEAR' && to === 'MONTH') {
    const match = /^([+-]?)(\d+)-(\d+)$/.exec(text);
    if (!match || Number(match[3]) > 11) {
      return undefined;
    }
    const months = Number(match[2]) * 12 + Number(match[3]);
    return new IntervalCell(match[1] === '-' ? -months : months, 0, 0n);
  }
  const first = RANGE_UNITS.indexOf(from);
  const last = RANGE_UNITS.indexOf(to);
  if (first < 0 || last <= first) {
    return undefined;
  }
  const negative = text.startsWith('-');
  const parts = text.replace(/^[+-]/, '').split(/[ :]/);
  if (parts.length !== last - first + 1) {
    return undefined;
  }
  let sum = new IntervalCell(0, 0, 0n);
  for (const [i, part] of parts.entries()) {
    const interval = unitInterval(part, RANGE_UNITS[first + i]);
    if (!interval || part.startsWith('-')) {
      return undefined;
    }
    sum = addIntervals(sum, interval);
  }
  return negative ? negateInterval(sum) : sum;
}

/** The interval in the other direction. */
export function negateInterval(value: IntervalCell): IntervalCell {
  return new IntervalCell(-value.months || 0, -value.days || 0, -value.microseconds);
}

/** The length of a day-time interval, whose days all have 24 hours. */
export function dayTimeMicros(value: IntervalCell): bigint {
  return BigInt(value.days) * 86_400_000_000n + value.microseconds;
}

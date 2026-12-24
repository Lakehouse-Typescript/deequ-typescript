import { SqlError } from '../../errors.ts';
import {
  BOOLEAN,
  BYTE,
  type DataType,
  DATE,
  DOUBLE,
  INTEGER,
  LONG,
  SHORT,
  STRING,
  TIMESTAMP,
  TIMESTAMP_NTZ,
} from '../../types/data-type.ts';
import { IntervalCell, NumberVector, wideCell } from '../../vector/vector.ts';
import { castCell } from '../cast.ts';
import {
  civilFromDays,
  daysFromCivil,
  daysInMonth,
  fromLocalMicros,
  joinMicros,
  MICROS_PER_DAY,
  MICROS_PER_SECOND,
  splitMicros,
  type TimeZone,
  toLocalMicros,
  UTC,
} from '../datetime.ts';
import {
  constantValue,
  type Expression,
  Literal,
  RowExpression,
  VectorExpression,
} from '../expression.ts';
import { dayTimeMicros } from '../interval.ts';
import { addMonths, addToTimestamp, moveWallClock } from '../temporal.ts';
import { type FunctionContext, FunctionLibrary, implicitCast, implicitCasts } from './library.ts';

/** Functions that take dates and timestamps apart and calculate with them. */
const library = new FunctionLibrary();
export { library as datetimeFunctions };

function defineConstant(
  names: string | readonly string[],
  type: DataType,
  value: (context: FunctionContext) => number | bigint | string,
): void {
  library.define(names, {
    arity: [0, 0],
    build: (_, context) => new Literal(type, value(context)),
  });
}

defineConstant(['current_date', 'curdate'], DATE, ({ now, zone }) => {
  return splitMicros(toLocalMicros(now, zone)).days;
});
defineConstant(['current_timestamp', 'now'], TIMESTAMP, ({ now }) => now);
defineConstant('localtimestamp', TIMESTAMP_NTZ, ({ now, zone }) => toLocalMicros(now, zone));
defineConstant('current_timezone', STRING, ({ zone }) => zone.id);

const DECIMAL_SECONDS: DataType = { name: 'decimal', precision: 8, scale: 6 };

function weekday(days: number): number {
  return (((days + 3) % 7) + 7) % 7;
}

function yearOfWeek(days: number): number {
  return civilFromDays(days - weekday(days) + 3).year;
}

function weekOfYear(days: number): number {
  const thursday = days - weekday(days) + 3;
  return Math.floor((thursday - daysFromCivil(civilFromDays(thursday).year, 1, 1)) / 7) + 1;
}

const DATE_FIELDS = {
  year: (days: number) => civilFromDays(days).year,
  quarter: (days: number) => Math.ceil(civilFromDays(days).month / 3),
  month: (days: number) => civilFromDays(days).month,
  day: (days: number) => civilFromDays(days).day,
  dayofweek: (days: number) => ((weekday(days) + 1) % 7) + 1,
  dayofweek_iso: (days: number) => weekday(days) + 1,
  weekday,
  dayofyear: (days: number) => days - daysFromCivil(civilFromDays(days).year, 1, 1) + 1,
  weekofyear: weekOfYear,
  yearofweek: yearOfWeek,
} as const;

function dateField(name: keyof typeof DATE_FIELDS, value: Expression, zone: TimeZone): Expression {
  const date = implicitCast(name, value, DATE, 0, zone);
  return new VectorExpression(name, [date], INTEGER, ([days]) =>
    mapDays(days as NumberVector, DATE_FIELDS[name]),
  );
}

/** Computes a number from every date, once while the same date repeats. */
function mapDays(vector: NumberVector, compute: (days: number) => number): NumberVector {
  const { values, nulls, length } = vector;
  const result = new Float64Array(length);
  let last = 0;
  let lastResult = compute(0);
  for (let i = 0; i < length; i++) {
    const days = values[i];
    if (days !== last) {
      last = days;
      lastResult = compute(days);
    }
    result[i] = lastResult;
  }
  return new NumberVector(INTEGER, result, nulls);
}

for (const [names, field] of [
  [['year'], 'year'],
  [['quarter'], 'quarter'],
  [['month'], 'month'],
  [['day', 'dayofmonth'], 'day'],
  [['dayofweek'], 'dayofweek'],
  [['weekday'], 'weekday'],
  [['dayofyear'], 'dayofyear'],
  [['weekofyear'], 'weekofyear'],
] as const) {
  library.define(names, {
    arity: [1, 1],
    build: ([value], { zone }) => dateField(field, value, zone),
  });
}

/** The zone in which the parts of a timestamp are meant. */
function zoneOf(type: DataType, zone: TimeZone): TimeZone {
  return type.name === 'timestamp_ntz' ? UTC : zone;
}

const TIME_FIELDS = {
  hour: (micros: number) => Math.floor(micros / 3_600_000_000),
  minute: (micros: number) => Math.floor(micros / 60_000_000) % 60,
  second: (micros: number) => Math.floor(micros / MICROS_PER_SECOND) % 60,
  seconds: (micros: number) => micros % 60_000_000,
} as const;

function timeField(name: keyof typeof TIME_FIELDS, value: Expression, zone: TimeZone): Expression {
  const time = implicitCast(name, value, 'any-timestamp', 0, zone);
  const own = zoneOf(time.type, zone);
  const read = TIME_FIELDS[name];
  const type = name === 'seconds' ? DECIMAL_SECONDS : INTEGER;
  return new RowExpression(name, [time], type, (micros: number | bigint) =>
    read(splitMicros(toLocalMicros(micros, own)).micros),
  );
}

for (const field of ['hour', 'minute', 'second'] as const) {
  library.define(field, {
    arity: [1, 1],
    build: ([value], { zone }) => timeField(field, value, zone),
  });
}

/** The words for the fields of `extract`. */
const FIELD_WORDS: Readonly<Record<string, readonly string[]>> = {
  year: ['YEAR', 'Y', 'YEARS', 'YR', 'YRS'],
  yearofweek: ['YEAROFWEEK'],
  quarter: ['QUARTER', 'QTR'],
  month: ['MONTH', 'MON', 'MONS', 'MONTHS'],
  weekofyear: ['WEEK', 'W', 'WEEKS'],
  day: ['DAY', 'D', 'DAYS'],
  dayofweek: ['DAYOFWEEK', 'DOW'],
  dayofweek_iso: ['DAYOFWEEK_ISO', 'DOW_ISO'],
  dayofyear: ['DOY'],
  hour: ['HOUR', 'H', 'HOURS', 'HR', 'HRS'],
  minute: ['MINUTE', 'M', 'MIN', 'MINS', 'MINUTES'],
  seconds: ['SECOND', 'S', 'SEC', 'SECONDS', 'SECS'],
};

const FIELD_OF_WORD = new Map(
  Object.entries(FIELD_WORDS).flatMap(([field, words]) => words.map((word) => [word, field])),
);

library.define(['date_part', 'datepart', 'extract'], {
  arity: [2, 2],
  build: ([field, source], { zone }) => {
    if (!field.foldable || (field.type.name !== 'string' && field.type.name !== 'null')) {
      throw new SqlError('The field to extract must be a constant text');
    }
    const word = constantValue(field) as string | null;
    if (word === null) {
      return new Literal(DOUBLE, null);
    }
    const name = FIELD_OF_WORD.get(word.toUpperCase());
    if (name !== undefined && source.type.name === 'interval') {
      const part = intervalPart(name, source);
      if (part) {
        return part;
      }
    } else if (name !== undefined) {
      return name in TIME_FIELDS
        ? timeField(name as keyof typeof TIME_FIELDS, source, zone)
        : dateField(name as keyof typeof DATE_FIELDS, source, zone);
    }
    throw new SqlError(`Cannot extract the field '${word}'`);
  },
});

const DAY = BigInt(MICROS_PER_DAY);

interface IntervalField {
  readonly units: readonly string[];
  readonly type: DataType;
  readonly read: (interval: IntervalCell) => number;
}

/** The microseconds that belong to the time fields; calendar intervals keep their days apart. */
const timeOf = (interval: IntervalCell, isCalendar: boolean): bigint =>
  isCalendar ? interval.microseconds : dayTimeMicros(interval);

function intervalPart(name: string, source: Expression): Expression | undefined {
  const { type } = source;
  if (type.name !== 'interval') {
    return undefined;
  }
  const isCalendar = type.unit === 'calendar';
  const fields: Readonly<Record<string, IntervalField>> = {
    year: {
      units: ['year-month', 'calendar'],
      type: INTEGER,
      read: ({ months }) => Math.trunc(months / 12) + 0,
    },
    month: {
      units: ['year-month', 'calendar'],
      type: BYTE,
      read: ({ months }) => (months % 12) + 0,
    },
    day: {
      units: ['day', 'day-time', 'calendar'],
      type: INTEGER,
      read: (value) =>
        isCalendar
          ? value.days + Number(value.microseconds / DAY)
          : Number(dayTimeMicros(value) / DAY),
    },
    hour: {
      units: ['day-time', 'calendar'],
      type: BYTE,
      read: (value) => Number((timeOf(value, isCalendar) % DAY) / 3_600_000_000n),
    },
    minute: {
      units: ['day-time', 'calendar'],
      type: BYTE,
      read: (value) => Number((timeOf(value, isCalendar) % 3_600_000_000n) / 60_000_000n),
    },
    seconds: {
      units: ['day-time', 'calendar'],
      type: DECIMAL_SECONDS,
      read: (value) => Number(timeOf(value, isCalendar) % 60_000_000n),
    },
  };
  const field = fields[name];
  return field?.units.includes(type.unit)
    ? new RowExpression(`${name}-of-interval`, [source], field.type, field.read)
    : undefined;
}

/** Spark takes a day count of these types as it is and any other type only as a constant text. */
const DAY_COUNT = { exactly: [INTEGER, SHORT, BYTE] } as const;

for (const [names, sign] of [
  [['date_add', 'dateadd'], 1],
  [['date_sub'], -1],
] as const) {
  library.define(names, {
    arity: [2, 2],
    build: ([date, count], { zone }) => {
      const parameters = [DATE, DAY_COUNT];
      const args = implicitCasts(names[0], [date, dayCount(count)], parameters, zone);
      return new RowExpression(
        names[0],
        args,
        DATE,
        (days: number, size: number) => (days + sign * size) | 0,
      );
    },
  });
}

function dayCount(count: Expression): Expression {
  if (count.type.name !== 'string' || !count.foldable) {
    return count;
  }
  const text = constantValue(count) as string | null;
  const value = text === null ? null : castCell(text, STRING, INTEGER, UTC);
  if (text !== null && value === null) {
    throw new SqlError(`'${text}' is not a number of days`);
  }
  return new Literal(INTEGER, value);
}

library.scalar(['datediff', 'date_diff'], [DATE, DATE], INTEGER, (end, start) => (end - start) | 0);
library.scalar('add_months', [DATE, INTEGER], DATE, (days, months) => {
  const result = addMonths(days, months);
  if ((result | 0) !== result) {
    throw new SqlError(`Adding ${months} months to a date gives a date out of range`);
  }
  return result;
});

library.scalar('last_day', [DATE], DATE, (days) => {
  const { year, month, day } = civilFromDays(days);
  return days - day + daysInMonth(year, month);
});

const WEEKDAY_WORDS = new Map(
  ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'].flatMap(
    (word, i) => [word, word.slice(0, 3), word.slice(0, 2)].map((form) => [form, i]),
  ),
);

library.scalar('next_day', [DATE, STRING], DATE, (days: number, word: string) => {
  const wanted = WEEKDAY_WORDS.get(word.toUpperCase());
  return wanted === undefined ? null : days + 1 + ((wanted - weekday(days) + 6) % 7);
});

library.scalarFor(
  'months_between',
  [TIMESTAMP, TIMESTAMP, BOOLEAN],
  DOUBLE,
  (_, { zone }) =>
    (end: number | bigint, start: number | bigint, isRounded = true) => {
      const months = monthsBetween(end, start, zone);
      return isRounded ? Math.round(months * 1e8) / 1e8 + 0 : months;
    },
  { optional: 1 },
);

const SECONDS_PER_MONTH = 31 * 86_400;

function monthsBetween(end: number | bigint, start: number | bigint, zone: TimeZone): number {
  const [a, b] = [end, start].map((micros) => {
    const { days } = splitMicros(toLocalMicros(micros, zone));
    const { year, month, day } = civilFromDays(days);
    const midnight = fromLocalMicros(joinMicros(days, 0), zone);
    return {
      months: year * 12 + month,
      day,
      isLast: day === daysInMonth(year, month),
      seconds: Math.trunc(Number(BigInt(micros) - BigInt(midnight)) / MICROS_PER_SECOND),
    };
  });
  const months = a.months - b.months;
  if (a.day === b.day || (a.isLast && b.isLast)) {
    return months;
  }
  const seconds = (a.day - b.day) * 86_400 + a.seconds - b.seconds;
  return months + seconds / SECONDS_PER_MONTH;
}

type TruncLevel =
  | 'microsecond'
  | 'millisecond'
  | 'second'
  | 'minute'
  | 'hour'
  | 'day'
  | 'week'
  | 'month'
  | 'quarter'
  | 'year';

const TRUNC_WORDS: Readonly<Record<string, TruncLevel>> = {
  MICROSECOND: 'microsecond',
  MILLISECOND: 'millisecond',
  SECOND: 'second',
  MINUTE: 'minute',
  HOUR: 'hour',
  DAY: 'day',
  DD: 'day',
  WEEK: 'week',
  MON: 'month',
  MONTH: 'month',
  MM: 'month',
  QUARTER: 'quarter',
  YEAR: 'year',
  YYYY: 'year',
  YY: 'year',
};

const UNIT_MICROS: { readonly [level in TruncLevel]?: number } = {
  microsecond: 1,
  millisecond: 1000,
  second: MICROS_PER_SECOND,
  minute: 60_000_000,
  hour: 3_600_000_000,
  day: MICROS_PER_DAY,
};

/** The first day of the week, month, quarter or year; NULL for other units. */
function truncateDate(days: number, word: string): number | null {
  const { year, month } = civilFromDays(days);
  switch (TRUNC_WORDS[word.toUpperCase()]) {
    case 'week':
      return days - weekday(days);
    case 'month':
      return daysFromCivil(year, month, 1);
    case 'quarter':
      return daysFromCivil(year, month - ((month - 1) % 3), 1);
    case 'year':
      return daysFromCivil(year, 1, 1);
    default:
      return null;
  }
}

library.scalar('trunc', [DATE, STRING], DATE, truncateDate);

library.scalarFor(
  'date_trunc',
  [STRING, TIMESTAMP],
  TIMESTAMP,
  (_, { zone }) =>
    (word: string, micros: number | bigint) => {
      const level = TRUNC_WORDS[word.toUpperCase()];
      if (level === undefined) {
        return null;
      }
      const unit = UNIT_MICROS[level];
      if (unit === undefined) {
        const { days } = splitMicros(toLocalMicros(micros, zone));
        return fromLocalMicros(joinMicros(truncateDate(days, word) as number, 0), zone);
      }
      if (unit <= MICROS_PER_SECOND) {
        const { days, micros: rest } = splitMicros(micros);
        return joinMicros(days, rest - (rest % unit));
      }
      return moveWallClock(micros, zone, (local) =>
        joinMicros(local.days, local.micros - (local.micros % unit)),
      );
    },
);

/** The months, days and microseconds of each unit. */
const UNITS: Readonly<Record<string, readonly [number, number, number]>> = {
  MICROSECOND: [0, 0, 1],
  MILLISECOND: [0, 0, 1000],
  SECOND: [0, 0, MICROS_PER_SECOND],
  MINUTE: [0, 0, 60_000_000],
  HOUR: [0, 0, 3_600_000_000],
  DAY: [0, 1, 0],
  DAYOFYEAR: [0, 1, 0],
  WEEK: [0, 7, 0],
  MONTH: [1, 0, 0],
  QUARTER: [3, 0, 0],
  YEAR: [12, 0, 0],
};

function unitOf(name: string, unit: Expression): readonly [string, readonly number[]] {
  const word = unit instanceof Literal ? String(unit.value).toUpperCase() : '';
  if (!Object.hasOwn(UNITS, word)) {
    throw new SqlError(`${name} needs a unit such as DAY as its first argument`);
  }
  return [word, UNITS[word]];
}

const LONG_LIMIT = 2 ** 63;

library.define('timestampadd', {
  arity: [3, 3],
  build: ([unit, ...given], { zone }) => {
    const [word, [months, days, micros]] = unitOf('timestampadd', unit);
    const args = implicitCasts('timestampadd', given, [INTEGER, 'any-timestamp'], zone);
    const { type } = args[1];
    const own = zoneOf(type, zone);
    return new RowExpression(
      `timestampadd[${word}]`,
      args,
      type,
      (count: number, start: number | bigint) => {
        const size = BigInt(count) * BigInt(micros);
        const step = new IntervalCell(count * months, count * days, size);
        const end = addToTimestamp(start, step, own);
        if (Math.abs(Number(end)) >= LONG_LIMIT) {
          throw new SqlError(`Adding ${count} ${word} to a timestamp gives a time out of range`);
        }
        return end;
      },
    );
  },
});

library.define('timestampdiff', {
  arity: [3, 3],
  build: ([unit, ...given], { zone }) => {
    const [word, [months, days, micros]] = unitOf('timestampdiff', unit);
    if (word === 'DAYOFYEAR') {
      throw new SqlError('timestampdiff does not know the unit DAYOFYEAR');
    }
    const args = implicitCasts('timestampdiff', given, [TIMESTAMP, TIMESTAMP], zone);
    return new RowExpression(
      `timestampdiff[${word}]`,
      args,
      LONG,
      (start: number | bigint, end: number | bigint) => {
        const [from, to] = [start, end].map((value) => toLocalMicros(value, zone));
        if (micros > 0) {
          return wideCell((BigInt(to) - BigInt(from)) / BigInt(micros));
        }
        const count = months > 0 ? wholeMonths(from, to) / months : wholeDays(from, to)[1] / days;
        return Math.trunc(count) + 0;
      },
    );
  },
});

/** The first day and the days until the last one, where a day counts only when it is complete. */
function wholeDays(from: number | bigint, to: number | bigint): [number, number] {
  const start = splitMicros(from);
  const end = splitMicros(to);
  const days = end.days - start.days;
  if (days > 0 && end.micros < start.micros) {
    return [start.days, days - 1];
  }
  return [start.days, days < 0 && end.micros > start.micros ? days + 1 : days];
}

function wholeMonths(from: number | bigint, to: number | bigint): number {
  const [first, count] = wholeDays(from, to);
  const start = civilFromDays(first);
  const end = civilFromDays(first + count);
  const months = (end.year - start.year) * 12 + end.month - start.month;
  return Math.trunc((months * 32 + end.day - start.day) / 32);
}

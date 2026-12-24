import { SqlError } from '../../errors.ts';
import {
  type DataType,
  DATE,
  DAY_TIME_INTERVAL,
  INTEGER,
  INTERVAL,
  LONG,
  STRING,
  TIMESTAMP,
  TIMESTAMP_NTZ,
  YEAR_MONTH_INTERVAL,
} from '../../types/data-type.ts';
import { IntervalCell, wideCell } from '../../vector/vector.ts';
import { doubleToLong } from '../cast.ts';
import type { Expected } from '../coercion.ts';
import {
  daysFromCivil,
  findTimeZone,
  fromLocalMicros,
  isValidDate,
  joinMicros,
  MICROS_PER_SECOND,
  type TimeZone,
  toLocalMicros,
} from '../datetime.ts';
import { castTo, type Expression, Literal, RowExpression } from '../expression.ts';
import { dayTime } from '../interval.ts';
import { dateTimePattern } from './date-format.ts';
import { FunctionLibrary, implicitCast, implicitCasts } from './library.ts';

/** Functions that make dates and timestamps from texts and numbers and the other way round. */
const library = new FunctionLibrary();
export { library as timestampFunctions };

type Micros = number | bigint;

const DEFAULT_PATTERN = 'yyyy-MM-dd HH:mm:ss';
const MOMENTS: readonly Expected[] = [STRING, DATE, TIMESTAMP, TIMESTAMP_NTZ];

/** Fails where Spark reports an overflow of a 64-bit number. */
function checkedLong(value: bigint): Micros {
  if (BigInt.asIntN(64, value) !== value) {
    throw new SqlError('A date or time is out of range');
  }
  return wideCell(value);
}

/** Reads texts with a pattern. Dates and timestamps pass as they are, whatever the pattern. */
function readMoments(
  value: Expression,
  pattern: Expression,
  type: DataType,
  zone: TimeZone,
): Expression {
  const isLocal = type.name === 'timestamp_ntz';
  const name = `read-timestamp-as-${type.name}`;
  switch (value.type.name) {
    case 'string':
      return new RowExpression(name, [value, pattern], type, (text: string, source: string) => {
        const compiled = dateTimePattern(source, 'reading');
        return (isLocal ? compiled.parseLocal(text) : compiled.parse(text, zone)) ?? null;
      });
    case 'date':
      return new RowExpression(name, [value], type, (days: number) =>
        fromLocalMicros(joinMicros(days, 0), zone),
      );
    default:
      return new RowExpression(name, [value], type, (micros: Micros) => micros);
  }
}

library.define('to_date', {
  arity: [1, 2],
  build: ([value, pattern], { zone }) => {
    const moment = implicitCast('to_date', value, MOMENTS, 0, zone);
    if (!pattern) {
      return castTo(moment, DATE, zone);
    }
    const format = implicitCast('to_date', pattern, STRING, 1, zone);
    return castTo(readMoments(moment, format, TIMESTAMP, zone), DATE, zone);
  },
});

for (const [names, type] of [
  [['to_timestamp', 'to_timestamp_ltz', 'try_to_timestamp'], TIMESTAMP],
  [['to_timestamp_ntz'], TIMESTAMP_NTZ],
] as const) {
  library.define(names, {
    arity: [1, 2],
    build: ([value, pattern], { zone }) => {
      const accepted = type === TIMESTAMP ? [...MOMENTS, 'numeric' as const] : MOMENTS;
      const moment = implicitCast(names[0], value, accepted, 0, zone);
      if (!pattern) {
        return castTo(moment, type, zone);
      }
      implicitCast(names[0], moment, { exactly: MOMENTS }, 0, zone);
      const format = implicitCast(names[0], pattern, STRING, 1, zone);
      return readMoments(moment, format, type, zone);
    },
  });
}

for (const name of ['unix_timestamp', 'to_unix_timestamp']) {
  library.define(name, {
    arity: [name === 'unix_timestamp' ? 0 : 1, 2],
    build: (given, { zone, now }) => {
      if (given.length === 0) {
        return new Literal(LONG, Math.floor(now / MICROS_PER_SECOND));
      }
      const [value, pattern = new Literal(STRING, DEFAULT_PATTERN)] = implicitCasts(
        name,
        given,
        [{ exactly: MOMENTS }, { exactly: STRING }],
        zone,
      );
      const micros = readMoments(value, pattern, TIMESTAMP, zone);
      return new RowExpression('unix-seconds', [micros], LONG, (instant: Micros) =>
        wideCell(BigInt(instant) / 1_000_000n),
      );
    },
  });
}

library.scalarFor(
  'from_unixtime',
  [LONG, STRING],
  STRING,
  (_, { zone }) =>
    (seconds: Micros, pattern = DEFAULT_PATTERN) => {
      const micros = wideCell(BigInt.asIntN(64, BigInt(seconds) * 1_000_000n));
      return dateTimePattern(pattern, 'writing').format(micros, zone);
    },
  { optional: 1 },
);

library.scalarFor(
  'date_format',
  [TIMESTAMP, STRING],
  STRING,
  (_, { zone }) =>
    (micros: Micros, pattern: string) =>
      dateTimePattern(pattern, 'writing').format(micros, zone),
);

library.scalar('date_from_unix_date', [INTEGER], DATE, (days) => days);
library.scalar('unix_date', [{ exactly: DATE }], INTEGER, (days) => days);

for (const [name, size] of [
  ['unix_seconds', 1_000_000n],
  ['unix_millis', 1000n],
  ['unix_micros', 1n],
] as const) {
  library.scalar(name, [{ exactly: TIMESTAMP }], LONG, (micros: Micros) => {
    const value = BigInt(micros);
    const rest = value % size;
    return wideCell(value / size - (rest < 0n ? 1n : 0n));
  });
}

library.scalar('timestamp_millis', [{ exactly: 'integral' }], TIMESTAMP, (millis: Micros) =>
  checkedLong(BigInt(millis) * 1000n),
);
library.scalar('timestamp_micros', [{ exactly: 'integral' }], TIMESTAMP, (micros) => micros);

library.scalarFor('timestamp_seconds', [{ exactly: 'numeric' }], TIMESTAMP, ([type]) => {
  if (type.name === 'double' || type.name === 'float') {
    return (seconds: number) =>
      Number.isFinite(seconds) ? doubleToLong(seconds * MICROS_PER_SECOND) : null;
  }
  const divisor = type.name === 'decimal' ? 10n ** BigInt(type.scale) : 1n;
  return (seconds: Micros) => {
    const micros = BigInt(seconds) * 1_000_000n;
    if (micros % divisor !== 0n) {
      throw new SqlError('A timestamp cannot have parts of a microsecond');
    }
    return checkedLong(micros / divisor);
  };
});

library.scalar('make_date', [INTEGER, INTEGER, INTEGER], DATE, makeDate);

const MAX_YEAR = 999_999_999;

function makeDate(year: number, month: number, day: number): number | null {
  if (Math.abs(year) > MAX_YEAR || !isValidDate(year, month, day)) {
    return null;
  }
  const days = daysFromCivil(year, month, day);
  if ((days | 0) !== days) {
    throw new SqlError(`The year ${year} is out of range`);
  }
  return days;
}

const SECONDS: DataType = { name: 'decimal', precision: 16, scale: 6 };

for (const [name, type, most] of [
  ['make_timestamp', TIMESTAMP, 7],
  ['make_timestamp_ltz', TIMESTAMP, 7],
  ['make_timestamp_ntz', TIMESTAMP_NTZ, 6],
] as const) {
  library.define(name, {
    arity: [6, most],
    build: (given, { zone }) => {
      const parts = [INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, SECONDS, STRING];
      const args = implicitCasts(name, given, parts, zone);
      return new RowExpression(name, args, type, (...cells: [...LocalParts, string?]) => {
        const id = cells[6];
        const own = id === undefined ? zone : namedZone(id);
        const local = localMicros(cells);
        return local === null || type === TIMESTAMP_NTZ ? local : fromLocalMicros(local, own);
      });
    },
  });
}

type LocalParts = [number, number, number, number, number, Micros];

function localMicros(parts: readonly unknown[]): Micros | null {
  const [year, month, day, hour, minute, seconds] = parts;
  const micros = Number(BigInt.asIntN(32, BigInt(seconds as Micros)));
  const isTime =
    (hour as number) >= 0 &&
    (hour as number) < 24 &&
    (minute as number) >= 0 &&
    (minute as number) < 60 &&
    micros >= 0 &&
    // A second of 60 is the start of the next minute; 60.5 is not a time.
    micros <= 60_000_000;
  const [y, m, d] = [year, month, day] as number[];
  if (!isTime || Math.abs(y) > MAX_YEAR || !isValidDate(y, m, d)) {
    return null;
  }
  const time = ((hour as number) * 60 + (minute as number)) * 60_000_000 + micros;
  return checkedLong(BigInt(daysFromCivil(y, m, d)) * 86_400_000_000n + BigInt(time));
}

function namedZone(id: string): TimeZone {
  const zone = findTimeZone(id);
  if (!zone) {
    throw new SqlError(`Unknown time zone '${id}'`);
  }
  return zone;
}

library.scalar('from_utc_timestamp', [TIMESTAMP, STRING], TIMESTAMP, (micros, id) =>
  toLocalMicros(micros, namedZone(id)),
);
library.scalar('to_utc_timestamp', [TIMESTAMP, STRING], TIMESTAMP, (micros, id) =>
  fromLocalMicros(micros, namedZone(id)),
);

library.define('convert_timezone', {
  arity: [2, 3],
  build: (given, { zone }) => {
    const all = given.length === 3 ? given : [new Literal(STRING, zone.id), ...given];
    const args = implicitCasts('convert_timezone', all, [STRING, STRING, TIMESTAMP_NTZ], zone);
    return new RowExpression(
      'convert_timezone',
      args,
      TIMESTAMP_NTZ,
      (from: string, to: string, local: Micros) =>
        toLocalMicros(fromLocalMicros(local, namedZone(from)), namedZone(to)),
    );
  },
});

const INTERVAL_SECONDS: DataType = { name: 'decimal', precision: 18, scale: 6 };

function inInt(value: number): boolean {
  return (value | 0) === value;
}

library.scalar(
  'make_interval',
  [INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, INTERVAL_SECONDS],
  INTERVAL,
  (years = 0, months = 0, weeks = 0, days = 0, hours = 0, minutes = 0, seconds: Micros = 0) => {
    const allMonths = years * 12 + months;
    const allDays = weeks * 7 + days;
    const micros = timeMicros(0, hours, minutes, seconds);
    const isInRange =
      inInt(years * 12) &&
      inInt(allMonths) &&
      inInt(weeks * 7) &&
      inInt(allDays) &&
      BigInt.asIntN(64, micros) === micros;
    return isInRange ? new IntervalCell(allMonths, allDays, micros) : null;
  },
  { optional: 7 },
);

function timeMicros(days: number, hours: number, minutes: number, seconds: Micros): bigint {
  const wholeMinutes = BigInt(days) * 1440n + BigInt(hours) * 60n + BigInt(minutes);
  return wholeMinutes * 60_000_000n + BigInt(seconds);
}

library.scalar(
  'make_dt_interval',
  [INTEGER, INTEGER, INTEGER, INTERVAL_SECONDS],
  DAY_TIME_INTERVAL,
  (days = 0, hours = 0, minutes = 0, seconds: Micros = 0) =>
    dayTime(checkedLong(timeMicros(days, hours, minutes, seconds))),
  { optional: 4 },
);

library.scalar(
  'make_ym_interval',
  [INTEGER, INTEGER],
  YEAR_MONTH_INTERVAL,
  (years = 0, months = 0) => {
    const all = years * 12 + months;
    if (!inInt(all)) {
      throw new SqlError('An interval has too many months');
    }
    return new IntervalCell(all, 0, 0n);
  },
  { optional: 2 },
);

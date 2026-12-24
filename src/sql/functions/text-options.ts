import { SqlError } from '../../errors.ts';
import type { DataType } from '../../types/data-type.ts';
import type { Cell, MapCell } from '../../vector/vector.ts';
import {
  findTimeZone,
  formatDate,
  MICROS_PER_DAY,
  parseDate,
  parseTimestamp,
  parseTimestampNtz,
  parseTimestampText,
  splitMicros,
  type TimeZone,
  UTC,
} from '../datetime.ts';
import { constantValue, type Expression } from '../expression.ts';
import { type DateTimePattern, dateTimePattern } from './date-format.ts';

/** The options of a function for JSON or CSV, given as `map('name', 'value')`. */
export class TextOptions {
  readonly zone: TimeZone;
  readonly #values = new Map<string, string>();

  constructor(options: Expression | undefined, zone: TimeZone) {
    if (options) {
      const { keys, values } = readOptions(options);
      for (const [i, key] of keys.entries()) {
        this.#values.set(String(key).toLowerCase(), String(values[i]));
      }
    }
    this.zone = this.#zone() ?? zone;
  }

  #zone(): TimeZone | undefined {
    const id = this.text('timeZone');
    const zone = id === undefined ? undefined : findTimeZone(id);
    if (id !== undefined && !zone) {
      throw new SqlError(`Unknown time zone '${id}'`);
    }
    return zone;
  }

  text(name: string): string | undefined {
    return this.#values.get(name.toLowerCase());
  }

  flag(name: string, otherwise = false): boolean {
    const value = this.text(name)?.toLowerCase();
    if (value !== undefined && value !== 'true' && value !== 'false') {
      throw new SqlError(`The option ${name} must be true or false, not '${value}'`);
    }
    return value === undefined ? otherwise : value === 'true';
  }

  /** The pattern for dates or timestamps in an option. */
  pattern(name: string, use: 'reading' | 'writing'): DateTimePattern | undefined {
    const pattern = this.text(name);
    return pattern === undefined ? undefined : dateTimePattern(pattern, use);
  }

  /** Whether a broken text is an error; otherwise it gives NULL. */
  get failsFast(): boolean {
    const mode = this.text('mode')?.toUpperCase() ?? 'PERMISSIVE';
    if (mode === 'DROPMALFORMED') {
      throw new SqlError(`The mode ${mode} is not possible here`);
    }
    return mode === 'FAILFAST';
  }
}

/** Reads a text as a date, a timestamp or a wall clock; NULL or undefined if it is none. */
export type DatetimeReader = (text: string) => number | bigint | null | undefined;

/** The reader for the type `date`, `timestamp` or `timestamp_ntz` that the options ask for. */
export function datetimeReader(type: DataType, options: TextOptions): DatetimeReader {
  switch (type.name) {
    case 'date':
      return dateReader(options.pattern('dateFormat', 'reading'));
    case 'timestamp':
      return timestampReader(options.pattern('timestampFormat', 'reading'), options.zone);
    default:
      return localReader(options.pattern('timestampNTZFormat', 'reading'));
  }
}

function dateReader(pattern: DateTimePattern | undefined): DatetimeReader {
  if (!pattern) {
    return (text) => parseDate(text) ?? parseDate(text.replaceAll('GMT', ''));
  }
  return (text) => {
    const micros = pattern.parseLocal(text);
    return micros === undefined ? undefined : splitMicros(micros).days;
  };
}

function timestampReader(pattern: DateTimePattern | undefined, zone: TimeZone): DatetimeReader {
  return pattern
    ? (text) => pattern.parse(text, zone)
    : (text) => parseTimestamp(text, zone) ?? parseTimestamp(text.replaceAll('GMT', ''), zone);
}

function localReader(pattern: DateTimePattern | undefined): DatetimeReader {
  return pattern
    ? (text) => pattern.parseLocal(text)
    : (text) =>
        parseTimestampText(text)?.zone === undefined ? parseTimestampNtz(text) : undefined;
}

/** Writes dates, timestamps or wall clocks as the options ask for. */
export function datetimeWriter(type: DataType, options: TextOptions): (cell: Cell) => string {
  if (type.name === 'date') {
    const pattern = options.pattern('dateFormat', 'writing');
    return pattern
      ? (cell) => pattern.format((cell as number) * MICROS_PER_DAY, UTC)
      : (cell) => formatDate(cell as number);
  }
  const isLocal = type.name === 'timestamp_ntz';
  const pattern = isLocal
    ? (options.text('timestampNTZFormat') ?? "yyyy-MM-dd'T'HH:mm:ss[.SSS]")
    : (options.text('timestampFormat') ?? "yyyy-MM-dd'T'HH:mm:ss[.SSS][XXX]");
  const compiled = dateTimePattern(pattern, 'writing');
  const zone = isLocal ? UTC : options.zone;
  return (cell) => compiled.format(cell as number | bigint, zone);
}

function readOptions(options: Expression): MapCell {
  const { type } = options;
  if (type.name !== 'map' || !options.foldable) {
    throw new SqlError("Options have to be written as map('name', 'value')");
  }
  if (type.key.name !== 'string' || type.value.name !== 'string') {
    throw new SqlError('The names and values of options must be strings');
  }
  return constantValue(options) as MapCell;
}

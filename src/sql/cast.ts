import { SqlError } from '../errors.ts';
import {
  type ArrayType,
  type DataType,
  type DecimalType,
  isFloating,
  isIntegral,
  isNumeric,
  type MapType,
  sameType,
  sqlTypeName,
  type StructType,
} from '../types/data-type.ts';
import {
  BigIntVector,
  type Cell,
  cellAt,
  constantVector,
  decimalToDouble,
  IntervalCell,
  isWide,
  MapCell,
  NumberVector,
  StringVector,
  toDoubles,
  type Vector,
  VectorBuilder,
  wideCell,
} from '../vector/vector.ts';
import {
  formatDate,
  formatLocalMicros,
  formatTimestamp,
  fromLocalMicros,
  joinMicros,
  MICROS_PER_SECOND,
  parseDate,
  parseTimestamp,
  parseTimestampNtz,
  splitMicros,
  type TimeZone,
  toLocalMicros,
  trimAll,
} from './datetime.ts';
import { parseDecimal, rescale, toDecimal } from './decimal.ts';
import { formatDecimal, formatDouble, formatFloat } from './format.ts';
import { dayTimeMicros, parseIntervalText } from './interval.ts';

const LONG_MIN = -(2n ** 63n);
const LONG_MAX = 2n ** 63n - 1n;
const MICROS_PER_DAY_N = 86_400_000_000n;
const UTF8 = new TextEncoder();
const FROM_UTF8 = new TextDecoder('utf-8', { ignoreBOM: true });

/** Whether Spark allows a cast between two types at all. */
export function canCast(from: DataType, to: DataType): boolean {
  if (sameType(from, to) || from.name === 'null' || to.name === 'string') {
    return true;
  }
  switch (to.name) {
    case 'binary':
      return from.name === 'string' || isIntegral(from);
    case 'boolean':
      return (
        isNumeric(from) ||
        from.name === 'string' ||
        from.name === 'date' ||
        from.name === 'timestamp'
      );
    case 'timestamp':
      return (
        isNumeric(from) ||
        ['string', 'boolean', 'date', 'timestamp_ntz'].includes(from.name)
      );
    case 'timestamp_ntz':
      return ['string', 'date', 'timestamp'].includes(from.name);
    case 'date':
      return ['string', 'timestamp', 'timestamp_ntz'].includes(from.name);
    case 'interval':
      return (
        from.name === 'string' ||
        from.name === 'interval' ||
        (to.unit === 'day' && isIntegral(from))
      );
    case 'array':
      return from.name === 'array' && canCast(from.element, to.element);
    case 'map':
      return from.name === 'map' && canCast(from.key, to.key) && canCast(from.value, to.value);
    case 'struct':
      return (
        from.name === 'struct' &&
        from.fields.length === to.fields.length &&
        from.fields.every((field, i) => canCast(field.type, to.fields[i].type))
      );
    case 'null':
      return false;
    default:
      return (
        isNumeric(from) ||
        ['string', 'boolean', 'date', 'timestamp'].includes(from.name) ||
        (from.name === 'interval' && from.unit === 'day' && !isFloating(to))
      );
  }
}

/** The low 64 bits of an integer, as a signed long. */
export function wrapLong(value: bigint): number | bigint {
  return wideCell(BigInt.asIntN(64, value));
}

/** Converts a double to a long the way Java does: truncated, NaN to 0, limits at the ends. */
export function doubleToLong(value: number): number | bigint {
  if (value !== value) {
    return 0;
  }
  const whole = Math.trunc(value);
  if (Number.isSafeInteger(whole)) {
    return whole + 0;
  }
  if (whole >= 9.223372036854775807e18) {
    return LONG_MAX;
  }
  return whole <= -9.223372036854775808e18 ? LONG_MIN : BigInt(whole);
}

/** Converts a double to an int the way Java does. */
export function doubleToInt(value: number): number {
  if (value !== value) {
    return 0;
  }
  return Math.max(-2_147_483_648, Math.min(2_147_483_647, Math.trunc(value))) + 0;
}

function wrapInt(value: number | bigint): number {
  return typeof value === 'bigint' ? Number(BigInt.asIntN(32, value)) : value | 0;
}

const JAVA_DOUBLE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?[fFdD]?$/;

/** Reads a double as Java does, with Spark's names for infinity. NULL if it is no number. */
export function parseDouble(text: string): number | null {
  const value = Number(text);
  if (value === value && text !== '') {
    const first = text.charCodeAt(0);
    const second = text.length > 1 ? text.charCodeAt(1) | 0x20 : 0;
    // Number() also reads 0x, 0b and 0o prefixes and skips more kinds of blanks than Java.
    if (
      ((first >= 0x30 && first <= 0x39) || first === 0x2d || first === 0x2b || first === 0x2e) &&
      !(first === 0x30 && (second === 0x78 || second === 0x62 || second === 0x6f)) &&
      text.charCodeAt(text.length - 1) < 0x80
    ) {
      return value;
    }
  }
  const trimmed = text.replace(/^[\0- ]+|[\0- ]+$/g, '');
  if (JAVA_DOUBLE.test(trimmed)) {
    return Number(trimmed.replace(/[fFdD]$/, ''));
  }
  switch (trimmed.toLowerCase()) {
    case 'inf':
    case '+inf':
    case 'infinity':
    case '+infinity':
      return Number.POSITIVE_INFINITY;
    case '-inf':
    case '-infinity':
      return Number.NEGATIVE_INFINITY;
    case 'nan':
    case '+nan':
    case '-nan':
      return trimmed.length === 3 || trimmed.slice(1) === 'NaN' ? Number.NaN : null;
    default:
      return null;
  }
}

/** Reads a whole number of the given width; digits after a point are cut off. */
function parseIntegral(text: string, bits: number): number | bigint | null {
  const match = /^([+-]?)(\d*)(?:\.\d*)?$/.exec(trimAll(text));
  if (!match || trimAll(text) === '' || trimAll(text) === match[1]) {
    return null;
  }
  const digits = match[2] === '' ? '0' : match[2];
  if (digits.length <= 9) {
    const value = match[1] === '-' ? -Number(digits) + 0 : Number(digits);
    return bits >= 32 || (value >= -(2 ** (bits - 1)) && value < 2 ** (bits - 1)) ? value : null;
  }
  const value = match[1] === '-' ? -BigInt(digits) : BigInt(digits);
  return BigInt.asIntN(bits, value) === value ? wideCell(value) : null;
}

function truncateDecimal(value: number | bigint, scale: number): bigint {
  const unscaled = BigInt(value);
  return scale === 0 ? unscaled : unscaled / 10n ** BigInt(scale);
}

/** Spark multiplies with 34 digits here, rounding half to even. */
function roundTo34Digits(value: bigint): bigint {
  const extra = String(value).replace('-', '').length - 34;
  if (extra <= 0) {
    return value;
  }
  const unit = 10n ** BigInt(extra);
  const quotient = value / unit;
  const rest = (value < 0n ? -value : value) % unit;
  const isUp = rest * 2n > unit || (rest * 2n === unit && quotient % 2n !== 0n);
  return (isUp ? quotient + (value < 0n ? -1n : 1n) : quotient) * unit;
}

const TRUE_WORDS = new Set(['t', 'true', 'y', 'yes', '1']);
const FALSE_WORDS = new Set(['f', 'false', 'n', 'no', '0']);

/** Casts one value that is not NULL. The result is NULL where Spark finds no value. */
export function castCell(cell: Cell, from: DataType, to: DataType, zone: TimeZone): Cell {
  if (cell === null || from.name === 'null') {
    return null;
  }
  switch (to.name) {
    case 'string':
      return formatCell(cell, from, zone);
    case 'binary':
      return toBinary(cell, from);
    case 'boolean':
      return toBoolean(cell, from);
    case 'byte':
    case 'short':
    case 'integer':
    case 'long':
      return toIntegral(cell, from, to.name);
    case 'float': {
      const value = toDouble(cell, from);
      return value === null ? null : Math.fround(value);
    }
    case 'double':
      return toDouble(cell, from);
    case 'decimal':
      return toDecimalCell(cell, from, to);
    case 'date':
      if (from.name === 'string') {
        return parseDate(cell as string);
      }
      return splitMicros(
        from.name === 'timestamp'
          ? toLocalMicros(cell as number | bigint, zone)
          : (cell as number | bigint),
      ).days;
    case 'timestamp':
      return toTimestamp(cell, from, zone);
    case 'timestamp_ntz':
      switch (from.name) {
        case 'string':
          return parseTimestampNtz(cell as string);
        case 'date':
          return joinMicros(cell as number, 0);
        default:
          return toLocalMicros(cell as number | bigint, zone);
      }
    case 'interval':
      if (isIntegral(from)) {
        return new IntervalCell(0, 0, BigInt(cell as number | bigint) * MICROS_PER_DAY_N);
      }
      return from.name === 'string' ? (parseIntervalText(cell as string) ?? null) : cell;
    case 'array':
      return (cell as readonly Cell[]).map((item) =>
        castCell(item, (from as ArrayType).element, to.element, zone),
      );
    case 'map': {
      const map = cell as MapCell;
      const type = from as MapType;
      return new MapCell(
        map.keys.map((key) => castCell(key, type.key, to.key, zone)),
        map.values.map((value) => castCell(value, type.value, to.value, zone)),
      );
    }
    case 'struct':
      return (cell as readonly Cell[]).map((item, i) =>
        castCell(item, (from as StructType).fields[i].type, to.fields[i].type, zone),
      );
    default:
      return cell;
  }
}

function toBinary(cell: Cell, from: DataType): Uint8Array {
  if (from.name === 'string') {
    return UTF8.encode(cell as string);
  }
  const width = { byte: 1, short: 2, integer: 4 }[from.name as 'byte'] ?? 8;
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigInt64(0, BigInt(cell as number | bigint));
  return bytes.slice(8 - width);
}

function toBoolean(cell: Cell, from: DataType): boolean | null {
  switch (from.name) {
    case 'boolean':
      return cell as boolean;
    case 'string': {
      const word = trimAll(cell as string).toLowerCase();
      return TRUE_WORDS.has(word) ? true : FALSE_WORDS.has(word) ? false : null;
    }
    case 'date':
      return null;
    default:
      return cell != 0;
  }
}

function toIntegral(
  cell: Cell,
  from: DataType,
  to: 'byte' | 'short' | 'integer' | 'long',
): number | bigint | null {
  const bits = { byte: 8, short: 16, integer: 32, long: 64 }[to];
  let value: number | bigint;
  switch (from.name) {
    case 'interval':
      value = Number(dayTimeMicros(cell as IntervalCell) / MICROS_PER_DAY_N);
      break;
    case 'string':
      return parseIntegral(cell as string, bits);
    case 'boolean':
      return cell === true ? 1 : 0;
    case 'date':
      return null;
    case 'timestamp':
    case 'timestamp_ntz': {
      const { days, micros } = splitMicros(cell as number | bigint);
      value = days * 86_400 + Math.floor(micros / MICROS_PER_SECOND);
      break;
    }
    case 'decimal':
      value = wrapLong(truncateDecimal(cell as number | bigint, from.scale));
      break;
    case 'float':
    case 'double':
      if (to === 'long') {
        return doubleToLong(cell as number);
      }
      value = doubleToInt(cell as number);
      break;
    default:
      value = cell as number | bigint;
  }
  switch (to) {
    case 'long':
      return value;
    case 'integer':
      return wrapInt(value);
    case 'short':
      return (wrapInt(value) << 16) >> 16;
    default:
      return (wrapInt(value) << 24) >> 24;
  }
}

function toDouble(cell: Cell, from: DataType): number | null {
  switch (from.name) {
    case 'string':
      return parseDouble(cell as string);
    case 'boolean':
      return cell === true ? 1 : 0;
    case 'date':
      return null;
    case 'decimal':
      return decimalToDouble(cell as number | bigint, from.scale);
    case 'timestamp':
    case 'timestamp_ntz':
      return Number(cell) / MICROS_PER_SECOND;
    default:
      return Number(cell);
  }
}

function toDecimalCell(cell: Cell, from: DataType, to: DecimalType): number | bigint | null {
  switch (from.name) {
    case 'decimal':
      return rescale(cell as number | bigint, from.scale, to);
    case 'boolean':
      return rescale(cell === true ? 1 : 0, 0, to);
    case 'interval':
      return rescale(dayTimeMicros(cell as IntervalCell) / MICROS_PER_DAY_N, 0, to);
    case 'date':
      return null;
    case 'string': {
      const parsed = parseDecimal((cell as string).replace(/^[\0- ]+|[\0- ]+$/g, ''));
      return parsed ? toDecimal(parsed, to) : null;
    }
    case 'float':
    case 'double':
    case 'timestamp':
    case 'timestamp_ntz': {
      const parsed = parseDecimal(String(toDouble(cell, from)));
      return parsed ? toDecimal(parsed, to) : null;
    }
    default:
      return rescale(cell as number | bigint, 0, to);
  }
}

function toTimestamp(cell: Cell, from: DataType, zone: TimeZone): number | bigint | null {
  switch (from.name) {
    case 'string':
      return parseTimestamp(cell as string, zone);
    case 'boolean':
      return cell === true ? 1 : 0;
    case 'date':
      return fromLocalMicros(joinMicros(cell as number, 0), zone);
    case 'timestamp_ntz':
      return fromLocalMicros(cell as number | bigint, zone);
    case 'float':
    case 'double': {
      const seconds = cell as number;
      return Number.isFinite(seconds) ? doubleToLong(seconds * MICROS_PER_SECOND) : null;
    }
    case 'decimal':
      return wrapLong(
        truncateDecimal(roundTo34Digits(BigInt(cell as number | bigint) * 1_000_000n), from.scale),
      );
    default: {
      const micros = BigInt(cell as number | bigint) * 1_000_000n;
      return wideCell(micros > LONG_MAX ? LONG_MAX : micros < LONG_MIN ? LONG_MIN : micros);
    }
  }
}

/** Formats a decimal as `BigDecimal.toString` does, which switches to exponents for tiny numbers. */
export function formatBigDecimal(unscaled: number | bigint, scale: number): string {
  const text = String(unscaled);
  const digits = text[0] === '-' ? text.slice(1) : text;
  const exponent = digits.length - 1 - scale;
  if (exponent >= -6) {
    return formatDecimal(unscaled, scale);
  }
  const mantissa = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
  return `${text[0] === '-' ? '-' : ''}${mantissa}E${exponent}`;
}

/** The text of a value that is not NULL, as a cast to string gives it. */
export function formatCell(cell: Cell, type: DataType, zone: TimeZone): string {
  switch (type.name) {
    case 'string':
      return cell as string;
    case 'double':
      return formatDouble(cell as number);
    case 'float':
      return formatFloat(cell as number);
    case 'decimal':
      return formatBigDecimal(cell as number | bigint, type.scale);
    case 'date':
      return formatDate(cell as number);
    case 'timestamp':
      return formatTimestamp(cell as number | bigint, zone);
    case 'timestamp_ntz':
      return formatLocalMicros(cell as number | bigint);
    case 'binary':
      return FROM_UTF8.decode(cell as Uint8Array);
    case 'interval':
      return formatInterval(cell as IntervalCell, type.unit);
    case 'array':
      return `[${(cell as readonly Cell[])
        .map((item) => (item === null ? 'null' : formatCell(item, type.element, zone)))
        .join(', ')}]`;
    case 'struct':
      return `{${(cell as readonly Cell[])
        .map((item, i) => (item === null ? 'null' : formatCell(item, type.fields[i].type, zone)))
        .join(', ')}}`;
    case 'map': {
      const map = cell as MapCell;
      return `{${map.keys
        .map((key, i) => {
          const value = map.values[i];
          const shown = value === null ? 'null' : formatCell(value, type.value, zone);
          return `${key === null ? 'null' : formatCell(key, type.key, zone)} -> ${shown}`;
        })
        .join(', ')}}`;
    }
    default:
      return String(cell as number | bigint | boolean);
  }
}

function pad(value: number | bigint, width = 2): string {
  return String(value).padStart(width, '0');
}

function formatInterval(value: IntervalCell, unit: 'year-month' | 'day' | 'day-time' | 'calendar') {
  if (unit === 'year-month') {
    const size = Math.abs(value.months);
    const sign = value.months < 0 ? '-' : '';
    return `INTERVAL '${sign}${Math.floor(size / 12)}-${size % 12}' YEAR TO MONTH`;
  }
  const total = dayTimeMicros(value);
  const size = total < 0n ? -total : total;
  const sign = total < 0n ? '-' : '';
  if (unit === 'day') {
    return `INTERVAL '${sign}${size / 86_400_000_000n}' DAY`;
  }
  const rest = Number(size % 86_400_000_000n);
  const seconds = Math.floor(rest / MICROS_PER_SECOND);
  const fraction = rest % MICROS_PER_SECOND;
  const time = `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`;
  const shown = fraction === 0 ? time : `${time}.${pad(fraction, 6).replace(/0+$/, '')}`;
  if (unit === 'day-time') {
    return `INTERVAL '${sign}${size / 86_400_000_000n} ${shown}' DAY TO SECOND`;
  }
  return formatCalendarInterval(value);
}

function formatCalendarInterval({ months, days, microseconds }: IntervalCell): string {
  const parts: string[] = [];
  const add = (amount: number | bigint | string, name: string): void => {
    if (String(amount) !== '0') {
      parts.push(`${amount} ${name}`);
    }
  };
  add(Math.trunc(months / 12), 'years');
  add(months % 12, 'months');
  add(days, 'days');
  add(microseconds / 3_600_000_000n, 'hours');
  add((microseconds / 60_000_000n) % 60n, 'minutes');
  const rest = microseconds % 60_000_000n;
  if (rest !== 0n) {
    const size = rest < 0n ? -rest : rest;
    const fraction = pad(size % 1_000_000n, 6).replace(/0+$/, '');
    parts.push(
      `${rest < 0n ? '-' : ''}${size / 1_000_000n}${fraction === '' ? '' : `.${fraction}`} seconds`,
    );
  }
  return parts.length === 0 ? '0 seconds' : parts.join(' ');
}

/** Casts a whole column. */
export function castVector(vector: Vector, to: DataType, zone: TimeZone): Vector {
  const from = vector.type;
  if (sameType(from, to)) {
    return vector;
  }
  if (!canCast(from, to)) {
    throw new SqlError(`Cannot cast ${sqlTypeName(from)} to ${sqlTypeName(to)}`);
  }
  if (from.name === 'null') {
    return constantVector(to, null, vector.length);
  }
  const quick = castNumbers(vector, to);
  if (quick) {
    return quick;
  }
  if (from.name === 'string' && to.name === 'double') {
    return parseDoubles(vector as StringVector, to);
  }
  if (to.name === 'string') {
    return formatVector(vector, to, zone);
  }
  const builder = new VectorBuilder(to, vector.length);
  for (let i = 0; i < vector.length; i++) {
    builder.append(castCell(cellAt(vector, i), from, to, zone));
  }
  return builder.build();
}

/** Casts between number types that need no per-row decision. */
function castNumbers(vector: Vector, to: DataType): Vector | undefined {
  const from = vector.type;
  if (!isNumeric(from) || !isNumeric(to) || (vector.kind !== 'number' && vector.kind !== 'bigint')) {
    return undefined;
  }
  if (to.name === 'double') {
    return new NumberVector(to, toDoubles(vector), vector.nulls);
  }
  if (to.name === 'float') {
    const values = Float64Array.from(toDoubles(vector), Math.fround);
    return new NumberVector(to, values, vector.nulls);
  }
  if (!isIntegral(from)) {
    return undefined;
  }
  if (to.name === 'long') {
    return vector.kind === 'number'
      ? new NumberVector(to, vector.values, vector.nulls)
      : new BigIntVector(to, vector.values, vector.nulls);
  }
  if (to.name === 'decimal' && to.scale === 0 && to.precision >= 20 && isWide(to)) {
    return vector.kind === 'number'
      ? new NumberVector(to, vector.values, vector.nulls)
      : new BigIntVector(to, vector.values, vector.nulls);
  }
  return undefined;
}

function parseDoubles(vector: StringVector, to: DataType): Vector {
  const { length, values } = vector;
  const numbers = new Float64Array(length);
  let nulls = vector.nulls === null ? null : vector.nulls.slice();
  for (let i = 0; i < length; i++) {
    if (nulls !== null && nulls[i] === 1) {
      continue;
    }
    const value = parseDouble(values[i]);
    if (value === null) {
      nulls ??= new Uint8Array(length);
      nulls[i] = 1;
    } else {
      numbers[i] = value;
    }
  }
  return new NumberVector(to, numbers, nulls);
}

function formatVector(vector: Vector, to: DataType, zone: TimeZone): Vector {
  const { length, nulls, type } = vector;
  const texts = new Array<string>(length);
  if (vector.kind === 'number' && isIntegral(type)) {
    for (let i = 0; i < length; i++) {
      texts[i] = nulls !== null && nulls[i] === 1 ? '' : String(vector.values[i]);
    }
  } else {
    for (let i = 0; i < length; i++) {
      const cell = cellAt(vector, i);
      texts[i] = cell === null ? '' : formatCell(cell, type, zone);
    }
  }
  return new StringVector(to, texts, nulls);
}


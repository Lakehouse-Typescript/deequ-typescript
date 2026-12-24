import { DeequError } from '../errors.ts';
import { castCell, parseDouble } from '../sql/cast.ts';
import {
  parseDate,
  parseTimestamp,
  parseTimestampText,
  type TimeZone,
  UTC,
} from '../sql/datetime.ts';
import { asciiDigits, digitCount, parseDecimal, toDecimal } from '../sql/decimal.ts';
import {
  BOOLEAN,
  type DataType,
  DATE,
  decimal,
  decimalFor,
  DOUBLE,
  type Field,
  INTEGER,
  LONG,
  MAX_PRECISION,
  sqlTypeName,
  STRING,
  TIMESTAMP,
} from '../types/data-type.ts';
import { type Cell, wideCell } from '../vector/vector.ts';

/** Reads a value that is not NULL. The result is null when the text does not fit the type. */
export type CsvParser = (text: string) => Cell;

/** How to read the values of a column. Spark accepts less here than in a cast. */
export function csvParser({ name, type }: Field, zone: TimeZone): CsvParser {
  switch (type.name) {
    case 'string':
      return flatCopy;
    case 'byte':
      return (text) => parseWhole(text, 8);
    case 'short':
      return (text) => parseWhole(text, 16);
    case 'integer':
      return (text) => parseWhole(text, 32);
    case 'long':
      return (text) => parseWhole(text, 64);
    case 'float':
      return (text) => {
        const value = parseCsvDouble(text);
        return value === null ? null : Math.fround(value);
      };
    case 'double':
      return parseCsvDouble;
    case 'decimal':
      return (text) => {
        const parsed = parseDecimal(asciiDigits(text));
        return parsed === undefined ? null : toDecimal(parsed, type);
      };
    case 'boolean':
      return parseBoolean;
    case 'array':
    case 'map':
    case 'struct':
    case 'null':
      throw new DeequError(
        'UNSUPPORTED',
        `Column ${name} of type ${sqlTypeName(type)} cannot be read from CSV`,
      );
    default:
      return (text) => castCell(text, STRING, type, zone);
  }
}

/** V8 lets a longer part of a text keep the whole text in memory; this copies just the part. */
export function flatCopy(text: string): string {
  return text.length < 13 ? text : ` ${text}`.slice(1);
}

function parseWhole(text: string, bits: number): number | bigint | null {
  const { length } = text;
  const first = text.charCodeAt(0);
  const start = first === 0x2d || first === 0x2b ? 1 : 0;
  let value = 0;
  for (let at = start; at < length; at++) {
    const digit = text.charCodeAt(at) - 0x30;
    if (digit < 0 || digit > 9) {
      const ascii = asciiDigits(text);
      return ascii === text ? null : parseWhole(ascii, bits);
    }
    value = value * 10 + digit;
  }
  if (start === length) {
    return null;
  }
  if (!Number.isSafeInteger(value)) {
    const wide = BigInt(text);
    return BigInt.asIntN(bits, wide) === wide ? wideCell(wide) : null;
  }
  value = first === 0x2d ? 0 - value : value;
  return bits === 64 || (value >= -(2 ** (bits - 1)) && value < 2 ** (bits - 1)) ? value : null;
}

/** Unlike in a cast, the names of the special values are written in only one way. */
function parseCsvDouble(text: string): number | null {
  const value = parseDouble(text);
  if (value === null || Number.isFinite(value) || /\d/.test(text)) {
    return value;
  }
  return /^(?:-?Inf|[+-]?(?:Infinity|NaN))$/.test(text.trim()) ? value : null;
}

function parseBoolean(text: string): boolean | null {
  switch (text.toLowerCase()) {
    case 'true':
      return true;
    case 'false':
      return false;
    default:
      return null;
  }
}

/** The type of a column after one more value, by the rules of Spark. */
export function csvType(known: DataType, text: string): DataType {
  switch (known.name) {
    case 'string':
      return known;
    case 'null':
      return wholeType(text) ?? largeType(text) ?? timeType(text) ?? booleanType(text);
    case 'integer':
    case 'long':
      return widerNumber(known, wholeType(text) ?? largeType(text));
    case 'decimal':
      return widerNumber(known, largeType(text));
    case 'double':
      return parseCsvDouble(text) === null ? STRING : known;
    case 'date':
      return timeType(text) ?? STRING;
    case 'timestamp':
      return timeType(text) === undefined ? STRING : known;
    default:
      return booleanType(text);
  }
}

function wholeType(text: string): DataType | undefined {
  if (parseWhole(text, 32) !== null) {
    return INTEGER;
  }
  return parseWhole(text, 64) === null ? undefined : LONG;
}

/** The type of a number that may be beyond 64 bits: a decimal only without digits after a point. */
function largeType(text: string): DataType | undefined {
  const parsed = parseDecimal(asciiDigits(text));
  if (parsed?.scale === 0 && digitCount(parsed.unscaled) <= MAX_PRECISION) {
    return decimal(digitCount(parsed.unscaled), 0);
  }
  return parseCsvDouble(text) === null ? undefined : DOUBLE;
}

function widerNumber(a: DataType, b: DataType | undefined): DataType {
  if (b === undefined) {
    return STRING;
  }
  if (a.name === 'double' || b.name === 'double') {
    return DOUBLE;
  }
  if (a.name === 'decimal' || b.name === 'decimal') {
    return decimal(Math.max(decimalFor(a).precision, decimalFor(b).precision), 0);
  }
  return a.name === 'long' ? a : b;
}

/** A time of day alone stays a text, as Spark would add the date on which the file is read. */
function timeType(text: string): DataType | undefined {
  if (/^-?\d{4}-\d{2}-\d{2}$/.test(text) && parseDate(text) !== null) {
    return DATE;
  }
  const hasDate = parseTimestampText(text)?.days !== undefined;
  return hasDate && parseTimestamp(text, UTC) !== null ? TIMESTAMP : undefined;
}

function booleanType(text: string): DataType {
  return parseBoolean(text) === null ? STRING : BOOLEAN;
}

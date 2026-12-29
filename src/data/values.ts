import { DeequError } from '../errors.ts';
import { castCell, formatBigDecimal } from '../sql/cast.ts';
import {
  daysFromCivil,
  formatDate,
  formatLocalMicros,
  type TimeZone,
  UTC,
} from '../sql/datetime.ts';
import { parseDecimal, toDecimal } from '../sql/decimal.ts';
import {
  arrayOf,
  BOOLEAN,
  BINARY,
  type DataType,
  decimal,
  DOUBLE,
  type Field,
  isFloating,
  isNumeric,
  LONG,
  mapOf,
  NULL,
  sameType,
  sqlTypeName,
  STRING,
  structOf,
  TIMESTAMP,
} from '../types/data-type.ts';
import { type Cell, MapCell, wideCell } from '../vector/vector.ts';

const LONG_LIMIT = 2n ** 63n;

/** The narrowest type for a JavaScript value. */
export function inferType(value: unknown): DataType {
  switch (typeof value) {
    case 'boolean':
      return BOOLEAN;
    case 'number':
      return Number.isSafeInteger(value) ? LONG : DOUBLE;
    case 'bigint':
      return value < LONG_LIMIT && value >= -LONG_LIMIT ? LONG : decimal(38, 0);
    case 'string':
      return STRING;
    case 'object':
      break;
    default:
      if (value === undefined) {
        return NULL;
      }
      throw new DeequError('INVALID_DATA', `A ${typeof value} cannot be a value of a dataset`);
  }
  if (value === null) {
    return NULL;
  }
  if (value instanceof Date) {
    return TIMESTAMP;
  }
  if (value instanceof Uint8Array) {
    return BINARY;
  }
  if (Array.isArray(value) || ArrayBuffer.isView(value)) {
    return arrayOf(mergeAll(value as unknown as Iterable<unknown>));
  }
  if (value instanceof Map) {
    return mapOf(mergeAll(value.keys()), mergeAll(value.values()));
  }
  return structOf(
    Object.entries(value).map(([name, item]) => ({ name, type: inferType(item), nullable: true })),
  );
}

function mergeAll(values: Iterable<unknown>): DataType {
  let type: DataType = NULL;
  for (const value of values) {
    type = mergeTypes(type, inferType(value));
  }
  return type;
}

/** The type of a column that holds values of both types; unlike values become strings. */
export function mergeTypes(a: DataType, b: DataType): DataType {
  if (a === b || b.name === 'null') {
    return a;
  }
  if (a.name === 'null') {
    return b;
  }
  if (a.name === 'array' && b.name === 'array') {
    return arrayOf(mergeTypes(a.element, b.element));
  }
  if (a.name === 'map' && b.name === 'map') {
    return mapOf(mergeTypes(a.key, b.key), mergeTypes(a.value, b.value));
  }
  if (a.name === 'struct' && b.name === 'struct') {
    const fields = new Map<string, Field>(a.fields.map((field) => [field.name, field]));
    for (const field of b.fields) {
      const known = fields.get(field.name);
      const type = known ? mergeTypes(known.type, field.type) : field.type;
      fields.set(field.name, { name: field.name, type, nullable: true });
    }
    return structOf([...fields.values()]);
  }
  if (sameType(a, b)) {
    return a;
  }
  if (isNumeric(a) && isNumeric(b)) {
    return isFloating(a) || isFloating(b) ? DOUBLE : decimal(38, 0);
  }
  return STRING;
}

/** Columns that never held a value become strings, as in Spark's JSON reader. */
export function withoutNullType(type: DataType): DataType {
  switch (type.name) {
    case 'null':
      return STRING;
    case 'array':
      return arrayOf(withoutNullType(type.element));
    case 'map':
      return mapOf(withoutNullType(type.key), withoutNullType(type.value));
    case 'struct':
      return structOf(type.fields.map((f) => ({ ...f, type: withoutNullType(f.type) })));
    default:
      return type;
  }
}

/** Look up literal names first, including class getters. Only inspect spellings on a miss. */
export function fieldsOf(row: object): (name: string) => unknown {
  const record = row as Record<string, unknown>;
  let spellings: Map<string, string[]> | undefined;
  return (name) => {
    const value = name in Object.prototype && !Object.hasOwn(row, name) ? undefined : record[name];
    if (value !== undefined) {
      return value;
    }
    if (!spellings) {
      spellings = new Map();
      for (const field in row) {
        const key = field.toLowerCase();
        const names = spellings.get(key);
        if (names) names.push(field);
        else spellings.set(key, [field]);
      }
    }
    for (const other of spellings.get(name.toLowerCase()) ?? []) {
      if (other !== name) {
        const alternate = record[other];
        if (alternate !== undefined) return alternate;
      }
    }
    return undefined;
  };
}

/** Use the typed array operation even for Node buffers, whose own slice shares the input. */
function copyBytes(bytes: Uint8Array): Uint8Array {
  return Uint8Array.prototype.slice.call(bytes);
}

/** Keep values for schema inference while the iterator reuses its records and buffers. */
export function captureRow(row: object): Record<string, unknown> {
  const copy = Object.create(null) as Record<string, unknown>;
  for (const name in row) {
    copy[name] = captureValue((row as Record<string, unknown>)[name]);
  }
  return copy;
}

function captureValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return new Date(value.getTime());
  if (value instanceof Uint8Array) return copyBytes(value);
  if (Array.isArray(value) || ArrayBuffer.isView(value)) {
    return Array.from(value as Iterable<unknown>, captureValue);
  }
  if (value instanceof Map) {
    return new Map(Array.from(value, ([key, item]) => [captureValue(key), captureValue(item)]));
  }
  return captureRow(value);
}

/** Turns a JavaScript value into a cell, or throws when it does not fit the type. */
export type ToCell = (value: unknown) => Cell;

const INTEGER_LIMITS: Readonly<Record<string, number>> = {
  byte: 2 ** 7,
  short: 2 ** 15,
  integer: 2 ** 31,
};

/** Creates the function that turns JavaScript values into cells of a type. */
export function cellConverter(type: DataType, zone: TimeZone = UTC): ToCell {
  const convert = valueConverter(type, zone);
  return (value) => (value === null || value === undefined ? null : convert(value));
}

function valueConverter(type: DataType, zone: TimeZone): ToCell {
  const reject = (value: unknown): never => {
    throw new DeequError(
      'INVALID_DATA',
      `${describe(value)} is not a value of type ${sqlTypeName(type)}`,
    );
  };
  switch (type.name) {
    case 'null':
      return () => null;
    case 'boolean':
      return (value) => (typeof value === 'boolean' ? value : reject(value));
    case 'byte':
    case 'short':
    case 'integer': {
      const limit = INTEGER_LIMITS[type.name];
      return (value) => {
        const number = typeof value === 'bigint' ? Number(value) : value;
        return Number.isInteger(number) && (number as number) >= -limit && (number as number) < limit
          ? (number as number) + 0
          : reject(value);
      };
    }
    case 'long':
      return (value) => {
        if (Number.isSafeInteger(value)) {
          return (value as number) + 0;
        }
        if (typeof value === 'number' && Number.isInteger(value)) {
          return value < 2 ** 63 && value >= -(2 ** 63) ? wideCell(BigInt(value)) : reject(value);
        }
        return typeof value === 'bigint' && value < LONG_LIMIT && value >= -LONG_LIMIT
          ? wideCell(value)
          : reject(value);
      };
    case 'double':
    case 'float':
      return (value) => {
        if (typeof value !== 'number' && typeof value !== 'bigint') {
          return reject(value);
        }
        return type.name === 'float' ? Math.fround(Number(value)) : Number(value);
      };
    case 'decimal':
      return (value) => {
        if (typeof value !== 'number' && typeof value !== 'bigint' && typeof value !== 'string') {
          return reject(value);
        }
        const parsed = parseDecimal(String(value));
        const cell = parsed ? toDecimal(parsed, type) : null;
        return cell ?? reject(value);
      };
    case 'string':
      return (value) => (typeof value === 'string' ? value : textOf(value));
    case 'binary':
      return (value) => (value instanceof Uint8Array ? copyBytes(value) : reject(value));
    case 'date':
      return (value) => {
        if (value instanceof Date && !Number.isNaN(value.getTime())) {
          return daysFromCivil(value.getUTCFullYear(), value.getUTCMonth() + 1, value.getUTCDate());
        }
        const cell = typeof value === 'string' ? castCell(value, STRING, type, zone) : null;
        return cell ?? reject(value);
      };
    case 'timestamp':
    case 'timestamp_ntz':
      return (value) => {
        if (value instanceof Date && !Number.isNaN(value.getTime())) {
          return wideCell(BigInt(value.getTime()) * 1000n);
        }
        if (typeof value === 'bigint') {
          return wideCell(value);
        }
        const cell = typeof value === 'string' ? castCell(value, STRING, type, zone) : null;
        return cell ?? reject(value);
      };
    case 'array': {
      const element = cellConverter(type.element, zone);
      return (value) =>
        Array.isArray(value) || (ArrayBuffer.isView(value) && !(value instanceof DataView))
          ? Array.from(value as unknown as Iterable<unknown>, element)
          : reject(value);
    }
    case 'map': {
      const key = cellConverter(type.key, zone);
      const item = cellConverter(type.value, zone);
      return (value) => {
        if (typeof value !== 'object' || Array.isArray(value)) {
          return reject(value);
        }
        const entries = value instanceof Map ? [...value] : Object.entries(value as object);
        return new MapCell(
          entries.map(([k]) => key(k)),
          entries.map(([, v]) => item(v)),
        );
      };
    }
    case 'struct': {
      const fields = type.fields.map((f) => ({ name: f.name, convert: cellConverter(f.type, zone) }));
      return (value) => {
        if (Array.isArray(value)) {
          return fields.map((field, i) => field.convert(value[i]));
        }
        if (typeof value !== 'object' || value === null) {
          return reject(value);
        }
        const read = fieldsOf(value);
        return fields.map((field) => field.convert(read(field.name)));
      };
    }
    default:
      return reject;
  }
}

/** How messages show a value. */
export function describe(value: unknown): string {
  if (value === null || value === undefined) {
    return String(value);
  }
  const text = typeof value === 'string' ? `'${value}'` : textOf(value);
  return `${text.length > 60 ? `${text.slice(0, 60)}...` : text} (${typeof value})`;
}

function textOf(value: unknown): string {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
  }
  if (typeof value !== 'object') {
    return String(value);
  }
  return JSON.stringify(value instanceof Map ? Object.fromEntries(value) : value, (_, item) =>
    typeof item === 'bigint' ? String(item) : item,
  );
}

/**
 * The JavaScript value of a cell: decimals become strings, longs beyond the safe integers bigints,
 * dates `YYYY-MM-DD` strings, timestamps Dates, maps Maps and structs plain objects.
 */
export function fromCell(cell: Cell, type: DataType): unknown {
  if (cell === null) {
    return null;
  }
  switch (type.name) {
    case 'binary':
      return copyBytes(cell as Uint8Array);
    case 'decimal':
      return formatBigDecimal(cell as number | bigint, type.scale);
    case 'date':
      return formatDate(cell as number);
    case 'timestamp':
      return new Date(Math.floor(Number(cell) / 1000));
    case 'timestamp_ntz':
      return formatLocalMicros(cell as number | bigint);
    case 'array':
      return (cell as readonly Cell[]).map((item) => fromCell(item, type.element));
    case 'map': {
      const map = cell as MapCell;
      return new Map(
        map.keys.map((key, i) => [fromCell(key, type.key), fromCell(map.values[i], type.value)]),
      );
    }
    case 'struct':
      return Object.fromEntries(
        type.fields.map((f, i) => [f.name, fromCell((cell as readonly Cell[])[i], f.type)]),
      );
    default:
      return cell;
  }
}

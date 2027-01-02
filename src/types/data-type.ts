import { SqlError } from '../errors.ts';

/** The name of a type without parameters. */
export type SimpleTypeName =
  | 'null'
  | 'boolean'
  | 'byte'
  | 'short'
  | 'integer'
  | 'long'
  | 'float'
  | 'double'
  | 'string'
  | 'binary'
  | 'date'
  | 'timestamp'
  | 'timestamp_ntz';

/** A type without parameters. */
export interface SimpleType<N extends SimpleTypeName = SimpleTypeName> {
  readonly name: N;
}

/** A fixed-point number with `precision` digits, `scale` of them after the point. */
export interface DecimalType {
  readonly name: 'decimal';
  readonly precision: number;
  readonly scale: number;
}

/** The type of lists whose items all have one type. */
export interface ArrayType {
  readonly name: 'array';
  readonly element: DataType;
}

/** The type of maps from keys to values. */
export interface MapType {
  readonly name: 'map';
  readonly key: DataType;
  readonly value: DataType;
}

/** One column of a schema, or one field of a struct. */
export interface Field {
  readonly name: string;
  readonly type: DataType;
  /** False for a column that never holds NULL. */
  readonly nullable: boolean;
}

/** The type of values with named fields. */
export interface StructType {
  readonly name: 'struct';
  readonly fields: readonly Field[];
}

/** The units of intervals from the largest to the smallest. */
export const INTERVAL_UNITS = ['year', 'month', 'day', 'hour', 'minute', 'second'] as const;

export type IntervalUnit = (typeof INTERVAL_UNITS)[number];

/**
 * An SQL interval. `INTERVAL DAY TO SECOND` goes from `day` to `second`, and `INTERVAL` alone,
 * which counts months, days and microseconds apart, from `year` to `second`.
 */
export interface IntervalType {
  readonly name: 'interval';
  readonly from: IntervalUnit;
  readonly to: IntervalUnit;
}

/** The type of a column. The names follow Spark SQL. */
export type DataType =
  | SimpleType
  | DecimalType
  | ArrayType
  | MapType
  | StructType
  | IntervalType;

function simple<N extends SimpleTypeName>(name: N): SimpleType<N> {
  return Object.freeze({ name });
}

/** The type of a column that holds nothing but NULL. */
export const NULL = simple('null');
/** BOOLEAN: true or false. */
export const BOOLEAN = simple('boolean');
/** TINYINT: whole numbers of 8 bits. */
export const BYTE = simple('byte');
/** SMALLINT: whole numbers of 16 bits. */
export const SHORT = simple('short');
/** INT: whole numbers of 32 bits. */
export const INTEGER = simple('integer');
/** BIGINT: whole numbers of 64 bits. */
export const LONG = simple('long');
/** FLOAT: numbers of 32 bits. */
export const FLOAT = simple('float');
/** DOUBLE: numbers of 64 bits, as in JavaScript. */
export const DOUBLE = simple('double');
/** STRING: texts. */
export const STRING = simple('string');
/** BINARY: bytes. */
export const BINARY = simple('binary');
/** DATE: days without a time. */
export const DATE = simple('date');
/** TIMESTAMP: moments, which SQL shows in a time zone. */
export const TIMESTAMP = simple('timestamp');
/** TIMESTAMP_NTZ: what a clock on a wall shows, in no particular time zone. */
export const TIMESTAMP_NTZ = simple('timestamp_ntz');

/** The most digits that a decimal can have. */
export const MAX_PRECISION = 38;

/** The type of numbers with `precision` digits, `scale` of them after the point. */
export function decimal(precision = 10, scale = 0): DecimalType {
  if (
    !Number.isInteger(precision) ||
    !Number.isInteger(scale) ||
    precision < 1 ||
    precision > MAX_PRECISION ||
    scale < 0 ||
    scale > precision
  ) {
    throw new SqlError(
      `decimal(${precision},${scale}) needs a precision from 1 to 38 and a scale from 0 to it`,
    );
  }
  return Object.freeze({ name: 'decimal', precision, scale });
}

/** The type of arrays of an item type. */
export function arrayOf(element: DataType): ArrayType {
  return Object.freeze({ name: 'array', element });
}

/** The type of maps from one type to another. */
export function mapOf(key: DataType, value: DataType): MapType {
  return Object.freeze({ name: 'map', key, value });
}

/** The type of structs with these fields. */
export function structOf(fields: readonly Field[]): StructType {
  return Object.freeze({ name: 'struct', fields: Object.freeze([...fields]) });
}

/** The type of intervals with the units from one to another. */
export function intervalOf(from: IntervalUnit, to = from): IntervalType {
  return Object.freeze({ name: 'interval', from, to });
}

export const INTERVAL = intervalOf('year', 'second');
export const YEAR_MONTH_INTERVAL = intervalOf('year', 'month');
export const DAY_TIME_INTERVAL = intervalOf('day', 'second');

/** Whether the intervals of a type count months, microseconds, or both apart. */
export function intervalKind({ from, to }: IntervalType): 'year-month' | 'day-time' | 'calendar' {
  const [startsLong, endsLong] = [from, to].map((unit) => unit === 'year' || unit === 'month');
  return startsLong !== endsLong ? 'calendar' : endsLong ? 'year-month' : 'day-time';
}

/** The smallest type that has some units. */
export function intervalWith(units: readonly IntervalUnit[]): IntervalType {
  let first: number = INTERVAL_UNITS.length;
  let last = -1;
  for (const unit of units) {
    const place = INTERVAL_UNITS.indexOf(unit);
    first = Math.min(first, place);
    last = Math.max(last, place);
  }
  const type = intervalOf(INTERVAL_UNITS[first], INTERVAL_UNITS[last]);
  return intervalKind(type) === 'calendar' ? INTERVAL : type;
}

/** The type with all units of its kind, for results that can need any of them. */
export function fullInterval(type: IntervalType): IntervalType {
  switch (intervalKind(type)) {
    case 'year-month':
      return YEAR_MONTH_INTERVAL;
    case 'day-time':
      return DAY_TIME_INTERVAL;
    default:
      return INTERVAL;
  }
}

/** The names of the types for whole numbers. */
export type IntegralTypeName = 'byte' | 'short' | 'integer' | 'long';

/** Whether the values are whole numbers of a fixed size. */
export function isIntegral(type: DataType): type is SimpleType<IntegralTypeName> {
  switch (type.name) {
    case 'byte':
    case 'short':
    case 'integer':
    case 'long':
      return true;
    default:
      return false;
  }
}

/** Whether the values are floating point numbers. */
export function isFloating(type: DataType): type is SimpleType<'float' | 'double'> {
  return type.name === 'float' || type.name === 'double';
}

/** Whether the values are numbers of any kind. */
export function isNumeric(
  type: DataType,
): type is SimpleType<IntegralTypeName | 'float' | 'double'> | DecimalType {
  return isIntegral(type) || isFloating(type) || type.name === 'decimal';
}

/** Whether the values are dates or timestamps. */
export function isDatetime(
  type: DataType,
): type is SimpleType<'date' | 'timestamp' | 'timestamp_ntz'> {
  return type.name === 'date' || type.name === 'timestamp' || type.name === 'timestamp_ntz';
}

/** Whether the type holds a single value, as opposed to arrays, maps and structs. */
export function isAtomic(type: DataType): boolean {
  switch (type.name) {
    case 'null':
    case 'array':
    case 'map':
    case 'struct':
      return false;
    default:
      return true;
  }
}

/** Whether two types are equal, field names included, nullability aside. */
export function sameType(a: DataType, b: DataType): boolean {
  if (a === b) {
    return true;
  }
  if (a.name !== b.name) {
    return false;
  }
  switch (a.name) {
    case 'decimal':
      return (
        a.precision === (b as DecimalType).precision && a.scale === (b as DecimalType).scale
      );
    case 'array':
      return sameType(a.element, (b as ArrayType).element);
    case 'map':
      return sameType(a.key, (b as MapType).key) && sameType(a.value, (b as MapType).value);
    case 'struct': {
      const other = (b as StructType).fields;
      return (
        a.fields.length === other.length &&
        a.fields.every((f, i) => f.name === other[i].name && sameType(f.type, other[i].type))
      );
    }
    case 'interval':
      return a.from === (b as IntervalType).from && a.to === (b as IntervalType).to;
    default:
      return true;
  }
}

/** The SQL name of a type: `BIGINT`, `DECIMAL(10,2)`, `ARRAY<STRING>`. */
export function sqlTypeName(type: DataType): string {
  switch (type.name) {
    case 'null':
      return 'VOID';
    case 'byte':
      return 'TINYINT';
    case 'short':
      return 'SMALLINT';
    case 'integer':
      return 'INT';
    case 'long':
      return 'BIGINT';
    case 'decimal':
      return `DECIMAL(${type.precision},${type.scale})`;
    case 'array':
      return `ARRAY<${sqlTypeName(type.element)}>`;
    case 'map':
      return `MAP<${sqlTypeName(type.key)}, ${sqlTypeName(type.value)}>`;
    case 'struct':
      return `STRUCT<${type.fields
        .map(({ name, type: field }) => `${fieldName(name)}: ${sqlTypeName(field)}`)
        .join(', ')}>`;
    case 'interval':
      return intervalName(type).toUpperCase();
    default:
      return type.name.toUpperCase();
  }
}

function intervalName(type: IntervalType): string {
  const { from, to } = type;
  const units = from === to ? from : `${from} to ${to}`;
  return intervalKind(type) === 'calendar' ? 'interval' : `interval ${units}`;
}

/** The name of a field, in backticks when it has more than letters and digits. */
export function fieldName(name: string): string {
  return /^(?!\d+$)\w+$/.test(name) ? name : `\`${name.replaceAll('`', '``')}\``;
}

/** The name Spark reports as `typeName`: `long`, `decimal(10,2)`, `timestamp`. */
export function typeName(type: DataType): string {
  switch (type.name) {
    case 'null':
      return 'void';
    case 'decimal':
      return `decimal(${type.precision},${type.scale})`;
    case 'interval':
      return intervalName(type);
    default:
      return type.name;
  }
}

/** The name of Spark's Scala class for the type, which Deequ prints in its messages. */
export function sparkClassName(type: DataType): string {
  switch (type.name) {
    case 'decimal':
      return `DecimalType(${type.precision},${type.scale})`;
    case 'array':
      return `ArrayType(${sparkClassName(type.element)},true)`;
    case 'map':
      return `MapType(${sparkClassName(type.key)},${sparkClassName(type.value)},true)`;
    case 'struct':
      return `StructType(${type.fields
        .map((f) => `StructField(${f.name},${sparkClassName(f.type)},${f.nullable})`)
        .join(',')})`;
    case 'timestamp_ntz':
      return 'TimestampNTZType';
    case 'interval':
      return sparkIntervalName(type);
    default:
      return `${type.name[0].toUpperCase()}${type.name.slice(1)}Type`;
  }
}

function sparkIntervalName(type: IntervalType): string {
  const [from, to] = [type.from, type.to].map((unit) => INTERVAL_UNITS.indexOf(unit));
  switch (intervalKind(type)) {
    case 'year-month':
      return `YearMonthIntervalType(${from},${to})`;
    case 'day-time':
      return `DayTimeIntervalType(${from - 2},${to - 2})`;
    default:
      return 'CalendarIntervalType';
  }
}

/** The decimal that holds every value of a numeric type. */
export function decimalFor(type: DataType): DecimalType {
  switch (type.name) {
    case 'byte':
      return decimal(3, 0);
    case 'short':
      return decimal(5, 0);
    case 'integer':
      return decimal(10, 0);
    case 'long':
      return decimal(20, 0);
    case 'float':
      return decimal(14, 7);
    case 'double':
      return decimal(30, 15);
    case 'decimal':
      return type;
    default:
      throw new SqlError(`${sqlTypeName(type)} has no decimal form`);
  }
}

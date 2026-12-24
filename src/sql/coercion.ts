import {
  arrayOf,
  type DataType,
  DAY_TIME_INTERVAL,
  decimal,
  decimalFor,
  type DecimalType,
  DOUBLE,
  intervalKind,
  type IntervalType,
  intervalWith,
  isAtomic,
  isDatetime,
  isFloating,
  isIntegral,
  isNumeric,
  mapOf,
  NULL,
  sameType,
  type SimpleType,
  STRING,
  structOf,
  TIMESTAMP,
  TIMESTAMP_NTZ,
} from '../types/data-type.ts';
import { widerDecimal } from './decimal.ts';

type Finder = (a: DataType, b: DataType) => DataType | undefined;

const PRECEDENCE = ['byte', 'short', 'integer', 'long', 'float', 'double'];

/** Whether every value of an integral type fits the decimal type. */
function holdsIntegral(to: DecimalType, from: DataType): boolean {
  const { precision } = decimalFor(from);
  return to.precision - to.scale >= precision;
}

function complexType(a: DataType, b: DataType, find: Finder): DataType | undefined {
  if (a.name === 'array' && b.name === 'array') {
    const element = find(a.element, b.element);
    return element && arrayOf(element);
  }
  if (a.name === 'map' && b.name === 'map') {
    const key = find(a.key, b.key);
    const value = find(a.value, b.value);
    return key && value && mapOf(key, value);
  }
  if (a.name === 'struct' && b.name === 'struct' && a.fields.length === b.fields.length) {
    const fields = a.fields.map((field, i) => {
      const other = b.fields[i];
      if (field.name.toLowerCase() !== other.name.toLowerCase()) {
        return undefined;
      }
      const type = find(field.type, other.type);
      return type && { name: field.name, type, nullable: field.nullable || other.nullable };
    });
    return fields.every((field) => field !== undefined) ? structOf(fields) : undefined;
  }
  return undefined;
}

/** The type both sides convert to without losing anything, if there is one. */
export function tightestCommonType(a: DataType, b: DataType): DataType | undefined {
  if (sameType(a, b) || b.name === 'null') {
    return a;
  }
  if (a.name === 'null') {
    return b;
  }
  if (isIntegral(a) && b.name === 'decimal') {
    return holdsIntegral(b, a) ? b : undefined;
  }
  if (a.name === 'decimal' && isIntegral(b)) {
    return holdsIntegral(a, b) ? a : undefined;
  }
  if (isNumeric(a) && isNumeric(b) && a.name !== 'decimal' && b.name !== 'decimal') {
    return PRECEDENCE.indexOf(a.name) > PRECEDENCE.indexOf(b.name) ? a : b;
  }
  if (isDatetime(a) && isDatetime(b)) {
    return a.name === 'timestamp' || b.name === 'timestamp' ? TIMESTAMP : TIMESTAMP_NTZ;
  }
  if (a.name === 'interval' && b.name === 'interval') {
    return commonInterval(a, b);
  }
  return complexType(a, b, tightestCommonType);
}

/** The interval with the units of both, unless one counts months and the other one days. */
function commonInterval(a: IntervalType, b: IntervalType): IntervalType | undefined {
  if (intervalKind(a) !== intervalKind(b)) {
    return undefined;
  }
  return intervalWith([a.from, a.to, b.from, b.to]);
}

function widerForDecimal(a: DataType, b: DataType): DataType | undefined {
  if (a.name !== 'decimal' && b.name !== 'decimal') {
    return undefined;
  }
  if (isFloating(a) || isFloating(b)) {
    return DOUBLE;
  }
  const canBeDecimal = (type: DataType) => type.name === 'decimal' || isIntegral(type);
  return canBeDecimal(a) && canBeDecimal(b)
    ? widerDecimal(decimalFor(a), decimalFor(b))
    : undefined;
}

function stringPromotion(a: DataType, b: DataType): DataType | undefined {
  const other = a.name === 'string' ? b : b.name === 'string' ? a : undefined;
  return other && isAtomic(other) && other.name !== 'binary' && other.name !== 'boolean'
    ? STRING
    : undefined;
}

/** The type for the values of both, which may lose digits or turn values into strings. */
export function widerTypeForTwo(a: DataType, b: DataType): DataType | undefined {
  return (
    tightestCommonType(a, b) ??
    widerForDecimal(a, b) ??
    stringPromotion(a, b) ??
    complexType(a, b, widerTypeForTwo)
  );
}

function widerWithoutString(a: DataType, b: DataType): DataType | undefined {
  return (
    tightestCommonType(a, b) ?? widerForDecimal(a, b) ?? complexType(a, b, widerWithoutString)
  );
}

function hasString(type: DataType): boolean {
  return type.name === 'array' ? hasString(type.element) : type.name === 'string';
}

function widen(types: readonly DataType[], find: Finder): DataType | undefined {
  return types.reduce<DataType | undefined>((a, b) => a && find(a, b), NULL);
}

/** The type of a list, CASE or COALESCE. Mixing strings with other values gives strings. */
export function widerCommonType(types: readonly DataType[]): DataType | undefined {
  return widen([...types.filter(hasString), ...types.filter((t) => !hasString(t))], widerTypeForTwo);
}

/** The type of GREATEST and LEAST, which do not turn numbers into strings. */
export function widerCommonTypeWithoutString(types: readonly DataType[]): DataType | undefined {
  return widen(types, widerWithoutString);
}

/** The type in which `=`, `<` and the like compare a string with something else. */
export function comparisonType(a: DataType, b: DataType): DataType | undefined {
  if (a.name === 'string' && b.name === 'string') {
    return undefined;
  }
  const other = a.name === 'string' ? b : b.name === 'string' ? a : undefined;
  if (!other) {
    const isPair = (x: DataType, y: DataType) => x.name === 'timestamp' && y.name === 'date';
    return isPair(a, b) || isPair(b, a) ? TIMESTAMP : undefined;
  }
  switch (other.name) {
    case 'null':
      return STRING;
    case 'decimal':
      return DOUBLE;
    case 'interval':
      return intervalKind(other) === 'calendar' ? other : undefined;
    default:
      return isAtomic(other) ? other : undefined;
  }
}

/** What a function accepts as an argument. */
export type Expected =
  | DataType
  | 'any'
  | 'numeric'
  | 'integral'
  | 'decimal'
  | 'array'
  | 'map'
  | 'any-timestamp'
  /** Every interval except for `INTERVAL` alone. */
  | 'ansi-interval'
  /** Values of other types are an error, apart from NULL. */
  | { readonly exactly: Expected }
  | readonly Expected[];

/** Whether a function takes an argument of a type as it is. */
export function accepts(expected: Expected, type: DataType): boolean {
  if (typeof expected === 'string') {
    switch (expected) {
      case 'any':
        return true;
      case 'numeric':
        return isNumeric(type);
      case 'integral':
        return isIntegral(type);
      case 'any-timestamp':
        return type.name === 'timestamp' || type.name === 'timestamp_ntz';
      case 'ansi-interval':
        return type.name === 'interval' && intervalKind(type) !== 'calendar';
      default:
        return type.name === expected;
    }
  }
  if (isList(expected)) {
    return expected.some((option) => accepts(option, type));
  }
  if ('exactly' in expected) {
    return accepts(expected.exactly, type);
  }
  return sameType(expected, type);
}

function isList(expected: Expected): expected is readonly Expected[] {
  return Array.isArray(expected);
}

function defaultType(expected: Expected): DataType | undefined {
  if (isList(expected)) {
    return defaultType(expected[0]);
  }
  if (typeof expected === 'object' && 'exactly' in expected) {
    return defaultType(expected.exactly);
  }
  switch (expected) {
    case 'any':
      return NULL;
    case 'numeric':
      return DOUBLE;
    case 'integral':
      return { name: 'integer' } satisfies SimpleType;
    case 'decimal':
      return decimal(38, 18);
    case 'any-timestamp':
      return TIMESTAMP;
    case 'ansi-interval':
      return DAY_TIME_INTERVAL;
    case 'array':
      return arrayOf(NULL);
    case 'map':
      return mapOf(NULL, NULL);
    default:
      return expected;
  }
}

/** The type an argument is cast to so that a function accepts it, or undefined if none fits. */
export function implicitType(type: DataType, expected: Expected): DataType | undefined {
  if (accepts(expected, type)) {
    return type;
  }
  if (type.name === 'null') {
    return defaultType(expected);
  }
  if (isList(expected)) {
    for (const option of expected) {
      const found = implicitType(type, option);
      if (found) {
        return found;
      }
    }
    return undefined;
  }
  if (typeof expected === 'string') {
    switch (expected) {
      case 'numeric':
        return type.name === 'string' ? DOUBLE : undefined;
      case 'decimal':
        return isNumeric(type)
          ? decimalFor(type)
          : type.name === 'string'
            ? decimal(38, 18)
            : undefined;
      case 'any-timestamp':
        return type.name === 'date' || type.name === 'string' ? TIMESTAMP : undefined;
      default:
        return undefined;
    }
  }
  if ('exactly' in expected) {
    return undefined;
  }
  if (isNumeric(expected)) {
    return isNumeric(type) || type.name === 'string' ? expected : undefined;
  }
  if (isDatetime(expected)) {
    return isDatetime(type) || type.name === 'string' ? expected : undefined;
  }
  switch (expected.name) {
    case 'binary':
      return type.name === 'string' ? expected : undefined;
    case 'string':
      return isAtomic(type) ? expected : undefined;
    case 'array': {
      const element =
        type.name === 'array' ? implicitType(type.element, expected.element) : undefined;
      return element && arrayOf(element);
    }
    case 'map': {
      if (type.name !== 'map') {
        return undefined;
      }
      const key = implicitType(type.key, expected.key);
      const value = implicitType(type.value, expected.value);
      return key && value && mapOf(key, value);
    }
    default:
      return undefined;
  }
}

/** A type whose structs have the field names of another one, by position. */
export function withFieldNames(type: DataType, names: DataType): DataType {
  if (
    type.name !== 'struct' ||
    names.name !== 'struct' ||
    type.fields.length !== names.fields.length
  ) {
    return type;
  }
  return structOf(
    type.fields.map((field, i) => ({
      ...field,
      name: names.fields[i].name,
      type: withFieldNames(field.type, names.fields[i].type),
    })),
  );
}

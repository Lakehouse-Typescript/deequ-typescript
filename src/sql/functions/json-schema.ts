import { SqlError } from '../../errors.ts';
import {
  arrayOf,
  BOOLEAN,
  type DataType,
  decimal,
  decimalFor,
  type DecimalType,
  DOUBLE,
  type Field,
  isIntegral,
  LONG,
  NULL,
  sqlTypeName,
  STRING,
  structOf,
  TIMESTAMP,
} from '../../types/data-type.ts';
import { parseFields, parseType } from '../../types/parse-type.ts';
import { tightestCommonType } from '../coercion.ts';
import { parseTimestamp } from '../datetime.ts';
import { type ParsedDecimal, parseDecimal } from '../decimal.ts';
import { constantValue, type Expression } from '../expression.ts';
import { type JsonNode, JsonNumber, JsonObject } from './json-reader.ts';
import type { TextOptions } from './text-options.ts';

const LONG_MIN = -(2n ** 63n);
const LONG_MAX = 2n ** 63n - 1n;
const MAX_PRECISION = 38;

/** The type in a constant text such as `a INT, b STRING` or `ARRAY<INT>`. */
export function schemaArgument(name: string, schema: Expression): DataType {
  const text = schema.foldable && schema.type.name === 'string' ? constantValue(schema) : null;
  if (typeof text !== 'string') {
    throw new SqlError(`The schema of ${name} must be a constant text`);
  }
  try {
    return parseType(text);
  } catch {
    return structOf(parseFields(text));
  }
}

/** Writes a type as SQL. Names of fields get backticks where SQL needs them. */
export function schemaText(type: DataType): string {
  switch (type.name) {
    case 'array':
      return `ARRAY<${schemaText(type.element)}>`;
    case 'struct':
      return `STRUCT<${type.fields
        .map((field) => `${fieldText(field.name)}: ${schemaText(field.type)}`)
        .join(', ')}>`;
    default:
      return sqlTypeName(type);
  }
}

function fieldText(name: string): string {
  return /^\w+$/.test(name) && !/^\d+$/.test(name) ? name : `\`${name.replaceAll('`', '``')}\``;
}

/** Finds the type that holds a JSON value, as `schema_of_json` shows it. */
export function inferJsonType(node: JsonNode, options: TextOptions): DataType {
  const type = new TypeFinder(options).typeOf(node);
  const dropsNulls = options.flag('dropFieldIfAllNull');
  if (type.name === 'array' && type.element.name === 'struct') {
    return arrayOf(finish(type.element, dropsNulls) ?? structOf([]));
  }
  return finish(type, dropsNulls) ?? (type.name === 'struct' ? structOf([]) : STRING);
}

/** Turns what is still unknown into strings, or drops it. */
function finish(type: DataType, dropsNulls: boolean): DataType | undefined {
  switch (type.name) {
    case 'null':
      return dropsNulls ? undefined : STRING;
    case 'array': {
      const element = finish(type.element, dropsNulls);
      return element && arrayOf(element);
    }
    case 'struct': {
      const fields = type.fields.flatMap((field) => {
        const found = field.name === '' ? undefined : finish(field.type, dropsNulls);
        return found ? [{ ...field, type: found }] : [];
      });
      return fields.length === 0 ? undefined : structOf(fields);
    }
    default:
      return type;
  }
}

class TypeFinder {
  readonly #options: TextOptions;
  readonly #primitivesAsString: boolean;
  readonly #prefersDecimal: boolean;
  readonly #infersTimestamp: boolean;

  constructor(options: TextOptions) {
    this.#options = options;
    this.#primitivesAsString = options.flag('primitivesAsString');
    this.#prefersDecimal = options.flag('prefersDecimal');
    this.#infersTimestamp = options.flag('inferTimestamp');
  }

  typeOf(node: JsonNode): DataType {
    if (node === null) {
      return NULL;
    }
    if (typeof node === 'string') {
      return this.#stringType(node);
    }
    if (typeof node === 'boolean') {
      return this.#primitivesAsString ? STRING : BOOLEAN;
    }
    if (node instanceof JsonNumber) {
      return this.#primitivesAsString ? STRING : this.#numberType(node);
    }
    if (node instanceof JsonObject) {
      const fields = node.names.map((name, i) => ({
        name,
        type: this.typeOf(node.values[i]),
        nullable: true,
      }));
      return structOf(fields.sort((a, b) => compareNames(a.name, b.name)));
    }
    return arrayOf(
      node.reduce<DataType>((type, item) => compatibleType(type, this.typeOf(item)), NULL),
    );
  }

  #stringType(text: string): DataType {
    if (text === '') {
      return NULL;
    }
    if (this.#prefersDecimal) {
      const value = parseDecimal(text.replaceAll(',', ''));
      if (value) {
        const { precision, scale } = digitsOf(value);
        if (scale >= 0 && precision >= scale && precision <= MAX_PRECISION) {
          return decimal(precision, scale);
        }
      }
    }
    return this.#infersTimestamp && this.#isTimestamp(text) ? TIMESTAMP : STRING;
  }

  #isTimestamp(text: string): boolean {
    const pattern = this.#options.pattern('timestampFormat', 'reading');
    const { zone } = this.#options;
    return (pattern ? pattern.parse(text, zone) : parseTimestamp(text, zone)) != null;
  }

  #numberType(node: JsonNumber): DataType {
    if (node.isInteger) {
      const value = BigInt(node.text);
      if (value >= LONG_MIN && value <= LONG_MAX) {
        return LONG;
      }
    } else if (!this.#prefersDecimal) {
      return DOUBLE;
    }
    const value = parseDecimal(node.text);
    if (!value || value.scale < 0) {
      throw new SqlError(`There is no decimal type for ${node.text}`);
    }
    const { precision, scale } = digitsOf(value);
    const size = Math.max(precision, scale);
    return size <= MAX_PRECISION ? decimal(size, scale) : DOUBLE;
  }
}

function digitsOf({ unscaled, scale }: ParsedDecimal): { precision: number; scale: number } {
  return { precision: String(unscaled).replace('-', '').length, scale };
}

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The type that holds the values of two types; strings hold everything. */
function compatibleType(a: DataType, b: DataType): DataType {
  const common = tightestCommonType(a, b);
  if (common) {
    return common;
  }
  if (isDecimalLike(a) && isDecimalLike(b)) {
    return joinDecimals(decimalFor(a), decimalFor(b));
  }
  const names = [a.name, b.name];
  if (names.includes('double') && names.includes('decimal')) {
    return DOUBLE;
  }
  if (a.name === 'array' && b.name === 'array') {
    return arrayOf(compatibleType(a.element, b.element));
  }
  return a.name === 'struct' && b.name === 'struct'
    ? structOf(joinFields(a.fields, b.fields))
    : STRING;
}

function isDecimalLike(type: DataType): boolean {
  return type.name === 'decimal' || isIntegral(type);
}

function joinDecimals(a: DecimalType, b: DecimalType): DataType {
  const scale = Math.max(a.scale, b.scale);
  const range = Math.max(a.precision - a.scale, b.precision - b.scale);
  return range + scale > MAX_PRECISION ? DOUBLE : decimal(range + scale, scale);
}

/** Merges two lists of fields that are sorted by name. */
function joinFields(a: readonly Field[], b: readonly Field[]): Field[] {
  const fields: Field[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const order = compareNames(a[i].name, b[j].name);
    if (order === 0) {
      fields.push({ ...a[i], type: compatibleType(a[i++].type, b[j++].type) });
    } else {
      fields.push(order < 0 ? a[i++] : b[j++]);
    }
  }
  return [...fields, ...a.slice(i), ...b.slice(j)];
}

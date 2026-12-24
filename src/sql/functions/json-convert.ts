import { SqlError } from '../../errors.ts';
import { type DataType, sqlTypeName, STRING, type StructType } from '../../types/data-type.ts';
import { type Cell, MapCell, wideCell } from '../../vector/vector.ts';
import { castCell } from '../cast.ts';
import { UTC } from '../datetime.ts';
import { parseDecimal, toDecimal } from '../decimal.ts';
import { type JsonNode, JsonNumber, JsonObject } from './json-reader.ts';
import { writeJson } from './json-writer.ts';
import { datetimeReader, type TextOptions } from './text-options.ts';

/** Turns a JSON value into a cell; undefined if the value does not fit the type. */
type Converter = (node: JsonNode) => Cell | undefined;

const MILLION = 1_000_000n;

const INFINITIES: Readonly<Record<string, number>> = {
  '+INF': Number.POSITIVE_INFINITY,
  '+Infinity': Number.POSITIVE_INFINITY,
  '-INF': Number.NEGATIVE_INFINITY,
  '-Infinity': Number.NEGATIVE_INFINITY,
  Infinity: Number.POSITIVE_INFINITY,
  NaN: Number.NaN,
};

/** The least and the greatest integer that a type takes. A byte takes 128 to 255 as negative. */
const RANGES = {
  byte: [-128n, 255n],
  short: [-(2n ** 15n), 2n ** 15n - 1n],
  integer: [-(2n ** 31n), 2n ** 31n - 1n],
  long: [-(2n ** 63n), 2n ** 63n - 1n],
} as const;

/** Reads JSON values as a type, leaving out what does not fit. */
export class JsonConverter {
  readonly #options: TextOptions;
  readonly #convert: Converter;
  readonly #type: DataType;
  readonly #skippedField: number;
  #isBroken = false;

  /** A struct as the root can have a field that is not looked up in the JSON object. */
  constructor(type: DataType, options: TextOptions, skippedField = -1) {
    this.#options = options;
    this.#type = type;
    this.#skippedField = skippedField;
    this.#convert = this.#converter(type);
  }

  /** Converts a whole text. Of a struct or array, the parts that fit are kept. */
  convert(node: JsonNode | undefined): { readonly cell: Cell; readonly isBroken: boolean } {
    this.#isBroken = false;
    let cell = node === undefined ? undefined : this.#convertRoot(node);
    if (cell === undefined || cell === null) {
      this.#isBroken = true;
      cell = this.#type.name === 'struct' ? this.#type.fields.map(() => null) : null;
    }
    return { cell, isBroken: this.#isBroken };
  }

  #convertRoot(node: JsonNode): Cell | undefined {
    const wantsStructs = this.#type.name === 'array' && this.#type.element.name === 'struct';
    return this.#convert(wantsStructs && node instanceof JsonObject ? [node] : node);
  }

  #converter(type: DataType): Converter {
    const convert = this.#valueConverter(type);
    return (node) => (node === null ? null : convert(node));
  }

  #valueConverter(type: DataType): Converter {
    switch (type.name) {
      case 'null':
        return () => null;
      case 'boolean':
        return (node) => (typeof node === 'boolean' ? node : undefined);
      case 'byte':
      case 'short':
      case 'integer':
      case 'long': {
        const [least, most] = RANGES[type.name];
        const isByte = type.name === 'byte';
        return (node) => {
          const value = integerOf(node);
          if (value === undefined || value < least || value > most) {
            return undefined;
          }
          return isByte ? (Number(value) << 24) >> 24 : wideCell(value);
        };
      }
      case 'float':
        return (node) => {
          const value = this.#floating(node);
          return value === undefined ? undefined : Math.fround(value);
        };
      case 'double':
        return (node) => this.#floating(node);
      case 'decimal':
        return (node) => {
          const value =
            node instanceof JsonNumber
              ? parseDecimal(node.text)
              : typeof node === 'string'
                ? parseDecimal(node.replaceAll(',', ''))
                : undefined;
          return (value && toDecimal(value, type)) ?? undefined;
        };
      case 'string':
        return (node) => (typeof node === 'string' ? node : writeJson(node));
      case 'binary':
        return (node) => (typeof node === 'string' ? fromPlainBase64(node) : undefined);
      case 'date':
      case 'timestamp':
      case 'timestamp_ntz':
        return this.#datetimeConverter(type);
      case 'interval':
        return (node) =>
          typeof node === 'string' && type.unit === 'calendar'
            ? castCell(node, STRING, type, UTC)
            : undefined;
      case 'struct':
        return this.#structConverter(type);
      case 'array': {
        const convert = this.#converter(type.element);
        return (node) => (Array.isArray(node) ? convertAll(node, convert) : undefined);
      }
      case 'map': {
        const convert = this.#converter(type.value);
        return (node) => {
          const values = node instanceof JsonObject ? convertAll(node.values, convert) : undefined;
          return values && new MapCell((node as JsonObject).names, values);
        };
      }
      default:
        throw new SqlError(`JSON cannot be read as ${sqlTypeName(type)}`);
    }
  }

  #structConverter(type: StructType): Converter {
    const converters = type.fields.map((field) => this.#converter(field.type));
    const places = new Map(type.fields.map((field, i) => [field.name, i]));
    if (type === this.#type && this.#skippedField >= 0) {
      places.delete(type.fields[this.#skippedField].name);
    }
    return (node) => {
      if (!(node instanceof JsonObject)) {
        return undefined;
      }
      const row: Cell[] = converters.map(() => null);
      for (let i = 0; i < node.names.length; i++) {
        const place = places.get(node.names[i]);
        if (place !== undefined) {
          const cell = converters[place](node.values[i]);
          if (cell === undefined) {
            this.#isBroken = true;
          } else {
            row[place] = cell;
          }
        }
      }
      return row;
    };
  }

  #floating(node: JsonNode): number | undefined {
    if (node instanceof JsonNumber) {
      return Number(node.text);
    }
    return typeof node === 'string' && this.#options.flag('allowNonNumericNumbers', true)
      ? INFINITIES[node]
      : undefined;
  }

  #datetimeConverter(type: DataType): Converter {
    const read = datetimeReader(type, this.#options);
    const readsDays = type.name === 'date' && this.#options.text('dateFormat') === undefined;
    return (node) => {
      if (typeof node === 'string') {
        const cell = node === '' ? undefined : (read(node) ?? undefined);
        return cell === undefined && readsDays ? daysIn(node) : cell;
      }
      const seconds = type.name === 'timestamp' ? integerOf(node) : undefined;
      const [least, most] = RANGES.long;
      return seconds === undefined || seconds < least || seconds > most
        ? undefined
        : wideCell(BigInt.asIntN(64, seconds * MILLION));
    };
  }
}

function convertAll(nodes: readonly JsonNode[], convert: Converter): Cell[] | undefined {
  const cells: Cell[] = [];
  for (const node of nodes) {
    const cell = convert(node);
    if (cell === undefined) {
      return undefined;
    }
    cells.push(cell);
  }
  return cells;
}

function integerOf(node: JsonNode): bigint | undefined {
  return node instanceof JsonNumber && node.isInteger ? BigInt(node.text) : undefined;
}

/** The start of the Gregorian calendar, 1582-10-15. */
const FIRST_DAY = -141_427;

/** Spark also reads a number of days as a date. */
function daysIn(text: string): number | undefined {
  const days = /^[+-]?\d+$/.test(text) ? Number(text) : Number.NaN;
  return days >= FIRST_DAY && days < 2 ** 31 ? days : undefined;
}

const BASE64_GROUP = /[A-Za-z0-9+/]{2}(?:[A-Za-z0-9+/]{2}|[A-Za-z0-9+/]=|==)/g;

/** Reads base64 with blanks only between groups of four; undefined if it is not valid. */
function fromPlainBase64(text: string): Uint8Array | undefined {
  if (/[^\0- ]/.test(text.replace(BASE64_GROUP, ''))) {
    return undefined;
  }
  const groups = text.match(BASE64_GROUP) ?? [];
  return Uint8Array.from(groups.map(atob).join(''), (char) => char.charCodeAt(0));
}

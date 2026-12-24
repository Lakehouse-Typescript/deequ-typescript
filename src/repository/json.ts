import { DeequError } from '../errors.ts';
import { formatDouble } from '../sql/format.ts';

/** A number that is written with a decimal point, as Java writes a double. */
export class JsonDouble {
  readonly value: number;

  constructor(value: number) {
    this.value = value;
  }
}

/** What {@link writeJson} accepts. Fields that are undefined are left out; maps become objects. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | JsonDouble
  | readonly JsonValue[]
  | ReadonlyMap<string, JsonValue>
  | JsonFields;

export interface JsonFields {
  readonly [name: string]: JsonValue;
}

/** Writes JSON the way the Gson library does for Deequ. */
export function writeJson(value: JsonValue, isPretty = false): string {
  const write = (item: JsonValue, indent: string): string => {
    if (item === null || item === undefined) {
      return 'null';
    }
    if (item instanceof JsonDouble) {
      return formatDouble(item.value);
    }
    if (typeof item !== 'object') {
      return typeof item === 'string' ? writeString(item) : String(item);
    }
    const inner = `${indent}  `;
    const join = (open: string, parts: readonly string[], close: string) => {
      if (parts.length === 0) {
        return open + close;
      }
      return isPretty
        ? `${open}\n${inner}${parts.join(`,\n${inner}`)}\n${indent}${close}`
        : `${open}${parts.join(',')}${close}`;
    };
    if (Array.isArray(item)) {
      return join(
        '[',
        item.map((part) => write(part, inner)),
        ']',
      );
    }
    const entries = item instanceof Map ? [...item] : Object.entries(item as JsonFields);
    const fields = entries
      .filter(([, field]) => field !== undefined)
      .map(([name, field]) => `${writeString(name)}:${isPretty ? ' ' : ''}${write(field, inner)}`);
    return join('{', fields, '}');
  };
  return write(value, '');
}

/** Gson also escapes what has a meaning in HTML. */
function writeString(text: string): string {
  return JSON.stringify(text).replace(
    /[<>&='\u2028\u2029]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

const SPECIAL_NUMBER = /"[^"\\]*(?:\\.[^"\\]*)*"|-?Infinity|NaN/g;
const MARK = '\u0000number:';

/** Reads JSON that may hold NaN and Infinity, which Gson writes for metrics. */
export function readJson(text: string): unknown {
  try {
    if (!text.includes('NaN') && !text.includes('Infinity')) {
      return JSON.parse(text);
    }
    const marked = text.replace(SPECIAL_NUMBER, (token) =>
      token.startsWith('"') ? token : JSON.stringify(MARK + token),
    );
    return JSON.parse(marked, (_, value: unknown) =>
      typeof value === 'string' && value.startsWith(MARK)
        ? Number(value.slice(MARK.length))
        : value,
    );
  } catch (cause) {
    throw new DeequError('INVALID_DATA', 'The text is not valid JSON', { cause });
  }
}

/** Reads the fields of a JSON object and complains about those that do not fit. */
export class JsonReader {
  readonly #fields: Readonly<Record<string, unknown>>;
  readonly #name: string;

  /**
   * @param value what should be an object
   * @param name what to call it in error messages
   */
  constructor(value: unknown, name: string) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new DeequError('INVALID_DATA', `Expected an object for ${name}`);
    }
    this.#fields = value as Readonly<Record<string, unknown>>;
    this.#name = name;
  }

  #get(field: string): unknown {
    return Object.hasOwn(this.#fields, field) ? (this.#fields[field] ?? undefined) : undefined;
  }

  #reject(field: string, expected: string): never {
    throw new DeequError('INVALID_DATA', `Expected ${expected} in '${field}' of ${this.#name}`);
  }

  has(field: string): boolean {
    return this.#get(field) !== undefined;
  }

  text(field: string): string {
    return this.optionalText(field) ?? this.#reject(field, 'a text');
  }

  optionalText(field: string): string | undefined {
    const value = this.#get(field);
    return value === undefined || typeof value === 'string' ? value : this.#reject(field, 'a text');
  }

  number(field: string): number {
    return this.optionalNumber(field) ?? this.#reject(field, 'a number');
  }

  optionalNumber(field: string): number | undefined {
    const value = this.#get(field);
    return value === undefined ? undefined : (toNumber(value) ?? this.#reject(field, 'a number'));
  }

  optionalBoolean(field: string): boolean | undefined {
    const value = this.#get(field);
    return value === undefined || typeof value === 'boolean'
      ? value
      : this.#reject(field, 'true or false');
  }

  list(field: string): readonly unknown[] {
    const value = this.#get(field);
    return Array.isArray(value) ? value : this.#reject(field, 'a list');
  }

  texts(field: string): string[] {
    return this.list(field).map((item) =>
      typeof item === 'string' ? item : this.#reject(field, 'texts'),
    );
  }

  numbers(field: string): number[] {
    return this.list(field).map((item) => toNumber(item) ?? this.#reject(field, 'numbers'));
  }

  numberLists(field: string): number[][] {
    const lists = this.list(field).map((item) => new JsonReader({ item }, `'${field}'`));
    return lists.map((list) => list.numbers('item'));
  }

  objects(field: string): JsonReader[] {
    return this.list(field).map((item) => new JsonReader(item, `'${field}'`));
  }

  object(field: string): JsonReader {
    return new JsonReader(this.#get(field), `'${field}'`);
  }

  /** The names of all fields. */
  names(): string[] {
    return Object.keys(this.#fields);
  }
}

/** Gson reads numbers from texts, too. */
function toNumber(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return value;
  }
  if (typeof value !== 'string' || value.trim() === '') {
    return undefined;
  }
  const number = Number(value);
  return number === number || value === 'NaN' ? number : undefined;
}

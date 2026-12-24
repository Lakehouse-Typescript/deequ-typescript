import { formatDouble } from '../sql/format.ts';

/** A number that is written with a decimal point, as Java writes a double. */
export class JsonDouble {
  readonly value: number;

  constructor(value: number) {
    this.value = value;
  }
}

/** What {@link writeJson} accepts. Fields that are undefined are left out. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | JsonDouble
  | readonly JsonValue[]
  | { readonly [name: string]: JsonValue };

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
    const fields = Object.entries(item as { readonly [name: string]: JsonValue })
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

const SPECIAL_NUMBER = /"(?:[^"\\]|\\.)*"|-?Infinity|NaN/g;
const MARK = '\u0000number:';

/** Reads JSON that may hold NaN and Infinity, which Gson writes for metrics. */
export function readJson(text: string): unknown {
  if (!text.includes('NaN') && !text.includes('Infinity')) {
    return JSON.parse(text);
  }
  const marked = text.replace(SPECIAL_NUMBER, (token) =>
    token.startsWith('"') ? token : JSON.stringify(MARK + token),
  );
  return JSON.parse(marked, (_, value: unknown) =>
    typeof value === 'string' && value.startsWith(MARK) ? Number(value.slice(MARK.length)) : value,
  );
}

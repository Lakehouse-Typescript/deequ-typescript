import { SqlError } from '../../errors.ts';
import { BINARY, INTEGER, STRING } from '../../types/data-type.ts';
import {
  constantValue,
  type Expression,
  Literal,
  RowExpression,
  VectorExpression,
} from '../expression.ts';
import { JavaRegex } from '../java-regex.ts';
import { parseJavaUri } from '../java-uri.ts';
import { caseWhen } from '../predicates.ts';
import { unify } from './conditional.ts';
import { DecimalFormat } from './decimal-format.ts';
import { JavaFormat } from './java-format.ts';
import { type FunctionContext, FunctionLibrary, implicitCast, implicitCasts } from './library.ts';
import { unhex } from './math.ts';
import { NumberPattern } from './number-pattern.ts';

/** Functions that write values as texts or bytes in some format and read them back. */
const library = new FunctionLibrary();
export { library as encodingFunctions };

const TO_UTF8 = new TextEncoder();
const FROM_UTF8 = new TextDecoder('utf-8', { ignoreBOM: true });

const DIGITS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

library.scalar('base64', [BINARY], STRING, toBase64);

/** Encodes bytes in lines of 76 characters. */
export function toBase64(bytes: Uint8Array): string {
  return encodeBase64(bytes, 57);
}

/** Encodes bytes in a single line. */
export function toPlainBase64(bytes: Uint8Array): string {
  return encodeBase64(bytes, Number.POSITIVE_INFINITY);
}

function encodeBase64(bytes: Uint8Array, bytesPerLine: number): string {
  let text = '';
  for (let i = 0; i < bytes.length; i += 3) {
    if (i > 0 && i % bytesPerLine === 0) {
      text += '\r\n';
    }
    const bits = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    text += DIGITS[bits >> 18] + DIGITS[(bits >> 12) & 63];
    text += i + 1 < bytes.length ? DIGITS[(bits >> 6) & 63] : '=';
    text += i + 2 < bytes.length ? DIGITS[bits & 63] : '=';
  }
  return text;
}

library.scalar('unbase64', [STRING], BINARY, fromBase64);

/** Decodes a text the way Java's MIME decoder does, which skips all other characters. */
export function fromBase64(text: string): Uint8Array {
  const bytes: number[] = [];
  const end = text.indexOf('=');
  const digits = (end < 0 ? text : text.slice(0, end)).replace(/[^A-Za-z0-9+/]/g, '');
  const rest = digits.length % 4;
  const isWrong =
    rest === 1 || (end >= 0 && (rest === 0 || (rest === 2 && text[end + 1] !== '=')));
  if (isWrong || (end >= 0 && /[A-Za-z0-9+/]/.test(text.slice(end)))) {
    throw new SqlError(`'${text}' is not valid base64`);
  }
  for (let i = 0; i < digits.length; i += 4) {
    let bits = 0;
    for (let j = 0; j < 4; j++) {
      bits = (bits << 6) | Math.max(0, DIGITS.indexOf(digits[i + j] ?? 'A'));
    }
    bytes.push(bits >> 16, (bits >> 8) & 255, bits & 255);
  }
  return Uint8Array.from(bytes.slice(0, Math.floor((digits.length * 3) / 4)));
}

type Charset = 'utf-8' | 'us-ascii' | 'iso-8859-1' | 'utf-16' | 'utf-16be' | 'utf-16le';

const CHARSETS: Readonly<Record<string, Charset>> = {
  'utf-8': 'utf-8',
  utf8: 'utf-8',
  'us-ascii': 'us-ascii',
  ascii: 'us-ascii',
  'iso-8859-1': 'iso-8859-1',
  'iso8859-1': 'iso-8859-1',
  iso8859_1: 'iso-8859-1',
  latin1: 'iso-8859-1',
  'utf-16': 'utf-16',
  utf_16: 'utf-16',
  utf16: 'utf-16',
  'utf-16be': 'utf-16be',
  'utf-16le': 'utf-16le',
};

function charsetOf(name: string): Charset {
  const charset = CHARSETS[name.toLowerCase()];
  if (!charset) {
    throw new SqlError(`Unknown character set '${name}'`);
  }
  return charset;
}

library.scalar('encode', [STRING, STRING], BINARY, (text, name) => encode(text, charsetOf(name)));

function encode(text: string, charset: Charset): Uint8Array {
  switch (charset) {
    case 'utf-8':
      return TO_UTF8.encode(text);
    case 'us-ascii':
    case 'iso-8859-1': {
      const most = charset === 'us-ascii' ? 0x7f : 0xff;
      return Uint8Array.from(Array.from(text), (char) => {
        const code = char.codePointAt(0) as number;
        return code > most ? 0x3f : code;
      });
    }
    default: {
      const marked = charset === 'utf-16' && text !== '' ? `\ufeff${text}` : text;
      const bytes = new Uint8Array(marked.length * 2);
      const view = new DataView(bytes.buffer);
      for (let i = 0; i < marked.length; i++) {
        view.setUint16(2 * i, marked.charCodeAt(i), charset === 'utf-16le');
      }
      return bytes;
    }
  }
}

function decode(bytes: Uint8Array, charset: Charset): string {
  switch (charset) {
    case 'utf-8':
      return FROM_UTF8.decode(bytes);
    case 'us-ascii':
    case 'iso-8859-1': {
      const most = charset === 'us-ascii' ? 0x7f : 0xff;
      return Array.from(bytes, (byte) => String.fromCharCode(byte > most ? 0xfffd : byte)).join('');
    }
    default:
      return decodeUtf16(bytes, charset);
  }
}

function decodeUtf16(bytes: Uint8Array, charset: Charset): string {
  const mark = charset === 'utf-16' ? (bytes[0] << 8) | bytes[1] : 0;
  const isLittle = charset === 'utf-16le' || mark === 0xfffe;
  const name = isLittle ? 'utf-16le' : 'utf-16be';
  const start = mark === 0xfeff || mark === 0xfffe ? 2 : 0;
  return new TextDecoder(name, { ignoreBOM: true }).decode(bytes.subarray(start));
}

library.define('decode', {
  arity: [2, Number.POSITIVE_INFINITY],
  build: (args, context) => {
    if (args.length === 2) {
      const [bytes, name] = implicitCasts('decode', args, [BINARY, STRING], context.zone);
      return new RowExpression('decode', [bytes, name], STRING, (value: Uint8Array, charset) =>
        decode(value, charsetOf(charset)),
      );
    }
    return chooseBySearch(args, context);
  },
});

/** The form with search values and results, which works like CASE. */
function chooseBySearch(
  [value, ...rest]: readonly Expression[],
  context: FunctionContext,
): Expression {
  const conditions: Expression[] = [];
  const results: Expression[] = [];
  for (let i = 0; i + 1 < rest.length; i += 2) {
    conditions.push(context.compare('<=>', value, rest[i]));
    results.push(rest[i + 1]);
  }
  results.push(rest.length % 2 === 1 ? (rest.at(-1) as Expression) : new Literal(STRING, null));
  const unified = unify('decode', results, context);
  const { type } = unified[0];
  const count = conditions.length;
  return new VectorExpression('decode', [...conditions, ...unified], type, (vectors, length) =>
    caseWhen(vectors.slice(0, count), vectors.slice(count), length, type),
  );
}

const BINARY_FORMATS: Readonly<Record<string, (text: string) => Uint8Array | null>> = {
  hex: unhex,
  'utf-8': (text) => TO_UTF8.encode(text),
  utf8: (text) => TO_UTF8.encode(text),
  base64: (text) => (isBase64(text) ? fromBase64(text) : null),
};

for (const [name, isTry] of [
  ['to_binary', false],
  ['try_to_binary', true],
] as const) {
  library.define(name, {
    arity: [1, 2],
    build: ([value, format = new Literal(STRING, 'hex')], { zone }) => {
      if (!format.foldable || (format.type.name !== 'string' && format.type.name !== 'null')) {
        throw new SqlError(`The format of ${name} must be a constant text`);
      }
      const given = constantValue(format) as string | null;
      const read = given === null ? undefined : BINARY_FORMATS[given.toLowerCase()];
      if (!read && given !== null && !isTry) {
        throw new SqlError(`Unknown binary format '${given}'`);
      }
      const arg = implicitCast(name, value, STRING, 0, zone);
      return !read
        ? new Literal(BINARY, null)
        : new RowExpression(`${name}[${given}]`, [arg], BINARY, (text: string) => {
            const bytes = read(text);
            if (bytes === null && !isTry) {
              throw new SqlError(`'${text}' does not have the format ${given}`);
            }
            return bytes;
          });
    },
  });
}

/** Whether a text is complete base64; blanks do not matter. */
function isBase64(text: string): boolean {
  const match = /^([A-Za-z0-9+/\s]*)(=*)$/.exec(text);
  if (!match) {
    return false;
  }
  const rest = match[1].replace(/\s/g, '').length % 4;
  return match[2] === '' ? rest !== 1 : rest >= 2 && rest + match[2].length === 4;
}

library.scalar('url_encode', [STRING], STRING, (text) =>
  encodeURIComponent(text.toWellFormed())
    .replace(/[!'()~]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
    .replaceAll('%20', '+'),
);

library.scalar('url_decode', [STRING], STRING, decodeUrl);

function decodeUrl(text: string): string {
  return text.replaceAll('+', ' ').replace(/(?:%[^]{0,2})+/g, (run) => {
    const bytes: number[] = [];
    let end = run.length;
    for (let i = 0; i < run.length; i += 3) {
      if (run[i] !== '%') {
        end = i;
        break;
      }
      const digits = run.slice(i + 1, i + 3);
      if (!/^\+?[0-9a-fA-F]+$/.test(digits) || digits.length < 2) {
        throw new SqlError(`'${text}' is not a valid URL-encoded text`);
      }
      bytes.push(Number.parseInt(digits, 16));
    }
    return FROM_UTF8.decode(Uint8Array.from(bytes)) + run.slice(end);
  });
}

library.define('parse_url', {
  arity: [2, 3],
  build: (given, { zone }) => {
    const exactly = { exactly: STRING };
    const args = implicitCasts('parse_url', given, [exactly, exactly, exactly], zone);
    const patterns = new Map<string, JavaRegex>();
    const compute = (url: string, part: string, key?: string) => {
      const found = urlPart(url, part);
      if (key === undefined || found === null) {
        return found;
      }
      if (part !== 'QUERY') {
        return null;
      }
      let pattern = patterns.get(key);
      if (!pattern) {
        pattern = new JavaRegex(`(&|^)${key}=([^&]*)`);
        patterns.set(key, pattern);
      }
      return pattern.find(found)?.group(2) ?? null;
    };
    return new RowExpression('parse_url', args, STRING, compute);
  },
});

function urlPart(text: string, part: string): string | null {
  const url = parseJavaUri(text);
  if (!url) {
    return null;
  }
  switch (part) {
    case 'HOST':
      return url.host ?? null;
    case 'PATH':
      return url.path ?? null;
    case 'QUERY':
      return url.query ?? null;
    case 'REF':
      return url.fragment ?? null;
    case 'PROTOCOL':
      return url.scheme ?? null;
    case 'FILE':
      return url.query === undefined ? (url.path ?? null) : `${url.path}?${url.query}`;
    case 'AUTHORITY':
      return url.authority ?? null;
    case 'USERINFO':
      return url.userInfo ?? null;
    default:
      return null;
  }
}

library.define(['format_string', 'printf'], {
  arity: [1, Number.POSITIVE_INFINITY],
  build: ([format, ...values], { zone }) => {
    const pattern = implicitCast('format_string', format, STRING, 0, zone);
    const types = values.map((value) => value.type);
    const compile = lastOnly((text: string) => new JavaFormat(text, types));
    if (pattern instanceof Literal && String(pattern.value).includes('%0$')) {
      throw new SqlError('The arguments of a format are counted from 1');
    }
    return new RowExpression(
      'format_string',
      [pattern, ...values],
      STRING,
      (text: string | null, ...cells) => (text === null ? null : compile(text).format(cells)),
      { acceptsNull: true },
    );
  },
});

/** Keeps the last result, for formats that are the same in every row. */
function lastOnly<T>(compute: (key: string) => T): (key: string) => T {
  let lastKey: string | undefined;
  let last: T | undefined;
  return (key) => {
    if (key !== lastKey) {
      last = compute(key);
      lastKey = key;
    }
    return last as T;
  };
}

library.define('format_number', {
  arity: [2, 2],
  build: (given, { zone }) => {
    const args = implicitCasts(
      'format_number',
      given,
      [{ exactly: 'numeric' }, { exactly: [INTEGER, STRING] }],
      zone,
    );
    const { type } = args[0];
    const compile = lastOnly((pattern: string) => new DecimalFormat(pattern));
    return new RowExpression('format_number', args, STRING, (value, digits: number | string) => {
      if (typeof digits === 'number') {
        return digits < 0
          ? null
          : compile(`#,##0${digits > 0 ? '.' : ''}${'0'.repeat(digits)}`).format(value, type);
      }
      return compile(digits === '' ? '#,##0' : digits).format(value, type);
    });
  },
});

function numberPattern(name: string, format: Expression): NumberPattern | null {
  if (!format.foldable) {
    throw new SqlError(`The format of ${name} must be a constant`);
  }
  const text = constantValue(format) as string | null;
  return text === null ? null : new NumberPattern(text);
}

for (const [name, isTry] of [
  ['to_number', false],
  ['try_to_number', true],
] as const) {
  library.define(name, {
    arity: [2, 2],
    build: (given, { zone }) => {
      const [value, format] = implicitCasts(name, given, [STRING, STRING], zone);
      const pattern = numberPattern(name, format);
      if (!pattern) {
        return new Literal({ name: 'decimal', precision: 10, scale: 0 }, null);
      }
      return new RowExpression(name, [value, format], pattern.type, (text: string) => {
        const number = pattern.parse(text);
        if (number === undefined && !isTry) {
          throw new SqlError(`'${text}' does not have the number format`);
        }
        return number ?? null;
      });
    },
  });
}

library.define(['to_char', 'to_varchar'], {
  arity: [2, 2],
  build: (given, { zone }) => {
    const [value, format] = implicitCasts('to_char', given, ['decimal', STRING], zone);
    const pattern = numberPattern('to_char', format);
    const scale = value.type.name === 'decimal' ? value.type.scale : 0;
    return pattern
      ? new RowExpression('to_char', [value, format], STRING, (number) =>
          pattern.format(number, scale),
        )
      : new Literal(STRING, null);
  },
});

library.define('mask', {
  arity: [1, 5],
  build: (given, { zone }) => {
    const [value, ...options] = given.map((arg, i) =>
      implicitCast('mask', arg, { exactly: STRING }, i, zone),
    );
    const [upper, lower, digit, other] = ['X', 'x', 'n', null].map((usual, i) => {
      const option = options[i];
      if (!option) {
        return usual;
      }
      const char = option.foldable ? (constantValue(option) as string | null) : '';
      if (char !== null && Array.from(char).length !== 1) {
        throw new SqlError('The replacements of mask must be constants of one character');
      }
      return char === null ? null : char[0];
    });
    const name = `mask${JSON.stringify([upper, lower, digit, other])}`;
    return new RowExpression(name, [value], STRING, (text: string) =>
      text.replace(/(\p{Lu})|(\p{Ll})|(\p{Nd})|[^]/gu, (char, isUpper, isLower, isDigit) => {
        if (char.length > 1) {
          // Java looks at the two halves of such a character one by one.
          return other === null ? char : other + other;
        }
        return (isUpper ? upper : isLower ? lower : isDigit ? digit : other) ?? char;
      }),
    );
  },
});

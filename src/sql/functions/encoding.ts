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
import { charsetOf } from './charsets.ts';
import { unify } from './conditional.ts';
import { DecimalFormat } from './decimal-format.ts';
import { JavaFormat } from './java-format.ts';
import { type FunctionContext, FunctionLibrary, implicitCast, implicitCasts } from './library.ts';
import { checkTextLength } from './limits.ts';
import { unhex } from './math.ts';
import { NumberPattern } from './number-pattern.ts';
import { remember } from './remember.ts';

/** Functions that write values as texts or bytes in some format and read them back. */
const library = new FunctionLibrary();
export { library as encodingFunctions };

const TO_UTF8 = new TextEncoder();
const FROM_UTF8 = new TextDecoder('utf-8', { ignoreBOM: true });

library.scalar('base64', [BINARY], STRING, (bytes: Uint8Array) => {
  const text = toBase64(bytes);
  if (text.length <= LINE) {
    return text;
  }
  const lines: string[] = [];
  for (let i = 0; i < text.length; i += LINE) {
    lines.push(text.slice(i, i + LINE));
  }
  return lines.join('\r\n');
});

/** The length of the lines in the MIME form of base64. */
const LINE = 76;

/** Encodes bytes in a single line. */
export function toBase64(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length; i++) {
    text += String.fromCharCode(bytes[i]);
  }
  return btoa(text);
}

library.scalar('unbase64', [STRING], BINARY, fromBase64);

/** Decodes a text the way Java's MIME decoder does, which skips all other characters. */
function fromBase64(text: string): Uint8Array {
  const end = text.indexOf('=');
  const digits = (end < 0 ? text : text.slice(0, end)).replace(/[^A-Za-z0-9+/]/g, '');
  const rest = digits.length % 4;
  const isWrong =
    rest === 1 || (end >= 0 && (rest === 0 || (rest === 2 && text[end + 1] !== '=')));
  if (isWrong || (end >= 0 && /[A-Za-z0-9+/]/.test(text.slice(end)))) {
    throw new SqlError(`'${text}' is not valid base64`);
  }
  const decoded = atob(digits);
  const bytes = new Uint8Array(decoded.length);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = decoded.charCodeAt(i);
  }
  return bytes;
}

library.scalarFor('encode', [STRING, STRING], BINARY, () => {
  const charset = remember(charsetOf);
  return (text: string, name: string) => charset(name).encode(text);
});

library.define('decode', {
  arity: [2, Number.POSITIVE_INFINITY],
  build: (args, context) => {
    if (args.length === 2) {
      const [bytes, name] = implicitCasts('decode', args, [BINARY, STRING], context.zone);
      const charset = remember(charsetOf);
      return new RowExpression('decode', [bytes, name], STRING, (value: Uint8Array, wanted) =>
        charset(wanted).decode(value),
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

const BINARY_FORMATS: ReadonlyMap<string, (text: string) => Uint8Array | null> = new Map([
  ['hex', unhex],
  ['utf-8', (text) => TO_UTF8.encode(text)],
  ['utf8', (text) => TO_UTF8.encode(text)],
  ['base64', (text) => (isBase64(text) ? fromBase64(text) : null)],
]);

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
      const read = given === null ? undefined : BINARY_FORMATS.get(given.toLowerCase());
      if (!read && given !== null && !isTry) {
        throw new SqlError(`Unknown binary format '${given}'. The known ones are hex, utf-8, base64`);
      }
      const arg = implicitCast(name, value, STRING, 0, zone);
      return !read
        ? new Literal(BINARY, null)
        : new RowExpression(name, [arg], BINARY, (text: string) => {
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
    const patternFor = remember((key) => new JavaRegex(`(&|^)${key}=([^&]*)`));
    const compute = (url: string, part: string, key?: string) => {
      const found = urlPart(url, part);
      if (key === undefined || found === null) {
        return found;
      }
      return part === 'QUERY' ? (patternFor(key).find(found)?.group(2) ?? null) : null;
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
    const compile = remember((text: string) => new JavaFormat(text, types));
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
    const compile = remember((pattern) => new DecimalFormat(pattern, type));
    return new RowExpression('format_number', args, STRING, (value, digits: number | string) => {
      if (typeof digits === 'string') {
        return compile(digits === '' ? '#,##0' : digits).format(value);
      }
      if (digits < 0) {
        return null;
      }
      checkTextLength('format_number', digits);
      return compile(`#,##0${digits > 0 ? '.' : ''}${'0'.repeat(digits)}`).format(value);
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

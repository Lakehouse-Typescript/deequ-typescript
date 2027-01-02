import { SqlError } from '../../errors.ts';
import {
  arrayOf,
  BINARY,
  BOOLEAN,
  INTEGER,
  LONG,
  STRING,
} from '../../types/data-type.ts';
import { editDistance } from '../../types/similar.ts';
import {
  type Cell,
  cellAt,
  NumberVector,
  type ObjectVector,
  type Vector,
  vectorOf,
} from '../../vector/vector.ts';
import { compareBytes } from '../compare.ts';
import {
  constantValue,
  type Expression,
  Literal,
  RowExpression,
  VectorExpression,
} from '../expression.ts';
import { toTitleCode } from '../java-char.ts';
import { testTexts } from '../predicates.ts';
import { type FunctionContext, FunctionLibrary, implicitCast, implicitCasts } from './library.ts';
import { checkTextLength, joinBytes, joinTexts } from './limits.ts';
import { sentencesOf } from './sentences.ts';
import {
  charactersOf,
  countBytes,
  countCharacters,
  mapTexts,
  measureTexts,
  skipCharacters,
  type Side,
  sliceCharacters,
  substring,
  trimBlanks,
} from './text.ts';

const library = new FunctionLibrary();
export { library as stringFunctions };

const TEXT_OR_BYTES = [STRING, BINARY] as const;
const MANY = Number.POSITIVE_INFINITY;

function defineTextFunction(
  names: string | readonly string[],
  compute: (text: string) => string,
): void {
  const name = typeof names === 'string' ? names : names[0];
  library.define(names, {
    arity: [1, 1],
    build: ([value], { zone }) =>
      new VectorExpression(name, [implicitCast(name, value, STRING, 0, zone)], STRING, ([v]) =>
        mapTexts(v, STRING, compute),
      ),
  });
}

defineTextFunction(['upper', 'ucase'], (text) => text.toUpperCase());
defineTextFunction(['lower', 'lcase'], (text) => text.toLowerCase());
defineTextFunction('initcap', capitalize);

/** Only a blank starts a new word. */
function capitalize(text: string): string {
  const lower = text.toLowerCase();
  let result = '';
  let copied = 0;
  let at = 0;
  while (at < lower.length) {
    if (lower[at] === ' ') {
      at++;
      continue;
    }
    const code = lower.codePointAt(at) as number;
    const title = toTitleCode(code);
    if (title !== code) {
      result += lower.slice(copied, at) + String.fromCodePoint(title);
      copied = at + (code > 0xffff ? 2 : 1);
    }
    const space = lower.indexOf(' ', at + 1);
    if (space < 0) {
      break;
    }
    at = space + 1;
  }
  return copied === 0 ? lower : result + lower.slice(copied);
}

function defineSize(
  names: string | readonly string[],
  ofText: (text: string) => number,
  ofByte: number,
): void {
  const name = typeof names === 'string' ? names : names[0];
  library.define(names, {
    arity: [1, 1],
    build: ([value], { zone }) => {
      const arg = implicitCast(name, value, TEXT_OR_BYTES, 0, zone);
      return new VectorExpression(name, [arg], INTEGER, ([vector]) =>
        arg.type.name === 'string'
          ? measureTexts(vector, INTEGER, ofText)
          : byteCounts(vector as ObjectVector, ofByte),
      );
    },
  });
}

function byteCounts({ values, nulls }: ObjectVector, factor: number): Vector {
  const sizes = Float64Array.from(values, (value) =>
    value === null ? 0 : (value as Uint8Array).length * factor,
  );
  return new NumberVector(INTEGER, sizes, nulls);
}

defineSize(['length', 'len', 'char_length', 'character_length'], countCharacters, 1);
defineSize('octet_length', countBytes, 1);
defineSize('bit_length', (text) => countBytes(text) * 8, 8);

/** Cuts off all characters that occur in a set. */
function trimCharacters(text: string, set: string, side: Side): string {
  const characters = new Set(set);
  let start = 0;
  let end = text.length;
  if (side !== 'end') {
    for (const char of text) {
      if (!characters.has(char)) {
        break;
      }
      start += char.length;
    }
  }
  while (side !== 'start' && end > start) {
    // Step back over a full surrogate pair when reading from the right.
    const previous = end - start >= 2 && text.codePointAt(end - 2)! > 0xffff ? end - 2 : end - 1;
    if (!characters.has(text.slice(previous, end))) {
      break;
    }
    end = previous;
  }
  return text.slice(start, end);
}

for (const [name, side, takesTextFirst] of [
  ['trim', 'both', false],
  ['ltrim', 'start', false],
  ['rtrim', 'end', false],
  ['btrim', 'both', true],
] as const) {
  library.define(name, {
    arity: [1, 2],
    build: (given, { zone }) => {
      const args = implicitCasts(name, given, [STRING, STRING], zone);
      if (args.length === 1) {
        return new VectorExpression(name, args, STRING, ([vector]) =>
          mapTexts(vector, STRING, (text) => trimBlanks(text, side)),
        );
      }
      const [text, set] = takesTextFirst ? args : [args[1], args[0]];
      return new RowExpression(name, [text, set], STRING, (value: string, characters: string) =>
        trimCharacters(value, characters, side),
      );
    },
  });
}

library.define(['substring', 'substr'], {
  arity: [2, 3],
  build: ([value, position, length = new Literal(INTEGER, 2_147_483_647)], { zone }) => {
    const text = implicitCast('substring', value, TEXT_OR_BYTES, 0, zone);
    const from = implicitCast('substring', position, INTEGER, 1, zone);
    const count = implicitCast('substring', length, INTEGER, 2, zone);
    if (text.type.name === 'string' && isKnown(from) && isKnown(count)) {
      const [start, size] = [constantValue(from) as number, constantValue(count) as number];
      return new VectorExpression('substring', [text], STRING, ([vector]) =>
        mapTexts(vector, STRING, (cell) => substring(cell, start, size)),
      );
    }
    return new RowExpression(
      'substring',
      [text, from, count],
      text.type,
      text.type.name === 'string' ? substring : sliceBytes,
    );
  },
});

function isKnown(value: Expression): boolean {
  return value instanceof Literal && value.value !== null;
}

function sliceBytes(bytes: Uint8Array, position: number, length: number): Uint8Array {
  const start =
    position > 0 ? position - 1 : position < 0 ? bytes.length + position : 0;
  const end = Math.min(start + length, bytes.length);
  return bytes.slice(Math.max(start, 0), Math.max(end, start, 0));
}

library.define('left', {
  arity: [2, 2],
  build: ([value, length], context) =>
    context.call('substring', [value, new Literal(INTEGER, 1), length]),
});

library.scalar('right', [STRING, INTEGER], STRING, (text, length) =>
  length <= 0 ? '' : substring(text, -length, length),
);

library.scalar('substring_index', [STRING, STRING, INTEGER], STRING, substringIndex);

/** Everything before the n-th delimiter, or behind it when counted from the end. */
function substringIndex(text: string, delimiter: string, count: number): string {
  if (delimiter === '' || count === 0) {
    return '';
  }
  if (count > 0) {
    let at = -1;
    for (let i = 0; i < count; i++) {
      at = text.indexOf(delimiter, at + 1);
      if (at < 0) {
        return text;
      }
    }
    return text.slice(0, at);
  }
  let at = text.length - delimiter.length + 1;
  for (let i = 0; i > count; i--) {
    at = at <= 0 ? -1 : text.lastIndexOf(delimiter, at - 1);
    if (at < 0) {
      return text;
    }
  }
  return text.slice(at + delimiter.length);
}

/** The position of a text in another one, counted from 1; 0 if it does not occur. */
function locate(part: string, text: string, start: number): number {
  if (start < 1) {
    return 0;
  }
  if (part === '') {
    return 1;
  }
  const at = text.indexOf(part, skipCharacters(text, start - 1));
  return at < 0 ? 0 : countCharacters(text.slice(0, at)) + 1;
}

library.scalar('instr', [STRING, STRING], INTEGER, (text, part) => locate(part, text, 1));
library.scalar(
  ['locate', 'position'],
  [STRING, STRING, INTEGER],
  INTEGER,
  (part, text, start = 1) =>
    start === null ? 0 : part === null || text === null ? null : locate(part, text, start),
  { optional: 1, acceptsNull: true },
);

for (const [name, isLeft] of [
  ['lpad', true],
  ['rpad', false],
] as const) {
  library.define(name, {
    arity: [2, 3],
    build: ([value, length, pad], { zone }) => {
      const isBinary = value.type.name === 'binary' && (!pad || pad.type.name === 'binary');
      const type = isBinary ? BINARY : STRING;
      const filler = pad ?? new Literal(type, isBinary ? new Uint8Array(1) : ' ');
      const args = implicitCasts(name, [value, length, filler], [type, INTEGER, type], zone);
      return new RowExpression(name, args, type, (cell, size, fill) => {
        if (isBinary && fill.length > 0) {
          checkTextLength(name, size);
        }
        return isBinary ? padBytes(cell, size, fill, isLeft) : padText(cell, size, fill, isLeft);
      });
    },
  });
}

function padText(text: string, length: number, pad: string, isLeft: boolean): string {
  // Each code point takes at most two UTF-16 units. Stop at a short prefix.
  if (length <= 64 && length <= text.length / 2) {
    return text.slice(0, skipCharacters(text, length));
  }
  const missing = length - countCharacters(text);
  if (missing <= 0 || pad === '') {
    return sliceCharacters(text, 0, length);
  }
  const size = countCharacters(pad);
  const copies = Math.floor(missing / size);
  const tail = sliceCharacters(pad, 0, missing % size);
  checkTextLength(isLeft ? 'lpad' : 'rpad', text.length + copies * pad.length + tail.length);
  const filler = pad.repeat(copies) + tail;
  return isLeft ? filler + text : text + filler;
}

function padBytes(bytes: Uint8Array, length: number, pad: Uint8Array, isLeft: boolean): Uint8Array {
  if (length < 0) {
    throw new SqlError(`Cannot pad to a length of ${length}`);
  }
  if (pad.length === 0 || bytes.length >= length) {
    return bytes.slice(0, length);
  }
  const result = new Uint8Array(length);
  const missing = length - bytes.length;
  const offset = isLeft ? 0 : bytes.length;
  for (let i = 0; i < missing; i++) {
    result[offset + i] = pad[i % pad.length];
  }
  result.set(bytes, isLeft ? missing : 0);
  return result;
}

library.scalar('repeat', [STRING, INTEGER], STRING, (text, times) => {
  if (times <= 0) {
    return '';
  }
  checkTextLength('repeat', text.length * times);
  return text.repeat(times);
});
library.scalar('space', [INTEGER], STRING, (count) => {
  checkTextLength('space', count);
  return ' '.repeat(Math.max(count, 0));
});

library.define('replace', {
  arity: [2, 3],
  build: ([value, search, replacement = new Literal(STRING, '')], { zone }) => {
    const args = implicitCasts(
      'replace',
      [value, search, replacement],
      [STRING, STRING, STRING],
      zone,
    );
    return new RowExpression('replace', args, STRING, replaceText);
  },
});

function replaceText(text: string, from: string, to: string): string {
  if (from === '') {
    return text;
  }
  // Only a long result needs the check, for which the text is split.
  return text.length * to.length < 1_000_000
    ? text.replaceAll(from, () => to)
    : joinTexts('replace', text.split(from), to);
}

library.scalarFor('translate', [STRING, STRING, STRING], STRING, () => {
  let last = '';
  let lastTarget = '';
  let mapping = new Map<string, string>();
  return (text: string, from: string, to: string) => {
    if (from !== last || to !== lastTarget) {
      [last, lastTarget] = [from, to];
      mapping = translation(from, to);
    }
    let result = '';
    let at = 0;
    let copied = 0;
    for (const char of text) {
      const target = mapping.get(char);
      if (target !== undefined) {
        result += text.slice(copied, at) + target;
        copied = at + char.length;
      }
      at += char.length;
    }
    return copied === 0 ? text : result + text.slice(copied);
  };
});

function translation(from: string, to: string): Map<string, string> {
  const targets = Array.from(to);
  const mapping = new Map<string, string>();
  for (const [i, char] of Array.from(from).entries()) {
    if (!mapping.has(char)) {
      // Spark uses the character 0 for "remove".
      mapping.set(char, targets[i] === '\0' ? '' : (targets[i] ?? ''));
    }
  }
  return mapping;
}

library.define('overlay', {
  arity: [3, 4],
  build: ([value, replacement, position, length = new Literal(INTEGER, -1)], { zone }) => {
    const args = implicitCasts(
      'overlay',
      [value, replacement, position, length],
      [TEXT_OR_BYTES, TEXT_OR_BYTES, INTEGER, INTEGER],
      zone,
    );
    const { type } = args[0];
    if (type.name !== args[1].type.name) {
      throw new SqlError('The first two arguments of overlay need the same type');
    }
    return type.name === 'string'
      ? new RowExpression('overlay', args, type, overlayText)
      : new RowExpression('overlay', args, type, overlayBytes);
  },
});

const MAX_INT = 2_147_483_647;

function overlayText(text: string, part: string, position: number, length: number): string {
  const skipped = length >= 0 ? length : countCharacters(part);
  return (
    substring(text, 1, (position - 1) | 0) +
    part +
    substring(text, (position + skipped) | 0, MAX_INT)
  );
}

function overlayBytes(
  bytes: Uint8Array,
  part: Uint8Array,
  position: number,
  length: number,
): Uint8Array {
  const skipped = length >= 0 ? length : part.length;
  const head = sliceBytes(bytes, 1, (position - 1) | 0);
  const tail = sliceBytes(bytes, (position + skipped) | 0, MAX_INT);
  return joinBytes('overlay', [head, part, tail]);
}

library.scalar('find_in_set', [STRING, STRING], INTEGER, (word: string, list: string) => {
  if (word.includes(',')) {
    return 0;
  }
  let start = 0;
  for (let position = 1; ; position++) {
    const comma = list.indexOf(',', start);
    const end = comma < 0 ? list.length : comma;
    if (end - start === word.length && list.startsWith(word, start)) {
      return position;
    }
    if (comma < 0) {
      return 0;
    }
    start = comma + 1;
  }
});

library.scalar('ascii', [STRING], INTEGER, (text) => text.codePointAt(0) ?? 0);
library.scalar(['chr', 'char'], [LONG], STRING, (code) =>
  code < 0 ? '' : String.fromCharCode(Number(BigInt(code) & 0xffn)),
);

for (const [name, testText, testBytes] of [
  [
    'startswith',
    (text: string, part: string) => text.startsWith(part),
    (bytes: Uint8Array, part: Uint8Array) => hasBytesAt(bytes, part, 0),
  ],
  [
    'endswith',
    (text: string, part: string) => text.endsWith(part),
    (bytes: Uint8Array, part: Uint8Array) => hasBytesAt(bytes, part, bytes.length - part.length),
  ],
  [
    'contains',
    (text: string, part: string) => text.includes(part),
    (bytes: Uint8Array, part: Uint8Array) =>
      bytes.some((_, at) => hasBytesAt(bytes, part, at)) || part.length === 0,
  ],
] as const) {
  library.define(name, {
    arity: [2, 2],
    build: (given, { zone }) => {
      if (given.every((arg) => arg.type.name === 'binary')) {
        return new RowExpression(name, given, BOOLEAN, testBytes);
      }
      const args = implicitCasts(name, given, [STRING, STRING], zone);
      const [text, part] = args;
      if (isKnown(part)) {
        const wanted = constantValue(part) as string;
        return new VectorExpression(name, [text], BOOLEAN, ([vector]) =>
          testTexts(vector, (value) => testText(value, wanted)),
        );
      }
      return new RowExpression(name, args, BOOLEAN, testText);
    },
  });
}

function hasBytesAt(bytes: Uint8Array, part: Uint8Array, at: number): boolean {
  return (
    at >= 0 &&
    at + part.length <= bytes.length &&
    compareBytes(bytes.subarray(at, at + part.length), part) === 0
  );
}

library.define('concat_ws', {
  arity: [1, MANY],
  build: (given, { zone }) => {
    const expected = given.map((_, i) => (i === 0 ? STRING : [arrayOf(STRING), STRING]));
    const args = implicitCasts('concat_ws', given, expected, zone);
    return new VectorExpression('concat_ws', args, STRING, (vectors, length) =>
      vectorOf(
        STRING,
        Array.from({ length }, (_, row) => {
          const separator = cellAt(vectors[0], row) as string | null;
          return separator === null ? null : joinRow(vectors, row, separator);
        }),
      ),
    );
  },
});

function joinRow(vectors: readonly Vector[], row: number, separator: string): string {
  const parts: string[] = [];
  for (let i = 1; i < vectors.length; i++) {
    const cell = cellAt(vectors[i], row) as string | null | readonly (string | null)[];
    for (const part of Array.isArray(cell) ? cell : [cell]) {
      if (part !== null) {
        parts.push(part);
      }
    }
  }
  return joinTexts('concat_ws', parts, separator);
}

library.define('elt', {
  arity: [2, MANY],
  build: ([position, ...values], { zone }: FunctionContext) => {
    const index = implicitCast('elt', position, INTEGER, 0, zone);
    const type = values.every((value) => value.type.name === 'binary') ? BINARY : STRING;
    const options = values.map((value, i) => implicitCast('elt', value, type, i + 1, zone));
    return new VectorExpression('elt', [index, ...options], type, ([at, ...vectors], length) =>
      vectorOf(
        type,
        Array.from({ length }, (_, row) => {
          const vector = vectors[((cellAt(at, row) as number | null) ?? 0) - 1];
          return vector === undefined ? null : cellAt(vector, row);
        }),
      ),
    );
  },
});

library.scalar(
  'levenshtein',
  [STRING, STRING, INTEGER],
  INTEGER,
  (a: string, b: string, limit?: number) =>
    editDistance(charactersOf(a), charactersOf(b), limit),
  { optional: 1 },
);

library.scalar('soundex', [{ exactly: STRING }], STRING, soundex);

/** The sound classes of the letters A to Z; 7 stands for letters that are skipped. */
const SOUNDS = '01230127022455012623017202';

function soundex(text: string): string {
  if (!/^[A-Za-z]/.test(text)) {
    return text;
  }
  const upper = text.replace(/[a-z]/g, (char) => char.toUpperCase());
  let result = upper[0];
  let last = SOUNDS[upper.charCodeAt(0) - 65];
  for (let i = 1; i < upper.length && result.length < 4; i++) {
    const code = upper.charCodeAt(i) - 65;
    if (code < 0 || code > 25) {
      last = '0';
      continue;
    }
    const sound = SOUNDS[code];
    if (sound !== '7') {
      if (sound !== '0' && sound !== last) {
        result += sound;
      }
      last = sound;
    }
  }
  return result.padEnd(4, '0');
}

library.define('reverse', {
  arity: [1, 1],
  build: ([value], { zone }) => {
    if (value.type.name === 'array') {
      return new RowExpression('reverse', [value], value.type, (cells: readonly Cell[]) =>
        cells.toReversed(),
      );
    }
    const arg = implicitCast('reverse', value, STRING, 0, zone);
    return new VectorExpression('reverse', [arg], STRING, ([vector]) =>
      mapTexts(vector, STRING, (text) => Array.from(text).reverse().join('')),
    );
  },
});

library.scalar('split_part', [STRING, STRING, INTEGER], STRING, (text, delimiter, position) => {
  if (position === 0) {
    throw new SqlError('The position in split_part starts at 1, or at -1 from the end');
  }
  if (delimiter === '') {
    return Math.abs(position) === 1 ? text : '';
  }
  let target = position;
  if (target < 0) {
    // Count from the left so overlapping delimiters match the forward split.
    let fields = 1;
    for (let at = text.indexOf(delimiter); at >= 0; at = text.indexOf(delimiter, at + delimiter.length)) {
      fields++;
    }
    target += fields + 1;
    if (target < 1) {
      return '';
    }
  }
  let start = 0;
  for (let field = 1; field < target; field++) {
    const at = text.indexOf(delimiter, start);
    if (at < 0) {
      return '';
    }
    start = at + delimiter.length;
  }
  const end = text.indexOf(delimiter, start);
  return text.slice(start, end < 0 ? text.length : end);
});

library.scalar('empty2null', [STRING], STRING, (text) => (text === '' ? null : text));

library.scalar('luhn_check', [STRING], BOOLEAN, passesLuhn);

/** Whether the last digit is the check digit that the others call for. */
function passesLuhn(text: string): boolean {
  if (!/^\d+$/.test(text)) {
    return false;
  }
  let sum = 0;
  for (let i = 0; i < text.length; i++) {
    const digit = text.charCodeAt(text.length - 1 - i) - 48;
    const doubled = digit * 2 > 9 ? digit * 2 - 9 : digit * 2;
    sum += i % 2 === 0 ? digit : doubled;
  }
  return sum % 10 === 0;
}

library.scalar(
  'sentences',
  [STRING, STRING, STRING],
  arrayOf(arrayOf(STRING)),
  // Language and country make a difference in Java only for Thai.
  (text: string | null) => (text === null ? null : sentencesOf(text)),
  { optional: 2, acceptsNull: true },
);

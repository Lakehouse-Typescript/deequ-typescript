import { ranges, type SetItem, setOf, type CharSet, negate } from './java-regex-set.ts';
import { unicodeBlock } from './unicode-blocks.ts';

const DIGITS = ranges('09');
const LETTERS = ranges('AZaz');
const PUNCTUATION = ranges('!/:@[`{~');
const HEX = ranges('09AFaf');
const CASED = ['\\p{Lu}', '\\p{Ll}', '\\p{Lt}'];
const BLANKS = ranges('  \t\t');
const CONTROL: SetItem[] = [
  [0, 0x1f],
  [0x7f, 0x9f],
];
const IGNORABLE: SetItem[] = [[0, 8], [0x0e, 0x1b], [0x7f, 0x9f], '\\p{Cf}'];

/** The character classes `\d`, `\h`, `\s`, `\v` and `\w`, which cover little more than ASCII. */
export const ESCAPE_CLASSES: Readonly<Record<string, readonly SetItem[]>> = {
  d: DIGITS,
  h: [
    ...ranges('\t\t  \u00a0\u00a0\u1680\u1680\u180e\u180e\u2000\u200a\u202f\u202f'),
    ...ranges('\u205f\u205f\u3000\u3000'),
  ],
  s: ranges('\t\r  '),
  v: ranges('\n\r\u0085\u0085\u2028\u2029'),
  w: [...DIGITS, ...LETTERS, ...ranges('__')],
};

/** The names that `\p{...}` knows for ASCII and for the methods of `java.lang.Character`. */
const JAVA_NAMES: Readonly<Record<string, readonly SetItem[]>> = {
  LD: ['\\p{L}', '\\p{Nd}'],
  L1: [[0, 0xff]],
  all: [[0, 0x10ffff]],
  ASCII: [[0, 0x7f]],
  Alnum: [...DIGITS, ...LETTERS],
  Alpha: LETTERS,
  Blank: BLANKS,
  Cntrl: [
    [0, 0x1f],
    [0x7f, 0x7f],
  ],
  Digit: DIGITS,
  Graph: ranges('!~'),
  Lower: ranges('az'),
  Print: ranges(' ~'),
  Punct: PUNCTUATION,
  Space: ranges('\t\r  '),
  Upper: ranges('AZ'),
  XDigit: HEX,
  javaLowerCase: ['\\p{Lowercase}'],
  javaUpperCase: ['\\p{Uppercase}'],
  javaAlphabetic: ['\\p{Alphabetic}'],
  javaIdeographic: ['\\p{Ideographic}'],
  javaTitleCase: ['\\p{Lt}'],
  javaDigit: ['\\p{Nd}'],
  javaDefined: ['\\P{Cn}'],
  javaLetter: ['\\p{L}'],
  javaLetterOrDigit: ['\\p{L}', '\\p{Nd}'],
  javaJavaIdentifierStart: ['\\p{L}', '\\p{Nl}', '\\p{Sc}', '\\p{Pc}'],
  javaJavaIdentifierPart: [
    '\\p{L}',
    '\\p{Nl}',
    '\\p{Sc}',
    '\\p{Pc}',
    '\\p{Nd}',
    '\\p{Mc}',
    '\\p{Mn}',
    ...IGNORABLE,
  ],
  javaUnicodeIdentifierStart: ['\\p{ID_Start}'],
  javaUnicodeIdentifierPart: ['\\p{ID_Continue}', ...IGNORABLE],
  javaIdentifierIgnorable: IGNORABLE,
  javaSpaceChar: ['\\p{Z}'],
  javaWhitespace: [
    ...ranges('\t\r\u001c \u1680\u1680\u2000\u2006\u2008\u200a\u205f\u205f\u3000\u3000'),
    '\\p{Zl}',
    '\\p{Zp}',
  ],
  javaISOControl: CONTROL,
  javaMirrored: ['\\p{Bidi_Mirrored}'],
};

/** The names behind `\p{Is...}`, in upper case. */
const UNICODE_NAMES: Readonly<Record<string, readonly SetItem[]>> = {
  ALPHABETIC: ['\\p{Alphabetic}'],
  LETTER: ['\\p{L}'],
  IDEOGRAPHIC: ['\\p{Ideographic}'],
  LOWERCASE: ['\\p{Lowercase}'],
  UPPERCASE: ['\\p{Uppercase}'],
  TITLECASE: ['\\p{Lt}'],
  WHITE_SPACE: ['\\p{White_Space}'],
  CONTROL: ['\\p{Cc}'],
  PUNCTUATION: ['\\p{P}'],
  HEX_DIGIT: ['\\p{Nd}', ...HEX, ...ranges('\uff10\uff19\uff21\uff26\uff41\uff46')],
  ASSIGNED: ['\\P{Cn}'],
  NONCHARACTER_CODE_POINT: ['\\p{Noncharacter_Code_Point}'],
  DIGIT: ['\\p{Nd}'],
  ALNUM: ['\\p{Alphabetic}', '\\p{Nd}'],
  BLANK: ['\\p{Zs}', ...ranges('\t\t')],
  GRAPH: ['\\p{L}', '\\p{M}', '\\p{N}', '\\p{P}', '\\p{S}', '\\p{Cf}', '\\p{Co}'],
  PRINT: ['\\p{L}', '\\p{M}', '\\p{N}', '\\p{P}', '\\p{S}', '\\p{Cf}', '\\p{Co}', '\\p{Zs}'],
  WORD: ['\\p{Alphabetic}', '\\p{M}', '\\p{Nd}', '\\p{Pc}', '\\p{Join_Control}'],
  JOIN_CONTROL: ['\\p{Join_Control}'],
  EMOJI: ['\\p{Emoji}'],
  EMOJI_PRESENTATION: ['\\p{Emoji_Presentation}'],
  EMOJI_MODIFIER: ['\\p{Emoji_Modifier}'],
  EMOJI_MODIFIER_BASE: ['\\p{Emoji_Modifier_Base}'],
  EMOJI_COMPONENT: ['\\p{Emoji_Component}'],
  EXTENDED_PICTOGRAPHIC: ['\\p{Extended_Pictographic}'],
};

const UNICODE_ALIASES: Readonly<Record<string, string>> = {
  WHITESPACE: 'WHITE_SPACE',
  HEXDIGIT: 'HEX_DIGIT',
  NONCHARACTERCODEPOINT: 'NONCHARACTER_CODE_POINT',
  JOINCONTROL: 'JOIN_CONTROL',
  EMOJIPRESENTATION: 'EMOJI_PRESENTATION',
  EMOJIMODIFIER: 'EMOJI_MODIFIER',
  EMOJIMODIFIERBASE: 'EMOJI_MODIFIER_BASE',
  EMOJICOMPONENT: 'EMOJI_COMPONENT',
  EXTENDEDPICTOGRAPHIC: 'EXTENDED_PICTOGRAPHIC',
};

/** What the POSIX names stand for when classes cover all of Unicode, as `(?U)` asks for. */
const POSIX_NAMES: Readonly<Record<string, string>> = {
  ALPHA: 'ALPHABETIC',
  LOWER: 'LOWERCASE',
  UPPER: 'UPPERCASE',
  SPACE: 'WHITE_SPACE',
  PUNCT: 'PUNCTUATION',
  XDIGIT: 'HEX_DIGIT',
  ALNUM: 'ALNUM',
  CNTRL: 'CONTROL',
  DIGIT: 'DIGIT',
  BLANK: 'BLANK',
  GRAPH: 'GRAPH',
  PRINT: 'PRINT',
};

const CATEGORY = /^(?:C[cfosn]?|L[ultmoC]?|M[nec]?|N[dlo]?|P[dseoifc]?|S[mcko]?|Z[slp]?)$/;
const IGNORES_CASE = new Set(['Lu', 'Ll', 'Lt', 'javaLowerCase', 'javaUpperCase', 'javaTitleCase']);

function own<T>(names: Readonly<Record<string, T>>, name: string): T | undefined {
  return Object.hasOwn(names, name) ? names[name] : undefined;
}

function category(name: string, ignoreCase: boolean): CharSet | undefined {
  if (ignoreCase && IGNORES_CASE.has(name)) {
    return name.startsWith('java')
      ? setOf('\\p{Lowercase}', '\\p{Uppercase}', '\\p{Lt}')
      : setOf(...CASED);
  }
  if (ignoreCase && (name === 'Lower' || name === 'Upper')) {
    return setOf(...LETTERS);
  }
  const items = own(JAVA_NAMES, name) ?? (CATEGORY.test(name) ? [`\\p{${name}}`] : undefined);
  return items && setOf(...items);
}

/** A property of Unicode by its name in upper case. */
export function unicodeProperty(name: string, ignoreCase = false): CharSet | undefined {
  const known = own(UNICODE_ALIASES, name) ?? name;
  if (ignoreCase && ['LOWERCASE', 'UPPERCASE', 'TITLECASE'].includes(known)) {
    return setOf('\\p{Lowercase}', '\\p{Uppercase}', '\\p{Lt}');
  }
  const items = own(UNICODE_NAMES, known);
  return items && setOf(...items);
}

function script(name: string): CharSet | undefined {
  const words = name
    .toLowerCase()
    .split('_')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1));
  const known = words.join('_').replace('Signwriting', 'SignWriting');
  const item = `\\p{Script=${known}}`;
  if (!/^\w+$/.test(known)) {
    return undefined;
  }
  try {
    new RegExp(item, 'u');
    return setOf(item);
  } catch {
    return undefined;
  }
}

function block(name: string): CharSet | undefined {
  const found = unicodeBlock(name);
  return found && setOf(found);
}

/** The characters of a `\p{...}`, or undefined for a name Java does not know. */
export function namedSet(
  text: string,
  ignoreCase: boolean,
  isUnicode: boolean,
): CharSet | undefined {
  const equals = text.indexOf('=');
  if (equals >= 0) {
    const value = text.slice(equals + 1);
    switch (text.slice(0, equals).toLowerCase()) {
      case 'sc':
      case 'script':
        return script(value);
      case 'blk':
      case 'block':
        return block(value);
      case 'gc':
      case 'general_category':
        return category(value, ignoreCase);
      default:
        return undefined;
    }
  }
  if (text.startsWith('In')) {
    return block(text.slice(2));
  }
  if (text.startsWith('Is')) {
    const name = text.slice(2);
    return (
      unicodeProperty(name.toUpperCase(), ignoreCase) ?? category(name, ignoreCase) ?? script(name)
    );
  }
  const posix = isUnicode ? own(POSIX_NAMES, text.toUpperCase()) : undefined;
  return posix ? unicodeProperty(posix, ignoreCase) : category(text, ignoreCase);
}

/** The set of `\d`, `\w` and the like; an upper case letter stands for all other characters. */
export function escapeSet(letter: string, isUnicode: boolean): CharSet {
  const lower = letter.toLowerCase();
  const names: Readonly<Record<string, string>> = { d: 'DIGIT', s: 'WHITE_SPACE', w: 'WORD' };
  const unicode = isUnicode ? own(names, lower) : undefined;
  const set = unicode
    ? (unicodeProperty(unicode) as CharSet)
    : setOf(...ESCAPE_CLASSES[lower]);
  return letter === lower ? set : negate(set);
}

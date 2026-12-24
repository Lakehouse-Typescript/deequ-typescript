import { SqlError } from '../errors.ts';
import { escapeSet, namedSet } from './java-regex-names.ts';
import {
  type Anchor,
  NO_LIMIT,
  type ParsedRegex,
  type RegexNode,
} from './java-regex-nodes.ts';
import {
  type CaseFolding,
  type CharSet,
  intersect,
  negate,
  rangeSet,
  setOf,
  singleSet,
  unite,
} from './java-regex-set.ts';
import { extentOf } from './java-regex-study.ts';

const UNIX_LINES = 1;
const IGNORE_CASE = 2;
const COMMENTS = 4;
const MULTILINE = 8;
const DOT_ALL = 16;
const UNICODE_CASE = 32;
const UNICODE_CLASSES = 64;

const FLAGS: Readonly<Record<string, number>> = {
  d: UNIX_LINES,
  i: IGNORE_CASE,
  x: COMMENTS,
  m: MULTILINE,
  s: DOT_ALL,
  u: UNICODE_CASE,
  U: UNICODE_CLASSES | UNICODE_CASE,
};

const CONTROL_ESCAPES: Readonly<Record<string, number>> = {
  a: 0x07,
  e: 0x1b,
  f: 0x0c,
  n: 0x0a,
  r: 0x0d,
  t: 0x09,
};

const ANY = setOf([0, 0x10ffff]);
const NO_LINE_BREAK = negate(
  setOf([0x0a, 0x0a], [0x0d, 0x0d], [0x85, 0x85], [0x2028, 0x2029]),
);
const NO_NEW_LINE = negate(setOf([0x0a, 0x0a]));
const NOTHING: RegexNode = { kind: 'sequence', items: [] };

function code(char: string): number {
  return char.codePointAt(0) as number;
}

function isDigit(value: number): boolean {
  return value >= 0x30 && value <= 0x39;
}

function isAsciiLetter(value: number): boolean {
  return (value >= 0x41 && value <= 0x5a) || (value >= 0x61 && value <= 0x7a);
}

function hexValue(value: number): number {
  const digit = Number.parseInt(String.fromCodePoint(value), 16);
  return value < 0x80 ? digit : Number.NaN;
}

function isSpace(value: number): boolean {
  return value === 0x20 || (value >= 0x09 && value <= 0x0d);
}

/** Puts a backslash before every special character between `\Q` and `\E`. */
function withoutQuotes(pattern: string): number[] {
  if (!pattern.includes('\\Q')) {
    return Array.from(pattern, code);
  }
  const text = pattern.replace(
    /\\Q([^]*?)(?:\\E|$)|\\([^])/g,
    (all, quoted: string | undefined) =>
      quoted === undefined ? all : quoted.replace(/[!-/:-@[-`{-~\s]/g, '\\$&'),
  );
  return Array.from(text, code);
}

class Parser {
  readonly #pattern: string;
  /** The pattern as code points, with two zeros behind it. */
  readonly #codes: readonly number[];
  readonly #length: number;
  readonly #names = new Map<string, number>();
  #at = 0;
  #flags: number;
  #groups = 0;

  constructor(pattern: string, flags: string) {
    this.#pattern = pattern;
    const codes = withoutQuotes(pattern);
    this.#length = codes.length;
    this.#codes = [...codes, 0, 0];
    this.#flags = Array.from(flags).reduce((bits, letter) => bits | this.#flag(letter), 0);
  }

  parse(): ParsedRegex {
    const root = this.#choice();
    if (this.#at < this.#length) {
      this.#fail("there is a ')' too many");
    }
    return { root, groupCount: this.#groups, names: this.#names };
  }

  #fail(reason: string): never {
    throw new SqlError(`Invalid regular expression '${this.#pattern}': ${reason}`);
  }

  #flag(letter: string): number {
    return FLAGS[letter] ?? this.#fail(`unknown flag '${letter}'`);
  }

  #has(flag: number): boolean {
    return (this.#flags & flag) !== 0;
  }

  get #folding(): CaseFolding {
    return !this.#has(IGNORE_CASE) ? 'none' : this.#has(UNICODE_CASE) ? 'unicode' : 'ascii';
  }

  // Reading. In comments mode blanks and comments are skipped before the character.

  #skipComments(): void {
    if (!this.#has(COMMENTS)) {
      return;
    }
    while (this.#at < this.#length) {
      if (isSpace(this.#codes[this.#at])) {
        this.#at++;
      } else if (this.#codes[this.#at] === 0x23) {
        while (this.#at < this.#length && !this.#isLineEnd(this.#codes[this.#at])) {
          this.#at++;
        }
      } else {
        return;
      }
    }
  }

  #isLineEnd(value: number): boolean {
    return this.#has(UNIX_LINES)
      ? value === 0x0a
      : value === 0x0a || value === 0x0d || value === 0x85 || (value | 1) === 0x2029;
  }

  /** The next character without taking it. */
  #peek(): string {
    this.#skipComments();
    return this.#at < this.#length ? String.fromCodePoint(this.#codes[this.#at]) : '';
  }

  /** Takes the next character. */
  #read(): string {
    const char = this.#peek();
    this.#at++;
    return char;
  }

  #take(char: string): boolean {
    if (this.#peek() !== char) {
      return false;
    }
    this.#at++;
    return true;
  }

  // Structure.

  #choice(): RegexNode {
    const options = [this.#sequence()];
    while (this.#take('|')) {
      options.push(this.#sequence());
    }
    return options.length === 1 ? options[0] : { kind: 'choice', options };
  }

  #sequence(): RegexNode {
    const items: RegexNode[] = [];
    for (;;) {
      const char = this.#peek();
      if (char === '' || char === '|' || char === ')') {
        return items.length === 1 ? items[0] : { kind: 'sequence', items };
      }
      const atom = this.#atom(char);
      if (atom) {
        items.push(this.#repetition(atom));
      }
    }
  }

  /** One element of a sequence, or undefined for something like `(?i)` that only sets flags. */
  #atom(char: string): RegexNode | undefined {
    switch (char) {
      case '(':
        this.#at++;
        return this.#group();
      case '[':
        this.#at++;
        return { kind: 'set', set: this.#class(true) };
      case '\\':
        this.#at++;
        return this.#escape();
      case '^':
        this.#at++;
        return this.#has(MULTILINE)
          ? this.#anchor(this.#has(UNIX_LINES) ? 'unix-line-start' : 'line-start')
          : this.#anchor('text-start');
      case '$':
        this.#at++;
        return this.#has(MULTILINE)
          ? this.#anchor(this.#has(UNIX_LINES) ? 'unix-line-end' : 'line-end')
          : this.#lastLineEnd();
      case '.':
        this.#at++;
        return {
          kind: 'set',
          set: this.#has(DOT_ALL) ? ANY : this.#has(UNIX_LINES) ? NO_NEW_LINE : NO_LINE_BREAK,
        };
      case '*':
      case '+':
      case '?':
        return this.#fail(`there is nothing before '${char}' to repeat`);
      case '{':
        return NOTHING;
      default:
        this.#at++;
        return this.#single(code(char));
    }
  }

  #anchor(anchor: Anchor, isNegated = false): RegexNode {
    return { kind: 'anchor', anchor, isNegated };
  }

  #lastLineEnd(): RegexNode {
    return this.#anchor(this.#has(UNIX_LINES) ? 'unix-last-line-end' : 'last-line-end');
  }

  #single(value: number): RegexNode {
    return { kind: 'set', set: singleSet(value, this.#folding) };
  }

  #repetition(body: RegexNode): RegexNode {
    let min = 0;
    let max = NO_LIMIT;
    switch (this.#peek()) {
      case '?':
        this.#at++;
        max = 1;
        break;
      case '*':
        this.#at++;
        break;
      case '+':
        this.#at++;
        min = 1;
        break;
      case '{':
        this.#at++;
        min = this.#count();
        max = min;
        if (this.#take(',')) {
          max = this.#peek() === '}' ? NO_LIMIT : this.#count();
        }
        if (!this.#take('}')) {
          this.#fail("a repetition lacks its '}'");
        }
        if (max < min) {
          this.#fail(`the repetition {${min},${max}} has its limits the wrong way round`);
        }
        break;
      default:
        return body;
    }
    const mode = this.#take('?') ? 'lazy' : this.#take('+') ? 'possessive' : 'greedy';
    return { kind: 'repeat', body, min, max, mode };
  }

  #count(): number {
    let digits = '';
    // A count follows its brace directly, even where blanks are ignored elsewhere.
    while (isDigit(this.#codes[this.#at])) {
      digits += this.#read();
    }
    const count = Number(digits);
    if (digits === '' || count > NO_LIMIT) {
      this.#fail('a repetition needs a count such as {2} or {2,5}');
    }
    return count;
  }

  #group(): RegexNode | undefined {
    const flags = this.#flags;
    let node: RegexNode;
    if (!this.#take('?')) {
      node = this.#capture();
    } else {
      const char = this.#rawChar();
      switch (char) {
        case ':':
          node = { kind: 'group', index: undefined, body: this.#choice() };
          break;
        case '=':
        case '!':
          node = {
            kind: 'look',
            body: this.#choice(),
            isBehind: false,
            isNegated: char === '!',
          };
          break;
        case '>':
          node = { kind: 'atomic', body: this.#choice() };
          break;
        case '<':
          node = this.#behindOrNamed();
          break;
        default:
          this.#at--;
          this.#readFlags();
          if (this.#take(')')) {
            return undefined;
          }
          if (!this.#take(':')) {
            this.#fail(`unknown kind of group '(?${char}'`);
          }
          node = { kind: 'group', index: undefined, body: this.#choice() };
      }
    }
    if (!this.#take(')')) {
      this.#fail("a group lacks its ')'");
    }
    this.#flags = flags;
    return node;
  }

  #rawChar(): string {
    const value = this.#codes[this.#at++];
    return this.#at > this.#length ? '' : String.fromCodePoint(value);
  }

  #capture(name?: string): RegexNode {
    const index = ++this.#groups;
    if (name !== undefined) {
      this.#names.set(name, index);
    }
    return { kind: 'group', index, body: this.#choice() };
  }

  #behindOrNamed(): RegexNode {
    const char = this.#peek();
    if (char === '=' || char === '!') {
      this.#at++;
      const body = this.#choice();
      if (!extentOf(body).hasMax) {
        this.#fail('a lookbehind needs an obvious maximum length');
      }
      return { kind: 'look', body, isBehind: true, isNegated: char === '!' };
    }
    const name = this.#groupName();
    if (this.#names.has(name)) {
      this.#fail(`there are two groups named '${name}'`);
    }
    return this.#capture(name);
  }

  #groupName(): string {
    let name = '';
    let char = this.#read();
    while (char !== '' && (isAsciiLetter(code(char)) || (name !== '' && isDigit(code(char))))) {
      name += char;
      char = this.#read();
    }
    if (name === '' || char !== '>') {
      this.#fail("a group name consists of letters and digits and ends with '>'");
    }
    return name;
  }

  #readFlags(): void {
    let isOn = true;
    for (;;) {
      const char = this.#peek();
      if (char === '-') {
        isOn = false;
      } else if (char !== '' && Object.hasOwn(FLAGS, char)) {
        const flag = FLAGS[char];
        this.#flags = isOn ? this.#flags | flag : this.#flags & ~flag;
      } else {
        return;
      }
      this.#at++;
    }
  }

  // Escapes.

  #escape(): RegexNode {
    const char = this.#rawChar();
    switch (char) {
      case 'A':
        return this.#anchor('text-start');
      case 'b':
      case 'B':
        if (char === 'b' && this.#codes[this.#at] === 0x7b && this.#codes[this.#at + 1] === 0x67) {
          return this.#fail('\\b{g} is not supported');
        }
        return this.#anchor(
          this.#has(UNICODE_CLASSES) ? 'unicode-word-boundary' : 'word-boundary',
          char === 'B',
        );
      case 'G':
        return this.#anchor('last-match');
      case 'R':
        return { kind: 'line-break' };
      case 'Z':
        return this.#lastLineEnd();
      case 'z':
        return this.#anchor('text-end');
      case 'X':
        return this.#fail('\\X is not supported');
      case 'k': {
        if (this.#read() !== '<') {
          this.#fail('\\k needs the name of a group: \\k<name>');
        }
        const name = this.#groupName();
        const group = this.#names.get(name) ?? this.#fail(`there is no group named '${name}'`);
        return { kind: 'reference', group, folding: this.#folding };
      }
      default:
        if (char >= '1' && char <= '9' && char.length === 1) {
          return this.#reference(Number(char));
        }
        this.#at--;
        break;
    }
    const found = this.#classEscape(false);
    return typeof found === 'number' ? this.#single(found) : { kind: 'set', set: found };
  }

  /** Further digits belong to the number as long as there are that many groups so far. */
  #reference(first: number): RegexNode {
    let group = first;
    for (;;) {
      const char = this.#peek();
      const next = group * 10 + Number(char);
      if (char === '' || !isDigit(code(char)) || next > this.#groups) {
        return { kind: 'reference', group, folding: this.#folding };
      }
      group = next;
      this.#at++;
    }
  }

  /** An escape that is also possible in a class: a character or a set. */
  #classEscape(isRangeEnd: boolean): number | CharSet {
    const char = this.#rawChar();
    switch (char) {
      case 'p':
      case 'P': {
        const set = this.#property();
        return char === 'p' ? set : negate(set);
      }
      case 'v':
        if (isRangeEnd) {
          return 0x0b;
        }
        return escapeSet(char, false);
      case 'd':
      case 'D':
      case 's':
      case 'S':
      case 'w':
      case 'W':
        return escapeSet(char, this.#has(UNICODE_CLASSES));
      case 'h':
      case 'H':
      case 'V':
        return escapeSet(char, false);
      case 'x':
        return this.#hexEscape();
      case 'u':
        return this.#unicodeEscape();
      case '0':
        return this.#octalEscape();
      case 'c':
        return this.#at < this.#length
          ? code(this.#read()) ^ 64
          : this.#fail('\\c needs a character');
      case '':
        // A lone backslash at the end stands for the zero behind the pattern in Java.
        return this.#fail('it ends with a backslash');
      default:
        if (Object.hasOwn(CONTROL_ESCAPES, char)) {
          return CONTROL_ESCAPES[char];
        }
        if (isAsciiLetter(code(char)) || isDigit(code(char))) {
          return this.#fail(`unknown escape '\\${char}'`);
        }
        return code(char);
    }
  }

  #property(): CharSet {
    let name = this.#rawChar();
    if (name === '{') {
      const end = this.#codes.indexOf(0x7d, this.#at);
      if (end < 0) {
        this.#fail("\\p{ lacks its '}'");
      }
      name = String.fromCodePoint(...this.#codes.slice(this.#at, end));
      this.#at = end + 1;
    }
    return (
      namedSet(name, this.#has(IGNORE_CASE), this.#has(UNICODE_CLASSES)) ??
      this.#fail(`unknown character property '${name}'`)
    );
  }

  #hexDigits(count: number): number {
    let value = 0;
    for (let i = 0; i < count; i++) {
      value = value * 16 + hexValue(this.#codes[this.#at + i]);
    }
    if (value !== value) {
      this.#fail('an escape needs hexadecimal digits');
    }
    this.#at += count;
    return value;
  }

  #hexEscape(): number {
    if (this.#codes[this.#at] !== 0x7b) {
      return this.#hexDigits(2);
    }
    const end = this.#codes.indexOf(0x7d, this.#at);
    this.#at++;
    const value = end > this.#at ? this.#hexDigits(end - this.#at) : Number.NaN;
    if (!(value <= 0x10ffff)) {
      this.#fail('\\x{...} needs the code of a character');
    }
    this.#at++;
    return value;
  }

  #unicodeEscape(): number {
    const first = this.#hexDigits(4);
    const isPair =
      first >= 0xd800 &&
      first <= 0xdbff &&
      this.#codes[this.#at] === 0x5c &&
      this.#codes[this.#at + 1] === 0x75;
    if (!isPair) {
      return first;
    }
    const start = this.#at;
    this.#at += 2;
    const second = this.#hexDigits(4);
    if (second < 0xdc00 || second > 0xdfff) {
      this.#at = start;
      return first;
    }
    return 0x10000 + ((first - 0xd800) << 10) + second - 0xdc00;
  }

  #octalEscape(): number {
    let value = 0;
    let digits = 0;
    for (; digits < 3; digits++) {
      const digit = this.#codes[this.#at] - 0x30;
      if (digit < 0 || digit > 7 || value * 8 + digit > 0o377) {
        break;
      }
      value = value * 8 + digit;
      this.#at++;
    }
    return digits > 0 ? value : this.#fail('\\0 needs octal digits');
  }

  // Character classes.

  /**
   * Reads a class behind its `[`. The operand of `&&` is read the same way up to the `]`, which
   * then is left for the class around it. Odd input such as `[a&&&b]` means what it means in Java.
   */
  #class(isBracketed: boolean): CharSet {
    const isNegated = isBracketed && this.#codes[this.#at] === 0x5e;
    if (isNegated) {
      this.#at++;
    }
    let singles: CharSet | undefined;
    let hasSingles = false;
    let all: CharSet | undefined;
    let last: CharSet | undefined;
    const add = (set: CharSet): void => {
      all = all ? unite(all, set) : set;
    };
    for (;;) {
      const char = this.#peek();
      if (char === '[') {
        this.#at++;
        last = this.#class(true);
        add(last);
        continue;
      }
      if (char === '&') {
        const start = this.#at++;
        if (this.#peek() === '&') {
          this.#at++;
          const right = this.#intersectionOperand();
          if (hasSingles && singles) {
            last = all ? last : singles;
            add(singles);
            hasSingles = false;
          }
          last = right ?? last;
          if (!last) {
            return this.#fail('a character class has nothing before &&');
          }
          all = all ? intersect(all, last) : last;
          continue;
        }
        this.#at = start;
      } else if (char === '') {
        this.#fail("a character class lacks its ']'");
      } else if (char === ']' && (all || hasSingles)) {
        if (isBracketed) {
          this.#at++;
        }
        if (hasSingles && singles) {
          add(singles);
        }
        return isNegated ? negate(all as CharSet) : (all as CharSet);
      }
      const item = this.#classItem();
      if (typeof item === 'number' && item < 0x100) {
        // Java collects these apart, which shows only next to an `&&`.
        const single = singleSet(item, this.#folding);
        singles = singles ? unite(singles, single) : single;
        hasSingles = true;
        last = undefined;
      } else {
        last = typeof item === 'number' ? singleSet(item, this.#folding) : item;
        add(last);
      }
    }
  }

  #intersectionOperand(): CharSet | undefined {
    let operand: CharSet | undefined;
    for (;;) {
      const char = this.#peek();
      if (char === ']' || char === '&') {
        return operand;
      }
      if (char === '') {
        this.#fail("a character class lacks its ']'");
      }
      const isNested = this.#take('[');
      const set = this.#class(isNested);
      operand = operand ? unite(operand, set) : set;
    }
  }

  /** A single character, or the set for a range or an escape. */
  #classItem(): number | CharSet {
    let first: number;
    if (this.#take('\\')) {
      const found = this.#classEscape(this.#codes[this.#at + 1] === 0x2d);
      if (typeof found !== 'number') {
        return found;
      }
      first = found;
    } else {
      first = code(this.#read());
    }
    if (this.#peek() !== '-') {
      return first;
    }
    const next = this.#codes[this.#at + 1];
    if (next === 0x5b || next === 0x5d) {
      return first;
    }
    this.#at++;
    let last: number | CharSet;
    if (this.#take('\\')) {
      last = this.#classEscape(true);
    } else {
      last = this.#peek() === '' ? 0 : code(this.#read());
    }
    if (typeof last !== 'number' || last < first) {
      return this.#fail('a range in a character class ends before it starts');
    }
    return rangeSet(first, last, this.#folding);
  }
}

/** Parses a pattern of java.util.regex. `flags` holds letters as in `(?i)`. */
export function parseJavaRegex(pattern: string, flags = ''): ParsedRegex {
  return new Parser(pattern, flags).parse();
}

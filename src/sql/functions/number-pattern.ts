import { SqlError } from '../../errors.ts';
import { decimal, type DecimalType } from '../../types/data-type.ts';
import { wideCell } from '../../vector/vector.ts';
import { formatDecimal } from '../format.ts';
import { fits } from '../decimal.ts';

interface Digits {
  readonly kind: 'digits';
  readonly count: number;
  /** Whether a number needs all of the digits, as with a leading 0 in the pattern. */
  readonly isExact: boolean;
}

type Sign = '.' | '$' | 'S' | 'MI' | '<' | '>';

/** Digits with the commas between them. */
interface Group {
  readonly kind: 'group';
  readonly parts: readonly (Digits | ',')[];
}

type Token = Sign | Group;

/** What may follow each other in a pattern; everything can be left out. */
const ORDER: readonly (readonly (Sign | 'group')[])[] = [
  ['<'],
  ['MI', 'S'],
  ['$'],
  ['group'],
  ['.'],
  ['group'],
  ['$'],
  ['MI', 'S', '>'],
];

/** A pattern such as `$99,999.99` that reads numbers from texts and writes them. */
export class NumberPattern {
  readonly #source: string;
  readonly #tokens: readonly Token[];
  /** The type of the numbers that the pattern reads. */
  readonly type: DecimalType;

  constructor(pattern: string) {
    this.#source = pattern.toUpperCase();
    this.#tokens = tokenize(this.#source);
    this.#check();
    const point = this.#tokens.indexOf('.');
    const scale = point < 0 ? 0 : countDigits(this.#tokens.slice(point));
    this.type = decimal(countDigits(this.#tokens), scale);
  }

  #fail(reason: string): never {
    throw new SqlError(`Invalid number format '${this.#source}': ${reason}`);
  }

  #check(): void {
    const tokens = this.#tokens;
    const dollar = tokens.indexOf('$');
    const firstDigit = tokens.findIndex((token) => typeof token === 'object');
    if (firstDigit < 0) {
      this.#fail('it has no digits');
    }
    if (firstDigit < dollar) {
      this.#fail('the $ must come before the digits');
    }
    let step = 0;
    let hasPoint = false;
    for (const token of tokens) {
      const kind = typeof token === 'object' ? 'group' : token;
      while (step < ORDER.length && !ORDER[step].includes(kind)) {
        step++;
      }
      const isRepeated = kind !== 'group' && tokens.lastIndexOf(kind) !== tokens.indexOf(kind);
      if (step === ORDER.length || isRepeated) {
        this.#fail(`unexpected ${kind === 'group' ? 'digits' : kind}`);
      }
      step++;
      hasPoint ||= token === '.';
      if (typeof token !== 'object') {
        continue;
      }
      if (token.parts.some((_, i) => isMisplaced(token, i, hasPoint))) {
        this.#fail('a comma needs digits on both sides and must come before the point');
      }
    }
  }

  /** The unscaled number in a text, or undefined if it does not follow the pattern. */
  parse(text: string): number | bigint | undefined {
    const before: string[] = [];
    const after: string[] = [];
    let at = 0;
    let digits = before;
    let isNegative = false;
    let isOpen = false;
    let isClosed = false;
    for (const token of this.#tokens) {
      const char = text[at];
      if (typeof token === 'object') {
        const end = readGroup(token, text, at, digits);
        if (end === undefined) {
          return undefined;
        }
        at = end;
      } else if (token === '$' && char !== undefined && char !== '$') {
        return undefined;
      } else if (token === '>' && char === '>' && !isOpen) {
        return undefined;
      } else if (char === token || (token === 'S' && char === '+') || isMinus(token, char)) {
        at++;
        digits = token === '.' ? after : digits;
        isOpen ||= token === '<';
        isClosed ||= token === '>';
        isNegative ||= token === '>' || char === '-';
      }
    }
    if (at < text.length || isOpen !== isClosed) {
      return undefined;
    }
    const { precision, scale } = this.type;
    const all = before.join('') + after.join('').padEnd(scale, '0');
    if (all === '' || after.length > scale) {
      throw new SqlError(`'${text}' has no digits`);
    }
    const value = BigInt(all) * (isNegative ? -1n : 1n);
    return fits(value, precision) ? wideCell(value) : undefined;
  }

  format(unscaled: number | bigint, scale: number): string {
    const [whole, fraction = ''] = formatDecimal(unscaled, scale).replace('-', '').split('.');
    const room = this.type.precision - this.type.scale;
    let before = whole.replace(/^0+/, '');
    let after = fraction.replace(/0+$/, '');
    if (before.length > room || after.length > this.type.scale) {
      before = '#'.repeat(room);
      after = '#'.repeat(this.type.scale);
    }
    const writer = new Writer(before.padStart(room), after.padEnd(this.type.scale, '0'));
    for (const token of this.#tokens) {
      if (typeof token === 'object') {
        writer.group(token);
      } else {
        writer.sign(token, unscaled < 0);
      }
    }
    return writer.finish();
  }
}

function isMinus(token: Sign, char: string | undefined): boolean {
  return char === '-' && (token === 'S' || token === 'MI');
}

function isMisplaced({ parts }: Group, at: number, isFraction: boolean): boolean {
  return (
    parts[at] === ',' &&
    (isFraction || at === 0 || at === parts.length - 1 || parts[at - 1] === ',')
  );
}

function countDigits(tokens: readonly Token[]): number {
  let count = 0;
  for (const token of tokens) {
    if (typeof token === 'object') {
      for (const part of token.parts) {
        count += part === ',' ? 0 : part.count;
      }
    }
  }
  return count;
}

function tokenize(pattern: string): Token[] {
  const tokens: Token[] = [];
  let parts: (Digits | ',')[] | undefined;
  let hasPoint = false;
  for (const [text] of pattern.matchAll(/[09]+|MI|PR|[^]/g)) {
    if (/^[09,G]/.test(text)) {
      if (!parts) {
        parts = [];
        tokens.push({ kind: 'group', parts });
      }
      const isExact = text[0] === '0' && !hasPoint;
      parts.push(/[,G]/.test(text) ? ',' : { kind: 'digits', count: text.length, isExact });
      continue;
    }
    parts = undefined;
    if (text === '.' || text === 'D') {
      tokens.push('.');
      hasPoint = true;
    } else if (text === 'PR') {
      tokens.unshift('<');
      tokens.push('>');
    } else if (text === '$' || text === 'S' || text === 'MI') {
      tokens.push(text);
    } else {
      throw new SqlError(`Invalid number format '${pattern}': unexpected '${text}'`);
    }
  }
  return tokens;
}

/** Reads digits and commas; gives the index behind them if there are as many as expected. */
function readGroup(
  { parts }: Group,
  text: string,
  from: number,
  digits: string[],
): number | undefined {
  const sizes = [0];
  let at = from;
  for (; at < text.length; at++) {
    if (text[at] >= '0' && text[at] <= '9') {
      digits.push(text[at]);
      sizes[sizes.length - 1]++;
    } else if (text[at] === ',') {
      sizes.push(0);
    } else if (!/\s/.test(text[at])) {
      break;
    }
  }
  const expected = parts.filter((part) => part !== ',');
  if (sizes.length > expected.length) {
    return undefined;
  }
  // The groups are compared from the right, where numbers are aligned.
  const areRight = expected.toReversed().every(({ count, isExact }, i) => {
    const size = sizes.at(-1 - i) ?? 0;
    return isExact ? size === count : size <= count;
  });
  return areRight ? at : undefined;
}

/** Puts the characters of a formatted number together, moving signs next to the digits. */
class Writer {
  readonly #before: string;
  readonly #after: string;
  readonly #result: string[] = [];
  #isFraction = false;
  #beforeAt = 0;
  #afterAt = 0;

  constructor(before: string, after: string) {
    this.#before = before;
    this.#after = after;
  }

  group({ parts }: Group): void {
    for (const part of parts) {
      if (part === ',') {
        if (/\d/.test(this.#result.at(-1) ?? '')) {
          this.#result.push(',');
        } else {
          this.#blank();
        }
        continue;
      }
      for (let i = 0; i < part.count; i++) {
        this.#digit(part.isExact);
      }
    }
  }

  #digit(isExact: boolean): void {
    if (this.#isFraction) {
      this.#result.push(this.#after[this.#afterAt++]);
      return;
    }
    const digit = this.#before[this.#beforeAt++];
    if (digit !== ' ') {
      this.#result.push(digit);
    } else if (isExact) {
      this.#result.push('0');
    } else {
      this.#blank();
    }
  }

  /** Adds a blank in front of signs that stand at the end so far. */
  #blank(): void {
    const result = this.#result;
    let at = result.length;
    while (at > 0 && ['+', '-', '<'].includes(result[at - 1])) {
      at--;
    }
    result.splice(at === 0 && result.length > 0 ? 0 : at, 0, ' ');
  }

  /** Adds a character in front of the blanks at the end. */
  #afterDigits(char: string): void {
    const result = this.#result;
    let at = result.length;
    while (at > 0 && result[at - 1] === ' ') {
      at--;
    }
    result.splice(at, 0, char);
  }

  sign(token: Sign, isNegative: boolean): void {
    const result = this.#result;
    switch (token) {
      case '.':
        if (result.at(-1) === ' ') {
          result[result.length - 1] = '0';
        }
        result.push('.');
        this.#isFraction = true;
        break;
      case '$':
        result.push('$');
        break;
      case 'S':
        this.#dropLonePoint();
        this.#afterDigits(isNegative ? '-' : '+');
        break;
      case 'MI':
        if (isNegative) {
          this.#dropLonePoint();
          this.#afterDigits('-');
        } else {
          result.push(' ');
        }
        break;
      case '<':
        if (isNegative) {
          result.push('<');
        }
        break;
      default:
        this.#dropLonePoint();
        if (isNegative) {
          this.#afterDigits('>');
        } else {
          result.push(' ', ' ');
        }
    }
  }

  #dropLonePoint(): void {
    const at = this.#result.indexOf('.');
    if (at >= 0 && (this.#result[at + 1] ?? ' ') === ' ') {
      this.#result[at] = ' ';
    }
  }

  finish(): string {
    this.#dropLonePoint();
    const text = this.#result.join('');
    return text === '' || text === '+' || text === '-' ? '0' : text;
  }
}

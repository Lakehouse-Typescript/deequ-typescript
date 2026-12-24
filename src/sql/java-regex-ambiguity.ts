import type { RegexNode } from './java-regex-nodes.ts';
import { type CharSet, setOf, setSource, setTest } from './java-regex-set.ts';
import { extentOf, partsOf } from './java-regex-study.ts';

type Repeat = Extract<RegexNode, { kind: 'repeat' }>;

/** A repetition with fewer rounds is always done in time. */
const MANY_ROUNDS = 10;
/** Repetitions inside of others are written out up to this number of rounds. */
const MOST_COPIES = 64;
/** Repetitions behind this many characters of a pattern are not looked into. */
const MOST_PLACES = 2000;
/** The search ends without a result after this many comparisons. */
const MOST_EFFORT = 1_000_000;

const LINE_BREAKS = setOf([0x0a, 0x0d], [0x85, 0x85], [0x2028, 0x2029]);
/** Characters of several kinds, to compare classes like `\p{L}`. */
const SAMPLES = 'ĀāǅλЖжאع٣कあ中한ⅷ²€…\u0301\u2003\u200d\ufffd😀';

/**
 * Tells whether a RegExp could need exponential time for a pattern: some text can be split into
 * the rounds of a repetition in several ways, as in `(a+)+` or `(\w+\s?)*`, and all of them are
 * tried when the rest of the pattern does not match.
 */
export function canExplode(node: RegexNode): boolean {
  return (node.kind === 'repeat' && isAmbiguous(node)) || partsOf(node).some(canExplode);
}

function isAmbiguous(repeat: Repeat): boolean {
  const { body, min, max, mode } = repeat;
  if (max <= MANY_ROUNDS || mode === 'possessive' || extentOf(body).isFixed) {
    return false;
  }
  if (min > MANY_ROUNDS && extentOf(body).min === 0) {
    return true;
  }
  return new Rounds(repeat).areAmbiguous;
}

/** The places where a part of a pattern can start and end, and whether it can be empty. */
interface Part {
  readonly first: readonly number[];
  readonly last: readonly number[];
  readonly isOptional: boolean;
}

const EMPTY: Part = { first: [], last: [], isOptional: true };

/** The characters of a repeated pattern as numbered places, with those that can come next. */
class Rounds {
  /** For each place the number of its set, or -1 if it stands for something longer. */
  readonly #setAt: number[] = [];
  readonly #following: Set<number>[] = [];
  readonly #sets: CharSet[] = [];
  readonly #numbers = new Map<string, number>();
  /** Whether one place can come after another in two ways, as in `(a+)+`. */
  #hasSameWays = false;

  constructor(repeat: Repeat) {
    this.#loop(this.#add(repeat.body));
  }

  /** Whether two ways through the rounds match the same text and end in the same place. */
  get areAmbiguous(): boolean {
    if (this.#hasSameWays) {
      return true;
    }
    const overlaps = overlapsOf(this.#sets);
    const count = this.#setAt.length;
    const seen = new Set<number>();
    const pairs: [number, number][] = this.#setAt.map((_, place) => [place, place]);
    let effort = 0;
    for (const [a, b] of pairs) {
      effort += this.#following[a].size * this.#following[b].size;
      if (effort > MOST_EFFORT) {
        return false;
      }
      for (const x of this.#following[a]) {
        const others = overlaps[this.#setAt[x]] ?? [];
        for (const y of this.#following[b]) {
          if (x === y && a !== b) {
            return true;
          }
          const key = Math.min(x, y) * count + Math.max(x, y);
          if (x !== y && others[this.#setAt[y]] && !seen.has(key)) {
            seen.add(key);
            pairs.push([x, y]);
          }
        }
      }
    }
    return false;
  }

  #add(node: RegexNode): Part {
    switch (node.kind) {
      case 'set':
        return this.#place(node.set);
      case 'line-break':
        return this.#place(LINE_BREAKS);
      case 'sequence':
        return node.items.reduce((part, item) => this.#join(part, this.#add(item)), EMPTY);
      case 'choice': {
        const options = node.options.map((option) => this.#add(option));
        return {
          first: options.flatMap((option) => option.first),
          last: options.flatMap((option) => option.last),
          isOptional: options.some((option) => option.isOptional),
        };
      }
      case 'group':
        return this.#add(node.body);
      case 'repeat':
        return node.mode === 'possessive' || this.#setAt.length > MOST_PLACES
          ? this.#single(node)
          : this.#repeat(node);
      case 'atomic':
      case 'reference':
        return this.#single(node);
      default:
        return EMPTY;
    }
  }

  #place(set?: CharSet): Part {
    const place = this.#following.push(new Set()) - 1;
    this.#setAt.push(set ? this.#numberOf(set) : -1);
    return { first: [place], last: [place], isOptional: false };
  }

  #numberOf(set: CharSet): number {
    const { source } = setSource(set);
    let number = this.#numbers.get(source);
    if (number === undefined) {
      number = this.#sets.push(set) - 1;
      this.#numbers.set(source, number);
    }
    return number;
  }

  /** A part that matches in one way at most. */
  #single(node: RegexNode): Part {
    return { ...this.#place(), isOptional: extentOf(node).min === 0 };
  }

  #repeat({ body, min, max }: Repeat): Part {
    let needed = EMPTY;
    for (let count = 0; count < Math.min(min, MOST_COPIES); count++) {
      needed = this.#join(needed, this.#add(body));
    }
    if (max - min <= MOST_COPIES) {
      return this.#join(needed, this.#upTo(max - min, body));
    }
    const rest = this.#add(body);
    this.#loop(rest);
    return this.#join(needed, { ...rest, isOptional: true });
  }

  /** Any number of rounds up to a limit, as in `(a(a(a)?)?)?`. */
  #upTo(count: number, body: RegexNode): Part {
    return count === 0
      ? EMPTY
      : { ...this.#join(this.#add(body), this.#upTo(count - 1, body)), isOptional: true };
  }

  #join(a: Part, b: Part): Part {
    this.#connect(a.last, b.first);
    return {
      first: a.isOptional ? [...a.first, ...b.first] : a.first,
      last: b.isOptional ? [...a.last, ...b.last] : b.last,
      isOptional: a.isOptional && b.isOptional,
    };
  }

  #loop({ first, last }: Part): void {
    this.#connect(last, first);
  }

  #connect(from: readonly number[], to: readonly number[]): void {
    for (const place of from) {
      for (const next of to) {
        this.#hasSameWays ||= this.#following[place].has(next);
        this.#following[place].add(next);
      }
    }
  }
}

/** Tells for every two sets whether they have a character in common. */
function overlapsOf(sets: readonly CharSet[]): boolean[][] {
  const samples = samplesOf(sets);
  const members = sets.map((set) => samples.map(setTest(set)));
  return members.map((a) =>
    members.map((b) => a === b || a.some((isMember, i) => isMember && b[i])),
  );
}

/** Enough characters to find one that two sets have in common. */
function samplesOf(sets: readonly CharSet[]): number[] {
  const codes = new Set(Array.from(SAMPLES, (char) => char.codePointAt(0) as number));
  for (let code = 0; code < 0x100; code++) {
    codes.add(code);
  }
  const visit = (set: CharSet): void => {
    if (set.op !== 'items') {
      set.parts.forEach(visit);
      return;
    }
    for (const item of set.items) {
      if (typeof item !== 'string') {
        [item[0] - 1, item[0], item[1], item[1] + 1].forEach((code) => codes.add(code));
      }
    }
  };
  sets.forEach(visit);
  return [...codes].filter((code) => code >= 0 && code <= 0x10ffff);
}

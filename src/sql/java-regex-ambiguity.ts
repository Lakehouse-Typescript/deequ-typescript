import type { RegexNode } from './java-regex-nodes.ts';
import {
  type CharSet,
  intersect,
  negate,
  onlyCharacter,
  setOf,
  setSource,
  setTest,
  unite,
} from './java-regex-set.ts';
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
/** Trying a part of a pattern in this many ways is still quick. */
const MOST_WAYS = 256;

const ANY = setOf([0, 0x10ffff]);
const LINE_BREAKS = setOf([0x0a, 0x0d], [0x85, 0x85], [0x2028, 0x2029]);
/** Characters of several kinds, to compare classes like `\p{L}`. */
const SAMPLES = 'ĀāǅλЖжאع٣कあ中한ⅷ²€…\u0301\u2003\u200d\ufffd😀';

/**
 * Tells for which texts a RegExp could need exponential time, or gives undefined if a pattern
 * has none. They can be split into the rounds of a repetition in many ways, as for `(a+)+` or
 * `(\w+\s?)*`, and all of them are tried when the rest of the pattern does not match. Each
 * character at which the pattern has a choice multiplies the ways, so a few of them do no harm.
 */
export function riskyTexts(node: RegexNode): ((text: string) => boolean) | undefined {
  const choices = choicesOf(node);
  if (choices.length === 0) {
    return undefined;
  }
  const chars = choices.map((choice) => choice.chars).reduce(unite);
  const ways = Math.max(...choices.map((choice) => choice.ways));
  const count = Math.floor(Math.log(MOST_WAYS) / Math.log(ways)) + 1;
  const only = onlyCharacter(chars);
  if (only !== undefined) {
    return (text) => hasOften(text, only, count);
  }
  const { source, isNested } = setSource(chars);
  const others = setSource(negate(chars)).source;
  const regex = new RegExp(`^(?:${others}*${source}){${count}}`, isNested ? 'v' : 'u');
  return (text) => regex.test(text);
}

function hasOften(text: string, char: string, count: number): boolean {
  let at = -1;
  for (let found = 0; found < count; found++) {
    at = text.indexOf(char, at + 1);
    if (at < 0) {
      return false;
    }
  }
  return true;
}

/** Characters for which a repetition can go on in several ways, and the largest number of them. */
interface Choice {
  readonly chars: CharSet;
  readonly ways: number;
}

function choicesOf(node: RegexNode): Choice[] {
  const inside = partsOf(node).flatMap(choicesOf);
  return node.kind === 'repeat' ? [...choicesOfRounds(node), ...inside] : inside;
}

function choicesOfRounds(repeat: Repeat): readonly Choice[] {
  const { body, min, max, mode } = repeat;
  if (max <= MANY_ROUNDS || mode === 'possessive' || extentOf(body).isFixed) {
    return [];
  }
  if (min > MANY_ROUNDS && extentOf(body).min === 0) {
    return [{ chars: ANY, ways: MOST_WAYS }];
  }
  const rounds = new Rounds(repeat);
  return rounds.areAmbiguous ? rounds.choices : [];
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
  /** The places that can come after each place, and in how many ways they do. */
  readonly #following: Map<number, number>[] = [];
  readonly #sets: CharSet[] = [];
  readonly #numbers = new Map<string, number>();
  /** Whether one place can come after another in two ways, as in `(a+)+`. */
  #hasSameWays = false;
  readonly #overlaps: readonly (readonly boolean[])[];

  constructor(repeat: Repeat) {
    this.#loop(this.#add(repeat.body));
    this.#overlaps = overlapsOf(this.#sets);
  }

  /** Whether two ways through the rounds match the same text and end in the same place. */
  get areAmbiguous(): boolean {
    if (this.#hasSameWays) {
      return true;
    }
    const count = this.#setAt.length;
    const seen = new Set<number>();
    const pairs: [number, number][] = this.#setAt.map((_, place) => [place, place]);
    let effort = 0;
    for (const [a, b] of pairs) {
      effort += this.#following[a].size * this.#following[b].size;
      if (effort > MOST_EFFORT) {
        return false;
      }
      for (const x of this.#following[a].keys()) {
        for (const y of this.#following[b].keys()) {
          if (x === y && a !== b) {
            return true;
          }
          const key = Math.min(x, y) * count + Math.max(x, y);
          if (x !== y && this.#overlap(x, y) && !seen.has(key)) {
            seen.add(key);
            pairs.push([x, y]);
          }
        }
      }
    }
    return false;
  }

  #overlap(x: number, y: number): boolean {
    return this.#overlaps[this.#setAt[x]]?.[this.#setAt[y]] ?? false;
  }

  /** Where one character leads to several places, or to one of them in several ways. */
  get choices(): readonly Choice[] {
    const found = new Map<string, Choice>();
    let effort = 0;
    for (const following of this.#following) {
      const places = [...following];
      const ways = places.reduce((sum, [, count]) => sum + count, 0);
      effort += places.length ** 2;
      if (effort > MOST_EFFORT) {
        return [{ chars: ANY, ways: MOST_WAYS }];
      }
      for (const [i, [x, count]] of places.entries()) {
        for (const [y] of places.slice(count > 1 ? i : i + 1)) {
          const key = [this.#setAt[x], this.#setAt[y]].sort().join();
          if ((x === y || this.#overlap(x, y)) && ways > (found.get(key)?.ways ?? 0)) {
            const [a, b] = [x, y].map((place) => this.#sets[this.#setAt[place]] ?? ANY);
            found.set(key, { chars: a === b ? a : intersect(a, b), ways });
          }
        }
      }
    }
    return [...found.values()];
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
    const place = this.#following.push(new Map()) - 1;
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
        const ways = (this.#following[place].get(next) ?? 0) + 1;
        this.#hasSameWays ||= ways > 1;
        this.#following[place].set(next, ways);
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

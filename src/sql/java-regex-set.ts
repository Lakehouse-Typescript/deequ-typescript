import { charactersWithCase, toLowerCode, toUpperCode } from './java-char.ts';

/** A range of code points, or a JavaScript property escape such as `\p{Lu}`. */
export type SetItem = readonly [number, number] | string;

/** A set of characters, as a character class of a pattern describes it. */
export type CharSet =
  | { readonly op: 'items'; readonly items: readonly SetItem[]; readonly negated: boolean }
  | {
      readonly op: 'or' | 'and';
      readonly parts: readonly [CharSet, CharSet];
      readonly negated: boolean;
    };

const LAST_CODE = 0x10ffff;

export function setOf(...items: readonly SetItem[]): CharSet {
  return { op: 'items', items, negated: false };
}

/** The characters from a text of ranges such as `azAZ`. */
export function ranges(pairs: string): readonly SetItem[] {
  const codes = Array.from(pairs, (char) => char.codePointAt(0) as number);
  return codes.flatMap((code, i): SetItem[] => (i % 2 === 0 ? [[code, codes[i + 1]]] : []));
}

export function negate(set: CharSet): CharSet {
  return { ...set, negated: !set.negated };
}

type Range = readonly [number, number];

function invertRanges(items: readonly Range[]): Range[] {
  const result: Range[] = [];
  let next = 0;
  for (const [low, high] of [...items].sort((a, b) => a[0] - b[0])) {
    if (low > next) {
      result.push([next, low - 1]);
    }
    next = Math.max(next, high + 1);
  }
  if (next <= LAST_CODE) {
    result.push([next, LAST_CODE]);
  }
  return result;
}

function areRanges(items: readonly SetItem[] | undefined): items is readonly Range[] {
  return items?.every((item) => typeof item !== 'string') ?? false;
}

/** The items of a set without negation, if it can be written that way. */
function plainItems(set: CharSet): readonly SetItem[] | undefined {
  if (set.op !== 'items') {
    return undefined;
  }
  if (!set.negated) {
    return set.items;
  }
  const { items } = set;
  if (areRanges(items)) {
    return invertRanges(items);
  }
  const [only] = items;
  return items.length === 1 && typeof only === 'string'
    ? [`\\${only[1] === 'p' ? 'P' : 'p'}${only.slice(2)}`]
    : undefined;
}

export function unite(a: CharSet, b: CharSet): CharSet {
  const x = plainItems(a);
  const y = plainItems(b);
  return x && y ? setOf(...x, ...y) : { op: 'or', parts: [a, b], negated: false };
}

export function intersect(a: CharSet, b: CharSet): CharSet {
  const x = plainItems(a);
  const y = plainItems(b);
  return areRanges(x) && areRanges(y)
    ? setOf(...invertRanges([...invertRanges(x), ...invertRanges(y)]))
    : { op: 'and', parts: [a, b], negated: false };
}

/** The character of a set that has no other one. */
export function onlyCharacter(set: CharSet): string | undefined {
  const [first, ...others] = plainItems(set) ?? [];
  return others.length === 0 && Array.isArray(first) && first[0] === first[1]
    ? String.fromCodePoint(first[0])
    : undefined;
}

function codeSource(code: number): string {
  const isPlain =
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a);
  return isPlain ? String.fromCharCode(code) : `\\u{${code.toString(16)}}`;
}

/** The JavaScript character class for a set, and whether it needs the `v` flag. */
export function setSource(set: CharSet): { readonly source: string; readonly isNested: boolean } {
  if (set.op !== 'items') {
    const [a, b] = set.parts.map((part) => setSource(part).source);
    return {
      source: `[${set.negated ? '^' : ''}${a}${set.op === 'and' ? '&&' : ''}${b}]`,
      isNested: true,
    };
  }
  const items = set.items.map((item) =>
    typeof item === 'string'
      ? item
      : item[0] === item[1]
        ? codeSource(item[0])
        : `${codeSource(item[0])}-${codeSource(item[1])}`,
  );
  return { source: `[${set.negated ? '^' : ''}${items.join('')}]`, isNested: false };
}

/** Tells whether a character belongs to a set. */
export function setTest(set: CharSet): (code: number) => boolean {
  const { source, isNested } = setSource(set);
  const regex = new RegExp(source, isNested ? 'v' : 'u');
  const test = (code: number): boolean => regex.test(String.fromCodePoint(code));
  // What is known about the first characters: 0 for nothing, 1 for no and 2 for yes.
  const known = new Uint8Array(0x100);
  const others = new Map<number, boolean>();
  return (code) => {
    if (code < known.length) {
      known[code] ||= test(code) ? 2 : 1;
      return known[code] === 2;
    }
    let result = others.get(code);
    if (result === undefined) {
      result = test(code);
      others.set(code, result);
    }
    return result;
  };
}

/** How upper and lower case letters are treated: apart, equal in ASCII, or equal everywhere. */
export type CaseFolding = 'none' | 'ascii' | 'unicode';

function isLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function foldCode(code: number): number {
  return toLowerCode(toUpperCode(code));
}

interface CasedLetter {
  readonly code: number;
  readonly upper: number;
  readonly folded: number;
}

let casedLetters: readonly CasedLetter[] | undefined;
let lettersByFold: ReadonlyMap<number, readonly CasedLetter[]> | undefined;

/** All letters with another case, listed once on first use. */
function lettersWithCase(): readonly CasedLetter[] {
  casedLetters ??= charactersWithCase().map((code) => {
    return { code, upper: toUpperCode(code), folded: foldCode(code) };
  });
  return casedLetters;
}

/** One character together with those that differ from it only in case. */
export function singleSet(code: number, folding: CaseFolding): CharSet {
  if (folding === 'none' || (folding === 'ascii' && !isLetter(code))) {
    return setOf([code, code]);
  }
  if (folding === 'ascii') {
    const lower = code | 0x20;
    return setOf([lower - 32, lower - 32], [lower, lower]);
  }
  lettersByFold ??= Map.groupBy(lettersWithCase(), (letter) => letter.folded);
  const folded = foldCode(code);
  const same = lettersByFold.get(folded)?.map((letter) => letter.code) ?? [];
  return setOf(...[...new Set([folded, ...same])].map((other): SetItem => [other, other]));
}

/** A range of characters together with those that differ from one in it only in case. */
export function rangeSet(low: number, high: number, folding: CaseFolding): CharSet {
  const items: SetItem[] = [[low, high]];
  const isInside = (code: number) => code >= low && code <= high;
  if (folding === 'ascii') {
    for (let code = 0x41; code <= 0x7a; code++) {
      if (isLetter(code) && !isInside(code) && isInside(code ^ 0x20)) {
        items.push([code, code]);
      }
    }
  } else if (folding === 'unicode') {
    for (const { code, upper, folded } of lettersWithCase()) {
      if (!isInside(code) && (isInside(upper) || isInside(folded))) {
        items.push([code, code]);
      }
    }
  }
  return setOf(...items);
}

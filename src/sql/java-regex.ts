import { SqlError } from '../errors.ts';
import { JavaMatcher } from './java-regex-matcher.ts';
import type { ParsedRegex } from './java-regex-nodes.ts';
import { parseJavaRegex } from './java-regex-parser.ts';
import { type Translation, translateRegex } from './java-regex-translator.ts';

/** One match; `group(n)` is undefined for a group that did not take part. */
export interface JavaMatch {
  readonly start: number;
  readonly end: number;
  group(index: number): string | undefined;
}

/**
 * A java.util.regex pattern that gives the same matches and groups as in Java. Most patterns run
 * as a RegExp; the few that JavaScript treats differently run in a slower matcher.
 */
export class JavaRegex {
  readonly source: string;
  readonly groupCount: number;
  /** The numbers of the named groups. */
  readonly groupNames: ReadonlyMap<string, number>;
  readonly #parsed: ParsedRegex;
  readonly #translation: Translation;
  readonly #test: RegExp | undefined;
  readonly #find: RegExp | undefined;
  readonly #groupsAreSame: boolean;
  #matcher: JavaMatcher | undefined;

  /** `flags` are letters as in `(?i)`: any of `dimsuxU`. */
  constructor(source: string, flags = '') {
    this.source = source;
    this.#parsed = parseJavaRegex(source, flags);
    this.groupCount = this.#parsed.groupCount;
    this.groupNames = this.#parsed.names;
    const translation = translateRegex(this.#parsed);
    this.#translation = translation;
    const { fidelity, startsAtLastMatch } = translation;
    if (fidelity !== 'none') {
      this.#test = this.#compile(startsAtLastMatch ? `^(?:${translation.source})` : undefined);
    }
    if (fidelity === 'matches' || fidelity === 'groups') {
      this.#find = this.#compile(undefined, startsAtLastMatch ? 'y' : 'g');
    }
    this.#groupsAreSame = fidelity === 'groups';
  }

  #compile(source = this.#translation.source, flags = ''): RegExp {
    try {
      return new RegExp(source, flags + this.#translation.flags);
    } catch (error) {
      throw new SqlError(`The regular expression '${this.source}' is not supported`, {
        cause: error,
      });
    }
  }

  /** Whether the pattern matches anywhere in a text. */
  test(text: string): boolean {
    return this.#test ? this.#test.test(text) : this.#findSlowly(text, 0, 0) !== undefined;
  }

  /** The RegExp behind {@link test}, if there is one. */
  get tester(): RegExp | undefined {
    return this.#test;
  }

  /**
   * The next match from an index on. `usesGroups` tells whether groups will be asked for;
   * `previousEnd` is where the match before ended, for `\G`.
   */
  find(text: string, from = 0, usesGroups = true, previousEnd = from): JavaMatch | undefined {
    const regex = this.#find;
    if (!regex || (usesGroups && !this.#groupsAreSame && this.groupCount > 0)) {
      return this.#findSlowly(text, from, previousEnd);
    }
    if (regex.sticky && from !== previousEnd) {
      return undefined;
    }
    regex.lastIndex = from;
    const found = regex.exec(text);
    if (!found) {
      return undefined;
    }
    const { groups } = this.#translation;
    return {
      start: found.index,
      end: found.index + found[0].length,
      group: (index) => found[groups[index]],
    };
  }

  #findSlowly(text: string, from: number, previousEnd: number): JavaMatch | undefined {
    this.#matcher ??= new JavaMatcher(this.#parsed);
    let groups: Int32Array | undefined;
    try {
      groups = this.#matcher.find(text, from, previousEnd);
    } catch (error) {
      if (error instanceof RangeError) {
        throw new SqlError(`A text is too long for the regular expression '${this.source}'`, {
          cause: error,
        });
      }
      throw error;
    }
    if (!groups) {
      return undefined;
    }
    const found = groups;
    return {
      start: found[0],
      end: found[1],
      group: (index) =>
        found[2 * index] < 0 ? undefined : text.slice(found[2 * index], found[2 * index + 1]),
    };
  }

  /** All matches from left to right. */
  *matches(text: string, usesGroups = true): Generator<JavaMatch> {
    let from = 0;
    let previousEnd = 0;
    while (from <= text.length) {
      const match = this.find(text, from, usesGroups, previousEnd);
      if (!match) {
        return;
      }
      yield match;
      previousEnd = match.end;
      from = match.end;
      if (match.start === match.end) {
        from += (text.codePointAt(from) ?? 0) > 0xffff ? 2 : 1;
      }
    }
  }

  /** Replaces every match; `$1`, `${name}` and `\` in the replacement mean what they do in Java. */
  replaceAll(text: string, replacement: JavaReplacement): string {
    let result = '';
    let last = 0;
    for (const match of this.matches(text, replacement.usesGroups)) {
      result += text.slice(last, match.start) + replacement.expand(match);
      last = match.end;
    }
    return last === 0 && result === '' ? text : result + text.slice(last);
  }
}

/** The replacement text of `Matcher.replaceAll`, read once. */
export class JavaReplacement {
  /** Texts and the numbers of groups in turn. */
  readonly #parts: (string | number)[] = [];
  /** Java complains only when there is something to replace. */
  readonly #error: string | undefined;

  constructor(text: string, regex: JavaRegex) {
    let literal = '';
    let at = 0;
    while (at < text.length && this.#error === undefined) {
      const char = text[at++];
      if (char === '\\') {
        if (at === text.length) {
          this.#error = 'ends with a backslash';
        }
        literal += text[at++];
      } else if (char === '$') {
        const reference = groupReference(text, at, regex);
        if (typeof reference === 'string') {
          this.#error = reference;
        } else {
          this.#parts.push(literal, reference.group);
          literal = '';
          at = reference.end;
        }
      } else {
        literal += char;
      }
    }
    this.#parts.push(literal);
  }

  get usesGroups(): boolean {
    return this.#parts.some((part) => typeof part === 'number' && part > 0);
  }

  expand(match: JavaMatch): string {
    if (this.#error !== undefined) {
      throw new SqlError(`The replacement of a regular expression ${this.#error}`);
    }
    let result = '';
    for (const part of this.#parts) {
      result += typeof part === 'string' ? part : (match.group(part) ?? '');
    }
    return result;
  }
}

function groupReference(
  text: string,
  at: number,
  { groupCount, groupNames }: JavaRegex,
): { group: number; end: number } | string {
  const name = /^\{([A-Za-z][A-Za-z0-9]*)\}/.exec(text.slice(at));
  if (name) {
    const group = groupNames.get(name[1]);
    return group === undefined
      ? `refers to an unknown group '${name[1]}'`
      : { group, end: at + name[0].length };
  }
  const digits = /^\d+/.exec(text.slice(at))?.[0] ?? '';
  if (digits === '') {
    return "has a '$' without the number of a group";
  }
  let length = 1;
  while (length < digits.length && Number(digits.slice(0, length + 1)) <= groupCount) {
    length++;
  }
  const group = Number(digits.slice(0, length));
  return group > groupCount ? `refers to group ${group}` : { group, end: at + length };
}

/**
 * Compiles a java.util.regex pattern to a RegExp for `test()`. Its groups can have other numbers
 * than in the pattern; use {@link JavaRegex} where groups, positions or replacements matter.
 */
export function compileJavaRegex(pattern: string, flags = ''): RegExp {
  const { tester } = new JavaRegex(pattern, flags);
  if (!tester) {
    throw new SqlError(`The regular expression '${pattern}' has no JavaScript form`);
  }
  return tester;
}

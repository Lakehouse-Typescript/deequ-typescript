import { SqlError } from '../errors.ts';
import { riskyTexts } from './java-regex-ambiguity.ts';
import { JavaMatcher } from './java-regex-matcher.ts';
import type { ParsedRegex } from './java-regex-nodes.ts';
import { parseJavaRegex } from './java-regex-parser.ts';
import { hasReference } from './java-regex-study.ts';
import { type Translation, translateRegex } from './java-regex-translator.ts';

/** One match; `group(n)` is undefined for a group that did not take part. */
export interface JavaMatch {
  readonly start: number;
  readonly end: number;
  group(index: number): string | undefined;
}

/**
 * A java.util.regex pattern that gives the same matches and groups as in Java. Most patterns run
 * as a RegExp; those that JavaScript treats differently or could spend forever on run in a slower
 * matcher.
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
  /** Tells for which texts a RegExp could take forever. */
  readonly #risky: ((text: string) => boolean) | undefined;
  /** What is known about the last text, as all of its matches are often asked for. */
  #checked = { text: '', isRisky: false };
  #matcher: JavaMatcher | undefined;

  constructor(source: string) {
    this.source = source;
    this.#parsed = parseJavaRegex(source);
    const { root, groupCount, names } = this.#parsed;
    this.groupCount = groupCount;
    this.groupNames = names;
    this.#translation = translateRegex(this.#parsed);
    const translation = this.#translation;
    const { startsAtLastMatch } = translation;
    const { fidelity } = translation;
    if (fidelity !== 'none') {
      // With references the matcher is not faster, as it has to try everything too.
      this.#risky = hasReference(root) ? undefined : riskyTexts(root);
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
    return this.#test && !this.#isRisky(text)
      ? this.#test.test(text)
      : this.#findSlowly(text, 0, 0) !== undefined;
  }

  #isRisky(text: string): boolean {
    if (this.#risky && text !== this.#checked.text) {
      this.#checked = { text, isRisky: this.#risky(text) };
    }
    return this.#checked.isRisky;
  }

  /**
   * The next match from an index on. `usesGroups` tells whether groups will be asked for;
   * `previousEnd` is where the match before ended, for `\G`.
   */
  find(text: string, from = 0, usesGroups = true, previousEnd = from): JavaMatch | undefined {
    const regex = this.#find;
    const isSlow = !regex || (usesGroups && !this.#groupsAreSame && this.groupCount > 0);
    if (isSlow || this.#isRisky(text) || isInsidePair(text, from)) {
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
    const groups = this.#matcher.find(text, from, previousEnd);
    if (!groups) {
      return undefined;
    }
    return {
      start: groups[0],
      end: groups[1],
      group: (index) =>
        groups[2 * index] < 0 ? undefined : text.slice(groups[2 * index], groups[2 * index + 1]),
    };
  }

  /**
   * All matches from left to right. Java finds an empty match even between the two halves of a
   * character beyond 16 bits; `keepsPairs` leaves those out.
   */
  *matches(text: string, usesGroups = true, keepsPairs = false): Generator<JavaMatch> {
    let from = 0;
    let previousEnd = 0;
    while (from <= text.length) {
      const match = this.find(text, from, usesGroups, previousEnd);
      if (!match) {
        return;
      }
      const isEmpty = match.start === match.end;
      if (!(isEmpty && keepsPairs && isInsidePair(text, match.start))) {
        yield match;
      }
      previousEnd = match.end;
      from = isEmpty ? match.end + 1 : match.end;
    }
  }

  /** Replaces every match; `$1`, `${name}` and `\` in the replacement mean what they do in Java. */
  replaceAll(text: string, replacement: JavaReplacement): string {
    let result = '';
    let last = 0;
    // Java would put a replacement between the halves of a character and so destroy it.
    for (const match of this.matches(text, replacement.usesGroups, true)) {
      result += text.slice(last, match.start) + replacement.expand(match);
      last = match.end;
    }
    return last === 0 && result === '' ? text : result + text.slice(last);
  }
}

function isInsidePair(text: string, at: number): boolean {
  return (text.charCodeAt(at) & 0xfc00) === 0xdc00 && (text.charCodeAt(at - 1) & 0xfc00) === 0xd800;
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

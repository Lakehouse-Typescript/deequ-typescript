import { toLowerCode, toUpperCode } from './java-char.ts';
import type { Anchor, ParsedRegex, RegexNode } from './java-regex-nodes.ts';
import { type CaseFolding, setTest } from './java-regex-set.ts';
import { extentOf, isGroup } from './java-regex-study.ts';

/** Tries to match the rest of the pattern at an index. */
type Step = (at: number) => boolean;

type Repeat = Extract<RegexNode, { kind: 'repeat' }>;

const WORD = /\w/;
const UNICODE_WORD = /[\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\p{Join_Control}]/u;
const MARK = /\p{Mn}/u;
const LETTER_OR_DIGIT = /[\p{L}\p{Nd}]/u;

/**
 * Runs a pattern step by step the way java.util.regex does. It is slower than a RegExp and serves
 * patterns whose groups a RegExp would fill differently, as in `(?:(a)|b)*`.
 */
export class JavaMatcher {
  readonly #root: Step;
  /** The start and end of every group; -1 for one that did not take part. */
  readonly #groups: Int32Array;
  #text = '';
  /** Where the part that was matched last on its own ends. */
  #last = 0;
  #lastMatchEnd = 0;
  #behindEnd = 0;

  constructor(parsed: ParsedRegex) {
    this.#groups = new Int32Array(2 * (parsed.groupCount + 1));
    this.#root = this.#build(parsed.root, this.#accept);
  }

  /** The start and end of every group of the next match, or undefined if there is none. */
  find(text: string, from: number, lastMatchEnd: number): Int32Array | undefined {
    this.#text = text;
    this.#lastMatchEnd = lastMatchEnd;
    this.#groups.fill(-1);
    for (let at = from; at <= text.length; at++) {
      if (this.#root(at)) {
        this.#groups[0] = at;
        this.#groups[1] = this.#last;
        return this.#groups.slice();
      }
    }
    return undefined;
  }

  readonly #accept: Step = (at) => {
    this.#last = at;
    return true;
  };

  #build(node: RegexNode, next: Step): Step {
    switch (node.kind) {
      case 'set': {
        const test = setTest(node.set);
        return (at) => {
          const code = this.#text.codePointAt(at);
          return code !== undefined && test(code) && next(at + (code > 0xffff ? 2 : 1));
        };
      }
      case 'line-break':
        return (at) => this.#lineBreak(at, next);
      case 'sequence':
        return node.items.reduceRight<Step>((rest, item) => this.#build(item, rest), next);
      case 'choice': {
        const options = node.options.map((option) => this.#build(option, next));
        return (at) => options.some((option) => option(at));
      }
      case 'group':
        return this.#group(node.index, node.body, next);
      case 'atomic': {
        const body = this.#build(node.body, this.#accept);
        return (at) => body(at) && next(this.#last);
      }
      case 'look':
        return this.#look(node, next);
      case 'reference':
        return this.#reference(node.group, node.folding, next);
      case 'anchor': {
        const { anchor, isNegated } = node;
        return (at) => this.#holds(anchor, at) !== isNegated && next(at);
      }
      default:
        return this.#repeat(node, next);
    }
  }

  #lineBreak(at: number, next: Step): boolean {
    const code = this.#text.charCodeAt(at);
    if (code === 0x0d) {
      return (this.#text.charCodeAt(at + 1) === 0x0a && next(at + 2)) || next(at + 1);
    }
    const isBreak =
      (code >= 0x0a && code <= 0x0c) || code === 0x85 || code === 0x2028 || code === 0x2029;
    return isBreak && next(at + 1);
  }

  #group(index: number | undefined, body: RegexNode, next: Step): Step {
    if (index === undefined) {
      return this.#build(body, next);
    }
    const groups = this.#groups;
    let start = -1;
    const tail: Step = (at) => {
      const [savedStart, savedEnd] = [groups[2 * index], groups[2 * index + 1]];
      groups[2 * index] = start;
      groups[2 * index + 1] = at;
      if (next(at)) {
        return true;
      }
      groups[2 * index] = savedStart;
      groups[2 * index + 1] = savedEnd;
      return false;
    };
    const step = this.#build(body, tail);
    return (at) => {
      const saved = start;
      start = at;
      const matched = step(at);
      start = saved;
      return matched;
    };
  }

  #look(node: Extract<RegexNode, { kind: 'look' }>, next: Step): Step {
    if (!node.isBehind) {
      const body = this.#build(node.body, this.#accept);
      return (at) => body(at) !== node.isNegated && next(at);
    }
    const body = this.#build(node.body, (at) => at === this.#behindEnd);
    const { min, max } = extentOf(node.body);
    return (at) => {
      const saved = this.#behindEnd;
      this.#behindEnd = at;
      const first = Math.max(0, (at - max) | 0);
      let matched = false;
      for (let start = at - min; !matched && start >= first; start--) {
        matched = body(start);
      }
      this.#behindEnd = saved;
      return matched !== node.isNegated && next(at);
    };
  }

  #reference(group: number, folding: CaseFolding, next: Step): Step {
    const groups = this.#groups;
    return (at) => {
      const start = groups[2 * group] ?? -1;
      if (start < 0) {
        return false;
      }
      const wanted = this.#text.slice(start, groups[2 * group + 1]);
      const found = this.#text.slice(at, at + wanted.length);
      return (found === wanted || isSameText(found, wanted, folding)) && next(at + wanted.length);
    };
  }

  #repeat(node: Repeat, next: Step): Step {
    const { body, min, max, mode } = node;
    if (isGroup(body) && mode !== 'possessive') {
      if (min === 0 && max === 1) {
        const step = this.#build(body, next);
        return mode === 'greedy' ? (at) => step(at) || next(at) : (at) => next(at) || step(at);
      }
      return body.kind === 'group' && extentOf(body).isFixed
        ? this.#repeatFixedGroup(node, body.index, body.body, next)
        : this.#repeatGroup(node, next);
    }
    const atom = this.#build(body, this.#accept);
    return (at) => {
      let end = at;
      for (let count = 0; count < min; count++) {
        if (!atom(end)) {
          return false;
        }
        end = this.#last;
      }
      if (mode === 'possessive') {
        for (let count = min; count < max && atom(end) && this.#last !== end; count++) {
          end = this.#last;
        }
        return next(end);
      }
      return mode === 'greedy'
        ? this.#greedy(atom, next, end, max - min)
        : this.#lazy(atom, next, end, max - min);
    };
  }

  #greedy(atom: Step, next: Step, start: number, limit: number): boolean {
    const ends = [start];
    let end = start;
    while (ends.length <= limit && atom(end) && this.#last !== end) {
      end = this.#last;
      ends.push(end);
    }
    for (let i = ends.length - 1; i >= 0; i--) {
      if (next(ends[i])) {
        return true;
      }
    }
    return false;
  }

  #lazy(atom: Step, next: Step, start: number, limit: number): boolean {
    let end = start;
    for (let count = 0; ; count++) {
      if (next(end)) {
        return true;
      }
      if (count >= limit || !atom(end) || this.#last === end) {
        return false;
      }
      end = this.#last;
    }
  }

  /** A repeated group with several ways to match, which can be taken back one by one. */
  #repeatGroup({ body, min, max, mode }: Repeat, next: Step): Step {
    let count = 0;
    let start = -1;
    const enter: Step = (at) => {
      const saved = start;
      start = at;
      const matched = step(at);
      start = saved;
      return matched;
    };
    const again = (at: number): boolean => {
      count++;
      const matched = enter(at);
      if (!matched) {
        count--;
      }
      return matched;
    };
    // An empty round ends the repetition.
    const loop: Step = (at) => {
      if (at === start || count >= max) {
        return next(at);
      }
      if (count < min) {
        return again(at);
      }
      return mode === 'greedy' ? again(at) || next(at) : next(at) || again(at);
    };
    const step = this.#build(body, loop);
    return (at) => {
      const saved = count;
      count = 1;
      let matched: boolean;
      if (min > 0) {
        matched = enter(at);
      } else if (mode === 'greedy') {
        matched = (max > 0 && enter(at)) || next(at);
      } else {
        matched = next(at) || (max > 0 && enter(at));
      }
      count = saved;
      return matched;
    };
  }

  /** A repeated group that always matches in one way. Groups inside it are not set back. */
  #repeatFixedGroup(
    { min, max, mode }: Repeat,
    index: number | undefined,
    body: RegexNode,
    next: Step,
  ): Step {
    const groups = this.#groups;
    const atom = this.#build(body, this.#accept);
    const set = (start: number, end: number): void => {
      if (index !== undefined) {
        groups[2 * index] = start;
        groups[2 * index + 1] = end;
      }
    };
    const restoring = (run: () => boolean): boolean => {
      if (index === undefined) {
        return run();
      }
      const [start, end] = [groups[2 * index], groups[2 * index + 1]];
      if (run()) {
        return true;
      }
      set(start, end);
      return false;
    };
    const greedy = (from: number, done: number): boolean => {
      const saved = index === undefined ? [] : [groups[2 * index], groups[2 * index + 1]];
      let at = from;
      let count = done;
      if (count < max && atom(at)) {
        const size = this.#last - at;
        set(at, at + size);
        at += size;
        if (size > 0) {
          count++;
          while (count < max && atom(at)) {
            if (this.#last !== at + size) {
              if (greedy(at, count)) {
                return true;
              }
              break;
            }
            set(at, at + size);
            at += size;
            count++;
          }
          for (; count > done; count--) {
            if (next(at)) {
              set(at - size, at);
              return true;
            }
            at -= size;
            set(at - size, at);
          }
        }
      }
      if (saved.length > 0) {
        set(saved[0], saved[1]);
      }
      return next(at);
    };
    const lazy = (from: number, done: number): boolean => {
      let at = from;
      for (let count = done; ; count++) {
        if (next(at)) {
          return true;
        }
        if (count >= max || !atom(at) || this.#last === at) {
          return false;
        }
        set(at, this.#last);
        at = this.#last;
      }
    };
    return (from) =>
      restoring(() => {
        let at = from;
        for (let count = 0; count < min; count++) {
          if (!atom(at)) {
            return false;
          }
          set(at, this.#last);
          at = this.#last;
        }
        return mode === 'greedy' ? greedy(at, min) : lazy(at, min);
      });
  }

  #holds(anchor: Anchor, at: number): boolean {
    const text = this.#text;
    const { length } = text;
    switch (anchor) {
      case 'text-start':
        return at === 0;
      case 'text-end':
        return at === length;
      case 'last-match':
        return at === this.#lastMatchEnd;
      case 'line-start':
        return (
          at < length &&
          (at === 0 || (isLineEnd(text, at - 1) && !(text[at - 1] === '\r' && text[at] === '\n')))
        );
      case 'unix-line-start':
        return at < length && (at === 0 || text[at - 1] === '\n');
      case 'line-end':
        return at === length || (isLineEnd(text, at) && !isInsideBreak(text, at));
      case 'unix-line-end':
        return at === length || text[at] === '\n';
      case 'last-line-end':
        return (
          at === length ||
          (at === length - 1 && isLineEnd(text, at) && !isInsideBreak(text, at)) ||
          (at === length - 2 && text.endsWith('\r\n'))
        );
      case 'unix-last-line-end':
        return at === length || (at === length - 1 && text[at] === '\n');
      case 'word-boundary':
        return isWordAt(text, at - 1, WORD) !== isWordAt(text, at, WORD);
      default:
        return isWordAt(text, at - 1, UNICODE_WORD) !== isWordAt(text, at, UNICODE_WORD);
    }
  }
}

function isLineEnd(text: string, at: number): boolean {
  const code = text.charCodeAt(at);
  return code === 0x0a || code === 0x0d || code === 0x85 || (code | 1) === 0x2029;
}

function isInsideBreak(text: string, at: number): boolean {
  return text[at] === '\n' && text[at - 1] === '\r';
}

/** Whether a character belongs to a word; marks belong to the letter they follow. */
function isWordAt(text: string, at: number, word: RegExp): boolean {
  if (at < 0 || at >= text.length) {
    return false;
  }
  const char = characterAt(text, at);
  if (word.test(char)) {
    return true;
  }
  if (!MARK.test(char)) {
    return false;
  }
  let base = at;
  while (base >= 0 && MARK.test(characterAt(text, base))) {
    base -= characterAt(text, base).length;
  }
  return base >= 0 && LETTER_OR_DIGIT.test(characterAt(text, base));
}

/** The character that the code unit at an index belongs to. */
function characterAt(text: string, at: number): string {
  const isTrail = at > 0 && (text.charCodeAt(at) & 0xfc00) === 0xdc00;
  return String.fromCodePoint(text.codePointAt(isTrail ? at - 1 : at) as number);
}

function isSameText(a: string, b: string, folding: CaseFolding): boolean {
  if (folding === 'none' || a.length !== b.length) {
    return false;
  }
  const x = Array.from(a, (char) => char.codePointAt(0) as number);
  const y = Array.from(b, (char) => char.codePointAt(0) as number);
  const fold = (code: number): number =>
    folding === 'unicode' ? toLowerCode(toUpperCode(code)) : code < 0x80 ? toLowerCode(code) : code;
  return x.length === y.length && x.every((code, i) => fold(code) === fold(y[i]));
}

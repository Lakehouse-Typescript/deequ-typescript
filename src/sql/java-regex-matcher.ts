import { toLowerCode, toUpperCode } from './java-char.ts';
import { type Anchor, NO_LIMIT, type ParsedRegex, type RegexNode } from './java-regex-nodes.ts';
import { type CaseFolding, setTest } from './java-regex-set.ts';
import { extentOf, hasReference, isGroup } from './java-regex-study.ts';

/**
 * Tries one step of a pattern at a place in the text and gives the place where the next step
 * starts, or FAILED.
 */
type Step = (at: number) => number;

type Repeat = Extract<RegexNode, { kind: 'repeat' }>;

/** A repetition whose rounds are counted. */
interface Loop {
  readonly min: number;
  readonly max: number;
  /** The slot with the number of rounds. */
  readonly count: number;
  /** The slot with the place where the current round starts. */
  readonly start: number;
}

const FAILED = -1;
/** The number of the step after the last one. */
const DONE = 0;

/** After this many retries, a step that has failed is not tried again in the same situation. */
const FREE_RETRIES = 500;
const MOST_TRIED = 2 ** 23;

const LINE_BREAK = /[\n-\r\x85\u2028\u2029]/;
const WORD = /\w/;
const UNICODE_WORD = /[\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\p{Join_Control}]/u;
const MARK = /\p{Mn}/u;
const LETTER_OR_DIGIT = /[\p{L}\p{Nd}]/u;

/**
 * Runs a pattern step by step the way java.util.regex does. It is slower than a RegExp and serves
 * patterns whose groups a RegExp would fill differently, as in `(?:(a)|b)*`, and those that can
 * keep a RegExp busy for years, as in `(a+)+b`.
 */
export class JavaMatcher {
  readonly #steps: Step[] = [];
  /** The loops around every step; whether it succeeds can depend on their rounds. */
  readonly #loopsAround: (readonly Loop[])[] = [];
  readonly #root: number;
  readonly #hasReferences: boolean;
  readonly #groupSlots: number;
  /** The start and end of every group, -1 for one that did not take part, and other places. */
  readonly #slots: number[];
  /**
   * How to go on when a step fails, the first way last: the number of another step and its place,
   * or -1 minus the number of a slot and its earlier value.
   */
  readonly #trail: number[] = [];
  #trailSize = 0;
  /** The loops around the part of the pattern that is being built. */
  #loops: readonly Loop[] = [];
  #text = '';
  /** The number of the step to try next. */
  #next = DONE;
  #retries = 0;
  /** Steps that have been tried, each with its place and the state of the loops. */
  #tried: Set<number> | undefined;
  #lastMatchEnd = 0;
  #behindEnd = 0;

  constructor({ root, groupCount }: ParsedRegex) {
    this.#hasReferences = hasReference(root);
    this.#groupSlots = 2 * (groupCount + 1);
    this.#slots = new Array<number>(this.#groupSlots).fill(-1);
    this.#add(() => FAILED);
    this.#root = this.#build(root, DONE);
  }

  /** The start and end of every group of the next match, or undefined if there is none. */
  find(text: string, from: number, lastMatchEnd: number): readonly number[] | undefined {
    this.#text = text;
    this.#lastMatchEnd = lastMatchEnd;
    this.#slots.fill(-1);
    this.#tried = undefined;
    this.#retries = 0;
    for (let at = from; at <= text.length; at++) {
      const end = this.#run(this.#root, at);
      if (end !== FAILED) {
        return [at, end, ...this.#slots.slice(2, this.#groupSlots)];
      }
    }
    return undefined;
  }

  /** Runs from a step to the end of the pattern and gives the end of the match, or FAILED. */
  #run(first: number, from: number): number {
    const base = this.#trailSize;
    this.#next = first;
    let at = from;
    while (this.#next !== DONE) {
      const step = this.#next;
      const isFutile = this.#retries > FREE_RETRIES && this.#wasTried(step, at);
      at = isFutile ? FAILED : this.#steps[step](at);
      if (at === FAILED) {
        at = this.#goBack(base);
        if (at === FAILED) {
          return FAILED;
        }
      }
    }
    this.#trailSize = base;
    return at;
  }

  /** Goes back to the latest place with another way to go on. */
  #goBack(base: number): number {
    const trail = this.#trail;
    while (this.#trailSize > base) {
      const value = trail[--this.#trailSize];
      const target = trail[--this.#trailSize];
      if (target >= 0) {
        this.#retries++;
        this.#next = target;
        return value;
      }
      this.#slots[-1 - target] = value;
    }
    return FAILED;
  }

  /** Whether a step was tried before in the same situation, in which case it failed. */
  #wasTried(step: number, at: number): boolean {
    if (this.#hasReferences) {
      // Then success also depends on what the groups hold.
      return false;
    }
    let key = at;
    for (const { min, max, count, start } of this.#loopsAround[step]) {
      const most = max === NO_LIMIT ? min : max;
      const isEmptyRound = this.#slots[start] === at;
      key = 2 * (key * (most + 1) + Math.min(this.#slots[count], most)) + (isEmptyRound ? 1 : 0);
    }
    key = key * this.#steps.length + step;
    this.#tried ??= new Set();
    if (this.#tried.has(key)) {
      return true;
    }
    if (key <= Number.MAX_SAFE_INTEGER && this.#tried.size < MOST_TRIED) {
      this.#tried.add(key);
    }
    return false;
  }

  /** Runs a part of the pattern that is not taken back once it has matched. */
  #runApart(first: number, at: number): number {
    const tried = this.#tried;
    this.#tried = undefined;
    const end = this.#run(first, at);
    this.#tried = tried;
    return end;
  }

  #goTo(step: number, at: number): number {
    this.#next = step;
    return at;
  }

  /** Notes a step to try if what follows fails. */
  #orElse(step: number, at: number): void {
    this.#trail[this.#trailSize++] = step;
    this.#trail[this.#trailSize++] = at;
  }

  #set(slot: number, value: number): void {
    this.#orElse(-1 - slot, this.#slots[slot]);
    this.#slots[slot] = value;
  }

  #setGroup(group: number, start: number, end: number): void {
    this.#set(2 * group, start);
    this.#set(2 * group + 1, end);
  }

  #newSlot(): number {
    return this.#slots.push(-1) - 1;
  }

  #add(step: Step): number {
    this.#loopsAround.push(this.#loops);
    return this.#steps.push(step) - 1;
  }

  /** Adds the steps for a part of the pattern, followed by step `next`, and gives the first. */
  #build(node: RegexNode, next: number): number {
    switch (node.kind) {
      case 'sequence':
        return node.items.reduceRight((rest, item) => this.#build(item, rest), next);
      case 'choice':
        return node.options
          .map((option) => this.#build(option, next))
          .reduceRight((others, option) => this.#either(option, others));
      case 'line-break':
        return this.#add((at) => {
          if (this.#text.startsWith('\r\n', at)) {
            this.#orElse(next, at + 1);
            return this.#goTo(next, at + 2);
          }
          return LINE_BREAK.test(this.#text.charAt(at)) ? this.#goTo(next, at + 1) : FAILED;
        });
      case 'group':
        return this.#group(node.index, node.body, next);
      case 'repeat':
        return this.#repeat(node, next);
      default: {
        const atom = this.#atom(node);
        return this.#add((at) => this.#goTo(next, atom(at)));
      }
    }
  }

  #either(first: number, second: number): number {
    return this.#add((at) => {
      this.#orElse(second, at);
      return this.#goTo(first, at);
    });
  }

  /** A part of the pattern that matches in one way at most. */
  #atom(node: RegexNode): Step {
    switch (node.kind) {
      case 'set': {
        const test = setTest(node.set);
        return (at) => {
          const code = this.#text.codePointAt(at);
          return code !== undefined && test(code) ? at + (code > 0xffff ? 2 : 1) : FAILED;
        };
      }
      case 'anchor':
        return (at) => (this.#holds(node.anchor, at) === node.isNegated ? FAILED : at);
      case 'reference':
        return (at) => this.#endOfReference(node.group, node.folding, at);
      case 'look': {
        const isFound = node.isBehind ? this.#behind(node.body) : this.#ahead(node.body);
        return (at) => (isFound(at) === node.isNegated ? FAILED : at);
      }
      default: {
        const first = this.#apart(node.kind === 'atomic' ? node.body : node, DONE);
        return (at) => this.#runApart(first, at);
      }
    }
  }

  /** Builds a part of the pattern that does not depend on the loops around it. */
  #apart(node: RegexNode, next: number): number {
    const loops = this.#loops;
    this.#loops = [];
    const first = this.#build(node, next);
    this.#loops = loops;
    return first;
  }

  #ahead(node: RegexNode): (at: number) => boolean {
    const first = this.#apart(node, DONE);
    return (at) => this.#runApart(first, at) !== FAILED;
  }

  #behind(node: RegexNode): (at: number) => boolean {
    const isAtEnd = this.#add((at) => (at === this.#behindEnd ? this.#goTo(DONE, at) : FAILED));
    const first = this.#apart(node, isAtEnd);
    const { min, max } = extentOf(node);
    return (at) => {
      const saved = this.#behindEnd;
      this.#behindEnd = at;
      const least = Math.max(0, (at - max) | 0);
      let start = at - min;
      while (start >= least && this.#runApart(first, start) === FAILED) {
        start--;
      }
      this.#behindEnd = saved;
      return start >= least;
    };
  }

  #endOfReference(group: number, folding: CaseFolding, at: number): number {
    const start = this.#slots[2 * group];
    if (group * 2 >= this.#groupSlots || start < 0) {
      return FAILED;
    }
    const wanted = this.#text.slice(start, this.#slots[2 * group + 1]);
    const found = this.#text.slice(at, at + wanted.length);
    return found === wanted || isSameText(found, wanted, folding) ? at + wanted.length : FAILED;
  }

  #group(index: number | undefined, body: RegexNode, next: number): number {
    if (index === undefined) {
      return this.#build(body, next);
    }
    const start = this.#newSlot();
    const last = this.#add((at) => {
      this.#setGroup(index, this.#slots[start], at);
      return this.#goTo(next, at);
    });
    const first = this.#build(body, last);
    return this.#add((at) => {
      this.#set(start, at);
      return this.#goTo(first, at);
    });
  }

  #repeat(node: Repeat, next: number): number {
    const { body, min, max, mode } = node;
    if (!isGroup(body) || mode === 'possessive') {
      return this.#repeatAtom(node, this.#atom(body), undefined, next);
    }
    if (min === 0 && max === 1) {
      const first = this.#build(body, next);
      return mode === 'greedy' ? this.#either(first, next) : this.#either(next, first);
    }
    return body.kind === 'group' && extentOf(body).isFixed
      ? this.#repeatAtom(node, this.#atom(body.body), body.index, next)
      : this.#repeatGroup(node, next);
  }

  /** Repeats what matches in one way at most; `group` is the one that every round sets. */
  #repeatAtom(
    { min, max, mode }: Repeat,
    atom: Step,
    group: number | undefined,
    next: number,
  ): number {
    const setGroup = (start: number, end: number): void => {
      if (group !== undefined) {
        this.#setGroup(group, start, end);
      }
    };
    /** The rounds that have to be there. */
    const begin: Step = (from) => {
      let at = from;
      for (let count = 0; count < min; count++) {
        const end = atom(at);
        if (end === FAILED) {
          return FAILED;
        }
        setGroup(at, end);
        at = end;
      }
      return at;
    };
    if (mode === 'lazy') {
      return this.#repeatLazily(max - min, begin, atom, setGroup, next);
    }
    return this.#add((from) => {
      let at = begin(from);
      for (let count = min; at !== FAILED && count < max; count++) {
        const end = atom(at);
        if (end === FAILED || end === at) {
          break;
        }
        if (mode === 'greedy') {
          this.#orElse(next, at);
        }
        setGroup(at, end);
        at = end;
      }
      return this.#goTo(next, at);
    });
  }

  #repeatLazily(
    limit: number,
    begin: Step,
    atom: Step,
    setGroup: (start: number, end: number) => void,
    next: number,
  ): number {
    const loop = this.#newLoop(0, limit);
    const loops = this.#loops;
    this.#loops = [...loops, loop];
    const more = this.#add((at) => {
      const count = this.#slots[loop.count];
      const end = count < limit ? atom(at) : FAILED;
      if (end === FAILED || end === at) {
        return FAILED;
      }
      setGroup(at, end);
      if (limit !== NO_LIMIT) {
        this.#set(loop.count, count + 1);
      }
      this.#orElse(more, end);
      return this.#goTo(next, end);
    });
    this.#loops = loops;
    return this.#add((from) => {
      const at = begin(from);
      if (at !== FAILED) {
        this.#set(loop.count, 0);
        this.#orElse(more, at);
      }
      return this.#goTo(next, at);
    });
  }

  /** Repeats a group with several ways to match, which are tried again for every round. */
  #repeatGroup({ body, min, max, mode }: Repeat, next: number): number {
    if (max === 0) {
      return next;
    }
    const loop = this.#newLoop(min, max);
    const loops = this.#loops;
    this.#loops = [...loops, loop];
    const startRound = (at: number, count: number): number => {
      this.#set(loop.count, count);
      this.#set(loop.start, at);
      return this.#goTo(first, at);
    };
    const again = this.#add((at) => startRound(at, this.#slots[loop.count] + 1));
    const last = this.#add((at) => {
      const count = this.#slots[loop.count];
      // An empty round ends the repetition.
      if (at === this.#slots[loop.start] || count >= max) {
        return this.#goTo(next, at);
      }
      if (count < min) {
        return this.#goTo(again, at);
      }
      this.#orElse(mode === 'greedy' ? next : again, at);
      return this.#goTo(mode === 'greedy' ? again : next, at);
    });
    const first = this.#build(body, last);
    this.#loops = loops;
    const start = this.#add((at) => startRound(at, 1));
    if (min > 0) {
      return start;
    }
    return mode === 'greedy' ? this.#either(start, next) : this.#either(next, start);
  }

  #newLoop(min: number, max: number): Loop {
    return { min, max, count: this.#newSlot(), start: this.#newSlot() };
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

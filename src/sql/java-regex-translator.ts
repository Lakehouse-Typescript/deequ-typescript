import { type Anchor, NO_LIMIT, type ParsedRegex, type RegexNode } from './java-regex-nodes.ts';
import { type CharSet, setSource } from './java-regex-set.ts';
import { extentOf, isGroup } from './java-regex-study.ts';

/** How much of what a RegExp finds is the same as in Java. */
export type Fidelity =
  /** Matches and groups. */
  | 'groups'
  /** Where matches start and end. */
  | 'matches'
  /** Only whether there is a match. */
  | 'test'
  | 'none';

export interface Translation {
  readonly source: string;
  readonly flags: 'u' | 'v';
  /** The number of every group of the original in the RegExp; the first is 0 for the match. */
  readonly groups: readonly number[];
  /** Whether the pattern starts with `\G`, which the source leaves out. */
  readonly startsAtLastMatch: boolean;
  readonly fidelity: Fidelity;
}

const LINE_END = '[\\n\\r\\x85\\u2028\\u2029]';
const MARKED_WORD = '(?<=[\\p{L}\\p{Nd}]\\p{Mn}+)';
const OTHER_WORD = '(?<=_|(?![0-9A-Za-z])[\\p{L}\\p{Nd}])';
const UNICODE_WORD = '[\\p{Alphabetic}\\p{M}\\p{Nd}\\p{Pc}\\p{Join_Control}]';

const ANCHORS: Readonly<Record<Exclude<Anchor, 'last-match'>, string>> = {
  'text-start': '^',
  'text-end': '$',
  'line-start': `(?:^|(?<=${LINE_END})(?!(?<=\\r)\\n))(?=[^])`,
  'unix-line-start': '(?:^|(?<=\\n))(?=[^])',
  'line-end': '(?=$|[\\r\\x85\\u2028\\u2029]|(?<!\\r)\\n)',
  'unix-line-end': '(?=$|\\n)',
  'last-line-end': '(?=(?:(?<!\\r)\\n|\\r\\n|[\\r\\x85\\u2028\\u2029])?$)',
  'unix-last-line-end': '(?=\\n?$)',
  // Java knows only the words of ASCII, but it lets marks belong to a letter of any script.
  'word-boundary':
    `(?:\\b(?!\\p{Mn}|${MARKED_WORD})|` +
    `${MARKED_WORD}(?![\\w\\p{Mn}])|${OTHER_WORD}(?=\\p{Mn}))`,
  'unicode-word-boundary':
    `(?:(?<=${UNICODE_WORD})(?!${UNICODE_WORD})|` +
    `(?<!${UNICODE_WORD})(?=${UNICODE_WORD}))`,
};

/** Which groups have taken part at some point of the pattern. */
interface Taken {
  readonly always: ReadonlySet<number>;
  readonly maybe: ReadonlySet<number>;
}

const FIDELITIES: readonly Fidelity[] = ['none', 'test', 'matches', 'groups'];

class Translator {
  #groupCount = 0;
  readonly #groups: number[] = [0];
  #taken: Taken = { always: new Set(), maybe: new Set() };
  /** Groups that Java does not always reset when it gives up a part of the pattern. */
  #sticky: ReadonlySet<number> = new Set();
  #fidelity: Fidelity = 'groups';
  #isNested = false;

  translate({ root }: ParsedRegex): Translation {
    this.#sticky = new Set(stickyGroups(root));
    const first = root.kind === 'sequence' ? root.items[0] : root;
    const startsAtLastMatch =
      first?.kind === 'anchor' && first.anchor === 'last-match' && !first.isNegated;
    const rest: RegexNode = !startsAtLastMatch
      ? root
      : { kind: 'sequence', items: root.kind === 'sequence' ? root.items.slice(1) : [] };
    const source = this.#emit(rest, false);
    return {
      source,
      flags: this.#isNested ? 'v' : 'u',
      groups: this.#groups,
      startsAtLastMatch,
      fidelity: this.#fidelity,
    };
  }

  #limit(fidelity: Fidelity): void {
    if (FIDELITIES.indexOf(fidelity) < FIDELITIES.indexOf(this.#fidelity)) {
      this.#fidelity = fidelity;
    }
  }

  #emit(node: RegexNode, isBehind: boolean): string {
    switch (node.kind) {
      case 'set':
        return this.#set(node.set);
      case 'line-break':
        return '(?:\\r\\n|[\\n-\\r\\x85\\u2028\\u2029])';
      case 'sequence':
        return node.items
          .map((item) =>
            item.kind === 'choice' ? this.#wrap(item, isBehind) : this.#emit(item, isBehind),
          )
          .join('');
      case 'choice':
        return this.#choice(node.options, isBehind);
      case 'group':
        return this.#group(node.index, node.body, isBehind);
      case 'repeat':
        return this.#repeat(node, isBehind);
      case 'atomic':
        return this.#atomic(node.body, isBehind);
      case 'look':
        return this.#look(node);
      case 'reference':
        return this.#reference(node);
      default: {
        if (node.anchor === 'last-match') {
          this.#limit('none');
          return '';
        }
        const source = ANCHORS[node.anchor];
        return node.isNegated ? `(?!${source})` : source;
      }
    }
  }

  #wrap(node: RegexNode, isBehind: boolean): string {
    return `(?:${this.#emit(node, isBehind)})`;
  }

  #set(set: CharSet): string {
    const { source, isNested } = setSource(set);
    this.#isNested ||= isNested;
    if (set.op === 'items' && !set.negated && set.items.length === 1) {
      const [item] = set.items;
      if (typeof item === 'string' || item[0] === item[1]) {
        return source.slice(1, -1);
      }
    }
    return source === '[\\u{0}-\\u{10ffff}]' ? '[^]' : source;
  }

  #choice(options: readonly RegexNode[], isBehind: boolean): string {
    const before = this.#taken;
    const after: Taken[] = [];
    const sources = options.map((option) => {
      this.#taken = before;
      const source = this.#emit(option, isBehind);
      after.push(this.#taken);
      return source;
    });
    this.#taken = {
      always: new Set([...after[0].always].filter((g) => after.every((t) => t.always.has(g)))),
      maybe: new Set(after.flatMap((taken) => [...taken.maybe])),
    };
    return sources.join('|');
  }

  #group(index: number | undefined, body: RegexNode, isBehind: boolean): string {
    if (index === undefined) {
      return this.#wrap(body, isBehind);
    }
    this.#groups[index] = ++this.#groupCount;
    const source = `(${this.#emit(body, isBehind)})`;
    this.#taken = {
      always: new Set([...this.#taken.always, index]),
      maybe: new Set([...this.#taken.maybe, index]),
    };
    return source;
  }

  #repeat(node: Extract<RegexNode, { kind: 'repeat' }>, isBehind: boolean): string {
    const { body, min, max, mode } = node;
    const inside = groupsIn(body);
    const before = this.#taken;
    if (max > 1) {
      // A group may still hold what it matched in an earlier round.
      this.#taken = { always: before.always, maybe: new Set([...before.maybe, ...inside]) };
    }
    const isAtom = body.kind === 'set' || body.kind === 'group' || body.kind === 'line-break';
    const isPossessive = mode === 'possessive';
    const isSimple = body.kind === 'set' && max === NO_LIMIT;
    const helper = isPossessive && !isSimple ? ++this.#groupCount : 0;
    const source = isAtom ? this.#emit(body, isBehind) : this.#wrap(body, isBehind);
    const { always } = this.#taken;
    this.#checkRepeat(node, inside, always);
    this.#taken = {
      always: min > 0 ? always : before.always,
      maybe: new Set([...before.maybe, ...inside]),
    };
    const repeated = `${source}${counts(min, max)}${mode === 'lazy' ? '?' : ''}`;
    if (!isPossessive) {
      return repeated;
    }
    if (inside.length > 0) {
      this.#limit('matches');
    }
    if (isBehind) {
      this.#limit('none');
    }
    return helper === 0 ? `${repeated}(?!${source})` : `(?=(${repeated}))\\${helper}(?:)`;
  }

  /** Finds repetitions after which Java and JavaScript disagree. */
  #checkRepeat(
    node: Extract<RegexNode, { kind: 'repeat' }>,
    inside: readonly number[],
    always: ReadonlySet<number>,
  ): void {
    const { body, min, max } = node;
    const isOption = min === 0 && max === 1;
    if ((!isGroup(body) || min === max) && inside.length === 0) {
      return;
    }
    const extent = extentOf(body);
    if (extent.min === 0 && min < max && !isAnchor(body)) {
      this.#limit('test');
    }
    const own = body.kind === 'group' && body.index !== undefined ? 1 : 0;
    if (
      (max > 1 && inside.some((group) => !always.has(group))) ||
      (!isOption && extent.isFixed && inside.length > own)
    ) {
      this.#limit('matches');
    }
  }

  #atomic(body: RegexNode, isBehind: boolean): string {
    if (isBehind) {
      this.#limit('none');
    }
    if (groupsIn(body).length > 0) {
      this.#limit('matches');
    }
    const helper = ++this.#groupCount;
    return `(?=(${this.#emit(body, isBehind)}))\\${helper}(?:)`;
  }

  #look(node: Extract<RegexNode, { kind: 'look' }>): string {
    const before = this.#taken;
    const { isBehind, isNegated, body } = node;
    if (isBehind && !isReachable(body)) {
      for (const group of groupsIn(body)) {
        this.#groups[group] = -1;
      }
      return isNegated ? '' : '(?!)';
    }
    const inside = groupsIn(body);
    if (inside.length > 0) {
      this.#limit('matches');
    }
    const source = `(?${isBehind ? '<' : ''}${isNegated ? '!' : '='}${this.#emit(body, isBehind)})`;
    this.#taken = {
      always: isBehind || isNegated ? before.always : this.#taken.always,
      maybe: new Set([...before.maybe, ...inside]),
    };
    return source;
  }

  #reference({ group, folding }: Extract<RegexNode, { kind: 'reference' }>): string {
    if (!this.#taken.maybe.has(group)) {
      if (this.#sticky.has(group)) {
        this.#limit('none');
      }
      return '(?!)';
    }
    if (!this.#taken.always.has(group) || folding !== 'none') {
      this.#limit('none');
      return '';
    }
    return `\\${this.#groups[group]}(?:)`;
  }
}

function counts(min: number, max: number): string {
  if (max === NO_LIMIT) {
    return min === 0 ? '*' : min === 1 ? '+' : `{${min},}`;
  }
  if (min === max) {
    return `{${min}}`;
  }
  return min === 0 && max === 1 ? '?' : `{${min},${max}}`;
}

function isAnchor(node: RegexNode): boolean {
  return node.kind === 'anchor' || node.kind === 'look';
}

/** Java overflows when a lookbehind holds an even number of unlimited parts, and finds nothing. */
function isReachable(body: RegexNode): boolean {
  const { min, max } = extentOf(body);
  return max < -(2 ** 30) || max >= min;
}

function groupsIn(node: RegexNode): number[] {
  switch (node.kind) {
    case 'group':
      return [...(node.index === undefined ? [] : [node.index]), ...groupsIn(node.body)];
    case 'repeat':
    case 'atomic':
    case 'look':
      return groupsIn(node.body);
    case 'sequence':
      return node.items.flatMap(groupsIn);
    case 'choice':
      return node.options.flatMap(groupsIn);
    default:
      return [];
  }
}

function stickyGroups(node: RegexNode): number[] {
  switch (node.kind) {
    case 'repeat':
    case 'atomic':
    case 'look':
      return groupsIn(node.body);
    case 'group':
      return stickyGroups(node.body);
    case 'sequence':
      return node.items.flatMap(stickyGroups);
    case 'choice':
      return node.options.flatMap(stickyGroups);
    default:
      return [];
  }
}

/** Writes a Java pattern as a JavaScript one. */
export function translateRegex(parsed: ParsedRegex): Translation {
  return new Translator().translate(parsed);
}

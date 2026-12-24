import type { CaseFolding, CharSet } from './java-regex-set.ts';

export type RepeatMode = 'greedy' | 'lazy' | 'possessive';

/** A place in the text rather than a character. */
export type Anchor =
  | 'text-start'
  | 'text-end'
  | 'last-match'
  | 'line-start'
  | 'unix-line-start'
  | 'line-end'
  | 'unix-line-end'
  /** The end of the text or the place before a final line break. */
  | 'last-line-end'
  | 'unix-last-line-end'
  | 'word-boundary'
  | 'unicode-word-boundary';

/** A java.util.regex pattern in parsed form. */
export type RegexNode =
  | { readonly kind: 'set'; readonly set: CharSet }
  | { readonly kind: 'line-break' }
  | { readonly kind: 'sequence'; readonly items: readonly RegexNode[] }
  | { readonly kind: 'choice'; readonly options: readonly RegexNode[] }
  /** Parentheses; `index` is undefined for `(?:...)`. */
  | { readonly kind: 'group'; readonly index: number | undefined; readonly body: RegexNode }
  | {
      readonly kind: 'repeat';
      readonly body: RegexNode;
      readonly min: number;
      readonly max: number;
      readonly mode: RepeatMode;
    }
  | { readonly kind: 'atomic'; readonly body: RegexNode }
  | {
      readonly kind: 'look';
      readonly body: RegexNode;
      readonly isBehind: boolean;
      readonly isNegated: boolean;
    }
  | { readonly kind: 'reference'; readonly group: number; readonly folding: CaseFolding }
  | { readonly kind: 'anchor'; readonly anchor: Anchor; readonly isNegated: boolean };

export interface ParsedRegex {
  readonly root: RegexNode;
  readonly groupCount: number;
  readonly names: ReadonlyMap<string, number>;
}

/** The largest count of a repetition; stands for no limit. */
export const NO_LIMIT = 0x7fffffff;

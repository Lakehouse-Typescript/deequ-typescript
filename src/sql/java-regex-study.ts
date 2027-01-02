import { NO_LIMIT, type RegexNode } from './java-regex-nodes.ts';

/** How long the text is that a part of a pattern matches, counted the way Java counts it. */
interface Extent {
  readonly min: number;
  readonly max: number;
  /** False when Java finds no limit, which it does not allow in a lookbehind. */
  readonly hasMax: boolean;
  /** Whether the part can match in only one way, which decides how Java repeats a group. */
  readonly isFixed: boolean;
}

const NOTHING: Extent = { min: 0, max: 0, hasMax: true, isFixed: true };

/** Lengths are 32-bit integers in Java, and they overflow. */
function join(a: Extent, b: Extent): Extent {
  return {
    min: Math.min(a.min + b.min, NO_LIMIT),
    max: (a.max + b.max) | 0,
    hasMax: a.hasMax && b.hasMax,
    isFixed: a.isFixed && b.isFixed,
  };
}

export function isGroup(node: RegexNode): boolean {
  return node.kind === 'group' || node.kind === 'line-break';
}

/** The parts inside of a part of a pattern. */
export function partsOf(node: RegexNode): readonly RegexNode[] {
  switch (node.kind) {
    case 'sequence':
      return node.items;
    case 'choice':
      return node.options;
    case 'group':
    case 'repeat':
    case 'atomic':
    case 'look':
      return [node.body];
    default:
      return [];
  }
}

export function hasReference(node: RegexNode): boolean {
  return node.kind === 'reference' || partsOf(node).some(hasReference);
}

export function extentOf(node: RegexNode): Extent {
  const study = new Study();
  study.add(node);
  return study.total;
}

/** Adds up the parts of a pattern in the order in which Java visits them. */
class Study {
  /** What comes before the last alternation; Java looks for overflows only behind it. */
  #before = NOTHING;
  #current = NOTHING;

  get total(): Extent {
    return join(this.#before, this.#current);
  }

  add(node: RegexNode): void {
    switch (node.kind) {
      case 'set':
        this.#current = join(this.#current, { ...NOTHING, min: 1, max: 1 });
        break;
      case 'line-break':
        this.#current = join(this.#current, { ...NOTHING, min: 1, max: 2 });
        break;
      case 'sequence':
        for (const item of node.items) {
          this.add(item);
        }
        break;
      case 'group':
      case 'atomic':
        this.add(node.body);
        break;
      case 'choice':
        this.#choose(node.options, extentOf);
        break;
      case 'reference':
        this.#current = { ...this.#current, hasMax: false };
        break;
      case 'repeat':
        this.#repeat(node);
        break;
    }
  }

  #choose<T>(options: readonly T[], measure: (option: T) => Extent): void {
    let min = Infinity;
    let max = -Infinity;
    let hasMax = true;
    for (const option of options) {
      const extent = measure(option);
      min = Math.min(min, extent.min);
      max = Math.max(max, extent.max);
      hasMax &&= extent.hasMax;
    }
    this.#before = join(this.total, { min, max, hasMax, isFixed: false });
    this.#current = NOTHING;
  }

  #repeat({ body, min, max, mode }: Extract<RegexNode, { kind: 'repeat' }>): void {
    const extent = extentOf(body);
    const isOption = min === 0 && max === 1;
    if (isGroup(body) && mode !== 'possessive') {
      if (isOption) {
        this.#choose([extent, NOTHING], (option) => option);
        return;
      }
      if (!extent.isFixed) {
        this.#current = join(this.#current, {
          min: extent.min * min,
          max: 0,
          hasMax: false,
          isFixed: false,
        });
        return;
      }
    }
    const before = this.#current;
    const length = (Math.imul(extent.max, max) + before.max) | 0;
    const isUnchecked =
      isOption || (body.kind === 'set' && mode === 'greedy' && max === NO_LIMIT);
    this.#current = {
      min: Math.min(before.min + extent.min * min, NO_LIMIT),
      max: length,
      hasMax: before.hasMax && extent.hasMax && (isUnchecked || length >= before.max),
      isFixed: before.isFixed && extent.isFixed && min === max,
    };
  }
}

/** One level of a KLL sketch; an item on level n stands for 2^n values. */
class Compactor {
  items: Float64Array = new Float64Array(16);
  length = 0;
  #timesCompacted = 0;
  #offset = 0;

  push(item: number): void {
    if (this.length === this.items.length) {
      this.#grow(this.length + 1);
    }
    this.items[this.length++] = item;
  }

  append(items: Float64Array): void {
    this.#grow(this.length + items.length);
    this.items.set(items, this.length);
    this.length += items.length;
  }

  #grow(needed: number): void {
    if (needed > this.items.length) {
      const next = new Float64Array(Math.max(needed, this.items.length * 2));
      next.set(this.view());
      this.items = next;
    }
  }

  copy(): Compactor {
    const copy = new Compactor();
    copy.append(this.view());
    copy.#timesCompacted = this.#timesCompacted;
    copy.#offset = this.#offset;
    return copy;
  }

  view(): Float64Array {
    return this.items.subarray(0, this.length);
  }

  /** Hands every second item to the next level and empties this one, up to an odd item. */
  compact(): Float64Array {
    const odd = this.length % 2;
    const even = this.length - odd;
    if (this.#timesCompacted % 2 === 1) {
      this.#offset = 1 - this.#offset;
    }
    this.#timesCompacted += 1;
    const last = this.items[this.length - 1];
    const sorted = this.items.subarray(0, even).sort();
    const output = new Float64Array(even / 2);
    for (let i = 0; i < output.length; i++) {
      output[i] = sorted[2 * i + this.#offset];
    }
    this.length = odd;
    if (odd === 1) {
      this.items[0] = last;
    }
    return output;
  }
}

interface RankIndex {
  items: Float64Array;
  upTo: Float64Array;
  nanWeight: number;
}

/** The quantile sketch of Karnin, Lang and Liberty, without the sampling step, as in Deequ. */
export class KllSketch {
  readonly sketchSize: number;
  readonly shrinkingFactor: number;
  readonly #compactors: Compactor[] = [];
  readonly #capacities: number[] = [];
  #capacity = 0;
  #size = 0;
  #ranks: RankIndex | undefined;
  #queried = false;

  constructor(sketchSize: number, shrinkingFactor = 0.64) {
    this.sketchSize = sketchSize;
    this.shrinkingFactor = shrinkingFactor;
    this.#expand();
  }

  /** Rebuilds a sketch from the items of each level. */
  static of(
    sketchSize: number,
    shrinkingFactor: number,
    levels: readonly (readonly number[])[],
  ): KllSketch {
    const sketch = new KllSketch(sketchSize, shrinkingFactor);
    levels.forEach((items, level) => {
      if (level > 0) {
        sketch.#expand();
      }
      sketch.#compactors[level].append(Float64Array.from(items));
    });
    sketch.#size = sketch.#countItems();
    return sketch;
  }

  add(value: number): void {
    this.#ranks = undefined;
    this.#queried = false;
    this.#compactors[0].push(value);
    this.#size += 1;
    if (this.#size > this.#capacity) {
      this.#condense();
    }
  }

  /** A sketch of the values of both. */
  merge(other: KllSketch): KllSketch {
    const result = new KllSketch(this.sketchSize, this.shrinkingFactor);
    while (result.#compactors.length < this.#compactors.length) {
      result.#expand();
    }
    this.#compactors.forEach((level, i) => {
      result.#compactors[i] = level.copy();
    });
    result.#absorb(other);
    return result;
  }

  #absorb(other: KllSketch): void {
    while (this.#compactors.length < other.#compactors.length) {
      this.#expand();
    }
    other.#compactors.forEach((level, i) => this.#compactors[i].append(level.view()));
    this.#size = this.#countItems();
    while (this.#size >= this.#capacity && this.#condense()) {
      // Every pass makes one level smaller.
    }
  }

  #expand(): void {
    const height = this.#compactors.length;
    const share = (this.sketchSize * this.shrinkingFactor ** height) / 2;
    const capacity = 2 * (Math.ceil(share) + 1);
    this.#compactors.push(new Compactor());
    this.#capacities.push(capacity);
    this.#capacity += capacity;
  }

  #condense(): boolean {
    const height = this.#compactors.findIndex((level, i) => level.length >= this.#capacities[i]);
    if (height < 0) {
      return false;
    }
    if (height + 1 === this.#compactors.length) {
      this.#expand();
    }
    this.#compactors[height + 1].append(this.#compactors[height].compact());
    this.#size = this.#countItems();
    return true;
  }

  #countItems(): number {
    return this.#compactors.reduce((sum, level) => sum + level.length, 0);
  }

  /** The items of every level. */
  levels(): number[][] {
    return this.#compactors.map((level) => [...level.view()]);
  }

  #sorted(): RankIndex {
    if (this.#ranks === undefined) {
      const entries: [item: number, weight: number][] = [];
      this.#compactors.forEach((level, height) => {
        for (const item of level.view()) {
          entries.push([item, 2 ** height]);
        }
      });
      entries.sort((a, b) => compareDoubles(a[0], b[0]));
      const items = new Float64Array(entries.length);
      const upTo = new Float64Array(entries.length + 1);
      let nanWeight = 0;
      entries.forEach(([item, weight], i) => {
        items[i] = item;
        upTo[i + 1] = upTo[i] + weight;
        if (Number.isNaN(item)) nanWeight += weight;
      });
      this.#ranks = { items, upTo, nanWeight };
    }
    return this.#ranks;
  }

  #rank(value: number, inclusive: boolean): number {
    // A single query between updates needs only a scan. Repeated queries share the
    // sorted weights with rankMap and quantiles.
    if (this.#queried || this.#ranks) {
      const { items, upTo, nanWeight } = this.#sorted();
      const total = upTo[items.length];
      if (Number.isSafeInteger(total)) {
        if (Number.isNaN(value)) return inclusive ? total : 0;
        let low = 0;
        let high = items.length;
        while (low < high) {
          const mid = Math.floor((low + high) / 2);
          const item = items[mid];
          if (item < value || (inclusive && item === value)) low = mid + 1;
          else high = mid;
        }
        // NaNs sort last but satisfy !(item > value) for every value.
        return upTo[low] + (inclusive ? nanWeight : 0);
      }
    }
    // Preserve level order for restored sketches whose weights exceed exact integer precision.
    this.#queried = true;
    let sum = 0;
    this.#compactors.forEach((level, height) => {
      for (const item of level.view()) {
        if (inclusive ? !(item > value) : item < value) sum += 2 ** height;
      }
    });
    return sum;
  }

  /** About how many values are not greater than the given one; NaN counts as not greater. */
  rank(value: number): number {
    return this.#rank(value, true);
  }

  /** About how many values are less than the given one. */
  rankExclusive(value: number): number {
    return this.#rank(value, false);
  }

  /** The distinct items in ascending order, each with the number of values up to it. */
  rankMap(): Map<number, number> {
    const { items, upTo } = this.#sorted();
    const ranks = new Map<number, number>();
    items.forEach((item, i) => ranks.set(item, upTo[i + 1]));
    return ranks;
  }

  /** The `parts - 1` values that cut the data into parts of equal size. */
  quantiles(parts: number): number[] {
    const { items, upTo } = this.#sorted();
    if (items.length === 0) {
      return [];
    }
    const total = upTo[items.length];
    const result = new Array<number>(Math.max(parts - 1, 0)).fill(items[0]);
    let threshold = Math.trunc(total / parts);
    let at = 0;
    for (let part = 1; part < parts && at < items.length; ) {
      while (upTo[at] < threshold) {
        at += 1;
      }
      result[part - 1] = items[Math.min(at, items.length - 1)];
      part += 1;
      threshold = Math.trunc((part * total) / parts);
    }
    return result;
  }
}

/** Java's order of doubles: -0.0 before 0.0 and NaN last. */
export function compareDoubles(a: number, b: number): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  if (a === b) {
    return a !== 0 ? 0 : (Object.is(a, 0) ? 1 : 0) - (Object.is(b, 0) ? 1 : 0);
  }
  return (a === a ? 0 : 1) - (b === b ? 0 : 1);
}

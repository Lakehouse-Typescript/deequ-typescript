import { cellKey } from '../sql/compare.ts';
import { type DataType, INTEGER } from '../types/data-type.ts';
import {
  BigIntVector,
  type BooleanVector,
  type Cell,
  cellAt,
  kindOf,
  type Nulls,
  NumberVector,
  ObjectVector,
  StringVector,
  takeRows,
  type Vector,
  vectorOf,
} from '../vector/vector.ts';

/** A V8 Map holds at most 2^24 entries. */
const MAP_LIMIT = 2 ** 24 - 1;
const FIRST_CAPACITY = 16;

const scratch = new Float64Array(1);
const words = new Int32Array(scratch.buffer);

function hashPair(a: number, b: number): number {
  const sum = Math.imul(a, 0x9e3779b1) + Math.imul(b, 0x85ebca6b);
  return Math.imul(sum ^ (sum >>> 16), 0xc2b2ae35);
}

/**
 * Finds the code of a key by hashing. The table holds code + 1 for every used slot, and its size
 * is a power of two so that the upper bits of a hash select the slot.
 */
class CodeTable {
  slots = new Int32Array(FIRST_CAPACITY * 2);
  shift = 27;
  /** The number of codes at which the table has to grow. */
  limit = FIRST_CAPACITY;

  /** Doubles the table and puts every code where its hash now leads. */
  grow(size: number, hash: (code: number) => number): void {
    const capacity = this.slots.length * 2;
    this.shift--;
    this.limit = capacity < 2 ** 24 ? capacity / 2 : (capacity / 4) * 3;
    const slots = new Int32Array(capacity);
    const mask = capacity - 1;
    for (let code = 0; code < size; code++) {
      const start = hash(code);
      if (start < 0) {
        continue;
      }
      let slot = start >>> 0;
      while (slots[slot] !== 0) {
        slot = (slot + 1) & mask;
      }
      slots[slot] = code + 1;
    }
    this.slots = slots;
  }
}

/** Gives the distinct values of one column dense codes in the order in which they appear. */
interface ColumnCodes {
  readonly size: number;
  /**
   * Writes the code of every row to `codes`. Rows where `selected` is 0 get -1, and so do unknown
   * values unless `isAdding` is set.
   */
  encode(
    vector: Vector,
    codes: Int32Array,
    selected: Uint8Array | undefined,
    isAdding: boolean,
  ): void;
  /** The values in the order of their codes. */
  values(): Vector;
}

/** Codes of numbers, and of integers too large for a number. */
class NumberCodes implements ColumnCodes {
  readonly #type: DataType;
  readonly #table = new CodeTable();
  #values = new Float64Array(FIRST_CAPACITY);
  #size = 0;
  #nullCode = -1;
  #nanCode = -1;
  readonly #wideCodes = new MapCodes<bigint>();
  /** The codes of values that are not safe integers, next to `#wideValues`. */
  readonly #wideIndexes: number[] = [];
  readonly #wideValues: bigint[] = [];

  constructor(type: DataType) {
    this.#type = type;
  }

  get size(): number {
    return this.#size;
  }

  encode(
    vector: Vector,
    codes: Int32Array,
    selected: Uint8Array | undefined,
    isAdding: boolean,
  ): void {
    if (vector.kind === 'bigint') {
      this.#encodeWide(vector, codes, selected, isAdding);
      return;
    }
    const { values, nulls, length } = vector as NumberVector;
    let { slots, shift } = this.#table;
    let mask = slots.length - 1;
    let known = this.#values;
    for (let i = 0; i < length; i++) {
      if (selected !== undefined && selected[i] === 0) {
        codes[i] = -1;
        continue;
      }
      if (nulls !== null && nulls[i] === 1) {
        codes[i] = this.#nullOrNew(isAdding);
        known = this.#values;
        continue;
      }
      // Adding 0 turns -0 into 0.
      const value = values[i] + 0;
      if (value !== value) {
        codes[i] = this.#nanOrNew(isAdding);
        known = this.#values;
        continue;
      }
      scratch[0] = value;
      let slot = hashPair(words[0], words[1]) >>> shift;
      let entry = slots[slot];
      while (entry !== 0 && known[entry - 1] !== value) {
        slot = (slot + 1) & mask;
        entry = slots[slot];
      }
      if (entry === 0 && isAdding) {
        entry = this.#push(value) + 1;
        known = this.#values;
        slots[slot] = entry;
        if (entry >= this.#table.limit) {
          this.#rehash();
          ({ slots, shift } = this.#table);
          mask = slots.length - 1;
        }
      }
      codes[i] = entry - 1;
    }
  }

  #encodeWide(
    vector: BigIntVector,
    codes: Int32Array,
    selected: Uint8Array | undefined,
    isAdding: boolean,
  ): void {
    const { values, nulls, length } = vector;
    const single = new Float64Array(1);
    const code = new Int32Array(1);
    for (let i = 0; i < length; i++) {
      if (selected !== undefined && selected[i] === 0) {
        codes[i] = -1;
      } else if (nulls !== null && nulls[i] === 1) {
        codes[i] = this.#nullOrNew(isAdding);
      } else {
        const value = Number(values[i]);
        if (Number.isSafeInteger(value)) {
          single[0] = value;
          this.encode(new NumberVector(vector.type, single), code, undefined, isAdding);
          codes[i] = code[0];
        } else {
          codes[i] = this.#wideOrNew(values[i], isAdding);
        }
      }
    }
  }

  #wideOrNew(value: bigint, isAdding: boolean): number {
    let code = this.#wideCodes.get(value);
    if (code === undefined) {
      if (!isAdding) {
        return -1;
      }
      code = this.#push(0);
      this.#wideCodes.set(value, code);
      this.#wideIndexes.push(code);
      this.#wideValues.push(value);
    }
    return code;
  }

  #nullOrNew(isAdding: boolean): number {
    if (this.#nullCode < 0 && isAdding) {
      this.#nullCode = this.#push(0);
    }
    return this.#nullCode;
  }

  #nanOrNew(isAdding: boolean): number {
    if (this.#nanCode < 0 && isAdding) {
      this.#nanCode = this.#push(Number.NaN);
    }
    return this.#nanCode;
  }

  #push(value: number): number {
    const code = this.#size++;
    if (code >= this.#values.length) {
      const values = new Float64Array(code * 2);
      values.set(this.#values);
      this.#values = values;
    }
    this.#values[code] = value;
    return code;
  }

  #rehash(): void {
    const values = this.#values;
    const isWide = new Uint8Array(this.#size);
    for (const code of this.#wideIndexes) {
      isWide[code] = 1;
    }
    const shift = this.#table.shift - 1;
    this.#table.grow(this.#size, (code) => {
      if (code === this.#nullCode || code === this.#nanCode || isWide[code] === 1) {
        return -1;
      }
      scratch[0] = values[code];
      return hashPair(words[0], words[1]) >>> shift;
    });
  }

  values(): Vector {
    const size = this.#size;
    const nulls = nullsAt(this.#nullCode, size);
    if (this.#wideIndexes.length === 0) {
      return new NumberVector(this.#type, this.#values.slice(0, size), nulls);
    }
    const values = new Array<bigint>(size);
    for (let code = 0; code < size; code++) {
      values[code] = BigInt(this.#values[code]);
    }
    this.#wideIndexes.forEach((code, i) => {
      values[code] = this.#wideValues[i];
    });
    return new BigIntVector(this.#type, values, nulls);
  }
}

/** A map from keys to codes that may outgrow one Map. */
class MapCodes<Key> {
  readonly #maps = [new Map<Key, number>()];

  get(key: Key): number | undefined {
    for (const map of this.#maps) {
      const code = map.get(key);
      if (code !== undefined) {
        return code;
      }
    }
    return undefined;
  }

  set(key: Key, code: number): void {
    let map = this.#maps[this.#maps.length - 1];
    if (map.size >= MAP_LIMIT) {
      map = new Map();
      this.#maps.push(map);
    }
    map.set(key, code);
  }

  /** The only map while there is one. */
  get single(): Map<Key, number> | undefined {
    return this.#maps.length === 1 ? this.#maps[0] : undefined;
  }
}

class StringCodes implements ColumnCodes {
  readonly #type: DataType;
  readonly #codes = new MapCodes<string>();
  readonly #values: string[] = [];
  #nullCode = -1;

  constructor(type: DataType) {
    this.#type = type;
  }

  get size(): number {
    return this.#values.length;
  }

  encode(
    vector: Vector,
    codes: Int32Array,
    selected: Uint8Array | undefined,
    isAdding: boolean,
  ): void {
    const { values, nulls, length } = vector as StringVector;
    let single = this.#codes.single;
    for (let i = 0; i < length; i++) {
      if (selected !== undefined && selected[i] === 0) {
        codes[i] = -1;
        continue;
      }
      if (nulls !== null && nulls[i] === 1) {
        if (this.#nullCode < 0 && isAdding) {
          this.#nullCode = this.#values.push('') - 1;
        }
        codes[i] = this.#nullCode;
        continue;
      }
      const value = values[i];
      let code = single === undefined ? this.#codes.get(value) : single.get(value);
      if (code === undefined) {
        code = -1;
        if (isAdding) {
          code = this.#values.push(value) - 1;
          this.#codes.set(value, code);
          single = this.#codes.single;
        }
      }
      codes[i] = code;
    }
  }

  values(): Vector {
    const nulls = nullsAt(this.#nullCode, this.#values.length);
    return new StringVector(this.#type, this.#values.slice(), nulls);
  }
}

class BooleanCodes implements ColumnCodes {
  readonly #type: DataType;
  /** The codes of false, true and NULL. */
  readonly #codes = [-1, -1, -1];
  readonly #cells: Cell[] = [];

  constructor(type: DataType) {
    this.#type = type;
  }

  get size(): number {
    return this.#cells.length;
  }

  encode(
    vector: Vector,
    codes: Int32Array,
    selected: Uint8Array | undefined,
    isAdding: boolean,
  ): void {
    const { values, nulls, length } = vector as BooleanVector;
    for (let i = 0; i < length; i++) {
      if (selected !== undefined && selected[i] === 0) {
        codes[i] = -1;
        continue;
      }
      const index = nulls !== null && nulls[i] === 1 ? 2 : values[i];
      if (this.#codes[index] < 0 && isAdding) {
        this.#codes[index] = this.#cells.push(index === 2 ? null : index === 1) - 1;
      }
      codes[i] = this.#codes[index];
    }
  }

  values(): Vector {
    return vectorOf(this.#type, this.#cells);
  }
}

/** Codes of arrays, structs, maps, intervals and binary values. */
class ObjectCodes implements ColumnCodes {
  readonly #type: DataType;
  readonly #codes = new MapCodes<unknown>();
  readonly #cells: Cell[] = [];

  constructor(type: DataType) {
    this.#type = type;
  }

  get size(): number {
    return this.#cells.length;
  }

  encode(
    vector: Vector,
    codes: Int32Array,
    selected: Uint8Array | undefined,
    isAdding: boolean,
  ): void {
    for (let i = 0; i < vector.length; i++) {
      if (selected !== undefined && selected[i] === 0) {
        codes[i] = -1;
        continue;
      }
      const cell = cellAt(vector, i);
      const key = cellKey(cell);
      let code = this.#codes.get(key);
      if (code === undefined) {
        code = -1;
        if (isAdding) {
          code = this.#cells.push(cell) - 1;
          this.#codes.set(key, code);
        }
      }
      codes[i] = code;
    }
  }

  values(): Vector {
    const nulls = this.#cells.includes(null)
      ? Uint8Array.from(this.#cells, (cell) => (cell === null ? 1 : 0))
      : null;
    return new ObjectVector(this.#type, this.#cells.slice(), nulls);
  }
}

/** Gives distinct pairs of codes a code of their own. */
class PairCodes {
  readonly #table = new CodeTable();
  #lefts = new Int32Array(FIRST_CAPACITY);
  #rights = new Int32Array(FIRST_CAPACITY);
  #size = 0;

  get size(): number {
    return this.#size;
  }

  /** Replaces the codes in `left` by those of the pairs. */
  encode(left: Int32Array, right: Int32Array, isAdding: boolean): void {
    let { slots, shift } = this.#table;
    let mask = slots.length - 1;
    let lefts = this.#lefts;
    let rights = this.#rights;
    for (let i = 0; i < left.length; i++) {
      const a = left[i];
      const b = right[i];
      if (a < 0 || b < 0) {
        left[i] = -1;
        continue;
      }
      let slot = hashPair(a, b) >>> shift;
      let entry = slots[slot];
      while (entry !== 0 && (lefts[entry - 1] !== a || rights[entry - 1] !== b)) {
        slot = (slot + 1) & mask;
        entry = slots[slot];
      }
      if (entry === 0 && isAdding) {
        entry = ++this.#size;
        slots[slot] = entry;
        if (entry > lefts.length) {
          lefts = this.#lefts = enlarge(lefts);
          rights = this.#rights = enlarge(rights);
        }
        lefts[entry - 1] = a;
        rights[entry - 1] = b;
        if (entry >= this.#table.limit) {
          const [ls, rs, next] = [lefts, rights, shift - 1];
          this.#table.grow(this.#size, (code) => hashPair(ls[code], rs[code]) >>> next);
          ({ slots, shift } = this.#table);
          mask = slots.length - 1;
        }
      }
      left[i] = entry - 1;
    }
  }

  /** The codes of the left and the right values that make up the given pairs. */
  split(codes: Int32Array): [Int32Array, Int32Array] {
    return [codes.map((code) => this.#lefts[code]), codes.map((code) => this.#rights[code])];
  }
}

function enlarge(values: Int32Array): Int32Array<ArrayBuffer> {
  const larger = new Int32Array(values.length * 2);
  larger.set(values);
  return larger;
}

function nullsAt(code: number, length: number): Nulls {
  if (code < 0) {
    return null;
  }
  const nulls = new Uint8Array(length);
  nulls[code] = 1;
  return nulls;
}

function codesFor(type: DataType): ColumnCodes {
  switch (kindOf(type)) {
    case 'number':
      return new NumberCodes(type);
    case 'string':
      return new StringCodes(type);
    case 'boolean':
      return new BooleanCodes(type);
    default:
      return new ObjectCodes(type);
  }
}

/**
 * Finds the groups of rows with equal keys, batch by batch. NULL equals NULL, NaN equals NaN and
 * -0.0 equals 0.0. Groups are numbered from 0 in the order in which they appear.
 */
export class Grouper {
  readonly #columns: readonly ColumnCodes[];
  readonly #pairs: readonly PairCodes[];
  #hasRows = false;

  constructor(types: readonly DataType[]) {
    this.#columns = types.map(codesFor);
    this.#pairs = types.slice(1).map(() => new PairCodes());
  }

  /** The number of groups so far. */
  get size(): number {
    if (this.#columns.length === 0) {
      return this.#hasRows ? 1 : 0;
    }
    return this.#pairs.length === 0
      ? this.#columns[0].size
      : this.#pairs[this.#pairs.length - 1].size;
  }

  /** The group of every row, or -1 where `selected` is 0. New keys start new groups. */
  add(keys: readonly Vector[], length: number, selected?: Uint8Array): Int32Array {
    return this.#encode(keys, length, selected, true);
  }

  /** The group of every row, or -1 where `selected` is 0 or the key has no group. */
  find(keys: readonly Vector[], length: number, selected?: Uint8Array): Int32Array {
    return this.#encode(keys, length, selected, false);
  }

  #encode(
    keys: readonly Vector[],
    length: number,
    selected: Uint8Array | undefined,
    isAdding: boolean,
  ): Int32Array {
    const groups = new Int32Array(length);
    if (keys.length === 0) {
      for (let i = 0; i < length; i++) {
        const isSelected = selected === undefined || selected[i] === 1;
        this.#hasRows ||= isSelected && isAdding;
        groups[i] = isSelected && this.#hasRows ? 0 : -1;
      }
      return groups;
    }
    this.#columns[0].encode(keys[0], groups, selected, isAdding);
    if (keys.length > 1) {
      const codes = new Int32Array(length);
      for (let k = 1; k < keys.length; k++) {
        this.#columns[k].encode(keys[k], codes, selected, isAdding);
        this.#pairs[k - 1].encode(groups, codes, isAdding);
      }
    }
    return groups;
  }

  /** The distinct keys, one vector per column and one row per group. */
  keys(): Vector[] {
    const columns = this.#columns.map((column) => column.values());
    if (this.#pairs.length === 0) {
      return columns;
    }
    let codes: Int32Array = Int32Array.from({ length: this.size }, (_, i) => i);
    for (let k = this.#pairs.length; k > 0; k--) {
      const [left, right] = this.#pairs[k - 1].split(codes);
      columns[k] = takeRows(columns[k], right);
      codes = left;
    }
    columns[0] = takeRows(columns[0], codes);
    return columns;
  }
}

/** Keeps, for every group, the first row with each distinct combination of values. */
export class DistinctFilter {
  readonly #grouper: Grouper;
  readonly #isGrouped: boolean;

  /** Without `isGrouped` all rows have to belong to the same group. */
  constructor(types: readonly DataType[], isGrouped = true) {
    this.#grouper = new Grouper(isGrouped ? [INTEGER, ...types] : types);
    this.#isGrouped = isGrouped;
  }

  /** The given groups with -1 for all rows whose values were seen before in their group. */
  firsts(groups: Int32Array, values: readonly Vector[]): Int32Array {
    const { length } = groups;
    const selected = new Uint8Array(length);
    const numbers = new Float64Array(length);
    for (let i = 0; i < length; i++) {
      selected[i] = groups[i] < 0 ? 0 : 1;
      numbers[i] = groups[i];
    }
    let known = this.#grouper.size;
    const keys = this.#isGrouped ? [new NumberVector(INTEGER, numbers), ...values] : values;
    const found = this.#grouper.add(keys, length, selected);
    const result = new Int32Array(length);
    for (let i = 0; i < length; i++) {
      if (found[i] === known) {
        result[i] = groups[i];
        known++;
      } else {
        result[i] = -1;
      }
    }
    return result;
  }
}

import { SqlError } from '../../errors.ts';
import {
  type ArrayType,
  BINARY,
  type DataType,
  INTEGER,
  intervalKind,
  LONG,
  type MapType,
  STRING,
  type StructType,
} from '../../types/data-type.ts';
import {
  BigIntVector,
  type Cell,
  IntervalCell,
  type MapCell,
  NumberVector,
  type Vector,
} from '../../vector/vector.ts';
import { VectorExpression } from '../expression.ts';
import { dayTimeMicros } from '../interval.ts';
import { crc32, md5, sha1, sha2, toHex } from './digest.ts';
import { FunctionLibrary } from './library.ts';

const library = new FunctionLibrary();
export { library as hashFunctions };

/** Decimals up to this precision are hashed as longs, larger ones as the bytes of the integer. */
const MAX_LONG_DIGITS = 18;
const TWO_32 = 2 ** 32;

/** The upper half of the unsigned product of two 32-bit integers. */
function mulHigh(a: number, b: number): number {
  const a0 = a & 0xffff;
  const a1 = a >>> 16;
  const b0 = b & 0xffff;
  const b1 = b >>> 16;
  const middle = (Math.imul(a1, b0) + (Math.imul(a0, b0) >>> 16)) | 0;
  const rest = ((middle & 0xffff) + Math.imul(a0, b1)) | 0;
  return (Math.imul(a1, b1) + (middle >>> 16) + (rest >>> 16)) | 0;
}

/** Keeps one running hash per row and mixes values into it. */
interface Hasher {
  int(row: number, value: number): void;
  long(row: number, high: number, low: number): void;
  bytes(row: number, bytes: Uint8Array, length: number): void;
}

// The five primes of xxHash64, split into halves.
const P1H = 0x9e3779b1 | 0;
const P1L = 0x85ebca87 | 0;
const P2H = 0xc2b2ae3d | 0;
const P2L = 0x27d4eb4f | 0;
const P3H = 0x165667b1 | 0;
const P3L = 0x9e3779f9 | 0;
const P4H = 0x85ebca77 | 0;
const P4L = 0xc2b2ae63 | 0;
const P5H = 0x27d4eb2f | 0;
const P5L = 0x165667c5 | 0;

const LANE_ROTATIONS = [1, 7, 12, 18];

/** xxHash64 on pairs of 32-bit halves. */
class XxHash64 implements Hasher {
  readonly highs: Int32Array;
  readonly lows: Int32Array;
  /** The four lanes for inputs of 32 bytes and more: high and low halves in turn. */
  readonly #lanes = new Int32Array(8);

  constructor(length: number, seed: bigint) {
    this.highs = new Int32Array(length).fill(Number(BigInt.asIntN(32, seed >> 32n)));
    this.lows = new Int32Array(length).fill(Number(BigInt.asIntN(32, seed)));
  }

  int(row: number, value: number): void {
    const low = (this.lows[row] + P5L) | 0;
    const carry = low >>> 0 < P5L >>> 0 ? 1 : 0;
    const start = (low + 4) | 0;
    const high = (this.highs[row] + P5H + carry + (start >>> 0 < 4 ? 1 : 0)) | 0;
    this.#mixInt(row, high, start, value);
    this.#finish(row);
  }

  long(row: number, high: number, low: number): void {
    const start = (this.lows[row] + P5L) | 0;
    const carry = start >>> 0 < P5L >>> 0 ? 1 : 0;
    const sum = (start + 8) | 0;
    const top = (this.highs[row] + P5H + carry + (sum >>> 0 < 8 ? 1 : 0)) | 0;
    this.#mixLong(row, top, sum, high, low);
    this.#finish(row);
  }

  bytes(row: number, bytes: Uint8Array, length: number): void {
    let at = 0;
    let high: number;
    let low: number;
    if (length >= 32) {
      at = length - (length % 32);
      this.#stripes(row, bytes, at);
      high = this.highs[row];
      low = this.lows[row];
    } else {
      low = (this.lows[row] + P5L) | 0;
      high = (this.highs[row] + P5H + (low >>> 0 < P5L >>> 0 ? 1 : 0)) | 0;
    }
    const sum = (low + length) | 0;
    this.highs[row] = (high + (sum >>> 0 < length ? 1 : 0)) | 0;
    this.lows[row] = sum;
    for (; at + 8 <= length; at += 8) {
      this.#mixLong(row, this.highs[row], this.lows[row], word(bytes, at + 4), word(bytes, at));
    }
    if (at + 4 <= length) {
      this.#mixInt(row, this.highs[row], this.lows[row], word(bytes, at));
      at += 4;
    }
    for (; at < length; at++) {
      this.#mixByte(row, bytes[at]);
    }
    this.#finish(row);
  }

  /** `hash = rotl(hash ^ (value * P1), 23) * P2 + P3`. */
  #mixInt(row: number, high: number, low: number, value: number): void {
    const h = high ^ (mulHigh(value, P1L) + Math.imul(value, P1H));
    const l = low ^ Math.imul(value, P1L);
    const rh = (h << 23) | (l >>> 9);
    const rl = (l << 23) | (h >>> 9);
    const product = Math.imul(rl, P2L);
    const sum = (product + P3L) | 0;
    this.lows[row] = sum;
    this.highs[row] =
      mulHigh(rl, P2L) +
      Math.imul(rl, P2H) +
      Math.imul(rh, P2L) +
      P3H +
      (sum >>> 0 < product >>> 0 ? 1 : 0);
  }

  /** `hash = rotl(hash ^ (rotl(value * P2, 31) * P1), 27) * P1 + P4`. */
  #mixLong(row: number, high: number, low: number, vh: number, vl: number): void {
    const kl = Math.imul(vl, P2L);
    const kh = (mulHigh(vl, P2L) + Math.imul(vl, P2H) + Math.imul(vh, P2L)) | 0;
    const qh = (kh << 31) | (kl >>> 1);
    const ql = (kl << 31) | (kh >>> 1);
    const h = high ^ (mulHigh(ql, P1L) + Math.imul(ql, P1H) + Math.imul(qh, P1L));
    const l = low ^ Math.imul(ql, P1L);
    const rh = (h << 27) | (l >>> 5);
    const rl = (l << 27) | (h >>> 5);
    const product = Math.imul(rl, P1L);
    const sum = (product + P4L) | 0;
    this.lows[row] = sum;
    this.highs[row] =
      mulHigh(rl, P1L) +
      Math.imul(rl, P1H) +
      Math.imul(rh, P1L) +
      P4H +
      (sum >>> 0 < product >>> 0 ? 1 : 0);
  }

  /** `hash = rotl(hash ^ (byte * P5), 11) * P1`. */
  #mixByte(row: number, byte: number): void {
    const h = this.highs[row] ^ (mulHigh(byte, P5L) + Math.imul(byte, P5H));
    const l = this.lows[row] ^ Math.imul(byte, P5L);
    const rh = (h << 11) | (l >>> 21);
    const rl = (l << 11) | (h >>> 21);
    this.lows[row] = Math.imul(rl, P1L);
    this.highs[row] = mulHigh(rl, P1L) + Math.imul(rl, P1H) + Math.imul(rh, P1L);
  }

  /** Spreads every bit of the hash over all others. */
  #finish(row: number): void {
    let h = this.highs[row];
    let l = this.lows[row] ^ (h >>> 1);
    let next = Math.imul(l, P2L);
    h = (mulHigh(l, P2L) + Math.imul(l, P2H) + Math.imul(h, P2L)) | 0;
    l = next ^ ((next >>> 29) | (h << 3));
    h ^= h >>> 29;
    next = Math.imul(l, P3L);
    h = (mulHigh(l, P3L) + Math.imul(l, P3H) + Math.imul(h, P3L)) | 0;
    this.highs[row] = h;
    this.lows[row] = next ^ h;
  }

  /** Runs four lanes over blocks of 32 bytes and joins them into the hash of the row. */
  #stripes(row: number, bytes: Uint8Array, end: number): void {
    const lanes = this.#lanes;
    const seedHigh = this.highs[row];
    const seedLow = this.lows[row];
    setSum(lanes, 0, seedHigh, seedLow, P1H, P1L);
    setSum(lanes, 0, lanes[0], lanes[1], P2H, P2L);
    setSum(lanes, 2, seedHigh, seedLow, P2H, P2L);
    lanes[4] = seedHigh;
    lanes[5] = seedLow;
    // Adding the negated P1 subtracts it.
    setSum(lanes, 6, seedHigh, seedLow, ~P1H, -P1L);
    for (let at = 0; at < end; at += 8) {
      const lane = (at >>> 2) & 6;
      const vl = word(bytes, at);
      const vh = word(bytes, at + 4);
      const low = Math.imul(vl, P2L);
      const high = mulHigh(vl, P2L) + Math.imul(vl, P2H) + Math.imul(vh, P2L);
      setSum(lanes, lane, lanes[lane], lanes[lane + 1], high | 0, low);
      rotateAndMultiply(lanes, lane);
    }
    let high = 0;
    let low = 0;
    for (let lane = 0; lane < 8; lane += 2) {
      const bits = LANE_ROTATIONS[lane >> 1];
      const h = lanes[lane];
      const l = lanes[lane + 1];
      const sum = (low + ((l << bits) | (h >>> (32 - bits)))) | 0;
      high = (high + ((h << bits) | (l >>> (32 - bits))) + (sum >>> 0 < low >>> 0 ? 1 : 0)) | 0;
      low = sum;
    }
    for (let lane = 0; lane < 8; lane += 2) {
      const vl = lanes[lane + 1];
      const vh = lanes[lane];
      lanes[lane + 1] = Math.imul(vl, P2L);
      lanes[lane] = mulHigh(vl, P2L) + Math.imul(vl, P2H) + Math.imul(vh, P2L);
      rotateAndMultiply(lanes, lane);
      const h = high ^ lanes[lane];
      const l = low ^ lanes[lane + 1];
      const product = Math.imul(l, P1L);
      low = (product + P4L) | 0;
      high =
        (mulHigh(l, P1L) +
          Math.imul(l, P1H) +
          Math.imul(h, P1L) +
          P4H +
          (low >>> 0 < product >>> 0 ? 1 : 0)) |
        0;
    }
    this.highs[row] = high;
    this.lows[row] = low;
  }
}

function setSum(
  lanes: Int32Array,
  lane: number,
  ah: number,
  al: number,
  bh: number,
  bl: number,
): void {
  const low = (al + bl) | 0;
  lanes[lane + 1] = low;
  lanes[lane] = ah + bh + (low >>> 0 < al >>> 0 ? 1 : 0);
}

/** `lane = rotl(lane, 31) * P1`. */
function rotateAndMultiply(lanes: Int32Array, lane: number): void {
  const h = lanes[lane];
  const l = lanes[lane + 1];
  const rh = (h << 31) | (l >>> 1);
  const rl = (l << 31) | (h >>> 1);
  lanes[lane + 1] = Math.imul(rl, P1L);
  lanes[lane] = mulHigh(rl, P1L) + Math.imul(rl, P1H) + Math.imul(rh, P1L);
}

/** Four bytes as a little-endian integer. */
function word(bytes: Uint8Array, at: number): number {
  return bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24);
}

/** Murmur3 for 32 bits as Spark has it, which mixes the last bytes of a text one by one. */
class Murmur3 implements Hasher {
  readonly hashes: Int32Array;

  constructor(length: number, seed: number) {
    this.hashes = new Int32Array(length).fill(seed);
  }

  int(row: number, value: number): void {
    this.hashes[row] = finishMurmur(mixMurmur(this.hashes[row], value), 4);
  }

  long(row: number, high: number, low: number): void {
    this.hashes[row] = finishMurmur(mixMurmur(mixMurmur(this.hashes[row], low), high), 8);
  }

  bytes(row: number, bytes: Uint8Array, length: number): void {
    let hash = this.hashes[row];
    const aligned = length - (length % 4);
    for (let at = 0; at < aligned; at += 4) {
      hash = mixMurmur(hash, word(bytes, at));
    }
    for (let at = aligned; at < length; at++) {
      hash = mixMurmur(hash, (bytes[at] << 24) >> 24);
    }
    this.hashes[row] = finishMurmur(hash, length);
  }
}

export function mixMurmur(hash: number, value: number): number {
  let k = Math.imul(value, 0xcc9e2d51);
  k = Math.imul((k << 15) | (k >>> 17), 0x1b873593);
  const h = hash ^ k;
  return (Math.imul((h << 13) | (h >>> 19), 5) + 0xe6546b64) | 0;
}

export function finishMurmur(hash: number, length: number): number {
  let h = hash ^ length;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return h ^ (h >>> 16);
}

const ENCODER = new TextEncoder();

/** Encodes texts as UTF-8 into one buffer that is used again and again. */
class Utf8Buffer {
  bytes = new Uint8Array(1024);

  /** Writes a text into {@link bytes} and returns how many bytes it takes. */
  write(text: string): number {
    const { length } = text;
    if (length * 3 > this.bytes.length) {
      this.bytes = new Uint8Array(length * 6);
    }
    const { bytes } = this;
    if (length > 64) {
      return ENCODER.encodeInto(text, bytes).written;
    }
    for (let i = 0; i < length; i++) {
      const code = text.charCodeAt(i);
      if (code >= 0x80) {
        return ENCODER.encodeInto(text, bytes).written;
      }
      bytes[i] = code;
    }
    return length;
  }
}

const DOUBLE_VIEW = new Float64Array(1);
const DOUBLE_WORDS = new Int32Array(DOUBLE_VIEW.buffer);
const FLOAT_VIEW = new Float32Array(1);
const FLOAT_WORD = new Int32Array(FLOAT_VIEW.buffer);

function floatBits(value: number): number {
  if (value !== value) {
    return 0x7fc00000;
  }
  FLOAT_VIEW[0] = value === 0 ? 0 : value;
  return FLOAT_WORD[0];
}

/** The bytes of `BigInteger.toByteArray`: big-endian two's complement without spare bytes. */
function integerBytes(value: number | bigint): Uint8Array {
  let rest = BigInt(value);
  const bytes: number[] = [];
  for (;;) {
    const byte = Number(BigInt.asIntN(8, rest));
    bytes.push(byte);
    rest >>= 8n;
    if ((rest === 0n && byte >= 0) || (rest === -1n && byte < 0)) {
      return Uint8Array.from(bytes.reverse());
    }
  }
}

function hashLongCell(hasher: Hasher, row: number, value: number | bigint): void {
  if (typeof value === 'number') {
    hasher.long(row, Math.floor(value / TWO_32), value | 0);
  } else {
    hasher.long(row, Number(BigInt.asIntN(32, value >> 32n)), Number(BigInt.asIntN(32, value)));
  }
}

const TEXTS = new Utf8Buffer();

/** Mixes one value into the hash of a row. NULL leaves the hash as it is. */
function hashCell(hasher: Hasher, row: number, cell: Cell, type: DataType): void {
  if (cell === null) {
    return;
  }
  switch (type.name) {
    case 'boolean':
      hasher.int(row, cell === true ? 1 : 0);
      break;
    case 'byte':
    case 'short':
    case 'integer':
    case 'date':
      hasher.int(row, cell as number);
      break;
    case 'float':
      hasher.int(row, floatBits(cell as number));
      break;
    case 'double':
      if (cell !== cell) {
        hasher.long(row, 0x7ff80000, 0);
      } else {
        DOUBLE_VIEW[0] = cell === 0 ? 0 : (cell as number);
        hasher.long(row, DOUBLE_WORDS[1], DOUBLE_WORDS[0]);
      }
      break;
    case 'decimal':
      if (type.precision > MAX_LONG_DIGITS) {
        const bytes = integerBytes(cell as number | bigint);
        hasher.bytes(row, bytes, bytes.length);
        break;
      }
      hashLongCell(hasher, row, cell as number | bigint);
      break;
    case 'long':
    case 'timestamp':
    case 'timestamp_ntz':
      hashLongCell(hasher, row, cell as number | bigint);
      break;
    case 'string': {
      const length = TEXTS.write(cell as string);
      hasher.bytes(row, TEXTS.bytes, length);
      break;
    }
    case 'binary':
      hasher.bytes(row, cell as Uint8Array, (cell as Uint8Array).length);
      break;
    case 'interval': {
      const interval = cell as IntervalCell;
      const kind = intervalKind(type);
      if (kind === 'year-month') {
        hasher.int(row, interval.months);
      } else if (kind === 'calendar') {
        hashLongCell(hasher, row, interval.microseconds);
        hasher.int(row, interval.days);
        hasher.int(row, interval.months);
      } else {
        hashLongCell(hasher, row, dayTimeMicros(interval));
      }
      break;
    }
    case 'array':
      for (const item of cell as readonly Cell[]) {
        hashCell(hasher, row, item, (type as ArrayType).element);
      }
      break;
    case 'struct':
      for (const [i, field] of (type as StructType).fields.entries()) {
        hashCell(hasher, row, (cell as readonly Cell[])[i], field.type);
      }
      break;
    case 'map': {
      const { keys, values } = cell as MapCell;
      for (const [i, key] of keys.entries()) {
        hashCell(hasher, row, key, (type as MapType).key);
        hashCell(hasher, row, values[i], (type as MapType).value);
      }
    }
  }
}

function hashColumn(hasher: Hasher, vector: Vector): void {
  const { type, length, nulls } = vector;
  if (vector.kind === 'string') {
    const { values } = vector;
    for (let i = 0; i < length; i++) {
      if (nulls === null || nulls[i] === 0) {
        const size = TEXTS.write(values[i]);
        hasher.bytes(i, TEXTS.bytes, size);
      }
    }
    return;
  }
  if (vector.kind === 'number') {
    hashNumbers(hasher, vector);
    return;
  }
  for (let i = 0; i < length; i++) {
    if (nulls !== null && nulls[i] === 1) {
      continue;
    }
    if (vector.kind === 'boolean') {
      hasher.int(i, vector.values[i]);
    } else {
      hashCell(hasher, i, vector.values[i], type);
    }
  }
}

function hashNumbers(hasher: Hasher, vector: NumberVector): void {
  const { type, length, nulls, values } = vector;
  const isInt = ['byte', 'short', 'integer', 'date'].includes(type.name);
  const isLong =
    ['long', 'timestamp', 'timestamp_ntz'].includes(type.name) ||
    (type.name === 'decimal' && type.precision <= MAX_LONG_DIGITS);
  for (let i = 0; i < length; i++) {
    if (nulls !== null && nulls[i] === 1) {
      continue;
    }
    const value = values[i];
    if (isInt) {
      hasher.int(i, value);
    } else if (isLong) {
      hasher.long(i, Math.floor(value / TWO_32), value | 0);
    } else {
      hashCell(hasher, i, value, type);
    }
  }
}

/** The 64-bit hashes of a run of rows, split into halves. */
interface Hashes64 {
  readonly highs: Int32Array;
  readonly lows: Int32Array;
}

/** Spark's `xxhash64` of the rows formed by some columns. NULLs do not change the hash. */
export function xxHash64Vector(
  vectors: readonly Vector[],
  seed = 42n,
  length = vectors[0]?.length ?? 0,
): Hashes64 {
  const hasher = new XxHash64(length, seed);
  for (const vector of vectors) {
    hashColumn(hasher, vector);
  }
  return hasher;
}

/** Spark's `hash` (Murmur3) of the rows formed by some columns. NULLs do not change the hash. */
function murmur3Vector(
  vectors: readonly Vector[],
  seed = 42,
  length = vectors[0]?.length ?? 0,
): Int32Array {
  const hasher = new Murmur3(length, seed);
  for (const vector of vectors) {
    hashColumn(hasher, vector);
  }
  return hasher.hashes;
}

function hasMap(type: DataType): boolean {
  switch (type.name) {
    case 'map':
      return true;
    case 'array':
      return hasMap(type.element);
    case 'struct':
      return type.fields.some((field) => hasMap(field.type));
    default:
      return false;
  }
}

function defineHash(
  name: string,
  type: DataType,
  kernel: (vectors: readonly Vector[], length: number) => Vector,
): void {
  library.define(name, {
    arity: [1, Number.POSITIVE_INFINITY],
    build: (args) => {
      if (args.some((arg) => hasMap(arg.type))) {
        throw new SqlError(`${name} cannot take maps`);
      }
      return new VectorExpression(name, args, type, kernel);
    },
  });
}

defineHash('hash', INTEGER, (vectors, length) =>
  new NumberVector(INTEGER, Float64Array.from(murmur3Vector(vectors, 42, length))),
);

defineHash('xxhash64', LONG, (vectors, length) => {
  const { highs, lows } = xxHash64Vector(vectors, 42n, length);
  const words = new Int32Array(length * 2);
  for (let i = 0; i < length; i++) {
    words[2 * i] = lows[i];
    words[2 * i + 1] = highs[i];
  }
  return new BigIntVector(LONG, Array.from(new BigInt64Array(words.buffer)));
});

library.scalar('md5', [BINARY], STRING, (bytes: Uint8Array) => toHex(md5(bytes)));
library.scalar(['sha', 'sha1'], [BINARY], STRING, (bytes: Uint8Array) => toHex(sha1(bytes)));
library.scalar('crc32', [BINARY], LONG, (bytes: Uint8Array) => crc32(bytes));
library.scalar('sha2', [BINARY, INTEGER], STRING, (bytes: Uint8Array, bits: number) => {
  const digest = sha2(bytes, bits);
  return digest && toHex(digest);
});

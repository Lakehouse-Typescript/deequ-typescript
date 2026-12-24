/** Checksums over bytes. The constants of SHA and MD5 are calculated the way they are defined. */

export function toHex(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) {
    text += HEX_PAIRS[byte];
  }
  return text;
}

const HEX_PAIRS: readonly string[] = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, '0'),
);

/** Creates a value on first use. */
function lazy<T>(create: () => T): () => T {
  let value: T | undefined;
  return () => {
    value ??= create();
    return value;
  };
}

const crcTable = lazy(() =>
  Int32Array.from({ length: 256 }, (_, i) => {
    let value = i;
    for (let bit = 0; bit < 8; bit++) {
      value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
    }
    return value;
  }),
);

export function crc32(bytes: Uint8Array): number {
  const table = crcTable();
  let crc = -1;
  for (let i = 0; i < bytes.length; i++) {
    crc = table[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return ~crc >>> 0;
}

/** Fills a message up to whole blocks: a one bit, zeros and the length in bits. */
function padMessage(bytes: Uint8Array, blockSize: number, littleEndian: boolean): DataView {
  const lengthSize = blockSize / 8;
  const size = Math.ceil((bytes.length + 1 + lengthSize) / blockSize) * blockSize;
  const padded = new Uint8Array(size);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setBigUint64(size - 8, BigInt(bytes.length) * 8n, littleEndian);
  return view;
}

function wordsToBytes(words: Int32Array, length: number, littleEndian = false): Uint8Array {
  const bytes = new Uint8Array(words.length * 4);
  const view = new DataView(bytes.buffer);
  words.forEach((word, i) => view.setInt32(i * 4, word, littleEndian));
  return bytes.subarray(0, length);
}

const MD5_SHIFTS = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];

const md5Constants = lazy(() =>
  Int32Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32)),
);

export function md5(bytes: Uint8Array): Uint8Array {
  const constants = md5Constants();
  const view = padMessage(bytes, 64, true);
  const state = Int32Array.of(0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476);
  for (let block = 0; block < view.byteLength; block += 64) {
    let [a, b, c, d] = state;
    for (let i = 0; i < 64; i++) {
      let mixed: number;
      let at: number;
      if (i < 16) {
        mixed = (b & c) | (~b & d);
        at = i;
      } else if (i < 32) {
        mixed = (d & b) | (~d & c);
        at = (5 * i + 1) & 15;
      } else if (i < 48) {
        mixed = b ^ c ^ d;
        at = (3 * i + 5) & 15;
      } else {
        mixed = c ^ (b | ~d);
        at = (7 * i) & 15;
      }
      const sum = (a + mixed + constants[i] + view.getInt32(block + at * 4, true)) | 0;
      const shift = MD5_SHIFTS[((i >> 4) << 2) | (i & 3)];
      a = d;
      d = c;
      c = b;
      b = (b + ((sum << shift) | (sum >>> (32 - shift)))) | 0;
    }
    state[0] += a;
    state[1] += b;
    state[2] += c;
    state[3] += d;
  }
  return wordsToBytes(state, 16, true);
}

const SHA1_CONSTANTS = [0x5a827999, 0x6ed9eba1, 0x8f1bbcdc, 0xca62c1d6];

export function sha1(bytes: Uint8Array): Uint8Array {
  const view = padMessage(bytes, 64, false);
  const state = Int32Array.of(0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0);
  const words = new Int32Array(80);
  for (let block = 0; block < view.byteLength; block += 64) {
    for (let i = 0; i < 80; i++) {
      if (i < 16) {
        words[i] = view.getInt32(block + i * 4);
      } else {
        const mixed = words[i - 3] ^ words[i - 8] ^ words[i - 14] ^ words[i - 16];
        words[i] = (mixed << 1) | (mixed >>> 31);
      }
    }
    let [a, b, c, d, e] = state;
    for (let i = 0; i < 80; i++) {
      const round = Math.floor(i / 20);
      const mixed =
        round === 0 ? (b & c) | (~b & d) : round === 2 ? (b & c) | (b & d) | (c & d) : b ^ c ^ d;
      const next = (((a << 5) | (a >>> 27)) + mixed + e + SHA1_CONSTANTS[round] + words[i]) | 0;
      e = d;
      d = c;
      c = (b << 30) | (b >>> 2);
      b = a;
      a = next;
    }
    state[0] += a;
    state[1] += b;
    state[2] += c;
    state[3] += d;
    state[4] += e;
  }
  return wordsToBytes(state, 20);
}

function primes(count: number): bigint[] {
  const found: number[] = [];
  for (let n = 2; found.length < count; n++) {
    if (found.every((prime) => n % prime !== 0)) {
      found.push(n);
    }
  }
  return found.map(BigInt);
}

/** The first 64 bits behind the point of the square or cube root of a number, as two words. */
function rootFraction(value: bigint, degree: 2n | 3n): [number, number] {
  const target = value << (64n * degree);
  let root = 1n << 72n;
  for (;;) {
    const next = ((degree - 1n) * root + target / root ** (degree - 1n)) / degree;
    if (next >= root) {
      return [Number(BigInt.asIntN(32, root >> 32n)), Number(BigInt.asIntN(32, root))];
    }
    root = next;
  }
}

/** The constants of the SHA-2 rounds; the high words alone are those of SHA-256. */
const roundConstants = lazy(() =>
  Int32Array.from(primes(80).flatMap((prime) => rootFraction(prime, 3n))),
);

/** The start values of SHA-256 and SHA-512, then those of SHA-224 and SHA-384. */
const startValues = lazy(() =>
  Int32Array.from(primes(16).flatMap((prime) => rootFraction(prime, 2n))),
);

/** A digest of the SHA-2 family, or NULL for a size it does not have. */
export function sha2(bytes: Uint8Array, bits: number): Uint8Array | null {
  const start = startValues();
  const half = (from: number, part: 0 | 1) =>
    Int32Array.from({ length: 8 }, (_, i) => start[from + i * 2 + part]);
  switch (bits) {
    case 0:
    case 256:
      return sha256(bytes, half(0, 0), 32);
    case 224:
      return sha256(bytes, half(16, 1), 28);
    case 384:
      return sha512(bytes, start.slice(16), 48);
    case 512:
      return sha512(bytes, start.slice(0, 16), 64);
    default:
      return null;
  }
}

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

function sha256(bytes: Uint8Array, state: Int32Array, length: number): Uint8Array {
  const constants = roundConstants();
  const view = padMessage(bytes, 64, false);
  const words = new Int32Array(64);
  for (let block = 0; block < view.byteLength; block += 64) {
    for (let i = 0; i < 64; i++) {
      if (i < 16) {
        words[i] = view.getInt32(block + i * 4);
      } else {
        const x = words[i - 15];
        const y = words[i - 2];
        words[i] =
          words[i - 16] +
          (rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)) +
          words[i - 7] +
          (rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10));
      }
    }
    let [a, b, c, d, e, f, g, h] = state;
    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const first = (h + s1 + ((e & f) ^ (~e & g)) + constants[i * 2] + words[i]) | 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const second = (s0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + first) | 0;
      d = c;
      c = b;
      b = a;
      a = (first + second) | 0;
    }
    [a, b, c, d, e, f, g, h].forEach((value, i) => {
      state[i] += value;
    });
  }
  return wordsToBytes(state, length);
}

/** The high word of a 64-bit value turned right; swap the words to get the low one. */
function rotrHigh(high: number, low: number, bits: number): number {
  return bits < 32
    ? (high >>> bits) | (low << (32 - bits))
    : (low >>> (bits - 32)) | (high << (64 - bits));
}

/** SHA-512 with every 64-bit value as a high and a low word next to each other. */
function sha512(bytes: Uint8Array, state: Int32Array, length: number): Uint8Array {
  const constants = roundConstants();
  const view = padMessage(bytes, 128, false);
  const words = new Int32Array(160);
  const v = new Int32Array(16);
  for (let block = 0; block < view.byteLength; block += 128) {
    for (let i = 0; i < 32; i++) {
      words[i] = view.getInt32(block + i * 4);
    }
    for (let i = 32; i < 160; i += 2) {
      const [xh, xl] = [words[i - 30], words[i - 29]];
      const [yh, yl] = [words[i - 4], words[i - 3]];
      const low =
        (words[i - 31] >>> 0) +
        (words[i - 13] >>> 0) +
        ((rotrHigh(xl, xh, 1) ^ rotrHigh(xl, xh, 8) ^ ((xl >>> 7) | (xh << 25))) >>> 0) +
        ((rotrHigh(yl, yh, 19) ^ rotrHigh(yl, yh, 61) ^ ((yl >>> 6) | (yh << 26))) >>> 0);
      words[i + 1] = low;
      words[i] =
        words[i - 32] +
        words[i - 14] +
        (rotrHigh(xh, xl, 1) ^ rotrHigh(xh, xl, 8) ^ (xh >>> 7)) +
        (rotrHigh(yh, yl, 19) ^ rotrHigh(yh, yl, 61) ^ (yh >>> 6)) +
        Math.floor(low / 2 ** 32);
    }
    v.set(state);
    for (let i = 0; i < 160; i += 2) {
      sha512Round(v, constants[i], constants[i + 1], words[i], words[i + 1]);
    }
    for (let i = 0; i < 16; i += 2) {
      const low = (state[i + 1] >>> 0) + (v[i + 1] >>> 0);
      state[i + 1] = low;
      state[i] += v[i] + (low >= 2 ** 32 ? 1 : 0);
    }
  }
  return wordsToBytes(state, length);
}

/** One round on the eight working values `a` to `h`, which take two words each. */
function sha512Round(v: Int32Array, kh: number, kl: number, wh: number, wl: number): void {
  const [ah, al, bh, bl, ch, cl] = v;
  const [eh, el, fh, fl, gh, gl] = [v[8], v[9], v[10], v[11], v[12], v[13]];
  const firstLow =
    (v[15] >>> 0) +
    ((rotrHigh(el, eh, 14) ^ rotrHigh(el, eh, 18) ^ rotrHigh(el, eh, 41)) >>> 0) +
    (((el & fl) ^ (~el & gl)) >>> 0) +
    (kl >>> 0) +
    (wl >>> 0);
  const firstHigh =
    v[14] +
    (rotrHigh(eh, el, 14) ^ rotrHigh(eh, el, 18) ^ rotrHigh(eh, el, 41)) +
    ((eh & fh) ^ (~eh & gh)) +
    kh +
    wh +
    Math.floor(firstLow / 2 ** 32);
  const secondLow =
    ((rotrHigh(al, ah, 28) ^ rotrHigh(al, ah, 34) ^ rotrHigh(al, ah, 39)) >>> 0) +
    (((al & bl) ^ (al & cl) ^ (bl & cl)) >>> 0);
  const secondHigh =
    (rotrHigh(ah, al, 28) ^ rotrHigh(ah, al, 34) ^ rotrHigh(ah, al, 39)) +
    ((ah & bh) ^ (ah & ch) ^ (bh & ch)) +
    Math.floor(secondLow / 2 ** 32);
  v.copyWithin(2, 0, 14);
  const eLow = (v[9] >>> 0) + (firstLow >>> 0);
  v[9] = eLow;
  v[8] += firstHigh + (eLow >= 2 ** 32 ? 1 : 0);
  const aLow = (firstLow >>> 0) + (secondLow >>> 0);
  v[1] = aLow;
  v[0] = firstHigh + secondHigh + (aLow >= 2 ** 32 ? 1 : 0);
}

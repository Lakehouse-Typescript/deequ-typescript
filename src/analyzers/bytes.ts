import { DeequError } from '../errors.ts';

/** Writes numbers in the byte order of Java. */
export class ByteWriter {
  #bytes = new Uint8Array(64);
  #view = new DataView(this.#bytes.buffer);
  #length = 0;

  #reserve(count: number): number {
    const start = this.#length;
    this.#length += count;
    if (this.#length > this.#bytes.length) {
      const next = new Uint8Array(Math.max(this.#length, this.#bytes.length * 2));
      next.set(this.#bytes.subarray(0, start));
      this.#bytes = next;
      this.#view = new DataView(next.buffer);
    }
    return start;
  }

  int(value: number): void {
    const at = this.#reserve(4);
    this.#view.setInt32(at, value);
  }

  long(value: number | bigint): void {
    const integer = BigInt(value);
    const at = this.#reserve(8);
    this.#view.setBigInt64(at, integer);
  }

  double(value: number): void {
    const at = this.#reserve(8);
    this.#view.setFloat64(at, value);
  }

  /** Writes the length and then the bytes. */
  block(bytes: Uint8Array): void {
    const at = this.#reserve(4 + bytes.length);
    this.#view.setInt32(at, bytes.length);
    this.#bytes.set(bytes, at + 4);
  }

  finish(): Uint8Array {
    return this.#bytes.slice(0, this.#length);
  }
}

/** Reads what a {@link ByteWriter} or Java's `DataOutputStream` has written. */
export class ByteReader {
  readonly #bytes: Uint8Array;
  readonly #view: DataView;
  #position = 0;

  constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
    this.#view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  #advance(count: number): number {
    const start = this.#position;
    if (count < 0 || start + count > this.#bytes.length) {
      throw new DeequError('INVALID_DATA', 'The state ends early');
    }
    this.#position += count;
    return start;
  }

  int(): number {
    return this.#view.getInt32(this.#advance(4));
  }

  bigLong(): bigint {
    return this.#view.getBigInt64(this.#advance(8));
  }

  long(): number {
    return Number(this.bigLong());
  }

  double(): number {
    return this.#view.getFloat64(this.#advance(8));
  }

  block(): Uint8Array {
    const length = this.int();
    const start = this.#advance(length);
    // Buffer.slice aliases the input, which callers may reuse.
    return new Uint8Array(this.#bytes.subarray(start, start + length));
  }
}

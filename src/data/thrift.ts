import { DeequError } from '../errors.ts';

/** A struct of Thrift: the values by the numbers of their fields. */
export type ThriftStruct = ReadonlyMap<number, ThriftValue>;

/** A value of a field; doubles are not read, as no metadata here has one that matters. */
export type ThriftValue = boolean | number | Uint8Array | readonly ThriftValue[] | ThriftStruct;

const TRUE = 1;
const FALSE = 2;
const BYTE = 3;
const DOUBLE = 7;
const BINARY = 8;
const LIST = 9;
const SET = 10;
const STRUCT = 12;

/** Reads the compact protocol of Thrift, in which Parquet stores its metadata. */
export class ThriftReader {
  readonly #bytes: Uint8Array;
  #at = 0;

  constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
  }

  /** Reads a struct up to its end, or until it has all the `wanted` fields. */
  struct(wanted?: readonly number[]): ThriftStruct {
    const fields = new Map<number, ThriftValue>();
    let id = 0;
    for (let header = this.#byte(); header !== 0; header = this.#byte()) {
      const delta = header >> 4;
      id = delta === 0 ? this.#integer() : id + delta;
      const type = header & 15;
      fields.set(id, type === TRUE || type === FALSE ? type === TRUE : this.#value(type));
      if (wanted?.every((field) => fields.has(field))) {
        break;
      }
    }
    return fields;
  }

  #value(type: number): ThriftValue {
    switch (type) {
      case TRUE:
      case FALSE:
        return this.#byte() === TRUE;
      case BYTE:
        return (this.#byte() << 24) >> 24;
      case 4:
      case 5:
      case 6:
        return this.#integer();
      case DOUBLE:
        this.#skip(8);
        return Number.NaN;
      case BINARY: {
        const length = this.#varint();
        this.#skip(length);
        return this.#bytes.subarray(this.#at - length, this.#at);
      }
      case LIST:
      case SET:
        return this.#list();
      case STRUCT:
        return this.struct();
      default:
        throw new DeequError('INVALID_DATA', 'The metadata of the Parquet file is damaged');
    }
  }

  #list(): ThriftValue[] {
    const header = this.#byte();
    const size = header >> 4 === 15 ? this.#varint() : header >> 4;
    const items: ThriftValue[] = [];
    for (let i = 0; i < size; i++) {
      items.push(this.#value(header & 15));
    }
    return items;
  }

  #skip(count: number): void {
    this.#at += count;
    if (this.#at > this.#bytes.length) {
      throw new DeequError('INVALID_DATA', 'The metadata of the Parquet file is cut off');
    }
  }

  #byte(): number {
    this.#skip(1);
    return this.#bytes[this.#at - 1];
  }

  #varint(): number {
    let value = 0;
    let factor = 1;
    let byte: number;
    do {
      byte = this.#byte();
      value += (byte & 127) * factor;
      factor *= 128;
    } while (byte >= 128);
    return value;
  }

  #integer(): number {
    const value = this.#varint();
    return value % 2 === 0 ? value / 2 : -(value + 1) / 2;
  }
}

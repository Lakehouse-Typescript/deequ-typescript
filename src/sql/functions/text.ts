import type { DataType } from '../../types/data-type.ts';
import { NumberVector, StringVector, type Vector } from '../../vector/vector.ts';

/** Helpers that count characters as code points, while JavaScript counts UTF-16 units. */

const SURROGATE = /[\ud800-\udfff]/;

/** Whether some characters of a text take two UTF-16 units. */
function hasPairs(text: string): boolean {
  return SURROGATE.test(text);
}

function isPairAt(text: string, at: number): boolean {
  return (
    (text.charCodeAt(at) & 0xfc00) === 0xd800 && (text.charCodeAt(at + 1) & 0xfc00) === 0xdc00
  );
}

/** The characters, as the text itself if each is one UTF-16 unit. */
export function charactersOf(text: string): ArrayLike<string> {
  return hasPairs(text) ? Array.from(text) : text;
}

/** The number of characters. */
export function countCharacters(text: string): number {
  let { length } = text;
  if (hasPairs(text)) {
    for (let i = 0; i < text.length; i++) {
      if (isPairAt(text, i)) {
        length--;
        i++;
      }
    }
  }
  return length;
}

/** The index in UTF-16 units that lies a number of characters behind another one. */
export function skipCharacters(text: string, count: number, from = 0): number {
  let at = from;
  for (let i = 0; i < count && at < text.length; i++) {
    at += isPairAt(text, at) ? 2 : 1;
  }
  return at;
}

/** The characters from `start` up to but not including `end`. */
export function sliceCharacters(text: string, start: number, end: number): string {
  if (end <= start) {
    return '';
  }
  if (!hasPairs(text)) {
    return text.slice(Math.max(start, 0), Math.max(end, 0));
  }
  const from = skipCharacters(text, start);
  return text.slice(from, skipCharacters(text, end - Math.max(start, 0), from));
}

/** Characters from a position that counts from 1, or from the end when it is negative. */
export function substring(text: string, position: number, length: number): string {
  if (hasPairs(text)) {
    const start = position < 0 ? countCharacters(text) + position : Math.max(position - 1, 0);
    return sliceCharacters(text, start, start + length);
  }
  const start = position > 0 ? position - 1 : position < 0 ? text.length + position : 0;
  const end = start + length;
  return end <= start || end <= 0 ? '' : text.slice(start < 0 ? 0 : start, end);
}

export type Side = 'both' | 'start' | 'end';

/** Cuts off blanks and, if `least` is 0, control characters like `String.trim` in Java. */
export function trimBlanks(text: string, side: Side, least = 0x20): string {
  const isBlank = (at: number): boolean => {
    const code = text.charCodeAt(at);
    return code >= least && code <= 0x20;
  };
  let start = 0;
  let end = text.length;
  while (side !== 'end' && start < end && isBlank(start)) {
    start++;
  }
  while (side !== 'start' && end > start && isBlank(end - 1)) {
    end--;
  }
  return text.slice(start, end);
}

const NON_ASCII = /[\u0080-\uffff]/;

/** The number of bytes of a text in UTF-8. */
export function countBytes(text: string): number {
  let count = text.length;
  const first = text.length >= 32 ? text.search(NON_ASCII) : 0;
  if (first < 0) {
    return count;
  }
  for (let i = first; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit >= 0x800) {
      // A pair takes four bytes. TextEncoder replaces a lone surrogate with U+FFFD.
      count += 2;
      if (isPairAt(text, i)) {
        i++;
      }
    } else if (unit >= 0x80) {
      count++;
    }
  }
  return count;
}

/** Applies a function to every text of a column, once while the same value repeats. */
export function mapTexts(
  vector: Vector,
  type: DataType,
  compute: (text: string) => string,
): Vector {
  const { values, nulls, length } = vector as StringVector;
  const result = new Array<string>(length);
  let last: string | undefined;
  let lastResult = '';
  for (let i = 0; i < length; i++) {
    if (nulls !== null && nulls[i] === 1) {
      result[i] = '';
      continue;
    }
    const text = values[i];
    if (text !== last) {
      last = text;
      lastResult = compute(text);
    }
    result[i] = lastResult;
  }
  return new StringVector(type, result, nulls);
}

/** Computes a number from every text of a column. */
export function measureTexts(
  vector: Vector,
  type: DataType,
  compute: (text: string) => number,
): Vector {
  const { values, nulls, length } = vector as StringVector;
  const result = new Float64Array(length);
  for (let i = 0; i < length; i++) {
    result[i] = compute(values[i]);
  }
  return new NumberVector(type, result, nulls);
}

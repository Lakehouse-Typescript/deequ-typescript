import { SqlError } from '../../errors.ts';
import type { Cell } from '../../vector/vector.ts';

/** Results of functions can be so long that JavaScript fails; these helpers check it before. */

/** The longest text that V8 can make. Java's limit is four times as high. */
const MAX_TEXT = 2 ** 29 - 24;
/** Longer arrays would take many times the memory for each element. */
export const MAX_ARRAY = 2 ** 25;

/** Fails if a text or a number of bytes would be too long. */
export function checkTextLength(name: string, length: number): void {
  if (length > MAX_TEXT) {
    throw new SqlError(`The result of ${name} would be too long, with a length of ${length}`);
  }
}

/** Fails if an array would have too many elements. */
export function checkArrayLength(name: string, length: number): void {
  if (length > MAX_ARRAY) {
    throw new SqlError(`The result of ${name} would be too long, with ${length} elements`);
  }
}

/** Puts texts together with a separator between them. */
export function joinTexts(name: string, parts: readonly string[], separator: string): string {
  const between = separator.length * Math.max(parts.length - 1, 0);
  checkTextLength(name, totalLength(parts) + between);
  return parts.join(separator);
}

/** Puts bytes together. */
export function joinBytes(name: string, parts: readonly Uint8Array[]): Uint8Array {
  const length = totalLength(parts);
  checkTextLength(name, length);
  const joined = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    joined.set(part, at);
    at += part.length;
  }
  return joined;
}

/** Puts the elements of arrays together. */
export function joinArrays(name: string, parts: readonly (readonly Cell[])[]): Cell[] {
  checkArrayLength(name, totalLength(parts));
  return parts.flat();
}

function totalLength(parts: readonly { readonly length: number }[]): number {
  let length = 0;
  for (const part of parts) {
    length += part.length;
  }
  return length;
}

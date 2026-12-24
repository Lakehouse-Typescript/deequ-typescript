import { finishMurmur, mixMurmur } from '../sql/functions/hash.ts';

/** Scala's `MurmurHash3.stringHash`, which takes two characters at a time. */
export function stringHash(text: string, seed: number): number {
  let hash = seed;
  let at = 0;
  for (; at + 1 < text.length; at += 2) {
    hash = mixMurmur(hash, (text.charCodeAt(at) << 16) + text.charCodeAt(at + 1));
  }
  if (at < text.length) {
    let last = Math.imul(text.charCodeAt(at), 0xcc9e2d51);
    last = (last << 15) | (last >>> 17);
    hash ^= Math.imul(last, 0x1b873593);
  }
  return finishMurmur(hash, text.length);
}

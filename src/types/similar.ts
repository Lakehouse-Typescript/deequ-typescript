function foldedCharacters(name: string): ArrayLike<string> {
  const lower = name.toLowerCase();
  return /[\ud800-\udbff]/.test(lower) ? Array.from(lower) : lower;
}

/** The name most like the wanted one, regardless of case, if one is close enough to be a typo. */
export function similarName(wanted: string, names: Iterable<string>): string | undefined {
  const target = foldedCharacters(wanted);
  let best: string | undefined;
  let least = Number.POSITIVE_INFINITY;
  for (const name of names) {
    const candidate = foldedCharacters(name);
    const limit = Math.min(least - 1, Math.floor(0.4 * Math.max(candidate.length, target.length)));
    const distance = editDistance(target, candidate, limit);
    if (distance >= 0) {
      best = name;
      least = distance;
      if (distance === 0) {
        break;
      }
    }
  }
  return best;
}

/** Adds the name that was probably meant to a message about an unknown one. */
export function withSimilarName(message: string, wanted: string, names: Iterable<string>): string {
  const name = similarName(wanted, names);
  if (name === undefined) {
    return message;
  }
  return `${message}${/[.!?]$/.test(message) ? '' : '.'} Did you mean \`${name}\`?`;
}

/**
 * The number of characters to insert, delete or replace to get from one text to the other, or -1
 * if it is above the limit.
 */
export function editDistance(
  a: ArrayLike<string>,
  b: ArrayLike<string>,
  limit = Number.POSITIVE_INFINITY,
): number {
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  if (long.length - short.length > limit) {
    return -1;
  }
  // Matching ends require no edits. Keep offsets to avoid copying either input.
  let start = 0;
  while (start < short.length && short[start] === long[start]) {
    start++;
  }
  let width = short.length - start;
  let height = long.length - start;
  while (width > 0 && short[start + width - 1] === long[start + height - 1]) {
    width--;
    height--;
  }
  if (width === 0) {
    return height;
  }

  // The distances from the first characters of `long` to all beginnings of `short`. Those that
  // differ in length by more than the limit are too far away and need no calculation.
  const row = Array.from({ length: width + 1 }, (_, i) => i);
  for (let i = 1; i <= height; i++) {
    const from = Math.max(1, i - limit);
    const to = Math.min(width, i + limit);
    let before = row[from - 1];
    row[from - 1] = from === 1 ? i : limit + 1;
    let least = row[from - 1];
    for (let j = from; j <= to; j++) {
      const replaced = before + (long[start + i - 1] === short[start + j - 1] ? 0 : 1);
      before = row[j];
      row[j] = Math.min(before + 1, row[j - 1] + 1, replaced);
      least = Math.min(least, row[j]);
    }
    if (least > limit) {
      return -1;
    }
  }
  const distance = row[width];
  return distance > limit ? -1 : distance;
}

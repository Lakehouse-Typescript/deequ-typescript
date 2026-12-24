/** The name most like the wanted one, regardless of case, if one is close enough to be a typo. */
export function similarName(wanted: string, names: Iterable<string>): string | undefined {
  const target = wanted.toLowerCase();
  let best: string | undefined;
  let least = Number.POSITIVE_INFINITY;
  for (const name of names) {
    const limit = Math.floor(0.4 * Math.max(name.length, wanted.length));
    if (Math.abs(name.length - wanted.length) <= limit) {
      const distance = editDistance(target, name.toLowerCase());
      if (distance <= limit && distance < least) {
        best = name;
        least = distance;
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
  // The distances from the first characters of `long` to all beginnings of `short`. Those that
  // differ in length by more than the limit are too far away and need no calculation.
  const row = Array.from({ length: short.length + 1 }, (_, i) => i);
  for (let i = 1; i <= long.length; i++) {
    const from = Math.max(1, i - limit);
    const to = Math.min(short.length, i + limit);
    let before = row[from - 1];
    row[from - 1] = from === 1 ? i : limit + 1;
    let least = row[from - 1];
    for (let j = from; j <= to; j++) {
      const replaced = before + (long[i - 1] === short[j - 1] ? 0 : 1);
      before = row[j];
      row[j] = Math.min(before + 1, row[j - 1] + 1, replaced);
      least = Math.min(least, row[j]);
    }
    if (least > limit) {
      return -1;
    }
  }
  const distance = row[short.length];
  return distance > limit ? -1 : distance;
}

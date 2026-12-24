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

/** The number of characters to insert, delete or replace to get from one text to the other. */
export function editDistance(a: ArrayLike<string>, b: ArrayLike<string>): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      const replaced = row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1);
      next.push(Math.min(row[j] + 1, next[j - 1] + 1, replaced));
    }
    row = next;
  }
  return row[b.length];
}

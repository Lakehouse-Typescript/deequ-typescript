const MOST_REMEMBERED = 1000;

/** Keeps the results for the last texts, for example compiled patterns. */
export function remember<T>(compute: (text: string) => T): (text: string) => T {
  const seen = new Map<string, T>();
  return (text) => {
    let result = seen.get(text);
    if (result === undefined) {
      result = compute(text);
      if (seen.size >= MOST_REMEMBERED) {
        seen.clear();
      }
      seen.set(text, result);
    }
    return result;
  };
}

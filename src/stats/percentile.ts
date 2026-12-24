/** The exact percentile of ascending numbers, interpolated as Spark's `percentile` does. */
export function percentile(sorted: Float64Array, fraction: number): number {
  const position = (sorted.length - 1) * fraction;
  const lower = Math.floor(position);
  const higher = Math.ceil(position);
  const low = sorted[lower];
  const high = sorted[higher];
  return lower === higher || low === high
    ? low
    : (higher - position) * low + (position - lower) * high;
}

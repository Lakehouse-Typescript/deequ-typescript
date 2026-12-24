import assert from 'node:assert/strict';
import type { Anomaly } from '../../src/anomaly/index.ts';

/** The positions and values of anomalies; all of them have the confidence 1. */
export function found(anomalies: readonly (readonly [number, Anomaly])[]) {
  return anomalies.map(([position, { value, confidence }]) => {
    assert.equal(confidence, 1);
    return [position, value];
  });
}

/** Checks that an argument is refused with this message. */
export function invalid(action: () => unknown, message: string): void {
  assert.throws(action, { code: 'INVALID_ARGUMENT', message });
}

/** The numbers from `from` to `to`, both included, with their values in a series. */
export function positions(data: readonly number[], from: number, to: number, step = 1) {
  const result: [number, number][] = [];
  for (let i = from; i <= to; i += step) {
    result.push([i, data[i]]);
  }
  return result;
}

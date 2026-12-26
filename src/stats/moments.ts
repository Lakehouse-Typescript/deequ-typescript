/** Count, mean and the sums of the second to fourth powers of the distances to the mean. */
export interface Moments {
  readonly n: number;
  readonly avg: number;
  readonly m2: number;
  readonly m3: number;
  readonly m4: number;
}

const NO_MOMENTS: Moments = { n: 0, avg: 0, m2: 0, m3: 0, m4: 0 };

/** Collects central moments with the update formulas of Spark. */
export class MomentsAccumulator {
  #n = 0;
  #avg = 0;
  #m2 = 0;
  #m3 = 0;
  #m4 = 0;

  add(value: number): void {
    const n = this.#n + 1;
    const delta = value - this.#avg;
    const deltaN = delta / n;
    const delta2 = delta * delta;
    const deltaN2 = deltaN * deltaN;
    this.#n = n;
    this.#avg += deltaN;
    this.#m2 += delta * (delta - deltaN);
    this.#m3 = this.#m3 - 3 * deltaN * this.#m2 + delta * (delta2 - deltaN2);
    this.#m4 =
      this.#m4 -
      4 * deltaN * this.#m3 -
      6 * deltaN2 * this.#m2 +
      delta * (delta * delta2 - deltaN * deltaN2);
  }

  addAll(values: Float64Array): void {
    for (let i = 0; i < values.length; i++) {
      this.add(values[i]);
    }
  }

  /** The moments so far, after the merge with an empty state that ends every Spark aggregation. */
  result(): Moments {
    const moments = { n: this.#n, avg: this.#avg, m2: this.#m2, m3: this.#m3, m4: this.#m4 };
    return mergeMoments(NO_MOMENTS, moments);
  }
}

/** Combines the moments of two groups of values. */
export function mergeMoments(a: Moments, b: Moments): Moments {
  const n = a.n + b.n;
  const delta = b.avg - a.avg;
  const deltaN = n === 0 ? 0 : delta / n;
  const deltaN2 = deltaN * deltaN;
  return {
    n,
    avg: a.avg + deltaN * b.n,
    m2: a.m2 + b.m2 + delta * deltaN * a.n * b.n,
    m3:
      a.m3 +
      b.m3 +
      delta * deltaN2 * a.n * b.n * (a.n - b.n) +
      3 * deltaN * (a.n * b.m2 - b.n * a.m2),
    m4:
      a.m4 +
      b.m4 +
      delta * deltaN2 * deltaN * a.n * b.n * (a.n * a.n - a.n * b.n + b.n * b.n) +
      6 * deltaN2 * (a.n * a.n * b.m2 + b.n * b.n * a.m2) +
      4 * deltaN * (a.n * b.m3 - b.n * a.m3),
  };
}

/** What the correlation of two columns is computed from. */
export interface CoMoments {
  readonly n: number;
  readonly xAvg: number;
  readonly yAvg: number;
  readonly ck: number;
  readonly xMk: number;
  readonly yMk: number;
}

/** Keep the usual rounding unless multiplying the two sums of squares loses their scale. */
export function correlationDivisor(xMk: number, yMk: number): number {
  const product = xMk * yMk;
  if (product >= 2 ** -1022 && Number.isFinite(product)) {
    return Math.sqrt(product);
  }
  return xMk === yMk && xMk >= 0 ? xMk : Math.sqrt(xMk) * Math.sqrt(yMk);
}

const NO_CO_MOMENTS: CoMoments = { n: 0, xAvg: 0, yAvg: 0, ck: 0, xMk: 0, yMk: 0 };

/** Collects pairs of values with the update formulas of Spark. */
export class CoMomentsAccumulator {
  #n = 0;
  #xAvg = 0;
  #yAvg = 0;
  #ck = 0;
  #xMk = 0;
  #yMk = 0;

  add(x: number, y: number): void {
    const n = this.#n + 1;
    const dx = x - this.#xAvg;
    const dy = y - this.#yAvg;
    this.#n = n;
    this.#xAvg += dx / n;
    this.#yAvg += dy / n;
    this.#ck += dx * (y - this.#yAvg);
    this.#xMk += dx * (x - this.#xAvg);
    this.#yMk += dy * (y - this.#yAvg);
  }

  addAll(xs: Float64Array, ys: Float64Array): void {
    for (let i = 0; i < xs.length; i++) {
      this.add(xs[i], ys[i]);
    }
  }

  /** The state so far, after the merge with an empty state that ends every Spark aggregation. */
  result(): CoMoments {
    return mergeCoMoments(NO_CO_MOMENTS, {
      n: this.#n,
      xAvg: this.#xAvg,
      yAvg: this.#yAvg,
      ck: this.#ck,
      xMk: this.#xMk,
      yMk: this.#yMk,
    });
  }
}

/** Combines the states of two groups of pairs. */
export function mergeCoMoments(a: CoMoments, b: CoMoments): CoMoments {
  const n = a.n + b.n;
  const dx = b.xAvg - a.xAvg;
  const dy = b.yAvg - a.yAvg;
  const dxN = n === 0 ? 0 : dx / n;
  const dyN = n === 0 ? 0 : dy / n;
  return {
    n,
    xAvg: a.xAvg + dxN * b.n,
    yAvg: a.yAvg + dyN * b.n,
    ck: a.ck + b.ck + dx * dyN * a.n * b.n,
    xMk: a.xMk + b.xMk + dx * dxN * a.n * b.n,
    yMk: a.yMk + b.yMk + dy * dyN * a.n * b.n,
  };
}

import { DeequError } from '../errors.ts';

/*
 * A port of Breeze's LBFGSB, after "A limited memory algorithm for bound constrained
 * optimization" by Byrd, Lu, Nocedal and Zhu. Sums are added up in the same order as in Breeze
 * and the reference BLAS and LAPACK: the approximate gradient is noisy enough for another
 * rounding to end at other parameters.
 */

type Vector = Float64Array;

/** The columns of a matrix. */
type Matrix = readonly Vector[];

/** The function to minimize; it must not keep or change its argument. */
export type Objective = (x: Float64Array) => number;

interface Bounds {
  readonly lower: readonly number[];
  readonly upper: readonly number[];
}

/** A point with the value and the gradient of the function there. */
interface Evaluation {
  readonly x: Vector;
  readonly value: number;
  readonly gradient: Vector;
}

/** A point on the search line. */
interface Probe extends Evaluation {
  readonly t: number;
  readonly slope: number;
}

/** The last steps and the Hessian made from them, theta * I - W * M * W'. */
interface History {
  readonly steps: readonly Vector[];
  readonly gradientChanges: readonly Vector[];
  readonly theta: number;
  readonly w: Matrix;
  readonly m: Matrix;
}

const MAX_ITERATIONS = 100;
const MAX_SEARCH_STEPS = 64;
const TOLERANCE = 1e-8;
const PROJECTED_TOLERANCE = 1e-5;
const REMEMBERED_STEPS = 5;
const REMEMBERED_VALUES = 20;
const GRADIENT_STEP = 1e-5;
const EMPTY_HISTORY: History = { steps: [], gradientChanges: [], theta: 1, w: [], m: [] };

/** Finds a minimum of the function inside the given bounds, without needing its gradient. */
export function minimizeWithinBounds(
  objective: Objective,
  start: readonly number[],
  lower: readonly number[],
  upper: readonly number[],
): Float64Array {
  const bounds = { lower, upper };
  let state = evaluate(objective, Float64Array.from(start));
  let history = EMPTY_HISTORY;
  let failedBefore = false;
  let iteration = 0;
  // Breeze starts this list with infinity, so nothing counts as settled until that is dropped.
  let values = [Infinity];
  const change = TOLERANCE * Math.abs(state.value);
  const isSettled = () =>
    values.length > 1 && Math.abs(state.value - Math.max(...values)) <= change;

  while (iteration < MAX_ITERATIONS && !isSettled() && !isStationary(state, bounds)) {
    const { point, c } = cauchyPoint(state, history, bounds);
    const target = iteration === 0 ? point : minimizeSubspace(state, history, bounds, point, c);
    const next = searchLine(objective, state, subtract(target, state.x), bounds);
    if (next !== undefined) {
      history = updateHistory(history, state, next);
      state = next;
      values = [...values, state.value].slice(-REMEMBERED_VALUES);
      iteration++;
    } else if (failedBefore) {
      break;
    } else {
      history = EMPTY_HISTORY;
    }
    failedBefore = next === undefined;
  }
  return state.x;
}

function evaluate(objective: Objective, x: Vector): Evaluation {
  const value = objective(x);
  const moved = x.slice();
  const gradient = x.map((_, i) => {
    moved[i] += GRADIENT_STEP;
    const slope = (objective(moved) - value) / GRADIENT_STEP;
    moved[i] -= GRADIENT_STEP;
    return slope;
  });
  return { x, value, gradient };
}

function isStationary({ x, value, gradient }: Evaluation, { lower, upper }: Bounds): boolean {
  let largest = 0;
  let squares = 0;
  for (let i = 0; i < x.length; i++) {
    const target = x[i] - gradient[i];
    const projected = target <= lower[i] ? lower[i] : upper[i] <= target ? upper[i] : target;
    largest = Math.max(largest, Math.abs(projected - x[i]));
    squares += gradient[i] * gradient[i];
  }
  return (
    largest < PROJECTED_TOLERANCE ||
    Math.sqrt(squares) <= Math.max(TOLERANCE * Math.abs(value), 1e-8)
  );
}

function clamp(x: Vector, { lower, upper }: Bounds): Vector {
  return x.map((v, i) => (v > upper[i] ? upper[i] : v < lower[i] ? lower[i] : v));
}

/** Follows the gradient, bent at the bounds, to the first minimum of the quadratic model. */
function cauchyPoint(
  { x, gradient }: Evaluation,
  { theta, w, m }: History,
  bounds: Bounds,
): { point: Vector; c: Vector } {
  const { lower, upper } = bounds;
  const direction = new Float64Array(x.length);
  const breaks = gradient.map((g, i) => {
    if (g === 0) {
      return Number.MAX_VALUE;
    }
    const t = (x[i] - (g < 0 ? upper[i] : lower[i])) / g;
    direction[i] = t === 0 ? 0 : -g;
    return t;
  });
  const order = Array.from(breaks.keys()).sort((a, b) =>
    breaks[a] < breaks[b] ? -1 : breaks[b] < breaks[a] ? 1 : 0,
  );

  const point = x.slice();
  let p: Vector = Float64Array.from(w, (column) => sumOfProducts(column, direction));
  let c: Vector = new Float64Array(w.length);
  let slope = dot(gradient, direction);
  let curvature = -theta * slope - dot(p, multiply(m, p));
  let step = -slope / curvature;
  let reached = 0;
  let next = order.findIndex((i) => breaks[i] !== 0);
  while (next < order.length && breaks[order[next]] - reached <= step) {
    const i = order[next];
    const g = gradient[i];
    const length = breaks[i] - reached;
    point[i] = direction[i] > 0 ? upper[i] : lower[i];
    c = addScaled(c, p, length);
    const row = rowOf(w, i);
    slope +=
      length * curvature +
      g * g +
      theta * g * (point[i] - x[i]) -
      dot(scale(row, g), multiply(m, c));
    curvature +=
      -theta * g * g -
      2 * (g * sumOfProducts(row, multiply(m, p))) -
      g * g * sumOfProducts(row, multiply(m, row));
    p = addScaled(p, row, g);
    direction[i] = 0;
    step = -slope / curvature;
    reached = breaks[i];
    next++;
  }

  // Breeze gets NaN here, and fails, if every variable with a gradient has hit its bound.
  step = step > 0 ? step : 0;
  reached += step;
  for (const i of order.slice(next)) {
    point[i] = x[i] + reached * direction[i];
  }
  return { point: clamp(point, bounds), c: addScaled(c, p, step) };
}

/** Minimizes the quadratic model over the variables that are not at a bound. */
function minimizeSubspace(
  { x, gradient }: Evaluation,
  { theta, w, m }: History,
  bounds: Bounds,
  cauchy: Vector,
  c: Vector,
): Vector {
  const { lower, upper } = bounds;
  const size = w.length;
  const inverseTheta = 1 / theta;
  const free = Array.from(cauchy.keys()).filter(
    (i) => cauchy[i] !== upper[i] && cauchy[i] !== lower[i],
  );
  const wz = free.map((i) => rowOf(w, i));
  const correction = multiply(w, multiply(m, c), x.length);
  const residual = Float64Array.from(
    free,
    (i) => gradient[i] + (cauchy[i] - x[i]) * theta - correction[i],
  );
  const system = Array.from(m.keys(), (j) => {
    const column = scale(multiply(wz, rowOf(wz, j), size), inverseTheta);
    return multiply(m, column).map((v, i) => (i === j ? 1 : 0) - v);
  });
  const v = solve(system, multiply(m, multiply(wz, residual, size)));
  const direction = residual.map(
    (r, i) => -(r * inverseTheta + sumOfProducts(wz[i], v) * (inverseTheta * inverseTheta)),
  );

  let length = 1;
  free.forEach((variable, i) => {
    const d = direction[i];
    if (d !== 0) {
      const bound = d > 0 ? upper[variable] : lower[variable];
      length = Math.min(length, (bound - cauchy[variable]) / d);
    }
  });
  const target = cauchy.slice();
  free.forEach((variable, i) => {
    target[variable] += direction[i] * length;
  });
  return clamp(target, bounds);
}

/** Looks for a step that satisfies the strong Wolfe conditions, or ends at a bound. */
function searchLine(
  objective: Objective,
  state: Evaluation,
  direction: Vector,
  bounds: Bounds,
): Probe | undefined {
  const origin = { ...state, t: 0, slope: dot(state.gradient, direction) };
  const bound = longestStep(state.x, direction, bounds);
  if (origin.slope > 0) {
    return undefined;
  }
  const probe = (t: number): Probe => {
    const reached = evaluate(objective, clamp(addScaled(state.x, direction, t), bounds));
    return { ...reached, t, slope: dot(reached.gradient, direction) };
  };
  const isTooHigh = ({ t, value }: Probe) => value > origin.value + 1e-4 * t * origin.slope;
  const isFlat = ({ slope }: Probe) => Math.abs(slope) <= 0.9 * Math.abs(origin.slope);

  const zoom = (low: Probe, high: Probe): Probe | undefined => {
    for (let round = 0; round < MAX_SEARCH_STEPS; round++) {
      const t = low.t > high.t ? interpolate(high, low) : interpolate(low, high);
      if (Number.isNaN(t)) {
        return undefined;
      }
      const current = probe(t);
      if (isTooHigh(current) || current.value >= low.value) {
        high = current;
        continue;
      }
      if (isFlat(current)) {
        return current;
      }
      if (current.slope * (high.t - low.t) >= 0) {
        high = low;
      }
      low = current;
    }
    return undefined;
  };

  let t = 1;
  let low: Probe = origin;
  for (let round = 0; round < MAX_SEARCH_STEPS; round++) {
    const current = probe(t);
    if (!Number.isFinite(current.value)) {
      t /= 2;
      continue;
    }
    if (isTooHigh(current) || (current.value >= low.value && round > 0)) {
      return zoom(low, current);
    }
    if (isFlat(current)) {
      return current;
    }
    if (current.slope >= 0) {
      return zoom(current, low);
    }
    if (t === bound) {
      return current;
    }
    low = current;
    t = Math.min(t * 1.5, bound);
  }
  return undefined;
}

/** How far the direction can be followed before the first variable hits its bound. */
function longestStep(x: Vector, direction: Vector, { lower, upper }: Bounds): number {
  let longest = Infinity;
  for (let i = 0; i < x.length; i++) {
    const d = direction[i];
    if (d !== 0) {
      const length = ((d < 0 ? lower[i] : upper[i]) - x[i]) / d;
      if (!(length > 0)) {
        throw new DeequError('INVALID_DATA', 'The function to minimize is not finite.');
      }
      longest = Math.min(longest, length);
    }
  }
  return longest;
}

/** The minimum of the cubic through two points, kept away from both of them. */
function interpolate(left: Probe, right: Probe): number {
  const width = right.t - left.t;
  const d1 = left.slope + right.slope - (3 * (left.value - right.value)) / (left.t - right.t);
  const d2 = Math.sqrt(d1 * d1 - left.slope * right.slope);
  const t = right.t - (width * (right.slope + d2 - d1)) / (right.slope - left.slope + 2 * d2);
  const nearest = left.t + 0.1 * width;
  const farthest = left.t + 0.9 * width;
  return t < nearest ? nearest : t > farthest ? farthest : t;
}

function updateHistory(history: History, from: Evaluation, to: Evaluation): History {
  const step = subtract(to.x, from.x);
  const change = subtract(to.gradient, from.gradient);
  const product = dot(change, step);
  if (!(2.2e-16 * Math.sqrt(sumOfProducts(change, change)) < Math.abs(product))) {
    return history;
  }
  const steps = [...history.steps, step].slice(-REMEMBERED_STEPS);
  const gradientChanges = [...history.gradientChanges, change].slice(-REMEMBERED_STEPS);
  const theta = dot(change, change) / product;
  const w = [...gradientChanges, ...steps.map((s) => scale(s, theta))];

  const count = steps.length;
  const inverse = w.map(() => new Float64Array(w.length));
  for (let i = 0; i < count; i++) {
    inverse[i][i] = -sumOfProducts(steps[i], gradientChanges[i]);
    for (let j = 0; j < i; j++) {
      const entry = sumOfProducts(steps[i], gradientChanges[j]);
      inverse[j][count + i] = entry;
      inverse[count + i][j] = entry;
    }
    for (let j = 0; j < count; j++) {
      inverse[count + j][count + i] = sumOfProducts(steps[i], steps[j]) * theta;
    }
  }
  return { steps, gradientChanges, theta, w, m: invert(inverse) };
}

function subtract(a: Vector, b: Vector): Vector {
  return a.map((v, i) => v - b[i]);
}

function scale(a: Vector, factor: number): Vector {
  return a.map((v) => v * factor);
}

function addScaled(a: Vector, b: Vector, factor: number): Vector {
  return a.map((v, i) => v + b[i] * factor);
}

function rowOf(matrix: Matrix, row: number): Vector {
  return Float64Array.from(matrix, (column) => column[row]);
}

/** The inner product as BLAS computes it, from the first element to the last. */
function sumOfProducts(a: Vector, b: Vector): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    sum += a[i] * b[i];
  }
  return sum;
}

/** The inner product as Breeze computes it for dense vectors, with several partial sums. */
function dot(a: Vector, b: Vector): number {
  const { length } = a;
  if (length < 8) {
    let [even, odd] = [0, 0];
    for (let i = length - 1; i >= 0; i--) {
      if (i % 2 === 0) {
        even += a[i] * b[i];
      } else {
        odd += a[i] * b[i];
      }
    }
    return even + odd;
  }
  const sums = new Float64Array(8);
  const extra = length % 8;
  for (let i = 0; i < length; i++) {
    sums[i < extra ? 0 : (i - extra) % 8] += a[i] * b[i];
  }
  return sums.reduce((total, sum) => total + sum);
}

function multiply(matrix: Matrix, x: Vector, rows: number = matrix.length): Vector {
  const result = new Float64Array(rows);
  matrix.forEach((column, j) => {
    for (let i = 0; i < rows; i++) {
      result[i] += column[i] * x[j];
    }
  });
  return result;
}

function swap<T>(items: { [index: number]: T }, a: number, b: number): void {
  const item = items[a];
  items[a] = items[b];
  items[b] = item;
}

/** Splits a square matrix into triangular factors, stored in one matrix, and row swaps. */
function factorize(matrix: Matrix): { factors: Vector[]; swaps: number[] } {
  const factors = matrix.map((column) => column.slice());
  const swaps = factors.map((column, k) => {
    let pivot = k;
    for (let i = k + 1; i < column.length; i++) {
      if (Math.abs(column[i]) > Math.abs(column[pivot])) {
        pivot = i;
      }
    }
    if (column[pivot] === 0) {
      throw new DeequError('INVALID_DATA', 'The minimization met a singular matrix.');
    }
    factors.forEach((other) => swap(other, k, pivot));
    const inverse = 1 / column[k];
    for (let i = k + 1; i < column.length; i++) {
      column[i] *= inverse;
    }
    for (const other of factors.slice(k + 1)) {
      for (let i = k + 1; i < column.length; i++) {
        other[i] -= other[k] * column[i];
      }
    }
    return pivot;
  });
  return { factors, swaps };
}

function solve(matrix: Matrix, b: Vector): Vector {
  const { factors, swaps } = factorize(matrix);
  const x = b.slice();
  swaps.forEach((pivot, k) => swap(x, k, pivot));
  factors.forEach((column, k) => {
    for (let i = k + 1; i < x.length; i++) {
      x[i] -= x[k] * column[i];
    }
  });
  for (let k = x.length - 1; k >= 0; k--) {
    x[k] /= factors[k][k];
    for (let i = 0; i < k; i++) {
      x[i] -= x[k] * factors[k][i];
    }
  }
  return x;
}

function invert(matrix: Matrix): Matrix {
  const { factors, swaps } = factorize(matrix);
  const size = factors.length;
  factors.forEach((column, j) => {
    column[j] = 1 / column[j];
    for (let k = 0; k < j; k++) {
      const x = column[k];
      for (let i = 0; i < k; i++) {
        column[i] += x * factors[k][i];
      }
      column[k] = x * factors[k][k];
    }
    for (let i = 0; i < j; i++) {
      column[i] *= -column[j];
    }
  });
  for (let j = size - 2; j >= 0; j--) {
    const column = factors[j];
    const lower = column.slice();
    column.fill(0, j + 1);
    for (let k = j + 1; k < size; k++) {
      for (let i = 0; i < size; i++) {
        column[i] -= lower[k] * factors[k][i];
      }
    }
  }
  for (let j = size - 2; j >= 0; j--) {
    swap(factors, j, swaps[j]);
  }
  return factors;
}

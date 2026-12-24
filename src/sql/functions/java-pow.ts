/*
 * The functions in this file follow e_pow.c of fdlibm, which comes with this notice:
 *
 * ====================================================
 * Copyright (C) 2004 by Sun Microsystems, Inc. All rights reserved.
 *
 * Permission to use, copy, modify, and distribute this
 * software is freely granted, provided that this notice
 * is preserved.
 * ====================================================
 */

import { fromWords, highWord, shift } from './java-math.ts';

/** Rounds down to the upper half of the bits, so that products of two such numbers are exact. */
function short(value: number): number {
  return fromWords(highWord(value), 0);
}

type Sum = readonly [high: number, low: number];

/** The logarithm to base 2 of a number that is almost 1. */
function logNearOne(x: number): Sum {
  const t = x - 1;
  const w = t * t * (0.5 - t * (0.3333333333333333 - t * 0.25));
  const u = 1.4426950216293335 * t;
  const v = t * 1.9259629911266175e-8 - w * 1.4426950408889634;
  const high = short(u + v);
  return [high, v - (high - u)];
}

/** The logarithm to base 2 of any positive number. */
function log(x: number): Sum {
  const isTiny = x < 2 ** -1022;
  const scaled = isTiny ? x * 2 ** 53 : x;
  const word = highWord(scaled);
  const fraction = word & 0xfffff;
  const isMiddle = fraction > 0x3988e && fraction < 0xbb67a;
  const scale = (word >> 20) - 1023 + (fraction < 0xbb67a ? 0 : 1);
  const exponent = isTiny ? scale - 53 : scale;

  // The number is a power of two times `a`, which lies around `near`.
  const a = shift(scaled, -scale);
  const near = isMiddle ? 1.5 : 1;
  const u = a - near;
  const v = 1 / (a + near);
  const s = u * v;
  const s1 = short(s);
  const sum = fromWords(
    ((highWord(a) >> 1) | 0x20000000) + 0x80000 + (isMiddle ? 0x40000 : 0),
    0,
  );
  const s2 = v * (u - s1 * sum - s1 * (a - (sum - near)));

  const q = s * s;
  let r = 0.23066074577556175 + q * 0.20697501780033842;
  r = 0.33333332981837743 + q * (0.272728123808534 + q * r);
  r = q * q * (0.5999999999999946 + q * (0.4285714285785502 + q * r)) + s2 * (s1 + s);
  const q1 = s1 * s1;
  const t1 = short(3 + q1 + r);
  const t2 = r - (t1 - 3 - q1);
  const product = s1 * t1;
  const rest = s2 * t1 + t2 * s;
  const p1 = short(product + rest);
  const p2 = rest - (p1 - product);

  const [near1, near2] = isMiddle ? [0.5849624872207642, 1.350039202129749e-8] : [0, 0];
  const z1 = 0.9617967009544373 * p1;
  const z2 = -7.028461650952758e-9 * p1 + p2 * 0.9617966939259756 + near2;
  const high = short(z1 + z2 + near1 + exponent);
  return [high, z2 - (high - exponent - near1 - z1)];
}

/** Two to the power of a sum. */
function exp(high: number, low: number): number {
  const sum = low + high;
  if (sum > 1024 || (sum === 1024 && low + 8.008566259537294e-17 > sum - high)) {
    return Number.POSITIVE_INFINITY;
  }
  if (sum < -1075 || (sum === -1075 && low <= sum - high)) {
    return 0;
  }
  const size = Math.abs(sum);
  const whole = size < 0.5 + 2 ** -21 ? 0 : Math.sign(sum) * Math.floor(size + 0.5);
  const rest = high - whole;
  const t = short(low + rest);
  const u = t * 0.6931471824645996;
  const v = (low - (t - rest)) * 0.6931471805599453 + t * -1.904654299957768e-9;
  const z = u + v;
  const w = v - (z - u);

  const q = z * z;
  let r = 0.00006613756321437934 + q * (-0.0000016533902205465252 + q * 4.1381367970572385e-8);
  r = z - q * (0.16666666666666602 + q * (-0.0027777777777015593 + q * r));
  const result = 1 - ((z * r) / (r - 2) - (w + z * w) - z);

  return whole < -1000 ? shift(result, whole + 54) * 2 ** -54 : shift(result, whole);
}

/** A power as `StrictMath.pow` calculates it; `**` often has another last digit. */
export function pow(x: number, y: number): number {
  const size = Math.abs(x);
  if (y === 0 || x === 0 || size === 1 || !Number.isFinite(x) || !Number.isFinite(y)) {
    return x ** y;
  }
  if (x < 0 && !Number.isInteger(y)) {
    return Number.NaN;
  }
  switch (y) {
    case -1:
      return 1 / x;
    case 0.5:
      return Math.sqrt(x);
    case 1:
      return x;
    case 2:
      return x * x;
  }
  const isHuge = Math.abs(y) >= 2 ** 31 + 2 ** 11;
  const isNearOne = size >= 1 - 2 ** -21 && size < 1 + 2 ** -20;
  const sign = x < 0 && y % 2 !== 0 ? -1 : 1;
  if (isHuge && !isNearOne) {
    return sign * (size > 1 === y > 0 ? Number.POSITIVE_INFINITY : 0);
  }
  const [high, low] = isHuge ? logNearOne(size) : log(size);
  const y1 = short(y);
  return sign * exp(y1 * high, (y - y1) * high + y * low);
}

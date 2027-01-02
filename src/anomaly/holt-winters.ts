import { DeequError, require } from '../errors.ts';
import { formatDouble } from '../sql/format.ts';
import { minimizeWithinBounds } from './lbfgsb.ts';
import { meanAndDeviation } from './normal.ts';
import type { Anomaly, AnomalyDetectionStrategy, SearchInterval } from './strategy.ts';

/**
 * How long a cycle is: how often the metric is computed and after which time its values repeat,
 * or else the number of values in one cycle.
 */
export type HoltWintersOptions =
  | { readonly metricsInterval: 'hourly'; readonly seriesSeasonality: 'daily' }
  | { readonly metricsInterval: 'daily'; readonly seriesSeasonality: 'weekly' }
  | { readonly metricsInterval: 'monthly'; readonly seriesSeasonality: 'yearly' }
  | { readonly seriesPeriodicity: number };

/** Differences that are smaller than this share of the values are rounding errors. */
const PRECISION = 1e-9;

/** How fast level, trend and seasonality follow new values, each from 0 to 1. */
export interface SmoothingParameters {
  readonly alpha: number;
  readonly beta: number;
  readonly gamma: number;
}

/** The forecasts after a series and how far the model is off within it. */
export interface HoltWintersModel {
  readonly forecasts: number[];
  readonly residuals: Float64Array;
}

function periodicityOf(options: HoltWintersOptions): number {
  if ('seriesPeriodicity' in options) {
    const { seriesPeriodicity } = options;
    require(
      Number.isInteger(seriesPeriodicity) && seriesPeriodicity > 0,
      'The periodicity of the series has to be a positive integer.',
    );
    return seriesPeriodicity;
  }
  const { metricsInterval, seriesSeasonality } = options;
  switch (`${metricsInterval} ${seriesSeasonality}`) {
    case 'hourly daily':
      return 24;
    case 'daily weekly':
      return 7;
    case 'monthly yearly':
      return 12;
    default:
      throw new DeequError(
        'INVALID_ARGUMENT',
        `The interval ${metricsInterval} and the seasonality ${seriesSeasonality} do not go ` +
          'together. Use seriesPeriodicity for other cycles.',
      );
  }
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

/** Triple exponential smoothing with additive trend and seasonality. */
export function additiveHoltWinters(
  series: readonly number[],
  periodicity: number,
  numberOfPointsToForecast: number,
  { alpha, beta, gamma }: SmoothingParameters,
): HoltWintersModel {
  const { length } = series;
  const steps = length + numberOfPointsToForecast;
  const firstPeriodSum = sum(series.slice(0, periodicity));
  const secondPeriodSum = sum(series.slice(periodicity, 2 * periodicity));
  let level = firstPeriodSum / periodicity;
  let trend = (secondPeriodSum - firstPeriodSum) / (periodicity * periodicity);
  const seasonality = new Float64Array(steps + periodicity);
  for (let i = 0; i < periodicity; i++) {
    seasonality[i] = series[i] - level;
  }

  const residuals = new Float64Array(length);
  const forecasts: number[] = [];
  for (let t = 0; t < steps; t++) {
    const expected = level + trend + seasonality[t];
    let value = expected;
    if (t < length) {
      value = series[t];
      residuals[t] = value - expected;
    } else {
      forecasts.push(expected);
    }
    const nextLevel = alpha * (value - seasonality[t]) + (1 - alpha) * (level + trend);
    const nextTrend = beta * (nextLevel - level) + (1 - beta) * trend;
    seasonality[t + periodicity] =
      gamma * (value - level - trend) + (1 - gamma) * seasonality[t];
    level = nextLevel;
    trend = nextTrend;
  }
  return { forecasts, residuals };
}

/** Finds the parameters with the smallest squared error on a series. */
export function fitSmoothing(
  series: readonly number[],
  periodicity: number,
): SmoothingParameters {
  const squaredError = ([alpha, beta, gamma]: Float64Array) =>
    additiveHoltWinters(series, periodicity, 0, { alpha, beta, gamma }).residuals.reduce(
      (total, residual) => total + residual * residual,
      0,
    );
  const start = [0.3, 0.1, 0.1];
  if (!Number.isFinite(squaredError(Float64Array.from(start)))) {
    throw new DeequError(
      'INVALID_DATA',
      'Cannot estimate the model: the series has missing, infinite or too large values.',
    );
  }
  const [alpha, beta, gamma] = minimizeWithinBounds(squaredError, start, [0, 0, 0], [1, 1, 1]);
  return { alpha, beta, gamma };
}

/**
 * Forecasts a seasonal series with the additive Holt-Winters model and flags the values that
 * are far from the forecast. The values before the search interval train the model; they have
 * to cover at least two cycles.
 *
 * A metric that is computed daily and follows the days of the week, for example, needs the
 * interval `daily` and the seasonality `weekly`.
 */
export class HoltWinters implements AnomalyDetectionStrategy {
  readonly seriesPeriodicity: number;

  constructor(options: HoltWintersOptions) {
    this.seriesPeriodicity = periodicityOf(options);
  }

  detect(
    dataSeries: readonly number[],
    searchInterval: SearchInterval,
  ): (readonly [number, Anomaly])[] {
    const { seriesPeriodicity } = this;
    require(
      searchInterval !== undefined,
      'HoltWinters needs a search interval, because it learns from the values before it.',
    );
    const [start, end] = searchInterval;
    require(dataSeries.length > 0, 'Provided data series is empty');
    require(start < end, 'Start must be before end');
    require(start >= 0 && end >= 0, 'The search interval needs to be strictly positive');
    require(
      start >= seriesPeriodicity * 2,
      'Need at least two full cycles of data to estimate model',
    );
    const first = Math.ceil(start);
    const observed = dataSeries.slice(first, Math.ceil(end));
    if (observed.length === 0) {
      return [];
    }

    const training = dataSeries.slice(0, first);
    const parameters = fitSmoothing(training, seriesPeriodicity);
    const { forecasts, residuals } = additiveHoltWinters(
      training,
      seriesPeriodicity,
      observed.length,
      parameters,
    );
    const [, deviation] = meanAndDeviation(Array.from(residuals, Math.abs));
    const largest = training.reduce((most, value) => Math.max(most, Math.abs(value)), 0);
    // A series without noise fits up to rounding errors, which are no anomalies.
    const tolerance = Math.max(1.96 * deviation, PRECISION * largest);

    const found: (readonly [number, Anomaly])[] = [];
    observed.forEach((value, i) => {
      if (Math.abs(value - forecasts[i]) > tolerance) {
        const detail =
          `Forecasted ${formatDouble(forecasts[i])} ` +
          `for observed value ${formatDouble(value)}`;
        found.push([first + i, { value, confidence: 1, detail }]);
      }
    });
    return found;
  }
}

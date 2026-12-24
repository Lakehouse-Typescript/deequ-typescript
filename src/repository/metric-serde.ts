import type { Analyzer } from '../analyzers/analyzer.ts';
import { Histogram } from '../analyzers/histogram.ts';
import { DeequError } from '../errors.ts';
import {
  type BinData,
  Distribution,
  DistributionBinned,
  type DistributionValue,
  histogramBinnedMetric,
  histogramMetric,
} from '../metrics/distribution.ts';
import { BucketDistribution, type BucketValue, kllMetric } from '../metrics/kll.ts';
import {
  doubleMetric,
  type Entity,
  keyedDoubleMetric,
  type Metric,
  succeeded,
} from '../metrics/metric.ts';
import { compareStrings } from '../sql/compare.ts';
import { JsonDouble, type JsonFields, type JsonReader } from './json.ts';

const double = (value: number) => new JsonDouble(value);

/** Writes the metric of an analyzer in the format of Deequ. */
export function writeMetric(metric: Metric, analyzer: Analyzer): JsonFields {
  if (!metric.success) {
    throw new DeequError(
      'UNSUPPORTED',
      `Unable to serialize the failed metric of analyzer ${analyzer}: ${metric.error.message}`,
      { cause: metric.error },
    );
  }
  const { kind, entity, instance, name, value } = metric;
  switch (kind) {
    case 'double':
      return { metricName: 'DoubleMetric', entity, instance, name, value: double(value as number) };
    case 'keyed-double': {
      const entries = [...(value as ReadonlyMap<string, number>)];
      const values = new Map(entries.map(([key, number]) => [key, double(number)]));
      return { metricName: 'KeyedDoubleMetric', entity, instance, name, value: values };
    }
    case 'histogram':
      return {
        metricName: 'HistogramMetric',
        column: instance,
        numberOfBins: (value as Distribution).numberOfBins,
        value: writeDistribution(value as Distribution),
      };
    case 'histogram-binned':
      return {
        metricName: 'HistogramBinnedMetric',
        column: instance,
        numberOfBins: (value as DistributionBinned).numberOfBins,
        value: writeBins(value as DistributionBinned),
      };
    case 'kll':
      return {
        metricName: 'KLLMetric',
        column: instance,
        value: writeBuckets(value as BucketDistribution),
      };
    default:
      throw new DeequError(
        'UNSUPPORTED',
        `Unable to serialize the metric of analyzer ${analyzer}: Deequ has no format for it.`,
      );
  }
}

function writeDistribution({ numberOfBins, values, tailCount }: Distribution): JsonFields {
  return {
    numberOfBins,
    values: new Map(
      [...values].map(([key, { absolute, ratio }]) => [key, { absolute, ratio: double(ratio) }]),
    ),
    tailCount: tailCount > 0 ? tailCount : undefined,
  };
}

function writeBins({ numberOfBins, bins, nullCount }: DistributionBinned): JsonFields {
  return {
    numberOfBins,
    bins: bins.map(({ binStart, binEnd, frequency, ratio }) => ({
      binStart: double(binStart),
      binEnd: double(binEnd),
      frequency,
      ratio: double(ratio),
    })),
    nullCount: nullCount > 0 ? nullCount : undefined,
  };
}

function writeBuckets({ buckets, parameters, data }: BucketDistribution): JsonFields {
  return {
    buckets: buckets.map(({ lowValue, highValue, count }) => ({
      lowValue: double(lowValue),
      highValue: double(highValue),
      count,
    })),
    parameters: parameters.map(double),
    data: data.map((items) => items.map(double)),
  };
}

/** Reads the metric that is stored for an analyzer. */
export function readMetric(json: JsonReader, analyzer: Analyzer): Metric {
  const metricName = json.text('metricName');
  switch (metricName) {
    case 'DoubleMetric':
      return doubleMetric(
        readEntity(json),
        json.text('name'),
        json.text('instance'),
        succeeded(json.number('value')),
      );
    case 'KeyedDoubleMetric': {
      const value = json.object('value');
      return keyedDoubleMetric(
        readEntity(json),
        json.text('name'),
        json.text('instance'),
        succeeded(new Map(value.names().map((key) => [key, value.number(key)]))),
      );
    }
    case 'HistogramMetric': {
      const distribution = readDistribution(json.object('value'), analyzer instanceof Histogram);
      return histogramMetric(json.text('column'), succeeded(distribution));
    }
    case 'HistogramBinnedMetric':
      return histogramBinnedMetric(json.text('column'), succeeded(readBins(json.object('value'))));
    case 'KLLMetric':
      return kllMetric(json.text('column'), succeeded(readBuckets(json.object('value'))));
    default:
      throw new DeequError('INVALID_DATA', `Unable to deserialize metric ${metricName}.`);
  }
}

function readEntity(json: JsonReader): Entity {
  const entity = json.text('entity');
  switch (entity) {
    case 'Dataset':
    case 'Column':
    case 'Multicolumn':
      return entity;
    // The spelling of Deequ before version 2.
    case 'Mutlicolumn':
      return 'Multicolumn';
    default:
      throw new DeequError('INVALID_DATA', `Unknown entity ${entity} of a metric`);
  }
}

/** Objects do not keep the order of keys that are numbers, so it is restored for histograms. */
function readDistribution(json: JsonReader, isByFrequency: boolean): Distribution {
  const values = json.object('values');
  const entries = values.names().map((key): [string, DistributionValue] => {
    const value = values.object(key);
    return [key, { absolute: value.number('absolute'), ratio: value.number('ratio') }];
  });
  if (isByFrequency) {
    entries.sort((a, b) => b[1].absolute - a[1].absolute || compareStrings(a[0], b[0]));
  }
  return new Distribution(
    new Map(entries),
    json.number('numberOfBins'),
    json.optionalNumber('tailCount'),
  );
}

function readBins(json: JsonReader): DistributionBinned {
  const bins = json.objects('bins').map(
    (bin): BinData => ({
      binStart: bin.number('binStart'),
      binEnd: bin.number('binEnd'),
      frequency: bin.number('frequency'),
      ratio: bin.number('ratio'),
    }),
  );
  return new DistributionBinned(
    bins,
    json.number('numberOfBins'),
    json.optionalNumber('nullCount'),
  );
}

function readBuckets(json: JsonReader): BucketDistribution {
  const buckets = json.objects('buckets').map(
    (bucket): BucketValue => ({
      lowValue: bucket.number('lowValue'),
      highValue: bucket.number('highValue'),
      count: bucket.number('count'),
    }),
  );
  return new BucketDistribution(buckets, json.numbers('parameters'), json.numberLists('data'));
}

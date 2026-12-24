import { test } from 'node:test';
import type { Analyzer } from '../../src/analyzers/analyzer.ts';
import { HistogramBinned } from '../../src/analyzers/histogram-binned.ts';
import { Histogram } from '../../src/analyzers/histogram.ts';
import { KLLSketch } from '../../src/analyzers/kll-sketch.ts';
import { assertFailed, column } from '../helpers.ts';

const data = column('x DOUBLE', [1, 2, 3]);

const INVALID: Analyzer[] = [
  new Histogram('x', { maxDetailBins: 1.5 }),
  new Histogram('x', { maxDetailBins: NaN }),
  new HistogramBinned('x', { binCount: 0 }),
  new HistogramBinned('x', { binCount: 2.5 }),
  new HistogramBinned('x', { binCount: NaN }),
  new HistogramBinned('x', { customEdges: [0, NaN] }),
  new KLLSketch('x', { sketchSize: 0 }),
  new KLLSketch('x', { sketchSize: -100 }),
  new KLLSketch('x', { shrinkingFactor: 0 }),
  new KLLSketch('x', { shrinkingFactor: 1.1 }),
  new KLLSketch('x', { numberOfBuckets: 0 }),
  new KLLSketch('x', { numberOfBuckets: 2.5 }),
  new KLLSketch('x', { numberOfBuckets: 101 }),
];

for (const analyzer of INVALID) {
  test(`${analyzer} has an invalid parameter`, async () => {
    assertFailed(await analyzer.calculate(data), 'ILLEGAL_ANALYZER_PARAMETER');
  });
}

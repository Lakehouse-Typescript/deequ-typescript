import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Completeness, Size } from '../../src/analyzers/counts.ts';
import { Distinctness, Uniqueness } from '../../src/analyzers/grouping.ts';
import { Histogram } from '../../src/analyzers/histogram.ts';
import { Mean } from '../../src/analyzers/sums.ts';
import { doubleMetric, succeeded } from '../../src/metrics/metric.ts';
import { AnalysisRunner } from '../../src/runners/analysis-runner.ts';
import { AnalyzerContext } from '../../src/runners/analyzer-context.ts';
import { getDfFull } from '../fixtures.ts';

const results = await AnalysisRunner.onData(getDfFull())
  .addAnalyzer(new Size())
  .addAnalyzer(new Size({ where: "att2 == 'd'" }))
  .addAnalyzer(new Distinctness('item'))
  .addAnalyzer(new Completeness('att1'))
  .addAnalyzer(new Uniqueness(['att1', 'att2']))
  .addAnalyzer(new Histogram('att1'))
  .addAnalyzer(new Mean('att1'))
  .run();

const SOME = [new Completeness('att1'), new Uniqueness(['att1', 'att2'])];

describe('AnalyzerContext', () => {
  test('gives the successful metrics as rows', () => {
    const row = (entity: string, instance: string, name: string, value: number) => ({
      entity,
      instance,
      name,
      value,
    });
    assert.deepEqual(results.successMetricsAsRows(), [
      row('Dataset', '*', 'Size', 4),
      row('Dataset', '*', "Size (where: att2 == 'd')", 1),
      row('Column', 'item', 'Distinctness', 1),
      row('Column', 'att1', 'Completeness', 1),
      row('Multicolumn', 'att1,att2', 'Uniqueness', 0.25),
      row('Column', 'att1', 'Histogram.bins', 2),
      row('Column', 'att1', 'Histogram.abs.a', 3),
      row('Column', 'att1', 'Histogram.ratio.a', 0.75),
      row('Column', 'att1', 'Histogram.abs.b', 1),
      row('Column', 'att1', 'Histogram.ratio.b', 0.25),
    ]);
    assert.deepEqual(results.successMetricsAsRows(SOME), [
      row('Column', 'att1', 'Completeness', 1),
      row('Multicolumn', 'att1,att2', 'Uniqueness', 0.25),
    ]);
  });

  test('gives the successful metrics as JSON, with the escapes of Deequ', () => {
    assert.equal(
      results.successMetricsAsJson(),
      '[' +
        [
          '{"entity":"Dataset","instance":"*","name":"Size","value":4.0}',
          '{"entity":"Dataset","instance":"*",' +
            '"name":"Size (where: att2 \\u003d\\u003d \\u0027d\\u0027)","value":1.0}',
          '{"entity":"Column","instance":"item","name":"Distinctness","value":1.0}',
          '{"entity":"Column","instance":"att1","name":"Completeness","value":1.0}',
          '{"entity":"Multicolumn","instance":"att1,att2","name":"Uniqueness","value":0.25}',
          '{"entity":"Column","instance":"att1","name":"Histogram.bins","value":2.0}',
          '{"entity":"Column","instance":"att1","name":"Histogram.abs.a","value":3.0}',
          '{"entity":"Column","instance":"att1","name":"Histogram.ratio.a","value":0.75}',
          '{"entity":"Column","instance":"att1","name":"Histogram.abs.b","value":1.0}',
          '{"entity":"Column","instance":"att1","name":"Histogram.ratio.b","value":0.25}',
        ].join(',') +
        ']',
    );
    assert.equal(
      results.successMetricsAsJson(SOME),
      '[{"entity":"Column","instance":"att1","name":"Completeness","value":1.0},' +
        '{"entity":"Multicolumn","instance":"att1,att2","name":"Uniqueness","value":0.25}]',
    );
  });

  test('finds metrics by analyzers with the same settings', () => {
    assert.equal(results.metric(new Size())?.get(), 4);
    assert.equal(results.metric(new Size({ where: "att2 == 'd'" }))?.get(), 1);
    assert.equal(results.metric(new Size({ where: 'true' })), undefined);
    assert.equal(results.has(new Mean('att1')), true);
    assert.equal(results.metric(new Mean('att1'))?.success, false);
  });

  test('merges and filters metrics', () => {
    const size = doubleMetric('Dataset', 'Size', '*', succeeded(100));
    const newer = new AnalyzerContext([[new Size(), size]]);
    const merged = results.merge(newer);
    assert.equal(merged.entries.length, 7);
    assert.equal(merged.metric(new Size())?.get(), 100);
    assert.equal(newer.merge(results).metric(new Size())?.get(), 4);
    const failed = results.filter((_, metric) => !metric.success);
    assert.deepEqual(failed.analyzers.map(String), ['Mean(att1,None)']);
  });
});

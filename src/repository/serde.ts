import type { Analyzer } from '../analyzers/analyzer.ts';
import { DeequError } from '../errors.ts';
import type { Metric } from '../metrics/metric.ts';
import { AnalyzerContext } from '../runners/analyzer-context.ts';
import { readAnalyzer, writeAnalyzer } from './analyzer-serde.ts';
import { type JsonFields, JsonReader, readJson, writeJson } from './json.ts';
import { readMetric, writeMetric } from './metric-serde.ts';
import type { AnalysisResult, ResultKey } from './repository.ts';

/**
 * Writes results as the JSON text that Deequ keeps in its repository files. Metrics without a
 * value and analyzers that Deequ has no format for are errors.
 */
export function serializeAnalysisResults(results: readonly AnalysisResult[]): string {
  return writeJson(
    results.map(({ resultKey, analyzerContext }) => ({
      resultKey: { dataSetDate: resultKey.dataSetDate, tags: resultKey.tags ?? {} },
      analyzerContext: { metricMap: analyzerContext.entries.map(writeEntry) },
    })),
    true,
  );
}

/** Leaves out the metrics that Deequ has no format for, such as those of custom analyzers. */
export function onlySerializable(analyzerContext: AnalyzerContext): AnalyzerContext {
  return analyzerContext.filter((analyzer, metric) => {
    try {
      writeEntry([analyzer, metric]);
      return true;
    } catch (error) {
      if (error instanceof DeequError && error.code === 'UNSUPPORTED') {
        return false;
      }
      throw error;
    }
  });
}

function writeEntry([analyzer, metric]: readonly [Analyzer, Metric]): JsonFields {
  return { analyzer: writeAnalyzer(analyzer), metric: writeMetric(metric, analyzer) };
}

/** Reads the text of {@link serializeAnalysisResults}, or of a file that Deequ has written. */
export function deserializeAnalysisResults(json: string): AnalysisResult[] {
  const file = new JsonReader({ results: readJson(json) }, 'the file');
  return file.objects('results').map((result) => ({
    resultKey: readKey(result.object('resultKey')),
    analyzerContext: new AnalyzerContext(
      result.object('analyzerContext').objects('metricMap').map(readEntry),
    ),
  }));
}

function readKey(key: JsonReader): ResultKey {
  const tags = key.object('tags');
  return {
    dataSetDate: key.number('dataSetDate'),
    tags: Object.fromEntries(tags.names().map((name) => [name, tags.text(name)])),
  };
}

function readEntry(entry: JsonReader): readonly [Analyzer, Metric] {
  const analyzer = readAnalyzer(entry.object('analyzer'));
  return [analyzer, readMetric(entry.object('metric'), analyzer)];
}

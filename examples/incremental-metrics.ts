import {
  AnalysisRunner,
  type Analyzer,
  ApproxCountDistinct,
  Completeness,
  Dataset,
  InMemoryStateProvider,
  Size,
} from 'deequ-typescript';
import { items } from './items.ts';

const analyzers: Analyzer[] = [
  new Size(),
  new ApproxCountDistinct('id'),
  new Completeness('productName'),
  new Completeness('description'),
];
const states = new InMemoryStateProvider();

const first = await AnalysisRunner.onData(Dataset.fromRows(items.slice(0, 3)))
  .addAnalyzers(analyzers)
  // keep the internal state of the computation
  .saveStatesWith(states)
  .run();
console.log('Metrics for the first 3 records:');
console.table(first.successMetricsAsRows());

// The metrics for all data so far, without reading the first records again.
const all = await AnalysisRunner.onData(Dataset.fromRows(items.slice(3)))
  .addAnalyzers(analyzers)
  .aggregateWith(states)
  .run();
console.log('Metrics after adding 2 more records:');
console.table(all.successMetricsAsRows());

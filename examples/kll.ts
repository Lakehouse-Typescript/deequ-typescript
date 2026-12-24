import { Check, ColumnProfilerRunner, Dataset, VerificationSuite } from 'deequ-typescript';
import { items } from './items.ts';

const data = Dataset.fromRows(items);

// A KLL sketch describes the distribution of a numeric column.
const { profiles } = await new ColumnProfilerRunner()
  .onData(data)
  .withKLLProfiling()
  .setKLLParameters({ sketchSize: 2, shrinkingFactor: 0.64, numberOfBuckets: 2 })
  .run();
const numViews = profiles.get('numViews');
if (numViews?.kind === 'numeric') {
  console.table(numViews.kll?.buckets);
}

const result = await new VerificationSuite()
  .onData(data)
  .addCheck(
    new Check('error', 'integrity checks')
      .hasSize((size) => size === 5)
      .hasMax('numViews', (max) => max <= 10)
      .kllSketchSatisfies('numViews', ({ parameters: [, sketchSize] }) => sketchSize >= 16, {
        sketchSize: 2,
        shrinkingFactor: 0.64,
        numberOfBuckets: 2,
      }),
  )
  .run();
for (const { constraint_status, constraint, constraint_message } of result.checkResultsAsRows()) {
  console.log(constraint_status, constraint, constraint_message);
}

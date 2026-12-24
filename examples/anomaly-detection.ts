import {
  Dataset,
  InMemoryMetricsRepository,
  RelativeRateOfChangeStrategy,
  Size,
  VerificationSuite,
} from 'deequ-typescript';
import { type Item, items } from './items.ts';

// Anomaly detection looks at the metrics that a repository holds.
const repository = new InMemoryMetricsRepository();
const day = 24 * 60 * 60 * 1000;
const today = Date.now();

/** The number of rows should not more than double from one day to the next. */
const verify = (rows: Item[], dataSetDate: number) =>
  new VerificationSuite()
    .onData(Dataset.fromRows(rows))
    .useRepository(repository)
    .saveOrAppendResult({ dataSetDate })
    .addAnomalyCheck(new RelativeRateOfChangeStrategy({ maxRateIncrease: 2 }), new Size())
    .run();

await verify(items.slice(0, 2), today - day);
const { status } = await verify(items, today);

if (status !== 'success') {
  console.log('Anomaly detected in the Size metric!');
  console.table(await repository.load().forAnalyzers([new Size()]).getSuccessMetricsAsRows());
}

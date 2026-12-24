# Anomaly detection

Sometimes no fixed limit fits a metric, but its history shows what is normal. An anomaly check
compares today's value with the values that a [repository](metrics.md#repositories-metrics-over-time)
holds:

```ts
import {
  Dataset,
  InMemoryMetricsRepository,
  RelativeRateOfChangeStrategy,
  Size,
  VerificationSuite,
} from 'deequ-typescript';

const repository = new InMemoryMetricsRepository();

const verify = (day: string, rows: number) =>
  new VerificationSuite()
    .onData(Dataset.fromRows(Array.from({ length: rows }, (_, id) => ({ id }))))
    .useRepository(repository)
    .saveOrAppendResult({ dataSetDate: Date.parse(day), tags: { table: 'orders' } })
    .addAnomalyCheck(
      new RelativeRateOfChangeStrategy({ maxRateDecrease: 0.5, maxRateIncrease: 2 }),
      new Size(),
      { level: 'error', description: 'size of orders', withTagValues: { table: 'orders' } },
    )
    .run();

for (const [day, rows] of [['2024-05-01', 100], ['2024-05-02', 120], ['2024-05-03', 500]] as const) {
  const { status, failures } = await verify(day, rows);
  console.log(day, status, failures[0]?.message ?? '');
}
```

```text
2024-05-01 error Can't execute the assertion: There have to be previous results in the MetricsRepository!!
2024-05-02 success 
2024-05-03 error Value: 500.0 does not meet the constraint requirement!
```

The first run starts the history; from the second one on there is something to compare with.
`afterDate` and `beforeDate` limit the history in time.

## Strategies

| Strategy                                                        | A value is an anomaly when                                    |
| --------------------------------------------------------------- | ------------------------------------------------------------- |
| `SimpleThresholdStrategy({ lowerBound, upperBound })`           | it is out of bounds                                           |
| `AbsoluteChangeStrategy({ maxRateDecrease, maxRateIncrease, order })` | its difference to the value before is out of bounds     |
| `RelativeRateOfChangeStrategy({ maxRateDecrease, maxRateIncrease, order })` | its quotient with the value before is out of bounds |
| `OnlineNormalStrategy({ lowerDeviationFactor, upperDeviationFactor })` | it is far from the running mean, in standard deviations |
| `BatchNormalStrategy({ lowerDeviationFactor, upperDeviationFactor })` | it is far from the mean of all earlier values            |
| `HoltWinters({ metricsInterval, seriesSeasonality })`           | it is far from the forecast of a seasonal model               |

With an `order` of 2 the change strategies look at the change of the change, and so on. Holt-Winters
learns level, trend and season, and needs two full cycles of history, such as two weeks of daily
values with a weekly rhythm.

## Series of your own

Strategies work on any numbers:

```ts
import { AnomalyDetector, OnlineNormalStrategy } from 'deequ-typescript';

const day = 24 * 60 * 60 * 1000;
const history = [20, 21, 19, 20, 22, 20, 21, 19, 21, 20].map((value, i) => ({ time: i * day, value }));
const detector = new AnomalyDetector(new OnlineNormalStrategy());

const { anomalies } = detector.isNewPointAnomalous(history, { time: 10 * day, value: 35 });
for (const [time, { value, detail }] of anomalies) {
  console.log(time / day, value, detail);
}
```

```text
10 35 [OnlineNormalStrategy]: Value 35.0 is not in bounds [7.363409572038442, 33.23659042796155].
```

A strategy of your own is an object with a method `detect(dataSeries, searchInterval)` that returns
pairs of an index and an anomaly.

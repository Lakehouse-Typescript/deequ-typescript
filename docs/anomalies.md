# Anomaly detection

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [Features](../FEATURES.md) · [Guide](../GUIDE.md)

A metric’s history can define its normal range more precisely than a fixed limit. An anomaly check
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
2024-05-03 error Value: 500.0 does not meet the constraint requirement! [RelativeRateOfChangeStrategy]: Change of 4.166666666666667 is not in bounds [0.5, 2.0]. Order=1
```

The first run saves the size for the next run. A check needs at least one previous value of
the same metric that matches `withTagValues`, `afterDate` and `beforeDate`. Zero counts as a
value. Runs that measured only other metrics are skipped.

## Strategies

| Strategy                                                        | A value is an anomaly when                                    |
| --------------------------------------------------------------- | ------------------------------------------------------------- |
| `SimpleThresholdStrategy({ lowerBound, upperBound })`           | it is out of bounds                                           |
| `AbsoluteChangeStrategy({ maxRateDecrease, maxRateIncrease, order })` | its difference to the value before is out of bounds     |
| `RelativeRateOfChangeStrategy({ maxRateDecrease, maxRateIncrease, order })` | its quotient with the value before is out of bounds |
| `OnlineNormalStrategy({ lowerDeviationFactor, upperDeviationFactor })` | it is far from the running mean, in standard deviations |
| `BatchNormalStrategy({ lowerDeviationFactor, upperDeviationFactor })` | it is far from the mean of all earlier values            |
| `HoltWinters({ metricsInterval, seriesSeasonality })`           | it is far from the forecast of a seasonal model               |

With an `order` of 2 `AbsoluteChangeStrategy` looks at the change of the change, and
`RelativeRateOfChangeStrategy` compares with the value two steps back.

`OnlineNormalStrategy` judges from the 11th point on, because with three standard deviations, the
default, it takes that many to tell a jump from noise. With a factor of 2 it judges from the 6th
point on.

Holt-Winters learns level, trend and season from two full cycles of history, such as two weeks of
daily values with a weekly rhythm. The interval and the seasonality are `hourly` and `daily`, `daily`
and `weekly` or `monthly` and `yearly`; for other rhythms `seriesPeriodicity` takes the number of
values in a cycle.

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

Call `detect(values, [start, end])` directly on a strategy to search the values from position
`start` up to `end`. `BatchNormalStrategy` and `HoltWinters` learn from the values outside of this
interval or before it.

A strategy of your own is an object with a method `detect(dataSeries, searchInterval)` that returns
pairs of an index and an anomaly. The `detail` of the anomaly becomes part of the message of a check.

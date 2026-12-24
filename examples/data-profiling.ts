import { ColumnProfilerRunner, Dataset } from 'deequ-typescript';
import { rawData } from './raw-data.ts';

// Raw data mostly holds texts, for example when it comes from a CSV file.
const { profiles } = await new ColumnProfilerRunner().onData(Dataset.fromRows(rawData)).run();

for (const profile of profiles.values()) {
  console.log(
    `Column '${profile.column}':\n` +
      `\tcompleteness: ${profile.completeness}\n` +
      `\tapproximate number of distinct values: ${profile.approximateNumDistinctValues}\n` +
      `\tdatatype: ${profile.dataType}\n`,
  );
}

const totalNumber = profiles.get('totalNumber');
if (totalNumber?.kind === 'numeric') {
  console.log(
    `Statistics of 'totalNumber':\n` +
      `\tminimum: ${totalNumber.minimum}\n` +
      `\tmaximum: ${totalNumber.maximum}\n` +
      `\tmean: ${totalNumber.mean}\n` +
      `\tstandard deviation: ${totalNumber.stdDev}\n`,
  );
}

console.log("Value distribution in 'status':");
for (const [value, { absolute, ratio }] of profiles.get('status')?.histogram?.values ?? []) {
  console.log(`\t${value} occurred ${absolute} times (ratio is ${ratio})`);
}

import { AnalysisRunner, Check, Dataset, InMemoryStateProvider } from 'deequ-typescript';

interface Manufacturer {
  id: number;
  manufacturerName: string | null;
  countryCode: string;
}

const schema = 'id bigint, manufacturerName string, countryCode string';
const partitions: Record<string, Manufacturer[]> = {
  DE: [
    { id: 1, manufacturerName: 'ManufacturerA', countryCode: 'DE' },
    { id: 2, manufacturerName: 'ManufacturerB', countryCode: 'DE' },
  ],
  US: [
    { id: 3, manufacturerName: 'ManufacturerD', countryCode: 'US' },
    { id: 4, manufacturerName: 'ManufacturerE', countryCode: 'US' },
    { id: 5, manufacturerName: 'ManufacturerF', countryCode: 'US' },
  ],
  CN: [
    { id: 6, manufacturerName: 'ManufacturerG', countryCode: 'CN' },
    { id: 7, manufacturerName: 'ManufacturerH', countryCode: 'CN' },
  ],
};

// The constraints of the table as a whole tell which metrics are needed.
const analyzers = new Check('warning', 'a check')
  .isComplete('manufacturerName')
  .containsURL('manufacturerName', (share) => share === 0)
  .isContainedIn('countryCode', ['DE', 'US', 'CN'])
  .requiredAnalyzers();

async function statesOf(rows: Manufacturer[]): Promise<InMemoryStateProvider> {
  const states = new InMemoryStateProvider();
  await AnalysisRunner.onData(Dataset.fromRows(rows, { schema }))
    .addAnalyzers(analyzers)
    .saveStatesWith(states)
    .run();
  return states;
}

const states = new Map<string, InMemoryStateProvider>();
for (const [country, rows] of Object.entries(partitions)) {
  states.set(country, await statesOf(rows));
}

// The states are enough for the metrics of the whole table.
const table = await AnalysisRunner.runOnAggregatedStates(schema, analyzers, [...states.values()]);
console.log('Metrics for the whole table:');
console.table(table.successMetricsAsRows());

// When a single partition changes, only its state has to be computed again.
states.set(
  'US',
  await statesOf([
    { id: 3, manufacturerName: 'ManufacturerDNew', countryCode: 'US' },
    { id: 4, manufacturerName: null, countryCode: 'US' },
    { id: 5, manufacturerName: 'ManufacturerFNew http://clickme.com', countryCode: 'US' },
  ]),
);
const updated = await AnalysisRunner.runOnAggregatedStates(schema, analyzers, [
  ...states.values(),
]);
console.log('Metrics for the whole table after updating the US partition:');
console.table(updated.successMetricsAsRows());

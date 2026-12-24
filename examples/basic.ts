import { Check, Dataset, VerificationSuite } from 'deequ-typescript';
import { items } from './items.ts';

const result = await new VerificationSuite()
  .onData(Dataset.fromRows(items))
  .addCheck(
    new Check('error', 'integrity checks')
      // we expect 5 records
      .hasSize((size) => size === 5)
      // 'id' should never be NULL
      .isComplete('id')
      // 'id' should not contain duplicates
      .isUnique('id')
      // 'productName' should never be NULL
      .isComplete('productName')
      // 'priority' should only contain the values "high" and "low"
      .isContainedIn('priority', ['high', 'low'])
      // 'numViews' should not contain negative values
      .isNonNegative('numViews'),
  )
  .addCheck(
    new Check('warning', 'distribution checks')
      // at least half of the descriptions should contain a url
      .containsURL('description', (share) => share >= 0.5)
      // half of the items should have at most 10 views
      .hasApproxQuantile('numViews', 0.5, (median) => median <= 10),
  )
  .run();

if (result.status === 'success') {
  console.log('The data passed the test, everything is fine!');
} else {
  console.log('We found errors in the data, the following constraints were not satisfied:\n');
  for (const { constraint, message } of result.failures) {
    console.log(`${constraint} failed: ${message}`);
  }
}

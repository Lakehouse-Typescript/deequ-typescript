// Run `npm run demo` from the repository root.

import { Check, Dataset, VerificationSuite } from 'deequ-typescript';
import { items } from './items.ts';

const result = await new VerificationSuite()
  .onData(Dataset.fromRows(items))
  .addCheck(
    new Check('error', 'integrity checks')
      // Check all five sample products.
      .hasSize((size) => size === 5)
      // Each product needs an ID.
      .isComplete('id')
      // Each ID identifies one product.
      .isUnique('id')
      // Supply a name for each product.
      .isComplete('productName')
      // Use high or low for each assigned priority.
      .isContainedIn('priority', ['high', 'low'])
      // View counts start at zero.
      .isNonNegative('numViews'),
  )
  .addCheck(
    new Check('warning', 'distribution checks')
      // Include a URL in at least half the descriptions.
      .containsURL('description', (share) => share >= 0.5)
      // Check that the median is at most ten views.
      .hasApproxQuantile('numViews', 0.5, (median) => median <= 10),
  )
  .run();

if (result.status === 'success') {
  console.log('All product checks passed.');
} else {
  console.log('Review these product checks and their measured values.\n');
  for (const { constraint, message } of result.failures) {
    console.log(`${constraint}: ${message}`);
  }
}

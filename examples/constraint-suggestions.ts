import {
  ConstraintSuggestionRunner,
  Dataset,
  RetainCompletenessRule,
  Rules,
  WilsonScoreIntervalStrategy,
} from 'deequ-typescript';
import { moreRawData } from './raw-data.ts';

const { constraintSuggestions } = await new ConstraintSuggestionRunner()
  .onData(Dataset.fromRows(moreRawData))
  .addConstraintRules(Rules.EXTENDED)
  // rules can be added one by one and take parameters
  .addConstraintRule(
    new RetainCompletenessRule({ intervalStrategy: new WilsonScoreIntervalStrategy() }),
  )
  .run();

for (const [column, suggestions] of constraintSuggestions) {
  for (const { description, codeForConstraint } of suggestions) {
    console.log(`Constraint suggestion for '${column}':\t${description}`);
    console.log(`The corresponding code is ${codeForConstraint}\n`);
  }
}

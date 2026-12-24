import type { ConstraintStatus } from '../constraints/constraint.ts';
import { type ColumnProfile, profilesToJson } from '../profiles/column-profile.ts';
import { writeJson } from '../repository/json.ts';
import type { VerificationResult } from '../verification/result.ts';
import type { ConstraintSuggestion } from './rules.ts';

/** What a suggestion run found out about a dataset. */
export class ConstraintSuggestionResult<Row extends object = any, Column extends string = string> {
  /** The profiles that the suggestions are derived from, by column. */
  readonly columnProfiles: ReadonlyMap<Column, ColumnProfile>;
  /** How many rows the profiles describe, which are fewer when there is a test set. */
  readonly numRecordsUsedForProfiling: number;
  /** The suggestions by column, for columns that have some. */
  readonly constraintSuggestions: ReadonlyMap<Column, readonly ConstraintSuggestion[]>;
  /** How the suggestions did on the test set, if the data was split. */
  readonly verificationResult?: VerificationResult<Row>;

  constructor(
    columnProfiles: ReadonlyMap<Column, ColumnProfile>,
    numRecordsUsedForProfiling: number,
    constraintSuggestions: ReadonlyMap<Column, readonly ConstraintSuggestion[]>,
    verificationResult?: VerificationResult<Row>,
  ) {
    this.columnProfiles = columnProfiles;
    this.numRecordsUsedForProfiling = numRecordsUsedForProfiling;
    this.constraintSuggestions = constraintSuggestions;
    this.verificationResult = verificationResult;
  }

  /** The suggestions for all columns. */
  get allSuggestions(): ConstraintSuggestion[] {
    return [...this.constraintSuggestions.values()].flat();
  }

  /** The profiles as JSON in the format of Deequ. */
  columnProfilesAsJson(): string {
    return profilesToJson(this.columnProfiles.values());
  }

  /** The suggestions as JSON in the format of Deequ. */
  constraintSuggestionsAsJson(): string {
    return writeJson({ constraint_suggestions: this.allSuggestions.map(fieldsOf) }, true);
  }

  /** The suggestions as JSON, each with its status on the test set. */
  evaluationResultsAsJson(): string {
    const [check] = this.verificationResult?.checkResults.values() ?? [];
    return writeJson(
      {
        constraint_suggestions: this.allSuggestions.map((suggestion, i) => ({
          ...fieldsOf(suggestion),
          constraint_result_on_test_set: statusText(check?.constraintResults[i].status),
        })),
      },
      true,
    );
  }
}

function fieldsOf(suggestion: ConstraintSuggestion) {
  return {
    constraint_name: String(suggestion.constraint),
    column_name: suggestion.columnName,
    current_value: suggestion.currentValue,
    description: suggestion.description,
    suggesting_rule: String(suggestion.suggestingRule),
    rule_description: suggestion.suggestingRule.ruleDescription,
    code_for_constraint: suggestion.codeForConstraint,
  };
}

function statusText(status: ConstraintStatus | undefined): 'Success' | 'Failure' | 'Unknown' {
  return status === undefined ? 'Unknown' : status === 'success' ? 'Success' : 'Failure';
}

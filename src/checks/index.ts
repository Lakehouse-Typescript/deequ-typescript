import { Check as TypedCheck } from './check.ts';

export type { HistoryOptions } from './anomaly.ts';

/**
 * A group of constraints on a dataset. `Check` without type arguments stands for any check;
 * `new Check(...)` collects the columns that its constraints use.
 */
export type Check<Column extends string = any, Allowed extends string = string> = TypedCheck<
  Column,
  Allowed
>;
export const Check: typeof TypedCheck = TypedCheck;

export {
  type Bounds,
  type CheckLevel,
  type CheckResult,
  type CheckStatus,
  type CheckWithLastConstraintFilterable,
  isOne,
} from './check.ts';

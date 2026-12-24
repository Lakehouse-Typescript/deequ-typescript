import { Check, type CheckResult, type CheckStatus } from '../../src/checks/check.ts';
import type { Dataset } from '../../src/data/dataset.ts';
import { VerificationSuite } from '../../src/verification/suite.ts';

/** A check without constraints whose failure is an error. */
export function check(description = 'some description'): Check {
  return new Check('error', description);
}

/** A check without constraints whose failure is a warning. */
export function warning(description = 'some description'): Check {
  return new Check('warning', description);
}

export function equals(expected: number): (value: number) => boolean {
  return (value) => value === expected;
}

/** Runs checks on the same data. */
export async function resultsOf(
  data: Dataset<any>,
  ...checks: Check<any, any>[]
): Promise<CheckResult[]> {
  const { checkResults } = await new VerificationSuite().onData(data).addChecks(checks).run();
  return [...checkResults.values()];
}

/** The status of each check. */
export async function statusesOf(
  data: Dataset<any>,
  ...checks: Check<any, any>[]
): Promise<CheckStatus[]> {
  return (await resultsOf(data, ...checks)).map(({ status }) => status);
}

/** What is wrong with each constraint of a check: a message, or '' when it is met. */
export async function messagesOf(
  data: Dataset<any>,
  tested: Check<any, any>,
): Promise<string[]> {
  const [{ constraintResults }] = await resultsOf(data, tested);
  return constraintResults.map(({ message = '' }) => message);
}

/** The message for a value that an assertion does not accept. */
export function unmet(value: string, hint?: string): string {
  const message = `Value: ${value} does not meet the constraint requirement!`;
  return hint === undefined ? message : `${message} ${hint}`;
}

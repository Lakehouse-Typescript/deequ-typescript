import type { Check } from '../../src/checks/check.ts';
import { check } from '../checks/helpers.ts';

/** Runs the code that a suggestion has for its constraint, to see that it works. */
export function checkFromCode(codeForConstraint: string): Check {
  return new Function('check', `return check${codeForConstraint}`)(check('from code'));
}

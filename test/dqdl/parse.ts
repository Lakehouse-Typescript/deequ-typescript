import assert from 'node:assert/strict';
import type { DQRule } from '../../src/dqdl/model/rule.ts';
import type { DQRuleset } from '../../src/dqdl/model/ruleset.ts';
import { DQDLParser } from '../../src/dqdl/parser/parser.ts';

export const parse = (dqdl: string): DQRuleset => new DQDLParser().parse(dqdl);

/** The rules of a document that has nothing but these. */
export const parseRules = (...rules: readonly string[]): readonly DQRule[] =>
  parse(`Rules = [ ${rules.join(', ')} ]`).rules;

export function parseRule(rule: string): DQRule {
  const rules = parseRules(rule);
  assert.equal(rules.length, 1);
  return rules[0];
}

/** Checks that a document is rejected with a message. */
export function rejects(dqdl: string, message: string): void {
  assert.throws(
    () => parse(dqdl),
    { name: 'DeequError', code: 'INVALID_RULESET', message: `Parsing Error: ${message}` },
    dqdl,
  );
}

/** The same for documents that have rules only. */
export function rejectsRule(rule: string, message: string): void {
  rejects(`Rules = [ ${rule} ]`, message);
}

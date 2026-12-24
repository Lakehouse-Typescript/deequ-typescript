import { DeequError } from '../../errors.ts';
import { closest, editDistance } from '../../sql/bind.ts';
import {
  type DQReturnType,
  type DQRuleType,
  type DQRuleTypeName,
  findRuleType,
  parameterNames,
  ruleTypes,
} from './rule-type.ts';
import type { DQRule } from './rule.ts';

/** What a condition is about, with an example. */
const CONDITIONS: Readonly<Record<Exclude<DQReturnType, 'boolean'>, readonly [string, string]>> = {
  number: ['a number', '> 0.9'],
  string: ['a text', 'in ["a","b"]'],
  date: ['a date', '> (now() - 3 days)'],
  duration: ['a length of time', '<= 24 hours'],
  size: ['the size of files', '< 10 MB'],
};

/** Throws an error unless the rule has what its type needs, and nothing that it does not know. */
export function checkRule(rule: DQRule): void {
  const { ruleType, condition, thresholdCondition, whereClause } = rule;
  const names = Object.keys(rule.parameterValues);
  const type = ruleTypeOf(ruleType, names.length);
  checkNames(type, names);
  if (type.isAnalyzerOnly) {
    throw invalid(`${ruleType} is for analyzers only, not for rules`);
  }
  if (!type.returnTypes.includes(condition?.kind ?? 'boolean')) {
    throw invalid(conditionAdvice(type));
  }
  if (whereClause !== undefined && !type.isWhereClauseSupported) {
    throw invalid(`Where clause is not supported for rule type: ${ruleType}`);
  }
  if (whereClause === '') {
    throw invalid(`Empty where condition provided for rule type: ${ruleType}`);
  }
  if (thresholdCondition !== undefined && !type.isThresholdSupported) {
    throw invalid(`Threshold condition not supported for rule type: ${ruleType}`);
  }
}

/** The rule type with a name that takes a number of parameters. Throws when there is none. */
export function ruleTypeOf(name: string, parameterCount: number): DQRuleType {
  const type = findRuleType(name, parameterCount);
  if (type !== undefined) {
    return type;
  }
  const forms = ruleTypes.filter(({ ruleTypeName }) => ruleTypeName === name);
  throw invalid(
    forms.length === 0
      ? `There is no rule type '${name}'${suggestion(name)}`
      : `${name} takes ${parameterText(forms)}, but has ${parameterCount}`,
  );
}

export function isRuleType(name: string): name is DQRuleTypeName {
  return ruleTypes.some(({ ruleTypeName }) => ruleTypeName === name);
}

function suggestion(name: string): string {
  const [best] = closest(name, [...new Set(ruleTypes.map(({ ruleTypeName }) => ruleTypeName))]);
  const distance = editDistance(name.toLowerCase(), best.toLowerCase());
  return distance <= Math.min(3, best.length / 3) ? `. Did you mean '${best}'?` : '';
}

/** How many parameters the forms of a rule type take, such as `2 or 3 parameters (…)`. */
function parameterText(forms: readonly DQRuleType[]): string {
  const counts = forms.map(({ parameters }) => parameters.length).sort((a, b) => a - b);
  const longest = forms.find(({ parameters }) => parameters.length === counts.at(-1))!.parameters;
  if (longest.length === 0) {
    return 'no parameters';
  }
  const least = longest.at(-1)!.isVarArg ? 'at least ' : '';
  const noun = longest.length === 1 ? 'parameter' : 'parameters';
  const names = longest.map(({ name }) => name).join(', ');
  return `${least}${counts.join(' or ')} ${noun} (${names})`;
}

/** A single column of those that take many can go without its number. */
function checkNames(type: DQRuleType, names: readonly string[]): void {
  const plain = (name: string): string => (names.length === 1 ? name.replace(/1$/, '') : name);
  const expected = parameterNames(type, names.length);
  if (names.some((name, i) => plain(name) !== plain(expected[i]))) {
    throw invalid(
      `${type.ruleTypeName} takes the parameters ${expected.join(', ')}, ` +
        `but has ${names.join(', ')}`,
    );
  }
}

/** Says which conditions a rule type can have. */
export function conditionAdvice({ ruleTypeName, returnTypes }: DQRuleType): string {
  const kinds = returnTypes.flatMap((kind) => (kind === 'boolean' ? [] : [CONDITIONS[kind]]));
  if (kinds.length === 0) {
    return `${ruleTypeName} takes no condition`;
  }
  const verb = kinds.length < returnTypes.length ? 'can only have' : 'needs';
  const subjects = kinds.map(([subject]) => subject);
  const last = subjects.pop()!;
  const subject = subjects.length === 0 ? last : `${subjects.join(', ')} or ${last}`;
  return `${ruleTypeName} ${verb} a condition on ${subject}, such as ${kinds[0][1]}`;
}

function invalid(message: string): DeequError {
  return new DeequError('INVALID_RULESET', message);
}

import { DeequError } from '../../errors.ts';
import { isWord, SECTIONS } from './text.ts';

/** Texts and lists of texts by the names of the variables that stand for them. */
export type Variables = Readonly<Record<string, string | readonly string[]>>;

/** Throws an error unless DQDL can declare a variable like this. */
export function checkVariable(name: string, value: string | readonly string[]): void {
  const texts = typeof value === 'string' ? [value] : value;
  if (/^[._]/.test(name)) {
    throw invalid(`Variable name '${name}' cannot start with '.' or '_'`);
  }
  if (!isWord(name) || SECTIONS.includes(name)) {
    throw invalid(`Variable name '${name}' is not a word that can be a name`);
  }
  if (texts.length === 0) {
    throw invalid(`Variable '${name}' is an empty list`);
  }
  if (texts.some((text) => /\$[a-zA-Z_]/.test(text))) {
    throw invalid(`Nested variables are not supported in variable '${name}'`);
  }
}

/** The texts that a variable stands for. */
export function textsOf(variables: Variables, name: string): readonly string[] {
  if (!Object.hasOwn(variables, name)) {
    throw invalid(`There is no variable '${name}'`);
  }
  const value = variables[name];
  return typeof value === 'string' ? [value] : value;
}

/** The value of a variable where a list does not fit. */
export function textOf(variables: Variables, name: string): string {
  const [text] = textsOf(variables, name);
  if (typeof variables[name] !== 'string') {
    throw invalid(`Variable '${name}' is a list, but a single text is needed`);
  }
  return text;
}

function invalid(message: string): DeequError {
  return new DeequError('INVALID_RULESET', message);
}

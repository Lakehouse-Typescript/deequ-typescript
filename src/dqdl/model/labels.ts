import { DeequError } from '../../errors.ts';
import { quote } from './text.ts';

/**
 * Names with values that are attached to rules, such as `{ team: 'sales' }`. A rule can have up
 * to 10 of them, together with those of its ruleset.
 */
export type Labels = Readonly<Record<string, string>>;

const MAX_LABELS = 10;
const MAX_KEY = 128;
const MAX_VALUE = 256;

/** Throws an error unless DQDL allows these labels next to those of the ruleset. */
export function checkLabels(labels: Labels = {}, defaultLabels: Labels = {}): void {
  const entries = Object.entries(labels);
  if (entries.length === 0) {
    return;
  }
  if (Object.keys(defaultLabels).length + entries.length > MAX_LABELS) {
    throw invalid(`Number of labels exceed maximum allowed (MAX: ${MAX_LABELS})`);
  }
  for (const [key, value] of entries) {
    if (key === '' || value === '') {
      throw invalid('Label key or value cannot be empty');
    }
    checkLength('key', key, MAX_KEY);
    checkLength('value', value, MAX_VALUE);
  }
}

function checkLength(part: string, text: string, maximum: number): void {
  if (text.length > maximum) {
    throw invalid(
      `Label ${part} has length ${text.length} exceeding the maximum length of ` +
        `${maximum} characters`,
    );
  }
}

function invalid(message: string): DeequError {
  return new DeequError('INVALID_RULESET', message);
}

/** Labels as DQDL text; empty when there are none. */
export function labelsText(labels: Labels = {}, name = 'labels'): string {
  const texts = Object.entries(labels).map(([key, value]) => `${quote(key)}=${quote(value)}`);
  return texts.length === 0 ? '' : `${name}=[${texts.join(', ')}]`;
}

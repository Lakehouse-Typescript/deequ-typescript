/** The words that start the parts of a ruleset, which stand in this order. */
export const SECTIONS: readonly string[] = [
  'Metadata',
  'DataSources',
  'DefaultLabels',
  'Rules',
  'Analyzers',
];

/** Words that end the parameters of a rule. */
export const RESERVED: readonly string[] = [
  'and',
  'AND',
  'or',
  'OR',
  'of',
  'OF',
  'between',
  'in',
  'not',
  'matches',
  'where',
  'with',
  'labels',
];

/** How a day is written. In a condition such a text stands for the day. */
export const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** How a time of the day is written. */
export const TIME = /^(\d{1,2}):(\d{2})( AM| PM)$|^(\d{2}):(\d{2})$/;

/** Whether a text is a single word, which is what tags and variables have as their names. */
export function isWord(text: string): boolean {
  return /^[a-zA-Z0-9_.]+$/.test(text) && !/^\d+(\.\d+)?$/.test(text);
}

/** Whether a text can be a parameter without quotes. */
export function isPlainParameter(text: string): boolean {
  return isWord(text) && !RESERVED.includes(text);
}

/**
 * Puts a text in quotes. DQDL has a backslash before quotes inside of a text; other backslashes
 * are part of it.
 */
export function quote(text: string): string {
  const inner = text.replace(/(\\*)("|$)/g, (_, backslashes: string, end: string) => {
    // An odd number of backslashes takes the next quote into the text, an even number does not.
    const isOdd = backslashes.length % 2 === 1;
    return `${backslashes}${isOdd === (end === '"') ? '' : '\\'}${end}`;
  });
  return `"${inner}"`;
}

/** A number without an exponent, which DQDL does not have. */
export function decimalText(value: number): string {
  const [digits, exponent] = String(value).split('e');
  if (exponent === undefined) {
    return digits;
  }
  const [, sign, whole, fraction = ''] = /^(-?)(\d)(?:\.(\d+))?$/.exec(digits)!;
  const shift = Number(exponent);
  return shift < 0
    ? `${sign}0.${'0'.repeat(-shift - 1)}${whole}${fraction}`
    : `${sign}${whole}${fraction.padEnd(shift, '0')}`;
}

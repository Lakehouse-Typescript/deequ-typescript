import { SqlError } from '../../errors.ts';
import { arrayOf, BOOLEAN, INTEGER, STRING } from '../../types/data-type.ts';
import { type Expression, Literal, RowExpression, VectorExpression } from '../expression.ts';
import { type JavaMatch, JavaRegex, JavaReplacement } from '../java-regex.ts';
import { likeMatcher, regexMatcher, testTexts } from '../predicates.ts';
import { FunctionLibrary, implicitCasts } from './library.ts';
import { checkArrayLength, MAX_ARRAY } from './limits.ts';
import { remember } from './remember.ts';
import { countCharacters, mapTexts } from './text.ts';

/** Functions with regular expressions and LIKE patterns. */
const library = new FunctionLibrary();
export { library as regexFunctions };

/** The test of `LIKE`, `ILIKE` and `RLIKE`; both arguments are texts. */
export function textTest(
  op: 'like' | 'ilike' | 'rlike',
  value: Expression,
  pattern: Expression,
  escape?: string,
): Expression {
  const matcher = (text: string) =>
    op === 'rlike' ? regexMatcher(text) : likeMatcher(text, escape, op === 'ilike');
  if ([value, pattern].some((arg) => arg instanceof Literal && arg.value === null)) {
    return new Literal(BOOLEAN, null);
  }
  if (pattern instanceof Literal) {
    const test = matcher(pattern.value as string);
    return new VectorExpression(`${op}[${escape ?? ''}${pattern.key}]`, [value], BOOLEAN, ([v]) =>
      testTexts(v, test),
    );
  }
  const compiled = remember(matcher);
  return new RowExpression(
    `${op}${escape ?? ''}`,
    [value, pattern],
    BOOLEAN,
    (text: string, source: string) => compiled(source)(text),
  );
}

for (const [op, names] of [
  ['like', ['like']],
  ['ilike', ['ilike']],
  ['rlike', ['rlike', 'regexp', 'regexp_like']],
] as const) {
  library.define(names, {
    arity: [2, 2],
    build: (given, { zone }) => {
      const [value, pattern] = implicitCasts(op.toUpperCase(), given, [STRING, STRING], zone);
      return textTest(op, value, pattern);
    },
  });
}

function groupOf(match: JavaMatch, regex: JavaRegex, index: number): string {
  if (index < 0 || index > regex.groupCount) {
    throw new SqlError(`The regular expression '${regex.source}' has no group ${index}`);
  }
  return match.group(index) ?? '';
}

function extract(text: string, regex: JavaRegex, index: number): string {
  const match = regex.find(text, 0, index > 0);
  return match ? groupOf(match, regex, index) : '';
}

library.define('regexp_extract', {
  arity: [2, 3],
  build: ([text, pattern, index = new Literal(INTEGER, 1)], { zone }) => {
    const args = [text, pattern, index];
    return extraction(implicitCasts('regexp_extract', args, [STRING, STRING, INTEGER], zone));
  },
});

function extraction([text, pattern, index]: readonly Expression[]): Expression {
  const compile = remember((source) => new JavaRegex(source));
  if (isGiven(pattern) && isGiven(index)) {
    const source = pattern.value as string;
    const group = index.value as number;
    const name = `regexp_extract[${pattern.key},${group}]`;
    return new VectorExpression(name, [text], STRING, ([texts], _, type) =>
      mapTexts(texts, type, (value) => extract(value, compile(source), group)),
    );
  }
  return new RowExpression(
    'regexp_extract',
    [text, pattern, index],
    STRING,
    (value: string, source: string, group: number) => extract(value, compile(source), group),
  );
}

function isGiven(expression: Expression): expression is Literal {
  return expression instanceof Literal && expression.value !== null;
}

library.scalarFor(
  'regexp_extract_all',
  [STRING, STRING, INTEGER],
  arrayOf(STRING),
  () => {
    const compile = remember((source) => new JavaRegex(source));
    return (text: string, source: string, index = 1) => {
      const regex = compile(source);
      return Array.from(regex.matches(text, index > 0), (match) => groupOf(match, regex, index));
    };
  },
  { optional: 1 },
);

library.scalarFor('regexp_count', [STRING, STRING], INTEGER, () => {
  const compile = remember((source) => new JavaRegex(source));
  return (text: string, source: string) => {
    let count = 0;
    for (const _ of compile(source).matches(text, false)) {
      count++;
    }
    return count;
  };
});

library.scalarFor('regexp_substr', [STRING, STRING], STRING, () => {
  const compile = remember((source) => new JavaRegex(source));
  return (text: string, source: string) => extract(text, compile(source), 0) || null;
});

library.scalarFor(
  'regexp_instr',
  [STRING, STRING, INTEGER],
  INTEGER,
  () => {
    const compile = remember((source) => new JavaRegex(source));
    return (text: string, source: string) => {
      const match = compile(source).find(text, 0, false);
      return match ? match.start + 1 : 0;
    };
  },
  { optional: 1 },
);

library.define('regexp_replace', {
  arity: [3, 4],
  build: ([text, pattern, replacement, start = new Literal(INTEGER, 1)], { zone }) => {
    const args = implicitCasts(
      'regexp_replace',
      [text, pattern, replacement, start],
      [STRING, STRING, STRING, INTEGER],
      zone,
    );
    const position = args[3];
    if (!(position instanceof Literal)) {
      throw new SqlError('The position of regexp_replace must be a constant');
    }
    if (position.value !== null && (position.value as number) < 1) {
      throw new SqlError(`The position of regexp_replace must be positive: ${position.value}`);
    }
    return replacing(args[0], args[1], args[2], position);
  },
});

/** Replaces all matches from an index on; what is in front is out of sight for the pattern. */
function replaceFrom(
  text: string,
  start: number,
  regex: JavaRegex,
  replacement: JavaReplacement,
): string {
  if (start === 0) {
    return regex.replaceAll(text, replacement);
  }
  return start < text.length
    ? text.slice(0, start) + regex.replaceAll(text.slice(start), replacement)
    : text;
}

function replacing(
  text: Expression,
  pattern: Expression,
  replacement: Expression,
  position: Literal,
): Expression {
  const compile = remember((source) => {
    const regex = new JavaRegex(source);
    return { regex, read: remember((given) => new JavaReplacement(given, regex)) };
  });
  const replace = (value: string, source: string, given: string, first: number) => {
    const { regex, read } = compile(source);
    return replaceFrom(value, first - 1, regex, read(given));
  };
  if (isGiven(pattern) && isGiven(replacement) && isGiven(position)) {
    const source = pattern.value as string;
    const given = replacement.value as string;
    const first = position.value as number;
    const name = `regexp_replace[${pattern.key},${replacement.key},${first}]`;
    return new VectorExpression(name, [text], STRING, ([texts], _, type) =>
      mapTexts(texts, type, (value) => replace(value, source, given, first)),
    );
  }
  return new RowExpression(
    'regexp_replace',
    [text, pattern, replacement, position],
    STRING,
    replace,
  );
}

library.scalarFor(
  'split',
  [STRING, STRING, INTEGER],
  arrayOf(STRING),
  () => {
    const compile = remember((source) => new JavaRegex(source));
    return (text: string, source: string, limit = -1) =>
      splitText(text, source, compile(source), limit);
  },
  { optional: 1 },
);

/** Splits a text into at most `limit` parts, any number for 0 and less, as `split` in SQL does. */
export function splitText(text: string, source: string, regex: JavaRegex, limit: number): string[] {
  const most = limit > 0 ? limit : Number.POSITIVE_INFINITY;
  if (source === '' && text !== '') {
    if (most > MAX_ARRAY && text.length > MAX_ARRAY) {
      checkArrayLength('split', Math.min(most, countCharacters(text)));
    }
    if (most >= text.length) {
      return Array.from(text);
    }
    const prefix: string[] = [];
    for (const char of text) {
      prefix.push(char);
      if (prefix.length === most) {
        break;
      }
    }
    return prefix;
  }
  const parts: string[] = [];
  let from = 0;
  for (const { start, end } of regex.matches(text, false, true)) {
    if (parts.length >= most - 1) {
      break;
    }
    if (end > 0) {
      // Include the trailing field, even when it is empty.
      checkArrayLength('split', parts.length + 2);
      parts.push(text.slice(from, start));
      from = end;
    }
  }
  parts.push(text.slice(from));
  return parts;
}

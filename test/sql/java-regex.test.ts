import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Patterns } from '../../src/analyzers/patterns.ts';
import { SqlError } from '../../src/errors.ts';
import { JavaRegex, JavaReplacement } from '../../src/sql/java-regex.ts';
import { riskyTexts } from '../../src/sql/java-regex-ambiguity.ts';
import { parseJavaRegex } from '../../src/sql/java-regex-parser.ts';

const { raw } = String;

type Match = readonly (string | undefined)[];

/** Checks all matches with their groups, which are those of java.util.regex. */
function finds(cases: readonly (readonly [string, string, readonly Match[]])[]): void {
  for (const [pattern, text, expected] of cases) {
    test(`${pattern} in ${JSON.stringify(text)}`, () => {
      const regex = new JavaRegex(pattern);
      const numbers = Array.from({ length: regex.groupCount }, (_, i) => i + 1);
      const found = [...regex.matches(text)].map((match) => [
        text.slice(match.start, match.end),
        ...numbers.map((number) => match.group(number)),
      ]);
      assert.deepEqual(found, expected);
      assert.equal(regex.test(text), expected.length > 0);
    });
  }
}

test('lookbehind accepts more alternatives than fit in a function call', () => {
  const pattern = `(?<=${'a|'.repeat(200_000)}bc)d`;
  assert.equal(parseJavaRegex(pattern).root.kind, 'sequence');
});

describe('quantifiers and groups', () => {
  finds([
    ['(a+)(b)?', 'aab a', [['aab', 'aa', 'b'], ['a', 'a', undefined]]],
    ['(a|ab)(c|bcd)(d*)', 'abcd', [['abcd', 'a', 'bcd', '']]],
    ['a*?b', 'aab', [['aab']]],
    ['a++b', 'aab', [['aab']]],
    ['a*+a', 'aaa', []],
    ['(?>a|ab)c', 'abc ac', [['ac']]],
    ['(a?)*b', 'aab', [['aab', '']]],
    ['(?:(a)|b)*', 'ab', [['ab', 'a'], ['', undefined]]],
    ['x{2}y{1,2}', 'xxyyy', [['xxyy']]],
    [raw`(?<year>\d{4})-(?<month>\d\d)`, '2024-02', [['2024-02', '2024', '02']]],
    [raw`(\w)\1`, 'aabcc', [['aa', 'a'], ['cc', 'c']]],
    [raw`(?<c>.)\k<c>`, 'abba', [['bb', 'b']]],
    [raw`(a)|(b)\1`, 'bab', [['a', 'a', undefined]]],
    [raw`(a){2}+b|\1c`, 'aac', [['ac', 'a']]],
    ['(?:a+){2}+', 'aa aab', []],
    ['(?:a|ab){2}+c', 'abac ababc', []],
    ['(?:a+){1,2}+b', 'aab', [['aab']]],
    ['', 'a😀', [[''], [''], [''], ['']]],
    ['x*|b', '😀b', [[''], [''], [''], ['']]],
  ]);
});

describe('repetitions that can divide a text in many ways', () => {
  finds([
    [raw`(\w+\s?)+!`, 'one two! three', [['one two!', 'two']]],
    ['((a+)+|b)+c', 'aabac', [['aabac', 'a', 'a']]],
    ['(?:(a)|b|)+?c', 'abc', [['abc', 'a']]],
    ['((a|ab)(c|bcd))+$', 'acabcd', [['acabcd', 'abcd', 'a', 'bcd']]],
    [raw`(?:(\d+)|[a-z ]+)+ from`, 'number 12 from', [['number 12 from', '12']]],
    ['(a?){3,}(b*)*', 'aab', [['aab', '', ''], ['', '', '']]],
    ['(?=(a+)+)a', 'aa', [['a', 'aa'], ['a', 'a']]],
  ]);

  const failing: readonly (readonly [string, string])[] = [
    ['^(a+)+$', `${'a'.repeat(500)}!`],
    [raw`^(\w+\s?)*$`, `${'some words '.repeat(50)}!`],
    [raw`^(\d+,?)+$`, `${'1234567890'.repeat(50)}x`],
    [raw`^([\w.-]+)*@`, 'a.long-name_1'.repeat(40)],
    [raw`^(([a-z])+.)+[A-Z]([a-z])+$`, 'a'.repeat(200)],
    ['(x+x+)+y', 'x'.repeat(200)],
    ['(.*)*b', 'a'.repeat(500)],
    ['^(a|aa)+$', `${'a'.repeat(500)}b`],
    ['^(?:a|a)*$', `${'a'.repeat(500)}b`],
    [raw`^(?:[^"\\]+|\\.)*$`, `${'text'.repeat(100)}"`],
    ['(?:a{1,20}){1,20}b', 'a'.repeat(200)],
    ['(a?){30}a{30}b', 'a'.repeat(100)],
    [Patterns.EMAIL, `a@[1.1.1.a:${'\\'.repeat(100)}`],
  ];
  for (const [pattern, text] of failing) {
    test(`${pattern} gives up in time`, () => {
      assert.equal(new JavaRegex(pattern).test(text), false);
    });
  }

  test('only texts with many choices are risky', () => {
    for (const [pattern, harmless, risky] of [
      ['(a+)+b', `${'a'.repeat(8)}${'c'.repeat(100)}`, 'ca'.repeat(9)],
      [raw`(\w+\s?)*$`, `word ${'- '.repeat(100)}`, 'two words'],
      ['(?:[ab]|[bc])*d', `bb${'ac'.repeat(100)}`, 'b'.repeat(9)],
      [Patterns.EMAIL, raw`some.one+tag@mail.example.com \o/`, raw`\n`.repeat(9)],
    ]) {
      const isRisky = riskyTexts(parseJavaRegex(pattern).root);
      assert.deepEqual([isRisky?.(harmless), isRisky?.(risky)], [false, true], pattern);
    }
    for (const pattern of [Patterns.URL, Patterns.CREDITCARD, '(ab?)+c', '(a+,)*', '(a+b+)*c']) {
      assert.equal(riskyTexts(parseJavaRegex(pattern).root), undefined, pattern);
    }
  });

  test('long texts', () => {
    const words = 'some words '.repeat(2000);
    assert.equal(new JavaRegex(raw`^(\w+\s?)*$`).test(words), true);
    assert.equal(new JavaRegex(raw`^(\w+\s?)*$`).test(`${words}!`), false);
    assert.equal(new JavaRegex('(?:(a)|b)*c').find('ab'.repeat(5000)), undefined);
  });
});

describe('anchors and lines', () => {
  finds([
    ['^a', 'a\na', [['a']]],
    ['(?m)^a$', 'a\na\r\nab', [['a'], ['a']]],
    ['a$', 'a\n', [['a']]],
    [raw`a\z`, 'a\n', []],
    [raw`a\Z`, 'a\r\n', [['a']]],
    ['a.b', 'a\u0085b a\u2028b a\tb', [['a\tb']]],
    ['(?s)a.b', 'a\nb', [['a\nb']]],
    ['(?d)a.b', 'a\rb', [['a\rb']]],
    [raw`\R`, 'a\r\nb\u2028', [['\r\n'], ['\u2028']]],
    [raw`\Ga`, 'aaba', [['a'], ['a']]],
    [raw`\bb`, 'a b éb', [['b'], ['b']]],
    ['(?<=a)b(?!c)', 'abc ab', [['b']]],
    [raw`(?<!\d)\d{2}(?!\d)`, '12 345 67', [['12'], ['67']]],
  ]);
});

describe('classes', () => {
  finds([
    ['[a-c&&[^b]]+', 'abcab', [['a'], ['ca']]],
    ['[a-c[x-z]]+', 'ay dz', [['ay'], ['z']]],
    [raw`[^\w\s]+`, 'a-b !?', [['-'], ['!?']]],
    [raw`[\]\-]+`, 'a]-b', [[']-']]],
    [raw`[a\Q-]\E]+`, 'a-]b', [['a-]']]],
    [raw`\p{Lu}\p{L}*`, 'Élan vital', [['Élan']]],
    [raw`\p{Alpha}+`, 'éab1', [['ab']]],
    [raw`\p{Punct}`, 'a$_é…', [['$'], ['_']]],
    [raw`\p{IsGreek}+`, 'abγδ', [['γδ']]],
    [raw`\p{InCyrillic}+`, 'abж', [['ж']]],
    [raw`\P{ASCII}`, 'aé', [['é']]],
    [raw`\w+`, 'Straße 1', [['Stra'], ['e'], ['1']]],
    [raw`(?U)\w+`, 'Straße 1', [['Straße'], ['1']]],
    [raw`\d+`, '12٣', [['12']]],
    [raw`\h+\v`, 'a \u00a0\n', [[' \u00a0\n']]],
    [raw`\s+`, 'a\u00a0 \u000b', [[' \u000b']]],
  ]);
});

describe('case', () => {
  finds([
    ['(?i)straße', 'STRAßE', [['STRAßE']]],
    ['(?i)é', 'É', []],
    ['(?iu)é', 'É', [['É']]],
    ['(?i)k', 'K\u212a', [['K']]],
    ['(?iu)k', 'K\u212a', [['K'], ['\u212a']]],
    ['(?i:a)b', 'Ab AB', [['Ab']]],
    ['(?i)a(?-i)b', 'AB Ab', [['Ab']]],
    ['(?i)[a-c]+', 'aBC', [['aBC']]],
  ]);
});

describe('escapes and comments', () => {
  finds([
    [raw`\Qa.b\E+`, 'a.bb', [['a.bb']]],
    ['\\x41\\u0042\\x{1F600}\\0103', 'AB😀C', [['AB😀C']]],
    ['(?x) a b # c', 'ab', [['ab']]],
    [raw`(?x)a\ b[ c ]`, 'a bc', [['a bc']]],
    ['.', '😀', [['😀']]],
    ['[😀é]', 'é😀', [['é'], ['😀']]],
    [raw`\t\e\cA`, '\t\u001b\u0001', [['\t\u001b\u0001']]],
    ['a{0,2}', 'aaa', [['aa'], ['a'], ['']]],
    [raw`\/\-\"`, '/-"', [['/-"']]],
  ]);
});

describe('patterns that Java rejects', () => {
  const patterns = [
    '(',
    'a)',
    '[a',
    '[]a',
    '*a',
    'a**',
    'a{2,1}',
    'a{',
    '{',
    raw`\y`,
    raw`\p{Foo}`,
    raw`\k<x>`,
    '(?<1a>b)',
    '(?<a>b)(?<a>c)',
    '[b-a]',
    '(?<=(a|b)*)c',
    'a\\',
    '(?z)a',
    '\\x4',
    '[a&&',
  ];
  for (const pattern of patterns) {
    test(pattern, () => {
      assert.throws(() => new JavaRegex(pattern), SqlError);
    });
  }
});

test('long unknown character properties report a SQL error', () => {
  const pattern = raw`\p{${'a'.repeat(200_000)}}`;
  assert.throws(() => parseJavaRegex(pattern), SqlError);
});

test('replacements', () => {
  const cases = [
    ['(a)(b)?', 'ab a', '$2$1', 'ba a'],
    ['(?<x>a)', 'ab', '<${x}>', '<a>b'],
    ['b', 'abc', '\\$\\\\', 'a$\\c'],
    ['(a)', 'a', '$12', 'a2'],
    ['', 'ab', '-', '-a-b-'],
    ['x', 'ab', '$5', 'ab'],
    [raw`\s+`, 'a  b c', ' ', 'a b c'],
  ];
  for (const [pattern, text, replacement, expected] of cases) {
    const regex = new JavaRegex(pattern);
    const replaced = regex.replaceAll(text, new JavaReplacement(replacement, regex));
    assert.equal(replaced, expected);
  }
});

test('replacements that Java rejects', () => {
  const regex = new JavaRegex('a');
  for (const text of ['$1', '$', 'x\\', '${y}']) {
    assert.throws(() => regex.replaceAll('a', new JavaReplacement(text, regex)), SqlError);
  }
});

/** Texts with a match and texts without one. */
const KINDS = {
  EMAIL: {
    with: [
      'someone@somewhere.org',
      'some.one+tag@mail.some-where.co.uk',
      'user@[192.168.0.1]',
      'write to a@b.de now',
    ],
    without: [
      '"quoted name"@x.org',
      'someone@else',
      'someone@@else.org',
      'UPPER@CASE.ORG',
      '@x.org',
    ],
  },
  URL: {
    with: ['http://foo.com/blah_(wikipedia)#cite-1', 'see https://x.org', 'ftp://a.b/c'],
    without: ['https://-', 'http://', 'http://?', 'HTTP://x.org', 'www.x.org'],
  },
  SOCIAL_SECURITY_NUMBER_US: {
    with: ['111-05-1130', '111051130', '111 05 1130', 'no 111-05-1130.'],
    without: [
      '078-05-1120',
      '666-05-1130',
      '000-05-1130',
      '900-05-1130',
      '111-00-1130',
      '111-05-0000',
      '111-05 1130',
    ],
  },
  CREDITCARD: {
    with: [
      '4111 1111 1111 1111',
      '4111-1111-1111-1111',
      '4111111111111111',
      '378282246310005',
      '3782-822463-10005',
      '6011 1111 1111 1117',
    ],
    without: ['4111 1111-1111 1111', '9999888877776666', 'x4111111111111111', '41111111111111111'],
  },
} as const;

describe('the patterns of Deequ', () => {
  for (const kind of Object.keys(KINDS) as (keyof typeof KINDS)[]) {
    test(kind, () => {
      const regex = new JavaRegex(Patterns[kind]);
      const texts = KINDS[kind];
      assert.deepEqual(texts.with.filter((text) => !regex.test(text)), []);
      assert.deepEqual(texts.without.filter((text) => regex.test(text)), []);
    });
  }
});

test('a pattern keeps no state between tests', () => {
  const regex = new JavaRegex('b+');
  const found = ['ab', 'b', 'a', 'bb'].map((text) => regex.test(text));
  assert.deepEqual(found, [true, true, false, true]);
});

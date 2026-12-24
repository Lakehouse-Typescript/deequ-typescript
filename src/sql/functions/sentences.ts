/**
 * Splits texts into sentences and words like the BreakIterator of Java. Its rules are older and
 * simpler than those of Intl.Segmenter: line breaks do not end a sentence, for example, and
 * `well-known` is one word.
 */

/** Characters that take part in no rule belong to the one before them. */
const IGNORED = String.raw`(?:(?!\xad)\p{Cf})*`;
const MARKS = String.raw`(?:[\p{Mn}\p{Me}]${IGNORED})*`;

function one(characters: string): string {
  return `(?:[${characters}]${IGNORED})`;
}

const KANJI = String.raw`\u3005\u4e00-\u9fa5\uf900-\ufa2d`;
const KATAKANA = String.raw`\u30a1-\u30fa\u30fd\u30fe`;
const HIRAGANA = String.raw`\u3041-\u3094\u309d\u309e`;
const KANA_MARKS = String.raw`\u3099-\u309c\u30fb\u30fc`;

const LETTER = `(?:${one(
  String.raw`[\p{L}\p{Mc}]--[${KANJI}${KATAKANA}${HIRAGANA}${KANA_MARKS}]`,
)}${MARKS})`;
const DIGIT = String.raw`(?:${one(String.raw`\p{N}`)}${MARKS})`;
const IN_WORD = one(String.raw`\p{Pd}\p{Pc}\xad\u2027"'.`);
const IN_NUMBER = one(String.raw`"',\u066b.`);
const BEFORE_NUMBER = one(String.raw`#.[\p{Sc}--\xa2]`);
const AFTER_NUMBER = one(String.raw`\xa2%\u066a\u2030\u2031`);
const WORD = `(?:${LETTER}+(?:${IN_WORD}${LETTER}+)*${one(String.raw`\u0964\u0965`)}?)`;
const NUMBER = `(?:${DIGIT}+(?:${IN_NUMBER}${DIGIT}+)*)`;
const NUMBERS_AND_WORDS = `(?:${NUMBER}${WORD})*(?:${NUMBER}${AFTER_NUMBER}?)?`;

const PARTS = new RegExp(
  `${IGNORED}(?:${[
    WORD + NUMBERS_AND_WORDS,
    `${BEFORE_NUMBER}?(?=${DIGIT})${NUMBERS_AND_WORDS}`,
    `[^]${IGNORED}${MARKS.replace(/\*$/, '+')}`,
    `${one(KANJI)}+`,
    `${one(KANA_MARKS)}*(?:${one(KATAKANA + KANA_MARKS)}+|${one(HIRAGANA + KANA_MARKS)}+)`,
    `[^]${IGNORED}`,
  ].join('|')})`,
  'gv',
);

/** Java looks only at the first half of a character beyond 16 bits, which is no letter. */
const STARTS_WORD = /^(?![\u{10000}-\u{10ffff}])[\p{L}\p{Nd}]/u;

const SKIPPED = String.raw`[\p{Mn}\p{Me}\p{Cf}]*`;
const BLANK = String.raw`(?:[\t\f\r\n\u2028\p{Zs}]${SKIPPED})`;
const PERIOD = String.raw`.\uff0e`;
const END = String.raw`!?\u3002\uff01\uff1f`;
const DANDA = String.raw`\u0964\u0965`;
const CLOSING = String.raw`\p{Pe}\p{Pf}"'`;
const OTHER = String.raw`(?:[^${PERIOD}${END}${DANDA}\p{Pe}\p{Pf}\p{L}\p{N}\p{M},\p{Cf}\s]${SKIPPED})`;

const PERIODS = `[${PERIOD}]${SKIPPED}(?:[${PERIOD}${CLOSING}]${SKIPPED})*(?![${PERIOD}${CLOSING}])`;
/** What has to follow a period so that it ends the sentence. */
const AFTER_PERIOD = `(?:${[
  String.raw`${BLANK}*\u2029${SKIPPED}`,
  String.raw`${BLANK}+(?=[\p{L}--\p{Ll}])`,
  String.raw`${BLANK}{2,}(?=\p{L})`,
  String.raw`${BLANK}*(?=${OTHER}+\p{L})`,
  String.raw`(?<=["']${SKIPPED})(?=\p{L})`,
].join('|')})`;

const SENTENCES = new RegExp(
  `(?=[^])(?:[^${PERIOD}${END}${DANDA}\\u2029]+|${PERIODS}(?!${AFTER_PERIOD}))*(?:${[
    String.raw`\u2029${SKIPPED}`,
    `[${DANDA}]${SKIPPED}${BLANK}*`,
    `[${END}]${SKIPPED}(?:[${END}${PERIOD}${CLOSING}]${SKIPPED})*${BLANK}*(?:\\u2029${SKIPPED})?`,
    PERIODS + AFTER_PERIOD,
  ].join('|')})?`,
  'gv',
);

/** The words of each sentence. */
export function sentencesOf(text: string): string[][] {
  const sentences = text.match(SENTENCES) ?? [];
  return sentences.map((sentence) =>
    (sentence.match(PARTS) ?? []).filter((part) => STARTS_WORD.test(part)),
  );
}

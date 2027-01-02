import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { table } from '../helpers.ts';
import { fails, gives } from './functions.ts';

describe('case, length and blanks', () => {
  test('text sizes match UTF-8 binary casts even for unpaired surrogates', async () => {
    const values = ['\ud800', '\udfff', '😀', 'a'.repeat(64), 'a'.repeat(32) + '\ud800😀é中'];
    const data = table('s STRING', values.map((value) => [value]));
    const rows = await data.selectExpr(
      'octet_length(s) AS bytes',
      'bit_length(s) AS bits',
      'octet_length(cast(s AS binary)) AS encoded',
    ).toRows();
    for (const { bytes, bits, encoded } of rows) {
      assert.equal(bytes, encoded);
      assert.equal(bits, Number(encoded) * 8);
    }
  });

  gives({
    'upper(word)': ['HELLO', 'STRASSE😀', null],
    'lower(word)': ['hello', 'straße😀', null],
    "initcap('𐐨ABC  𐐨𐐀 😀ABC ')": '𐐀abc  𐐀𐐨 😀abc ',
    "initcap('  ǆUNGLE aB')": '  ǅungle Ab',
    'initcap(text)': ['The Quick Brown Fox', ' A,b;;c ', null],
    "upper('ﬁne')": 'FINE',
    "lower('ΟΔΟΣ')": 'οδος',
    'length(word)': ['5', '7', null],
    'char_length(text)': ['19', '8', null],
    'octet_length(word)': ['5', '11', null],
    'bit_length(word)': ['40', '88', null],
    "length(x'0102')": '2',
    'trim(text)': ['the quick brown fox', 'a,b;;c', null],
    'ltrim(text)': ['the quick brown fox', 'a,b;;c ', null],
    'rtrim(text)': ['the quick brown fox', ' a,b;;c', null],
    "trim('😀', '😀😁😀')": '😁',
    "ltrim('😀', '😀a😀')": 'a😀',
    "rtrim('😀', '😀a😀')": '😀a',
    "trim('😀', '😀😀')": '',
    "trim('e', 'eye')": 'y',
    "trim(BOTH 'x' FROM 'xxaxx')": 'a',
    "trim(LEADING ' t' FROM text)": ['he quick brown fox', 'a,b;;c ', null],
    "btrim('xyaxy', 'xy')": 'a',
    "concat('[', space(3), ']')": '[   ]',
    "repeat('ab', 3)": 'ababab',
    'repeat(word, 0)': ['', '', null],
    'reverse(word)': ['olleH', '😀eßartS', null],
    'reverse(list)': ['[1, null, 2, 1, 3]', '[]', null],
  });
  fails([
    'upper(list)',
    'length()',
  ]);
});

describe('parts and positions', () => {
  gives({
    'substring(word, 2)': ['ello', 'traße😀', null],
    'substring(word, -2)': ['lo', 'e😀', null],
    'substring(word, 0, 2)': ['He', 'St', null],
    'substr(word, 2, 3)': ['ell', 'tra', null],
    'substring(word, -10, 12)': ['Hello', 'Straße😀', null],
    'substring(word FROM 2 FOR 1)': ['e', 't', null],
    'left(word, 3)': ['Hel', 'Str', null],
    'right(word, 2)': ['lo', 'e😀', null],
    'left(word, -1)': ['', '', null],
    "substring_index('www.apache.org', '.', 2)": 'www.apache',
    "substring_index('www.apache.org', '.', -1)": 'org',
    "split_part('a.b.c', '.', 2)": 'b',
    "split_part('a.b.c', '.', -1)": 'c',
    "split_part('a.b.c', '.', 5)": '',
    "split_part('aaa', 'aa', -1)": 'a',
    "split_part('a::😀::', '::', -2)": '😀',
    "split_part('a::😀::', '::', -4)": '',
    "split_part('a', '', -1)": 'a',
    "split_part('a', '', 2)": '',
    "find_in_set('', 'a,b,')": '3',
    "find_in_set('b', 'bb,b,b')": '2',
    "find_in_set('a,b', 'a,b')": '0',
    "instr(text, 'b')": ['11', '4', null],
    "locate('o', text, 14)": ['18', '0', null],
    "position('l' IN word)": ['3', '0', null],
    "find_in_set('b', 'a,b,c')": '2',
    "startswith(word, 'H')": ['true', 'false', null],
    "endswith(text, ' ')": ['false', 'true', null],
    "contains(text, 'quick')": ['true', 'false', null],
    "elt(2, 'a', 'b')": 'b',
    "elt(5, 'a', 'b')": null,
    'ascii(word)': ['72', '83', null],
    'chr(65)': 'A',
    'chr(321)': 'A',
    'char(-1)': '',
  });
  fails([
    "split_part('a', '.', 0)",
    "split_part('a', '', 0)",
  ]);
});

describe('new texts from old ones', () => {
  gives({
    "concat(word, '-', n)": ['Hello-42', 'Straße😀--7', null],
    'concat(list, array(9))': ['[3, 1, 2, null, 1, 9]', '[9]', null],
    "concat_ws(', ', word, words, NULL)": ['Hello, b, a, ', 'Straße😀, é', ''],
    "concat_ws('-')": '',
    "lpad(word, 8, '.')": ['...Hello', '.Straße😀', null],
    "rpad(word, 8, 'ab')": ['Helloaba', 'Straße😀a', null],
    'lpad(word, 3)': ['Hel', 'Str', null],
    "replace(text, 'quick', 'slow')": ['the slow brown fox', ' a,b;;c ', null],
    "replace(text, ' ')": ['thequickbrownfox', 'a,b;;c', null],
    "translate(word, 'el', 'i')": ['Hio', 'Straßi😀', null],
    "overlay(word PLACING 'XX' FROM 2)": ['HXXlo', 'SXXaße😀', null],
    "overlay('Spark SQL', '_', 6)": 'Spark_SQL',
    "overlay('Spark SQL', 'CORE', 7, 0)": 'Spark CORESQL',
    "soundex('Robert')": 'R163',
    'soundex(word)': ['H400', 'S360', null],
    'levenshtein(word, text)': ['17', '8', null],
    "levenshtein('kitten', 'sitting')": '3',
    "levenshtein('kitten', 'sitting', 2)": '-1',
    "levenshtein('kitten', 'sitting', 3)": '3',
    "levenshtein('😀a', 'b😀', 5)": '2',
    "levenshtein(repeat('ab', 100000), repeat('ab', 100001), 5)": '2',
    "levenshtein(repeat('ab', 100000), repeat('ba', 100000), 5)": '2',
    "mask('AbCD123-@$#')": 'XxXXnnn-@$#',
    "mask('AbCD123-@$#', 'Q', 'q', 'd', 'o')": 'QqQQdddoooo',
    "luhn_check('8112189876')": 'true',
    "luhn_check('79927398714')": 'false',
  });
});

describe('formats', () => {
  gives({
    "format_string('%05d|%s|%.2f|%-6s|%x', n, word, x, 'ab', 255)": [
      '00042|Hello|2.50|ab    |ff',
      '-0007|Straße😀|-0.50|ab    |ff',
      ' null|null|nu|ab    |ff',
    ],
    "printf('%,d %e %b %%', 1234567, 0.00012D, true)": '1,234,567 1.200000e-04 true %',
    'format_number(1234567.891D, 2)': '1,234,567.89',
    'format_number(x, 0)': ['2', '-0', null],
    "format_number(price, '#,###.0')": ['12.4', '-.0', null],
    'format_number(n, -1)': null,
    "to_number('$1,234.50', '$9,999.99')": '1234.50',
    "to_number('-12', 'S99')": '-12',
    "try_to_number('x', '99')": null,
    "to_char(price, '99.99')": ['12.35', ' 0.05', null],
    "to_char(price, 'S00.0')": ['+##.#', '-##.#', null],
    "to_char(1234, '9,999MI')": '1,234 ',
    "to_varchar(-5, '99PR')": ' <5>',
  });
  fails([
    "format_string('%d', word)",
    "to_number('x', '99')",
    "to_number('1', 'abc')",
  ]);
});

describe('encodings', () => {
  gives({
    'base64(word)': ['SGVsbG8=', 'U3RyYcOfZfCfmIA=', null],
    "string(unbase64('SGVsbG8='))": 'Hello',
    "encode(word, 'utf-16be') = x'00480065006C006C006F'": ['true', 'false', null],
    "decode(x'C3A9', 'utf-8')": 'é',
    "decode(n, 42, 'a', -7, 'b', 'c')": ['a', 'b', 'c'],
    "hex(encode('é', 'iso-8859-1'))": 'E9',
    "url_encode('a b&ü~*')": 'a+b%26%C3%BC%7E*',
    "url_decode('a+b%26')": 'a b&',
    "hex(to_binary('ff', 'hex'))": 'FF',
    "try_to_binary('g', 'hex')": null,
    "parse_url('https://user@x.org:81/p/q?a=1&b=2#top', 'HOST')": 'x.org',
    "parse_url('https://user@x.org:81/p/q?a=1&b=2#top', 'QUERY', 'b')": '2',
    "parse_url('https://user@x.org:81/p/q?a=1&b=2#top', 'FILE')": '/p/q?a=1&b=2',
    "parse_url('https://user@x.org:81/p/q?a=1&b=2#top', 'AUTHORITY')": 'user@x.org:81',
    "parse_url('no url', 'HOST')": null,
    "base64(repeat('é', 40))":
      'w6nDqcOpw6nDqcOpw6nDqcOpw6nDqcOpw6nDqcOpw6nDqcOpw6nDqcOpw6nDqcOpw6nDqcOpw6nD\r\n' +
      'qcOpw6nDqcOpw6nDqcOpw6nDqcOpw6k=',
    "hex(unbase64('YWJj\\r\\nZGVm'))": '616263646566',
    "hex(encode('é€𝒳a', 'cp1252'))": 'E9803F61',
    "hex(encode('é€𝒳a', 'latin1'))": 'E93F3F61',
    "hex(encode('é€Žž', 'ISO-8859-15'))": 'E9A4B4B8',
    "decode(x'808182838485868788898A8B8C8D8E8F909192939495969798999A9B9C9D9E9F', 'cp1252')":
      '€\ufffd‚ƒ„…†‡ˆ‰Š‹Œ\ufffdŽ\ufffd\ufffd‘’“”•–\u2014˜™š›œ\ufffdžŸ',
    "hex(encode('€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–˜™š›œžŸ', 'windows-1252'))":
      '8082838485868788898A8B8C8E91929394959698999A9B9C9E9F',
    "decode(x'8081E9', 'windows-1252')": '€\ufffdé',
    "decode(x'41E9', 'us-ascii')": 'A\ufffd',
  });
  fails([
    "unbase64('a')",
    "url_decode('%')",
    "to_binary('g', 'hex')",
    "encode('a', 'utf-99')",
    "decode(x'41', 'constructor')",
    "to_binary('a', 'constructor')",
  ]);
});

describe('sentences', () => {
  gives({
    "sentences('Hi there! Good morning.')": '[[Hi, there], [Good, morning]]',
    'sentences(word)': ['[[Hello]]', '[[Straße]]', null],
    "sentences('')": '[]',
    "sentences('...')": '[[]]',
    "sentences('1,2;3 1.000,5 a.b.c')": '[[1,2, 3, 1.000,5, a.b.c]]',
    "sentences('Well-known, a_b, a:b? Costs $5 or 5%.')":
      '[[Well-known, a_b, a, b], [Costs, or, 5%]]',
    "sentences('First line\\nsecond line. And 3.5 more')":
      '[[First, line, second, line], [And, 3.5, more]]',
    "sentences('e.g. this one. That one')": '[[e.g, this, one], [That, one]]',
    "sentences('他说。好的 カタあ')": '[[他说], [好的, カタ, あ]]',
    "sentences('naïve café', 'fr', 'FR')": '[[naïve, café]]',
  });
});

import { describe } from 'node:test';
import { fails, gives } from './functions.ts';

describe('tests', () => {
  gives({
    "text RLIKE '[a-c];'": ['false', 'true', null],
    "regexp_like(word, '^[A-Z]')": ['true', 'true', null],
    "regexp(word, '(?i)^h')": ['true', 'false', null],
    "rlike(word, '\\\\p{Lu}\\\\p{Ll}+')": ['true', 'true', null],
    "word LIKE 'H%'": ['true', 'false', null],
    "word LIKE '_e%'": ['true', 'false', null],
    "'10%' LIKE '10\\\\%'": 'true',
    "'a%b' LIKE 'a#%b' ESCAPE '#'": 'true',
    "word ILIKE 'h%O'": ['true', 'false', null],
    "word NOT LIKE '%e%'": ['false', 'false', null],
    "text LIKE ANY ('%quick%', '%;%')": ['true', 'true', null],
    "text LIKE ALL ('%b%', '% %')": ['true', 'true', null],
    "'a\\nb' RLIKE 'a.b'": 'false',
    "'a\\nb' LIKE 'a_b'": 'true',
  });
  fails([
    "word RLIKE '('",
    "word RLIKE '[a'",
    "'ab' LIKE 'a\\\\b'",
  ]);
});

describe('matches', () => {
  gives({
    "regexp_extract(text, '(\\\\w+) (\\\\w+)', 2)": ['quick', '', null],
    "regexp_extract(text, '(q)?u', 1)": ['q', '', null],
    "regexp_extract(word, 'x', 0)": ['', '', null],
    "regexp_extract('a1b22', '[a-z](\\\\d+)')": '1',
    "regexp_extract_all('a1b22', '([a-z])(\\\\d+)', 2)": '[1, 22]',
    "regexp_extract_all('a1b22', '\\\\d', 0)": '[1, 2, 2]',
    "regexp_count(text, '[a-z]+')": ['4', '3', null],
    "regexp_count('a😀', '')": '4',
    "size(regexp_extract_all('a😀', 'x*', 0))": '4',
    "regexp_instr(text, 'b')": ['11', '4', null],
    "regexp_substr(text, '[b-d]+')": ['c', 'b', null],
    "regexp_substr(text, 'z')": null,
  });
  fails([
    "regexp_extract(text, 'a', 1)",
    "regexp_extract(text, '(a)', -1)",
  ]);
});

describe('replacements and splits', () => {
  gives({
    "regexp_replace(text, '[aeiou]', '#')": ['th# q##ck br#wn f#x', ' #,b;;c ', null],
    "regexp_replace(text, '(\\\\w)(\\\\w*)', '$2$1')": ['het uickq rownb oxf', ' a,b;;c ', null],
    "regexp_replace('2024-02-29', '(\\\\d+)-(\\\\d+)', '$2/$1')": '02/2024-29',
    "regexp_replace('a.b', '\\\\.', '\\\\$')": 'a$b',
    "regexp_replace(text, 'o', '0', 14)": ['the quick brown f0x', ' a,b;;c ', null],
    "regexp_replace('abc', '', '-')": '-a-b-c-',
    "split(text, '[,;]')": ['[the quick brown fox]', '[ a, b, , c ]', null],
    "split(text, ' ', 2)": ['[the, quick brown fox]', '[, a,b;;c ]', null],
    "split('a,b,,', ',')": '[a, b, , ]',
    "split('a,b,,', ',', 0)": '[a, b, , ]',
    "split('😀ab', '', 2)": '[😀, a]',
    "split('😀ab', '', 0)": '[😀, a, b]',
    "split('abc', '')": '[a, b, c]',
    "split('Hello', 'l*')": '[H, e, , o, ]',
    // Spark gives broken characters for these two.
    "regexp_replace('a😀', '', '-')": '-a-😀-',
    "split('a😀', 'x*')": '[a, 😀, ]',
  });
  fails([
    "split(repeat('a', 33554433), '')",
    "regexp_replace(text, 'a', '$1')",
  ]);
});

import { SqlError } from '../../errors.ts';
import {
  civilFromDays,
  daysFromCivil,
  findTimeZone,
  fromLocalMicros,
  isLeapYear,
  isValidDate,
  joinMicros,
  splitMicros,
  type TimeZone,
  toLocalMicros,
  UTC,
} from '../datetime.ts';
import { readZone, zoneName } from './zone-names.ts';

type FieldName =
  | 'era'
  | 'year'
  | 'yearOfEra'
  | 'dayOfYear'
  | 'quarter'
  | 'month'
  | 'weekOfMonth'
  | 'day'
  | 'weekday'
  /** 0 before noon, 1 after it. */
  | 'half'
  | 'hour'
  | 'hourOfHalf'
  /** The hours of a clock that shows 24 or 12 instead of 0. */
  | 'clockHour'
  | 'clockHourOfHalf'
  | 'minute'
  | 'second'
  | 'nano'
  | 'offset';

type Fields = { [name in FieldName]?: number };

/** What was read from a text so far. */
interface Parsed {
  fields: Fields;
  zone?: TimeZone;
}

/** The fields of an instant that is to be written. */
interface Moment {
  readonly fields: Required<Fields>;
  readonly zone: TimeZone;
  readonly epochSeconds: number;
}

/** One part of a pattern. */
interface Element {
  /** Reads from an index of a text and gives the index behind, or -1 if it does not fit. */
  read(text: string, at: number, parsed: Parsed): number;
  write(moment: Moment): string;
}

function setField(parsed: Parsed, name: FieldName, value: number, end: number): number {
  const known = parsed.fields[name];
  parsed.fields[name] = value;
  return known === undefined || known === value ? end : -1;
}

type Sign =
  /** Only a minus for negative numbers. */
  | 'normal'
  /** Also a plus for numbers with more digits than asked for. */
  | 'exceeds-pad'
  | 'none';

class NumberElement implements Element {
  readonly #field: FieldName;
  readonly #least: number;
  readonly most: number;
  readonly #sign: Sign;
  /** The digits that belong to the numbers right behind this one. */
  following = 0;

  constructor(field: FieldName, least = 1, most = 19, sign: Sign = 'normal') {
    this.#field = field;
    this.#least = least;
    this.most = most;
    this.#sign = sign;
  }

  get isFixed(): boolean {
    return this.#least === this.most && this.#sign === 'none';
  }

  read(text: string, start: number, parsed: Parsed): number {
    let at = start;
    const sign = text[at];
    const isSigned = sign === '+' || sign === '-';
    if (isSigned) {
      if (this.#sign === 'none' || (this.#sign === 'normal' && sign === '+')) {
        return -1;
      }
      at++;
    }
    const digits = countDigits(text, at, this.most + this.following);
    if (digits < this.#least) {
      return -1;
    }
    const length = this.following > 0 ? Math.max(this.#least, digits - this.following) : digits;
    const end = at + length;
    const value = Number(text.slice(at, end));
    if (sign === '-') {
      return value === 0 ? -1 : setField(parsed, this.#field, -value, end);
    }
    // Numbers with more digits than asked for have a plus and no others have.
    if (this.#sign === 'exceeds-pad' && isSigned !== length > this.#least) {
      return -1;
    }
    return setField(parsed, this.#field, this.complete(value), end);
  }

  complete(value: number): number {
    return value;
  }

  write({ fields }: Moment): string {
    const value = fields[this.#field];
    const digits = String(Math.abs(value));
    const plus = this.#sign === 'exceeds-pad' && digits.length > this.#least ? '+' : '';
    return (value < 0 ? '-' : plus) + digits.padStart(this.#least, '0');
  }
}

/** The last two digits of a year from 2000 on. */
class ShortYearElement extends NumberElement {
  readonly #field: 'year' | 'yearOfEra';

  constructor(field: 'year' | 'yearOfEra') {
    super(field, 2, 2, 'none');
    this.#field = field;
  }

  override complete(value: number): number {
    return 2000 + value;
  }

  override write({ fields }: Moment): string {
    return String(Math.abs(fields[this.#field]) % 100).padStart(2, '0');
  }
}

/** The first digits of a fraction of a second; a text may have fewer than the pattern. */
class FractionElement extends NumberElement {
  constructor(digits: number) {
    super('nano', digits, digits, 'none');
  }

  override read(text: string, at: number, parsed: Parsed): number {
    const length = countDigits(text, at, this.most);
    return length === 0
      ? -1
      : setField(
          parsed,
          'nano',
          Number(text.slice(at, at + length).padEnd(9, '0')),
          at + length,
        );
  }

  override write({ fields }: Moment): string {
    return String(fields.nano).padStart(9, '0').slice(0, this.most);
  }
}

function isDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function countDigits(text: string, at: number, most: number): number {
  let count = 0;
  while (count < most && isDigit(text.charCodeAt(at + count))) {
    count++;
  }
  return count;
}

/** Whether a text continues with another; upper and lower case do not matter. */
function continuesWith(text: string, at: number, wanted: string): boolean {
  const found = text.slice(at, at + wanted.length);
  return found === wanted || found.toLowerCase() === wanted.toLowerCase();
}

class LiteralElement implements Element {
  readonly #text: string;

  constructor(text: string) {
    this.#text = text;
  }

  read(text: string, at: number): number {
    return continuesWith(text, at, this.#text) ? at + this.#text.length : -1;
  }

  write(): string {
    return this.#text;
  }
}

/** A field written as a word, such as a month. */
class WordElement implements Element {
  readonly #field: FieldName;
  readonly #words: readonly string[];
  readonly #first: number;

  constructor(field: FieldName, words: readonly string[], first: number) {
    this.#field = field;
    this.#words = words;
    this.#first = first;
  }

  read(text: string, at: number, parsed: Parsed): number {
    const index = this.#words.findIndex((word) => continuesWith(text, at, word));
    return index < 0
      ? -1
      : setField(parsed, this.#field, index + this.#first, at + this.#words[index].length);
  }

  write({ fields }: Moment): string {
    return this.#words[fields[this.#field] - this.#first];
  }
}

type Part = 'no' | 'if-not-zero' | 'always';

/** A distance to UTC such as `+01:00`. */
class OffsetElement implements Element {
  readonly #zero: string;
  readonly #separator: string;
  readonly #minutes: Part;
  readonly #seconds: Part;

  constructor(zero: string, separator: '' | ':', minutes: Part, seconds: Part) {
    this.#zero = zero;
    this.#separator = separator;
    this.#minutes = minutes;
    this.#seconds = seconds;
  }

  read(text: string, at: number, parsed: Parsed): number {
    if (continuesWith(text, at, this.#zero)) {
      return setField(parsed, 'offset', 0, at + this.#zero.length);
    }
    const found = this.readOffset(text, at);
    return found ? setField(parsed, 'offset', found.offset, found.end) : -1;
  }

  readOffset(text: string, at: number): { offset: number; end: number } | undefined {
    const sign = text[at];
    const hours = this.#readPair(text, at + 1, '');
    if ((sign !== '+' && sign !== '-') || hours === undefined || hours > 23) {
      return undefined;
    }
    let end = at + 3;
    let offset = hours * 3600;
    let size = 60;
    for (const part of [this.#minutes, this.#seconds]) {
      const value = part === 'no' ? undefined : this.#readPair(text, end, this.#separator);
      if (value === undefined) {
        if (part === 'always') {
          return undefined;
        }
        break;
      }
      end += 2 + this.#separator.length;
      offset += value * size;
      size = 1;
    }
    return { offset: sign === '-' ? -offset || 0 : offset, end };
  }

  #readPair(text: string, at: number, separator: string): number | undefined {
    if (!text.startsWith(separator, at) || countDigits(text, at + separator.length, 2) < 2) {
      return undefined;
    }
    const value = Number(text.slice(at + separator.length, at + separator.length + 2));
    return value > 59 ? undefined : value;
  }

  write({ fields }: Moment): string {
    const { offset } = fields;
    if (offset === 0) {
      return this.#zero;
    }
    const [hours, minutes, seconds] = offsetParts(offset);
    const hasSeconds = this.#seconds === 'if-not-zero' && seconds > 0;
    let text = (offset < 0 ? '-' : '+') + pair(hours);
    if (this.#minutes === 'always' || (this.#minutes === 'if-not-zero' && minutes > 0)) {
      text += this.#separator + pair(minutes) + (hasSeconds ? this.#separator + pair(seconds) : '');
    }
    return hours + minutes + (hasSeconds ? seconds : 0) === 0 ? this.#zero : text;
  }
}

function offsetParts(offset: number): [number, number, number] {
  const size = Math.abs(offset);
  return [Math.floor(size / 3600), Math.floor(size / 60) % 60, size % 60];
}

function pair(value: number): string {
  return String(value).padStart(2, '0');
}

/** A distance to UTC such as `GMT+1` or, in the long form, `GMT+01:00`. */
class GmtElement implements Element {
  readonly #isLong: boolean;

  constructor(isLong: boolean) {
    this.#isLong = isLong;
  }

  read(text: string, at: number, parsed: Parsed): number {
    if (!continuesWith(text, at, 'GMT')) {
      return -1;
    }
    const sign = text[at + 3];
    if (sign !== '+' && sign !== '-') {
      return setField(parsed, 'offset', 0, at + 3);
    }
    const pattern = this.#isLong
      ? /(\d\d):(\d\d)(?::(\d\d))?/y
      : /(\d\d?)(?::(\d\d)(?::(\d\d))?)?/y;
    pattern.lastIndex = at + 4;
    const match = pattern.exec(text);
    if (!match) {
      return -1;
    }
    const [hours, minutes, seconds] = match.slice(1).map((part) => Number(part ?? 0));
    const offset = hours * 3600 + minutes * 60 + seconds;
    return setField(parsed, 'offset', sign === '-' ? -offset || 0 : offset, pattern.lastIndex);
  }

  write({ fields }: Moment): string {
    const { offset } = fields;
    if (offset === 0) {
      return 'GMT';
    }
    const [hours, minutes, seconds] = offsetParts(offset);
    const isExact = seconds === 0;
    const tail = isExact ? '' : `:${pair(seconds)}`;
    const text = this.#isLong
      ? `${pair(hours)}:${pair(minutes)}${tail}`
      : `${hours}${minutes > 0 || !isExact ? `:${pair(minutes)}` : ''}${tail}`;
    return `GMT${offset < 0 ? '-' : '+'}${text}`;
  }
}

const PLAIN_OFFSET = new OffsetElement('Z', ':', 'always', 'if-not-zero');

/** A time zone, written as its ID or as its name. */
class ZoneElement implements Element {
  readonly #form: 'id' | 'short' | 'long';

  constructor(form: 'id' | 'short' | 'long') {
    this.#form = form;
  }

  read(text: string, at: number, parsed: Parsed): number {
    const prefix = /^(?:UTC|UT|GMT0?)/i.exec(text.slice(at, at + 4))?.[0] ?? '';
    const start = at + prefix.length;
    if (prefix.length === 4) {
      parsed.zone = UTC;
      return start;
    }
    if (prefix !== '' || text[at] === '+' || text[at] === '-') {
      const found = PLAIN_OFFSET.readOffset(text, start);
      const zone = found && findTimeZone(prefix.toUpperCase() + text.slice(start, found.end));
      if (found ? !zone : prefix === '') {
        return -1;
      }
      parsed.zone = zone ?? findTimeZone(prefix.toUpperCase());
      return found ? found.end : start;
    }
    const found = readZone(text, at, this.#form !== 'id');
    if (!found) {
      parsed.zone = UTC;
      return continuesWith(text, at, 'Z') ? at + 1 : -1;
    }
    parsed.zone = found.zone;
    return found.end;
  }

  write({ zone, epochSeconds }: Moment): string {
    return this.#form === 'id' ? zone.id : zoneName(zone, epochSeconds, this.#form === 'long');
  }
}

/** A part in square brackets, which a text may lack. */
class OptionalElement implements Element {
  readonly #elements: readonly Element[];

  constructor(elements: readonly Element[]) {
    this.#elements = elements;
  }

  read(text: string, start: number, parsed: Parsed): number {
    const inner: Parsed = { fields: { ...parsed.fields }, zone: parsed.zone };
    const end = readAll(this.#elements, text, start, inner);
    if (end < 0) {
      return start;
    }
    parsed.fields = inner.fields;
    parsed.zone = inner.zone;
    return end;
  }

  write(moment: Moment): string {
    return writeAll(this.#elements, moment);
  }
}

function readAll(
  elements: readonly Element[],
  text: string,
  start: number,
  parsed: Parsed,
): number {
  let at = start;
  for (const element of elements) {
    at = element.read(text, at, parsed);
    if (at < 0) {
      return -1;
    }
  }
  return at;
}

function writeAll(elements: readonly Element[], moment: Moment): string {
  let text = '';
  for (const element of elements) {
    text += element.write(moment);
  }
  return text;
}

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const QUARTERS = ['1st quarter', '2nd quarter', '3rd quarter', '4th quarter'];

const shorten = (word: string): string => word.slice(0, 3);

/** Builds the elements for the letters of a pattern. */
class PatternBuilder {
  readonly #pattern: string;
  readonly #isReading: boolean;
  /** The elements of the open brackets, the whole pattern first. */
  readonly #levels: Element[][] = [[]];
  /** The number that shares its digits with the numbers behind it. */
  #active: NumberElement | undefined;

  constructor(pattern: string, isReading: boolean) {
    this.#pattern = pattern;
    this.#isReading = isReading;
  }

  fail(reason: string): never {
    throw new SqlError(`The datetime pattern '${this.#pattern}' ${reason}`);
  }

  build(): readonly Element[] {
    while (this.#levels.length > 1) {
      this.#closeBracket();
    }
    return this.#levels[0];
  }

  addLiteral(text: string): void {
    this.#add(new LiteralElement(text));
  }

  #add(element: Element): void {
    (this.#levels.at(-1) as Element[]).push(element);
    this.#active = undefined;
  }

  #addNumber(element: NumberElement): void {
    const active = this.#active;
    this.#add(element);
    if (active && element.isFixed) {
      active.following += element.most;
      this.#active = active;
      return;
    }
    if (active) {
      active.following = 0;
    }
    this.#active = element;
  }

  #openBracket(): void {
    this.#levels.push([]);
    this.#active = undefined;
  }

  #closeBracket(): void {
    const elements = this.#levels.pop() as Element[];
    if (this.#levels.length === 0) {
      this.fail("has a ']' without a '['");
    }
    if (elements.length > 0) {
      this.#add(new OptionalElement(elements));
    } else {
      this.#active = undefined;
    }
  }

  /** Adds a part of the pattern that has no quotes. */
  addLetters(source: string, hasEra: boolean): void {
    for (const [run, letter] of source.matchAll(/([A-Za-z])\1*|[^]/gu)) {
      if (letter !== undefined) {
        this.#addField(letter, run.length, hasEra);
      } else if (run === '[') {
        this.#openBracket();
      } else if (run === ']') {
        this.#closeBracket();
      } else if (run === '{' || run === '}' || run === '#') {
        this.fail(`has the reserved character '${run}'`);
      } else {
        this.addLiteral(run);
      }
    }
  }

  #addField(letter: string, count: number, hasEra: boolean): void {
    switch (letter) {
      case 'G':
        this.#limit(letter, count, 4);
        this.#addWord(
          'era',
          count < 4 ? ['BC', 'AD'] : ['Before Christ', 'Anno Domini'],
          0,
        );
        return;
      case 'y':
        this.#limit(letter, count, 6);
        this.#addYear(count, hasEra ? 'yearOfEra' : 'year');
        return;
      case 'M':
      case 'L':
        this.#limit(letter, count, 4);
        if (count < 3) {
          this.#addShortNumber(letter, count, 'month');
        } else {
          this.#addWord('month', count === 3 ? MONTHS.map(shorten) : MONTHS, 1);
        }
        return;
      case 'Q':
      case 'q':
        this.#onlyWriting(letter);
        this.#limit(letter, count, 4);
        if (count < 3) {
          this.#addShortNumber(letter, count, 'quarter');
        } else {
          this.#addWord('quarter', count === 3 ? ['Q1', 'Q2', 'Q3', 'Q4'] : QUARTERS, 1);
        }
        return;
      case 'E':
        this.#onlyWriting(letter);
        this.#limit(letter, count, 4);
        this.#addWord('weekday', count < 4 ? WEEKDAYS.map(shorten) : WEEKDAYS, 0);
        return;
      case 'a':
        this.#limit(letter, count, 1);
        this.#addWord('half', ['AM', 'PM'], 0);
        return;
      case 'F':
        this.#onlyWriting(letter);
        this.#limit(letter, count, 1);
        this.#addNumber(new NumberElement('weekOfMonth'));
        return;
      case 'D':
        this.#limit(letter, count, 3);
        this.#addNumber(
          count === 1
            ? new NumberElement('dayOfYear')
            : new NumberElement('dayOfYear', count, 3, 'none'),
        );
        return;
      case 'S':
        this.#limit(letter, count, 9);
        if (this.#isReading && count > 1) {
          this.#add(new FractionElement(count));
        } else {
          this.#addNumber(new FractionElement(count));
        }
        return;
      default:
        if (letter in CLOCK_FIELDS) {
          this.#addShortNumber(letter, count, CLOCK_FIELDS[letter]);
        } else {
          this.#add(this.#zoneElement(letter, count));
        }
    }
  }

  #limit(letter: string, count: number, most: number): void {
    if (count > most) {
      this.fail(`has too many letters '${letter}'`);
    }
  }

  #onlyWriting(letter: string): void {
    if (this.#isReading) {
      this.fail(`has the letter '${letter}', which only works for writing`);
    }
  }

  #addWord(field: FieldName, words: readonly string[], first: number): void {
    this.#add(new WordElement(field, words, first));
  }

  #addYear(count: number, field: 'year' | 'yearOfEra'): void {
    this.#addNumber(
      count === 2
        ? new ShortYearElement(field)
        : new NumberElement(field, count, 19, count < 4 ? 'normal' : 'exceeds-pad'),
    );
  }

  #addShortNumber(letter: string, count: number, field: FieldName): void {
    this.#limit(letter, count, 2);
    this.#addNumber(
      count === 1 ? new NumberElement(field) : new NumberElement(field, 2, 2, 'none'),
    );
  }

  #zoneElement(letter: string, count: number): Element {
    const form = `${letter}${count}`;
    if (letter === 'z' && count <= 4) {
      return new ZoneElement(count === 4 ? 'long' : 'short');
    }
    if (form === 'VV') {
      return new ZoneElement('id');
    }
    if (form === 'O1' || form === 'O4' || form === 'Z4') {
      return new GmtElement(count === 4);
    }
    if (letter === 'Z' && count < 4) {
      return new OffsetElement('+0000', '', 'always', 'no');
    }
    if (form === 'V2') {
      return new ZoneElement('id');
    }
    if ((letter === 'X' || letter === 'x') && count <= 5) {
      const separator = count === 3 || count === 5 ? ':' : '';
      const zero = letter === 'X' ? 'Z' : count === 1 ? '+00' : `+00${separator}00`;
      const minutes = count === 1 ? 'if-not-zero' : 'always';
      return new OffsetElement(zero, separator, minutes, count > 3 ? 'if-not-zero' : 'no');
    }
    if (form === 'Z5') {
      return new OffsetElement('Z', ':', 'always', 'if-not-zero');
    }
    return this.fail(`has the unsupported letters '${letter.repeat(count)}'`);
  }
}

const CLOCK_FIELDS: Readonly<Record<string, FieldName>> = {
  d: 'day',
  H: 'hour',
  k: 'clockHour',
  K: 'hourOfHalf',
  h: 'clockHourOfHalf',
  m: 'minute',
  s: 'second',
};

function buildElements(pattern: string, isReading: boolean): readonly Element[] {
  const builder = new PatternBuilder(pattern, isReading);
  const parts = pattern.split("'");
  const hasEra = parts.some((part, i) => i % 2 === 0 && part.includes('G'));
  if (isReading && pattern.includes('S')) {
    addLooseParts(builder, parts, hasEra);
  } else {
    addParts(builder, parts, hasEra);
  }
  return builder.build();
}

/** Every second part is in quotes. Two quotes stand for a quote, also within quotes. */
function addParts(builder: PatternBuilder, parts: readonly string[], hasEra: boolean): void {
  if (parts.length % 2 === 0) {
    builder.fail('ends within quotes');
  }
  builder.addLetters(parts[0], hasEra);
  for (let i = 1; i < parts.length; i += 2) {
    let literal = parts[i];
    while (parts[i + 1] === '' && i + 2 < parts.length) {
      i += 2;
      literal += `'${parts[i]}`;
    }
    builder.addLiteral(literal || "'");
    builder.addLetters(parts[i + 1], hasEra);
  }
}

/** The simpler way in which Spark itself takes a pattern with fractions of seconds apart. */
function addLooseParts(builder: PatternBuilder, parts: readonly string[], hasEra: boolean): void {
  const end = parts.findLastIndex((part) => part !== '') + 1;
  parts.slice(0, end).forEach((part, i) => {
    if (part === '' && i > 0) {
      builder.addLiteral("'");
    } else if (i % 2 === 0) {
      builder.addLetters(part, hasEra);
    } else {
      builder.addLiteral(part);
    }
  });
}

/**
 * A datetime pattern of Spark, such as `yyyy-MM-dd HH:mm:ss`. A text that does not fit exactly
 * gives undefined, also where Spark 3 stops because Spark 2 could read it.
 */
export class DateTimePattern {
  readonly #elements: readonly Element[];

  constructor(pattern: string, use: 'reading' | 'writing') {
    this.#elements = buildElements(pattern, use === 'reading');
  }

  /** Reads a text as an instant, in microseconds since the epoch. */
  parse(text: string, zone: TimeZone): number | bigint | undefined {
    const parsed = this.#read(text);
    const local = parsed && resolveLocal(parsed.fields);
    if (local === undefined) {
      return undefined;
    }
    const own = parsed?.zone ?? offsetZone(parsed?.fields.offset);
    return fromLocalMicros(local, own ?? zone);
  }

  /** Reads a text as the microseconds of a wall clock; a zone in the text is ignored. */
  parseLocal(text: string): number | bigint | undefined {
    const parsed = this.#read(text);
    return parsed && resolveLocal(parsed.fields);
  }

  #read(text: string): Parsed | undefined {
    const parsed: Parsed = { fields: {} };
    const end = readAll(this.#elements, text, 0, parsed);
    const { offset = 0 } = parsed.fields;
    return end === text.length && Math.abs(offset) <= 18 * 3600 ? parsed : undefined;
  }

  /** Writes an instant as the clock of a zone shows it. */
  format(micros: number | bigint, zone: TimeZone): string {
    return writeAll(this.#elements, momentOf(micros, zone));
  }
}

function offsetZone(offset: number | undefined): TimeZone | undefined {
  if (offset === undefined) {
    return undefined;
  }
  return { id: '', offsetAt: () => offset };
}

function momentOf(micros: number | bigint, zone: TimeZone): Moment {
  const local = splitMicros(toLocalMicros(micros, zone));
  const instant = splitMicros(micros);
  const epochSeconds = instant.days * 86_400 + Math.floor(instant.micros / 1_000_000);
  const { year, month, day } = civilFromDays(local.days);
  const seconds = Math.floor(local.micros / 1_000_000);
  const hour = Math.floor(seconds / 3600);
  return {
    zone,
    epochSeconds,
    fields: {
      era: year > 0 ? 1 : 0,
      year,
      yearOfEra: year > 0 ? year : 1 - year,
      dayOfYear: local.days - daysFromCivil(year, 1, 1) + 1,
      quarter: Math.ceil(month / 3),
      month,
      weekOfMonth: Math.ceil(day / 7),
      day,
      weekday: (((local.days + 3) % 7) + 7) % 7,
      half: hour < 12 ? 0 : 1,
      hour,
      hourOfHalf: hour % 12,
      clockHour: hour || 24,
      clockHourOfHalf: hour % 12 || 12,
      minute: Math.floor(seconds / 60) % 60,
      second: seconds % 60,
      nano: (local.micros % 1_000_000) * 1000,
      offset: zone.offsetAt(epochSeconds),
    },
  };
}

/** The wall clock for the fields read, with 1970-01-01 00:00 for what is missing. */
function resolveLocal(fields: Fields): number | bigint | undefined {
  const days = resolveDate(fields);
  const micros = days === undefined ? undefined : resolveTime(fields);
  if (days === undefined || micros === undefined) {
    return undefined;
  }
  if (Math.abs(days) > MAX_DAYS) {
    throw new SqlError('A timestamp is outside of the range of years that is possible');
  }
  return joinMicros(days, micros);
}

const MAX_YEAR = 999_999_999;
/** The days whose microseconds fit into 64 bits. */
const MAX_DAYS = 106_751_990;

function resolveDate({ era, yearOfEra, year, month, day, dayOfYear }: Fields): number | undefined {
  let y = year;
  if (yearOfEra !== undefined) {
    if (yearOfEra < 1) {
      return undefined;
    }
    y = era === undefined ? undefined : era === 1 ? yearOfEra : 1 - yearOfEra;
  }
  y ??= 1970;
  if (Math.abs(y) > MAX_YEAR) {
    return undefined;
  }
  if (dayOfYear === undefined) {
    const m = month ?? 1;
    const d = day ?? 1;
    return isValidDate(y, m, d) ? daysFromCivil(y, m, d) : undefined;
  }
  if (dayOfYear < 1 || dayOfYear > (isLeapYear(y) ? 366 : 365)) {
    return undefined;
  }
  const days = daysFromCivil(y, 1, 1) + dayOfYear - 1;
  const found = civilFromDays(days);
  return (month ?? found.month) === found.month && (day ?? found.day) === found.day
    ? days
    : undefined;
}

function isWithin(value: number | undefined, least: number, most: number): boolean {
  return value === undefined || (value >= least && value <= most);
}

function resolveTime(fields: Fields): number | undefined {
  const { clockHour, clockHourOfHalf, minute, second, nano = 0 } = fields;
  let { hour, half, hourOfHalf } = fields;
  if (
    !isWithin(clockHour, 1, 24) ||
    !isWithin(clockHourOfHalf, 1, 12) ||
    !isWithin(minute, 0, 59) ||
    !isWithin(second, 0, 59)
  ) {
    return undefined;
  }
  if (clockHour !== undefined) {
    if ((hour ?? clockHour % 24) !== clockHour % 24) {
      return undefined;
    }
    hour = clockHour % 24;
  }
  if (clockHourOfHalf !== undefined) {
    if ((hourOfHalf ?? clockHourOfHalf % 12) !== clockHourOfHalf % 12) {
      return undefined;
    }
    hourOfHalf = clockHourOfHalf % 12;
  }
  if (half !== undefined && hourOfHalf !== undefined) {
    const joined = half * 12 + hourOfHalf;
    if ((hour ?? joined) !== joined) {
      return undefined;
    }
    hour = joined;
    half = undefined;
    hourOfHalf = undefined;
  }
  if (!isWithin(hour, 0, 23)) {
    return undefined;
  }
  if (hour === undefined) {
    if (!isWithin(hourOfHalf, 0, 11)) {
      return undefined;
    }
    hour = hourOfHalf ?? (half === 1 ? 12 : 0);
  } else if (minute !== undefined || (second === undefined && fields.nano === undefined)) {
    // Java compares the other fields only with a time that has no gaps.
    const isSame =
      (half ?? Math.floor(hour / 12)) === Math.floor(hour / 12) &&
      (hourOfHalf ?? hour % 12) === hour % 12;
    if (!isSame) {
      return undefined;
    }
  }
  const seconds = hour * 3600 + (minute ?? 0) * 60 + (second ?? 0);
  return seconds * 1_000_000 + Math.floor(nano / 1000);
}

const patterns = new Map<string, DateTimePattern>();

/** The compiled form of a pattern; the last ones are kept. */
export function dateTimePattern(pattern: string, use: 'reading' | 'writing'): DateTimePattern {
  const key = `${use} ${pattern}`;
  let compiled = patterns.get(key);
  if (!compiled) {
    compiled = new DateTimePattern(pattern, use);
    if (patterns.size >= 1000) {
      patterns.clear();
    }
    patterns.set(key, compiled);
  }
  return compiled;
}

/**
 * Reads a text as an instant in microseconds since the epoch, as `to_timestamp(text, pattern)`
 * does. Gives undefined if the text does not fit the pattern.
 */
export function parseWithPattern(
  text: string,
  pattern: string,
  zone: TimeZone = UTC,
): number | bigint | undefined {
  return dateTimePattern(pattern, 'reading').parse(text, zone);
}

/** Writes an instant in microseconds since the epoch, as `date_format` does. */
export function formatWithPattern(
  micros: number | bigint,
  pattern: string,
  zone: TimeZone = UTC,
): string {
  return dateTimePattern(pattern, 'writing').format(micros, zone);
}

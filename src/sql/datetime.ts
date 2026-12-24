import { wideCell } from '../vector/vector.ts';

/** The number of microseconds in a second. */
export const MICROS_PER_SECOND = 1_000_000;
/** The number of microseconds in a day of 24 hours. */
export const MICROS_PER_DAY = 86_400_000_000;
const MICROS_PER_DAY_BIG = 86_400_000_000n;

/** A day in the calendar; months and days start at 1. */
export interface CivilDate {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

/** Days since 1970-01-01 of a date in the proleptic Gregorian calendar. */
export function daysFromCivil(year: number, month: number, day: number): number {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yearOfEra = y - era * 400;
  const dayOfYear = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const dayOfEra =
    yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear;
  return era * 146_097 + dayOfEra - 719_468;
}

/** The date that is a number of days after 1970-01-01. */
export function civilFromDays(days: number): CivilDate {
  const z = days + 719_468;
  const era = Math.floor(z / 146_097);
  const dayOfEra = z - era * 146_097;
  const yearOfEra = Math.floor(
    (dayOfEra -
      Math.floor(dayOfEra / 1460) +
      Math.floor(dayOfEra / 36_524) -
      Math.floor(dayOfEra / 146_096)) /
      365,
  );
  const dayOfYear =
    dayOfEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
  const mp = Math.floor((5 * dayOfYear + 2) / 153);
  const day = dayOfYear - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp < 10 ? mp + 3 : mp - 9;
  return { year: yearOfEra + era * 400 + (month <= 2 ? 1 : 0), month, day };
}

/** Whether February has 29 days. */
export function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

/** The number of days in a month. */
export function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    return isLeapYear(year) ? 29 : 28;
  }
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

/** Whether a date exists. */
export function isValidDate(year: number, month: number, day: number): boolean {
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
}

/** Days since 1970-01-01 and the microseconds of the day. */
export interface DayAndMicros {
  readonly days: number;
  readonly micros: number;
}

/** Splits microseconds since the epoch into whole days and microseconds of the day. */
export function splitMicros(value: number | bigint): DayAndMicros {
  if (typeof value === 'bigint') {
    let days = value / MICROS_PER_DAY_BIG;
    let micros = value % MICROS_PER_DAY_BIG;
    if (micros < 0n) {
      days -= 1n;
      micros += MICROS_PER_DAY_BIG;
    }
    return { days: Number(days), micros: Number(micros) };
  }
  let days = Math.floor(value / MICROS_PER_DAY);
  let micros = value - days * MICROS_PER_DAY;
  if (micros < 0) {
    days--;
    micros += MICROS_PER_DAY;
  } else if (micros >= MICROS_PER_DAY) {
    days++;
    micros -= MICROS_PER_DAY;
  }
  return { days, micros };
}

/** Joins days and microseconds, giving a number where that is exact. */
export function joinMicros(days: number, micros: number): number | bigint {
  const sum = days * MICROS_PER_DAY + micros;
  return Number.isSafeInteger(sum)
    ? sum
    : wideCell(BigInt(days) * MICROS_PER_DAY_BIG + BigInt(micros));
}

/** A time zone: how far local time is ahead of UTC at any instant. */
export interface TimeZone {
  readonly id: string;
  /** Seconds that local time is ahead of UTC, for an instant in seconds since the epoch. */
  offsetAt(epochSeconds: number): number;
}

class FixedZone implements TimeZone {
  readonly id: string;
  readonly #offset: number;

  constructor(id: string, offset: number) {
    this.id = id;
    this.#offset = offset;
  }

  offsetAt(): number {
    return this.#offset;
  }
}

/** Zones change their offset on quarter hours, apart from long ago. */
const BUCKET_SECONDS = 900;
const DAY_SECONDS = 86_400;
/** The last time that Intl knows, in milliseconds. */
const MAX_TIME = 8.64e15;

class RegionZone implements TimeZone {
  readonly id: string;
  readonly #format: Intl.DateTimeFormat;
  readonly #offsets = new Map<number, number>();

  constructor(id: string) {
    this.id = id;
    this.#format = new Intl.DateTimeFormat('en-US', { timeZone: id, timeZoneName: 'longOffset' });
  }

  /** Looks closer than at a whole day, or a quarter of an hour, only when there is a change. */
  offsetAt(epochSeconds: number): number {
    for (const step of [DAY_SECONDS, BUCKET_SECONDS]) {
      const start = Math.floor(epochSeconds / step) * step;
      const offset = this.#lookUp(start);
      if (offset === this.#lookUp(start + step)) {
        return offset;
      }
    }
    return this.#lookUp(epochSeconds);
  }

  #lookUp(epochSeconds: number): number {
    let offset = this.#offsets.get(epochSeconds);
    if (offset === undefined) {
      const time = Math.max(-MAX_TIME, Math.min(epochSeconds * 1000, MAX_TIME));
      const parts = this.#format.formatToParts(time);
      const name = parts.find((part) => part.type === 'timeZoneName')?.value ?? '';
      offset = parseOffset(name.replace(/^(GMT|UTC)/, '')) ?? 0;
      if (this.#offsets.size > 100_000) {
        this.#offsets.clear();
      }
      this.#offsets.set(epochSeconds, offset);
    }
    return offset;
  }
}

/** The time zone without an offset. */
export const UTC: TimeZone = new FixedZone('UTC', 0);

/** The zones Java knows by three letters. */
const SHORT_IDS: Readonly<Record<string, string>> = {
  ACT: 'Australia/Darwin',
  AET: 'Australia/Sydney',
  AGT: 'America/Argentina/Buenos_Aires',
  ART: 'Africa/Cairo',
  AST: 'America/Anchorage',
  BET: 'America/Sao_Paulo',
  BST: 'Asia/Dhaka',
  CAT: 'Africa/Harare',
  CNT: 'America/St_Johns',
  CST: 'America/Chicago',
  CTT: 'Asia/Shanghai',
  EAT: 'Africa/Addis_Ababa',
  ECT: 'Europe/Paris',
  EST: '-05:00',
  HST: '-10:00',
  IET: 'America/Indiana/Indianapolis',
  IST: 'Asia/Kolkata',
  JST: 'Asia/Tokyo',
  MIT: 'Pacific/Apia',
  MST: '-07:00',
  NET: 'Asia/Yerevan',
  NST: 'Pacific/Auckland',
  PLT: 'Asia/Karachi',
  PNT: 'America/Phoenix',
  PRT: 'America/Puerto_Rico',
  PST: 'America/Los_Angeles',
  SST: 'Pacific/Guadalcanal',
  VST: 'Asia/Ho_Chi_Minh',
};

function parseOffset(text: string): number | undefined {
  if (text === '') {
    return 0;
  }
  const match =
    /^([+-])(\d{1,2})(?::(\d{1,2})(?::(\d{1,2}))?)?$/.exec(text) ??
    /^([+-])(\d{2})(\d{2})(\d{2})?$/.exec(text);
  if (!match) {
    return undefined;
  }
  const [hours, minutes, seconds] = [match[2], match[3] ?? '0', match[4] ?? '0'].map(Number);
  const total = hours * 3600 + minutes * 60 + seconds;
  if (hours > 18 || minutes > 59 || seconds > 59 || total > 18 * 3600) {
    return undefined;
  }
  return match[1] === '-' ? -total : total;
}

/** The zones that were looked up; null for the end of a text that is no zone. */
const zones = new Map<string, TimeZone | null>();
const MAX_ZONES = 2000;

/** Finds a time zone by region (`Europe/Berlin`), offset (`+02:00`) or short name (`PST`). */
export function findTimeZone(id: string): TimeZone | undefined {
  let zone = zones.get(id);
  if (zone === undefined) {
    zone = createTimeZone(id) ?? null;
    if (zones.size >= MAX_ZONES) {
      zones.clear();
    }
    zones.set(id, zone);
  }
  return zone ?? undefined;
}

function createTimeZone(id: string): TimeZone | undefined {
  const name = SHORT_IDS[id] ?? id;
  if (name === 'Z' || name === 'UTC') {
    return UTC;
  }
  if (name === 'GMT' || name === 'UT') {
    return new FixedZone(name, 0);
  }
  const offset = parseOffset(name.replace(/^(UTC|GMT|UT)(?=[+-])/, ''));
  if (offset !== undefined && name !== '') {
    return new FixedZone(name, offset);
  }
  if (!/^[A-Za-z][A-Za-z0-9~/._+-]+$/.test(name)) {
    return undefined;
  }
  try {
    return new RegionZone(name);
  } catch {
    return undefined;
  }
}

/** The microseconds of the wall clock in a zone at an instant. */
export function toLocalMicros(value: number | bigint, zone: TimeZone): number | bigint {
  if (zone === UTC) {
    return value;
  }
  const { days, micros } = splitMicros(value);
  const seconds = days * 86_400 + Math.floor(micros / MICROS_PER_SECOND);
  return joinMicros(days, micros + zone.offsetAt(seconds) * MICROS_PER_SECOND);
}

/**
 * The instant at which a wall clock shows the given microseconds. A time that is skipped moves
 * forward, as java.time does. A time that occurs twice gives the earlier instant, unless
 * `preferred` is the offset of the later one.
 */
export function fromLocalMicros(
  value: number | bigint,
  zone: TimeZone,
  preferred?: number,
): number | bigint {
  if (zone === UTC) {
    return value;
  }
  const { days, micros } = splitMicros(value);
  const local = days * 86_400 + Math.floor(micros / MICROS_PER_SECOND);
  const before = zone.offsetAt(local - 86_400);
  const after = zone.offsetAt(local + 86_400);
  let offset = before;
  if (
    before !== after &&
    zone.offsetAt(local - after) === after &&
    (preferred === after || zone.offsetAt(local - before) !== before)
  ) {
    offset = after;
  }
  return joinMicros(days, micros - offset * MICROS_PER_SECOND);
}

/** Removes spaces and control characters, which Spark ignores around dates and whole numbers. */
export function trimAll(text: string): string {
  return trimWhere(text, (code) => code <= 0x20 || code === 0x7f);
}

/** Removes what `String.trim` removes in Java, which Spark ignores around other numbers. */
export function trimJava(text: string): string {
  return trimWhere(text, (code) => code <= 0x20);
}

function trimWhere(text: string, isBlank: (code: number) => boolean): string {
  let start = 0;
  let end = text.length;
  while (start < end && isBlank(text.charCodeAt(start))) {
    start++;
  }
  while (end > start && isBlank(text.charCodeAt(end - 1))) {
    end--;
  }
  return text.slice(start, end);
}

/** Reads `yyyy[-m[-d]]`, with anything after a space or `T` ignored. NULL if it is no date. */
export function parseDate(text: string): number | null {
  const match = /^([+-]?)(\d{4,7})(?:-(\d{1,2})(?:-(\d{1,2})(?:[ T][^]*)?)?)?$/.exec(trimAll(text));
  if (!match) {
    return null;
  }
  const year = Number(match[2]) * (match[1] === '-' ? -1 : 1);
  const month = match[3] === undefined ? 1 : Number(match[3]);
  const day = match[4] === undefined ? 1 : Number(match[4]);
  return isValidDate(year, month, day) ? daysFromCivil(year, month, day) : null;
}

/** The parts of a text with a timestamp. */
export interface ParsedTimestamp {
  /** Undefined when the text holds only a time of day. */
  readonly days: number | undefined;
  readonly micros: number;
  readonly zone: string | undefined;
}

const ZERO = 0x30;
const COLON = 0x3a;
const SPACE = 0x20;
const DASH = 0x2d;
const LETTER_T = 0x54;

/**
 * Splits a timestamp text into its parts, or gives NULL where Spark does not accept it. The parts
 * are year, month, day, hour, minute, second and microsecond; whatever follows is the zone.
 */
export function parseTimestampText(text: string): ParsedTimestamp | null {
  const input = trimAll(text);
  if (input === '') {
    return null;
  }
  const parts = [1, 1, 1, 0, 0, 0, 0];
  let part = 0;
  let value = 0;
  let digits = 0;
  let hasDate = true;
  let zone: string | undefined;
  let sign = 1;
  let at = 0;
  if (input[0] === '-' || input[0] === '+') {
    sign = input[0] === '-' ? -1 : 1;
    at = 1;
  }
  const isValid = (): boolean =>
    part === 6 || (part === 0 ? digits >= 4 && digits <= 6 : digits > 0 && digits <= 2);
  const finish = (next: number): boolean => {
    if (!isValid()) {
      return false;
    }
    parts[part] = value;
    value = 0;
    digits = 0;
    part = next;
    return true;
  };
  for (; at < input.length; at++) {
    const code = input.charCodeAt(at);
    if (code >= ZERO && code <= ZERO + 9) {
      if (part !== 6 || digits < 6) {
        value = value * 10 + code - ZERO;
      }
      digits++;
      continue;
    }
    if (at === 0 && code === LETTER_T) {
      hasDate = false;
      part = 3;
    } else if (part === 0 && code === COLON && at === digits) {
      hasDate = false;
      part = 3;
      if (!finish(4)) {
        return null;
      }
    } else if (part < 2) {
      if (code !== DASH || !finish(part + 1)) {
        return null;
      }
    } else if (part === 2) {
      if ((code !== SPACE && code !== LETTER_T) || !finish(3)) {
        return null;
      }
    } else if (part < 5) {
      if (code !== COLON || !finish(part + 1)) {
        return null;
      }
    } else if (part === 5 && input[at] === '.') {
      if (!finish(6)) {
        return null;
      }
    } else {
      break;
    }
  }
  if (part === 6) {
    value *= 10 ** Math.max(0, 6 - digits);
  }
  if (!isValid()) {
    return null;
  }
  parts[part] = value;
  if (at < input.length) {
    zone = input.slice(at).trim();
    if (/\d{3}$/.test(zone) && !/[+-]\d{4,6}$/.test(zone)) {
      return null;
    }
  }
  const [year, month, day, hour, minute, second, micros] = parts;
  if (hour > 23 || minute > 59 || second > 59 || !isValidDate(sign * year, month, day)) {
    return null;
  }
  return {
    days: hasDate ? daysFromCivil(sign * year, month, day) : undefined,
    micros: (hour * 3600 + minute * 60 + second) * MICROS_PER_SECOND + micros,
    zone,
  };
}

const LONG_LIMIT = 2n ** 63n;

/** A result beyond 64 bits is no timestamp. */
function inRange(micros: number | bigint): number | bigint | null {
  return typeof micros === 'bigint' && (micros >= LONG_LIMIT || micros < -LONG_LIMIT)
    ? null
    : micros;
}

/** Reads a timestamp; a text without a zone is a wall clock time in `zone`. */
export function parseTimestamp(text: string, zone: TimeZone): number | bigint | null {
  const parsed = parseTimestampText(text);
  if (!parsed) {
    return null;
  }
  const ownZone = parsed.zone === undefined ? zone : findZoneInText(parsed.zone);
  if (!ownZone) {
    return null;
  }
  const days = parsed.days ?? splitMicros(toLocalMicros(Date.now() * 1000, ownZone)).days;
  return inRange(fromLocalMicros(joinMicros(days, parsed.micros), ownZone));
}

/** Reads a timestamp without time zone; a zone in the text is ignored. */
export function parseTimestampNtz(text: string): number | bigint | null {
  const parsed = parseTimestampText(text);
  if (!parsed || parsed.days === undefined) {
    return null;
  }
  if (parsed.zone !== undefined && !findZoneInText(parsed.zone)) {
    return null;
  }
  return inRange(joinMicros(parsed.days, parsed.micros));
}

function findZoneInText(text: string): TimeZone | undefined {
  const id = text
    .replace(/([+-])(\d):/, '$10$2:')
    .replace(/([+-])(\d\d):(\d)$/, '$1$2:0$3');
  return findTimeZone(id);
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, '0');
}

function formatYear(year: number): string {
  if (year < 0) {
    return `-${pad(-year, 4)}`;
  }
  return year > 9999 ? `+${year}` : pad(year, 4);
}

/** A date as `yyyy-MM-dd`. */
export function formatDate(days: number): string {
  const { year, month, day } = civilFromDays(days);
  return `${formatYear(year)}-${pad(month, 2)}-${pad(day, 2)}`;
}

/** Formats local microseconds as `yyyy-MM-dd HH:mm:ss[.ffffff]` without trailing zeros. */
export function formatLocalMicros(value: number | bigint): string {
  const { days, micros } = splitMicros(value);
  const seconds = Math.floor(micros / MICROS_PER_SECOND);
  const fraction = micros % MICROS_PER_SECOND;
  const time = `${pad(Math.floor(seconds / 3600), 2)}:${pad(
    Math.floor(seconds / 60) % 60,
    2,
  )}:${pad(seconds % 60, 2)}`;
  const suffix = fraction === 0 ? '' : `.${pad(fraction, 6).replace(/0+$/, '')}`;
  return `${formatDate(days)} ${time}${suffix}`;
}

/** What the clock in a zone shows at an instant, as `yyyy-MM-dd HH:mm:ss[.ffffff]`. */
export function formatTimestamp(value: number | bigint, zone: TimeZone): string {
  return formatLocalMicros(toLocalMicros(value, zone));
}

import { findTimeZone, type TimeZone } from '../datetime.ts';

/** The short name, the long name and the region it stands for, as in Java for the US. */
const ZONE_NAMES: readonly (readonly [string, string, string])[] = [
  ['UTC', 'Coordinated Universal Time', 'UTC'],
  ['GMT', 'Greenwich Mean Time', 'GMT'],
  ['PST', 'Pacific Standard Time', 'America/Los_Angeles'],
  ['PDT', 'Pacific Daylight Time', 'America/Los_Angeles'],
  ['MST', 'Mountain Standard Time', 'America/Denver'],
  ['MDT', 'Mountain Daylight Time', 'America/Denver'],
  ['CST', 'Central Standard Time', 'America/Chicago'],
  ['CDT', 'Central Daylight Time', 'America/Chicago'],
  ['EST', 'Eastern Standard Time', 'America/New_York'],
  ['EDT', 'Eastern Daylight Time', 'America/New_York'],
  ['PT', 'Pacific Time', 'America/Los_Angeles'],
  ['MT', 'Mountain Time', 'America/Denver'],
  ['CT', 'Central Time', 'America/Chicago'],
  ['ET', 'Eastern Time', 'America/New_York'],
  ['AST', 'Atlantic Standard Time', 'America/Halifax'],
  ['ADT', 'Atlantic Daylight Time', 'America/Halifax'],
  ['NST', 'Newfoundland Standard Time', 'America/St_Johns'],
  ['NDT', 'Newfoundland Daylight Time', 'America/St_Johns'],
  ['AKST', 'Alaska Standard Time', 'America/Juneau'],
  ['AKDT', 'Alaska Daylight Time', 'America/Juneau'],
  ['HST', 'Hawaii-Aleutian Standard Time', 'Pacific/Honolulu'],
  ['WET', 'Western European Standard Time', 'Atlantic/Canary'],
  ['WEST', 'Western European Summer Time', 'Atlantic/Canary'],
  ['CET', 'Central European Standard Time', 'Europe/Paris'],
  ['CEST', 'Central European Summer Time', 'Europe/Paris'],
  ['EET', 'Eastern European Standard Time', 'Europe/Bucharest'],
  ['EEST', 'Eastern European Summer Time', 'Europe/Bucharest'],
  ['MSK', 'Moscow Standard Time', 'Europe/Moscow'],
  ['BST', 'British Summer Time', 'Europe/London'],
  ['IST', 'India Standard Time', 'Asia/Kolkata'],
  ['SGT', 'Singapore Standard Time', 'Asia/Singapore'],
  ['HKT', 'Hong Kong Standard Time', 'Asia/Hong_Kong'],
  ['JST', 'Japan Standard Time', 'Asia/Tokyo'],
  ['KST', 'Korean Standard Time', 'Asia/Seoul'],
  ['AWST', 'Australian Western Standard Time', 'Australia/Perth'],
  ['ACST', 'Australian Central Standard Time', 'Australia/Adelaide'],
  ['ACDT', 'Australian Central Daylight Time', 'Australia/Adelaide'],
  ['AEST', 'Australian Eastern Standard Time', 'Australia/Sydney'],
  ['AEDT', 'Australian Eastern Daylight Time', 'Australia/Sydney'],
  ['NZST', 'New Zealand Standard Time', 'Pacific/Auckland'],
  ['NZDT', 'New Zealand Daylight Time', 'Pacific/Auckland'],
  ['BRT', 'Brasilia Standard Time', 'America/Sao_Paulo'],
  ['ART', 'Argentina Standard Time', 'America/Argentina/Buenos_Aires'],
  ['AMT', 'Amazon Standard Time', 'America/Manaus'],
  ['BOT', 'Bolivia Time', 'America/La_Paz'],
  ['CLT', 'Chile Standard Time', 'Antarctica/Palmer'],
  ['CLST', 'Chile Summer Time', 'Antarctica/Palmer'],
  ['COT', 'Colombia Standard Time', 'America/Bogota'],
  ['ECT', 'Ecuador Time', 'America/Guayaquil'],
  ['PET', 'Peru Standard Time', 'America/Lima'],
  ['PYT', 'Paraguay Standard Time', 'America/Asuncion'],
  ['PYST', 'Paraguay Summer Time', 'America/Asuncion'],
  ['UYT', 'Uruguay Standard Time', 'America/Montevideo'],
  ['VET', 'Venezuela Time', 'America/Caracas'],
  ['AFT', 'Afghanistan Time', 'Asia/Kabul'],
  ['AZT', 'Azerbaijan Standard Time', 'Asia/Baku'],
  ['BDT', 'Bangladesh Standard Time', 'Asia/Dhaka'],
  ['GET', 'Georgia Standard Time', 'Asia/Tbilisi'],
  ['ICT', 'Indochina Time', 'Asia/Bangkok'],
  ['IRST', 'Iran Standard Time', 'Asia/Tehran'],
  ['MMT', 'Myanmar Time', 'Asia/Yangon'],
  ['MYT', 'Malaysia Time', 'Asia/Kuching'],
  ['NPT', 'Nepal Time', 'Asia/Kathmandu'],
  ['PKT', 'Pakistan Standard Time', 'Asia/Karachi'],
  ['UZT', 'Uzbekistan Standard Time', 'Asia/Tashkent'],
  ['WIB', 'Western Indonesia Time', 'Asia/Jakarta'],
  ['WITA', 'Central Indonesia Time', 'Asia/Makassar'],
  ['WIT', 'Eastern Indonesia Time', 'Asia/Jayapura'],
  ['SAMT', 'Samara Standard Time', 'Europe/Samara'],
  ['YEKT', 'Yekaterinburg Standard Time', 'Asia/Yekaterinburg'],
  ['OMST', 'Omsk Standard Time', 'Asia/Omsk'],
  ['KRAT', 'Krasnoyarsk Standard Time', 'Asia/Krasnoyarsk'],
  ['IRKT', 'Irkutsk Standard Time', 'Asia/Irkutsk'],
  ['YAKT', 'Yakutsk Standard Time', 'Asia/Yakutsk'],
  ['VLAT', 'Vladivostok Standard Time', 'Asia/Vladivostok'],
  ['MAGT', 'Magadan Standard Time', 'Asia/Magadan'],
  ['MUT', 'Mauritius Standard Time', 'Indian/Mauritius'],
];

interface LongNames {
  readonly standard: string;
  readonly daylight: string;
}

const longNames = new Map<string, LongNames>();

/** The name of a zone at an instant, such as `PST` or `Pacific Standard Time`. */
export function zoneName(zone: TimeZone, epochSeconds: number, isLong: boolean): string {
  if (/^[+-]|^(?:GMT|UTC|UT)[+-]/.test(zone.id)) {
    return zone.id;
  }
  let names = longNames.get(zone.id);
  if (!names) {
    names = readLongNames(zone);
    longNames.set(zone.id, names);
  }
  const long = isDaylightTime(zone, epochSeconds) ? names.daylight : names.standard;
  return isLong ? long : (ZONE_NAMES.find(([, name]) => name === long)?.[0] ?? shorten(long));
}

const QUARTER_OF_YEAR = 91 * 86_400;

/** Smaller changes of the offset are corrections of the standard time. */
const LEAST_SHIFT = 1200;

/** Whether the clock was turned back within half a year around an instant. */
function isDaylightTime(zone: TimeZone, epochSeconds: number): boolean {
  const offset = zone.offsetAt(epochSeconds);
  return [-2, -1, 1, 2].some(
    (quarters) =>
      offset - zone.offsetAt(epochSeconds + quarters * QUARTER_OF_YEAR) >= LEAST_SHIFT,
  );
}

/** Java uses the present names for the past too, which Intl does not. */
function readLongNames(zone: TimeZone): LongNames {
  if (zone.id === 'GMT') {
    return { standard: 'Greenwich Mean Time', daylight: 'Greenwich Mean Time' };
  }
  const format = new Intl.DateTimeFormat('en-US', { timeZone: zone.id, timeZoneName: 'long' });
  const [winter, summer] = [Date.UTC(2024, 0, 15), Date.UTC(2024, 6, 15)].map((time) => ({
    offset: zone.offsetAt(time / 1000),
    name: format.formatToParts(time).find(({ type }) => type === 'timeZoneName')?.value ?? zone.id,
  }));
  return winter.offset <= summer.offset
    ? { standard: winter.name, daylight: summer.name }
    : { standard: summer.name, daylight: winter.name };
}

function shorten(name: string): string {
  return name
    .split(' ')
    .map((word) => word[0])
    .join('');
}

interface FoundZone {
  readonly zone: TimeZone;
  readonly end: number;
}

/** Reads the longest region ID at an index of a text, or also a name such as `PST`. */
export function readZone(text: string, at: number, withNames: boolean): FoundZone | undefined {
  const rest = text.slice(at);
  let found = withNames ? readName(rest) : undefined;
  const id = /^[A-Za-z][A-Za-z0-9~/._+-]*/.exec(rest)?.[0] ?? '';
  for (let end = id.length; end > (found?.end ?? 0); end--) {
    const zone = regionZone(id.slice(0, end));
    if (zone) {
      found = { zone, end };
      break;
    }
  }
  return found && { zone: found.zone, end: at + found.end };
}

function readName(text: string): FoundZone | undefined {
  const lower = text.toLowerCase();
  let found: FoundZone | undefined;
  for (const [short, long, region] of ZONE_NAMES) {
    for (const name of [short, long]) {
      if (name.length > (found?.end ?? 0) && lower.startsWith(name.toLowerCase())) {
        found = { zone: findTimeZone(region) as TimeZone, end: name.length };
      }
    }
  }
  return found;
}

let regions: Map<string, string> | undefined;

/** The zone of a region; upper and lower case do not matter. */
function regionZone(id: string): TimeZone | undefined {
  regions ??= new Map(
    Intl.supportedValuesOf('timeZone').map((region) => [region.toLowerCase(), region]),
  );
  const region = regions.get(id.toLowerCase());
  if (region !== undefined) {
    return findTimeZone(region);
  }
  // Older names of regions are not in the list above.
  return /^[A-Za-z]+\/[A-Za-z_/-]*[A-Za-z]$/.test(id) ? findTimeZone(id) : undefined;
}

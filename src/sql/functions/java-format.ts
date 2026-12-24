import { SqlError } from '../../errors.ts';
import type { DataType } from '../../types/data-type.ts';
import type { Cell } from '../../vector/vector.ts';
import { formatCell } from '../cast.ts';
import { UTC } from '../datetime.ts';
import { parseDecimal, pow10 } from '../decimal.ts';
import { formatDouble } from '../format.ts';
import { checkTextLength } from './limits.ts';
import { divideRounded } from './rounding.ts';

/** `%[argument$][flags][width][.precision]conversion` */
const SPECIFIER = /%(?:(\d+)\$)?([-#+ 0,(<]*)(\d+)?(?:\.(\d+))?([a-zA-Z%])/y;

type Piece = string | Specifier;

interface Specifier {
  /** The number of the argument, `<` for the one before, or undefined for the next one. */
  readonly index: number | '<' | undefined;
  readonly flags: string;
  readonly width: number;
  readonly precision: number | undefined;
  readonly conversion: string;
}

/** A format string of `java.util.Formatter`. */
export class JavaFormat {
  readonly #pieces: readonly Piece[];
  readonly #types: readonly DataType[];

  constructor(format: string, types: readonly DataType[]) {
    this.#pieces = parseFormat(format);
    this.#types = types;
  }

  format(cells: readonly Cell[]): string {
    let result = '';
    let next = 0;
    let last = -1;
    for (const piece of this.#pieces) {
      if (typeof piece === 'string') {
        result += piece;
        continue;
      }
      const { index } = piece;
      last = index === undefined ? next++ : index === '<' ? last : index - 1;
      if (last < 0 || last >= cells.length) {
        throw new SqlError(`The format has no argument for %${piece.conversion}`);
      }
      result += formatArgument(piece, cells[last], this.#types[last]);
    }
    return result;
  }
}

function parseFormat(format: string): Piece[] {
  const pieces: Piece[] = [];
  let at = 0;
  while (at < format.length) {
    const start = format.indexOf('%', at);
    if (start < 0) {
      pieces.push(format.slice(at));
      break;
    }
    pieces.push(format.slice(at, start));
    SPECIFIER.lastIndex = start;
    const match = SPECIFIER.exec(format);
    if (!match) {
      throw new SqlError(`Unknown conversion in the format '${format}'`);
    }
    at = SPECIFIER.lastIndex;
    const [, index, flags, width, precision, conversion] = match;
    if (index !== undefined && Number(index) === 0) {
      throw new SqlError('The arguments of a format are counted from 1');
    }
    const piece: Specifier = {
      index: index !== undefined ? Number(index) : flags.includes('<') ? '<' : undefined,
      flags: flags.replaceAll('<', ''),
      width: Number(width ?? 0),
      precision: precision === undefined ? undefined : Number(precision),
      conversion,
    };
    checkTextLength('format_string', Math.max(piece.width, piece.precision ?? 0));
    checkSpecifier(piece, width !== undefined);
    if (conversion === 'n') {
      pieces.push('\n');
    } else if (conversion === '%') {
      pieces.push(align('%', piece));
    } else {
      pieces.push(piece);
    }
  }
  return pieces;
}

/** The flags that each conversion allows. */
const FLAGS: Readonly<Record<string, string>> = {
  b: '-',
  h: '-',
  s: '-#',
  c: '-',
  d: '-+ 0,(',
  o: '-#+ 0(',
  x: '-#+ 0(',
  e: '-#+ 0(',
  f: '-#+ 0,(',
  g: '-+ 0,(',
  a: '-#+ 0',
  n: '',
  '%': '-',
};

function checkSpecifier({ flags, precision, conversion }: Specifier, hasWidth: boolean): void {
  const lower = conversion.toLowerCase();
  const allowed = FLAGS[lower];
  const fail = (reason: string): never => {
    throw new SqlError(`The conversion %${conversion} ${reason}`);
  };
  if (allowed === undefined || (lower !== conversion && 'dofn'.includes(lower))) {
    fail('is unknown');
  }
  const areWrong =
    [...flags].some((flag, i) => !allowed.includes(flag) || flags.indexOf(flag) !== i) ||
    (flags.includes('+') && flags.includes(' ')) ||
    (flags.includes('-') && flags.includes('0'));
  if (areWrong) {
    fail(`does not take the flags '${flags}'`);
  }
  if (!hasWidth && (/[-0]/.test(flags) || lower === '%' && flags !== '')) {
    fail('needs a width with these flags');
  }
  if (precision !== undefined && 'cdoxn%'.includes(lower)) {
    fail('takes no precision');
  }
  if (lower === 'n' && hasWidth) {
    fail('takes no width');
  }
}

function align(text: string, { flags, width }: Specifier): string {
  return flags.includes('-') ? text.padEnd(width) : text.padStart(width);
}

function formatArgument(specifier: Specifier, cell: Cell, type: DataType): string {
  const { conversion, precision } = specifier;
  const lower = conversion.toLowerCase();
  let text: string;
  if (lower === 'b') {
    text = String(cell !== null && cell !== false).slice(0, precision);
  } else if (cell === null) {
    text = 'null'.slice(0, precision);
  } else if (lower === 's') {
    text = plainText(cell, type).slice(0, precision);
  } else if (lower === 'c') {
    text = character(cell, type);
  } else if ('dox'.includes(lower)) {
    text = wholeNumber(cell, type, specifier);
  } else if ('efg'.includes(lower)) {
    text = fractional(cell, type, specifier);
  } else {
    throw new SqlError(`The conversion %${conversion} is not supported`);
  }
  if (lower === 's' && specifier.flags.includes('#')) {
    throw new SqlError('%#s does not fit the argument');
  }
  return align(lower === conversion ? text : text.toUpperCase(), specifier);
}

/** Dates and times reach the formatter as plain numbers. */
function plainText(cell: NonNullable<Cell>, type: DataType): string {
  return typeof cell === 'number' && type.name !== 'decimal' && !isFloating(type)
    ? String(cell)
    : typeof cell === 'bigint' && type.name !== 'decimal'
      ? String(cell)
      : formatCell(cell, type, UTC);
}

function isFloating(type: DataType): boolean {
  return type.name === 'double' || type.name === 'float';
}

const INTEGER_BITS: Readonly<Partial<Record<DataType['name'], number>>> = {
  byte: 8,
  short: 16,
  integer: 32,
  date: 32,
  long: 64,
  timestamp: 64,
  timestamp_ntz: 64,
};

function character(cell: NonNullable<Cell>, type: DataType): string {
  const bits = INTEGER_BITS[type.name];
  if (bits === undefined || bits === 64) {
    throw new SqlError(`%c does not take a value of type ${type.name}`);
  }
  const code = Number(cell);
  if (code < 0 || code > 0x10ffff) {
    throw new SqlError(`${code} is not the code of a character`);
  }
  return String.fromCodePoint(code);
}

function wholeNumber(cell: NonNullable<Cell>, type: DataType, specifier: Specifier): string {
  const { conversion, flags, width } = specifier;
  const bits = INTEGER_BITS[type.name];
  if (bits === undefined) {
    throw new SqlError(`%${conversion} does not take a value of type ${type.name}`);
  }
  const value = BigInt(cell as number | bigint);
  if (conversion === 'd') {
    const digits = String(value < 0n ? -value : value);
    return withSign(flags.includes(',') ? group(digits) : digits, value < 0n, flags, width);
  }
  if (/[(+ ]/.test(flags)) {
    throw new SqlError(`%${conversion} does not take the flags '${flags}'`);
  }
  const isOctal = conversion === 'o';
  const digits = BigInt.asUintN(bits, value).toString(isOctal ? 8 : 16);
  const prefix = !flags.includes('#') ? '' : isOctal ? '0' : '0x';
  return prefix + (flags.includes('0') ? digits.padStart(width - prefix.length, '0') : digits);
}

/** Adds the sign and, with the flag 0, zeros up to the width. */
function withSign(digits: string, isNegative: boolean, flags: string, width: number): string {
  const isWrapped = isNegative && flags.includes('(');
  const sign = isWrapped
    ? '('
    : isNegative
      ? '-'
      : flags.includes('+')
        ? '+'
        : flags.includes(' ')
          ? ' '
          : '';
  const end = isWrapped ? ')' : '';
  const room = flags.includes('0') ? width - sign.length - end.length : 0;
  return sign + digits.padStart(room, '0') + end;
}

export function group(digits: string): string {
  return digits.replace(/\B(?=(?:\d{3})+(?!\d))/g, ',');
}

function fractional(cell: NonNullable<Cell>, type: DataType, specifier: Specifier): string {
  const { conversion, flags, width } = specifier;
  if (!isFloating(type)) {
    throw new SqlError(`%${conversion} does not take a value of type ${type.name}`);
  }
  const value = cell as number;
  if (!Number.isFinite(value)) {
    const name = value !== value ? 'NaN' : 'Infinity';
    return value !== value ? name : withSign(name, value < 0, flags.replace('0', ''), width);
  }
  const size = Math.abs(value);
  const text = formatDouble(size);
  const isNegative = value < 0 || Object.is(value, -0);
  const lower = conversion.toLowerCase();
  const precision = specifier.precision ?? 6;
  const digits =
    lower === 'e'
      ? scientific(text, precision)
      : lower === 'f'
        ? fixed(text, precision)
        : general(text, precision === 0 ? 1 : precision);
  const shown = digits.includes('.') || !flags.includes('#') ? digits : withPoint(digits);
  const [whole, ...rest] = shown.split('.');
  const grouped = flags.includes(',') && !shown.includes('e') ? group(whole) : whole;
  return withSign([grouped, ...rest].join('.'), isNegative, flags, width);
}

function withPoint(digits: string): string {
  const exponent = digits.indexOf('e');
  return exponent < 0 ? `${digits}.` : `${digits.slice(0, exponent)}.${digits.slice(exponent)}`;
}

function fixed(text: string, precision: number): string {
  const parsed = parseDecimal(text) as { unscaled: bigint; scale: number };
  const scale = Math.max(Math.min(parsed.scale, precision), 0);
  const extra = parsed.scale - scale;
  const rounded =
    extra > 0
      ? divideRounded(parsed.unscaled, extra, 'half-up')
      : parsed.unscaled * pow10(-extra);
  const digits = String(rounded).padStart(scale + 1, '0');
  const point = digits.length - scale;
  return precision === 0
    ? digits
    : `${digits.slice(0, point)}.${digits.slice(point).padEnd(precision, '0')}`;
}

function scientific(text: string, precision: number): string {
  const { unscaled, scale } = parseDecimal(text) as { unscaled: bigint; scale: number };
  if (unscaled === 0n) {
    return `${fixed('0', precision)}e+00`;
  }
  let digits = String(unscaled);
  let exponent = digits.length - 1 - scale;
  const extra = digits.length - 1 - precision;
  if (extra > 0) {
    digits = String(divideRounded(unscaled, extra, 'half-up'));
    if (digits.length > precision + 1) {
      exponent++;
      digits = digits.slice(0, precision + 1);
    }
  }
  digits = digits.padEnd(precision + 1, '0');
  const mantissa = precision === 0 ? digits : `${digits[0]}.${digits.slice(1)}`;
  const size = String(Math.abs(exponent)).padStart(2, '0');
  return `${mantissa}e${exponent < 0 ? '-' : '+'}${size}`;
}

function general(text: string, precision: number): string {
  const value = Number(text);
  if (value === 0) {
    return fixed('0', precision - 1);
  }
  const rounded = scientific(text, precision - 1);
  const exponent = Number(rounded.slice(rounded.indexOf('e') + 1));
  return exponent >= -4 && exponent < precision
    ? fixed(text, precision - 1 - exponent)
    : rounded;
}

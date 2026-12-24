import { depthError, SqlError } from '../errors.ts';
import {
  arrayOf,
  BINARY,
  BOOLEAN,
  BYTE,
  type DataType,
  DATE,
  decimal,
  DOUBLE,
  type Field,
  FLOAT,
  INTEGER,
  intervalOf,
  LONG,
  mapOf,
  NULL,
  SHORT,
  STRING,
  structOf,
  TIMESTAMP,
  TIMESTAMP_NTZ,
} from '../types/data-type.ts';
import { typeFromName } from '../types/parse-type.ts';
import { type Cell, IntervalCell, wideCell } from '../vector/vector.ts';
import type {
  BinaryOperator,
  CallExpr,
  Expr,
  FrameBound,
  JoinType,
  Query,
  QueryBody,
  SelectBody,
  SortItem,
  TableAlias,
  TableRef,
  WindowSpec,
} from './ast.ts';
import { parseDate, parseTimestamp, parseTimestampNtz, type TimeZone, UTC } from './datetime.ts';
import { digitCount, fits, parseDecimal, toDecimal } from './decimal.ts';
import {
  addIntervals,
  dayTimeMicros,
  intervalUnit,
  parseIntervalText,
  unitInterval,
} from './interval.ts';
import { syntaxError, type Token, tokenize } from './lexer.ts';
import { shapeOf } from './walk.ts';

/** Words that end a list of items, so they cannot be an alias without AS. */
const CLAUSE_WORDS = new Set([
  'ANTI',
  'CLUSTER',
  'CROSS',
  'DISTRIBUTE',
  'EXCEPT',
  'FROM',
  'FULL',
  'GROUP',
  'HAVING',
  'INNER',
  'INTERSECT',
  'JOIN',
  'LATERAL',
  'LEFT',
  'LIMIT',
  'MINUS',
  'NATURAL',
  'OFFSET',
  'ON',
  'ORDER',
  'RIGHT',
  'SEMI',
  'SORT',
  'UNION',
  'USING',
  'WHERE',
  'WINDOW',
]);

const BINARY_LEVELS: readonly (readonly string[])[] = [
  ['=', '==', '<=>', '<>', '!=', '<', '<=', '>', '>='],
  ['|'],
  ['^'],
  ['&'],
  ['+', '-', '||'],
  ['*', '/', '%', 'DIV'],
];

const DATE_UNITS = new Set([
  'YEAR',
  'QUARTER',
  'MONTH',
  'WEEK',
  'DAY',
  'DAYOFYEAR',
  'HOUR',
  'MINUTE',
  'SECOND',
  'MILLISECOND',
  'MICROSECOND',
]);

const DATE_ARITHMETIC: Readonly<Record<string, string>> = {
  TIMESTAMPADD: 'timestampadd',
  DATEADD: 'timestampadd',
  DATE_ADD: 'timestampadd',
  TIMESTAMPDIFF: 'timestampdiff',
  DATEDIFF: 'timestampdiff',
  DATE_DIFF: 'timestampdiff',
};

const NO_WINDOWS: ReadonlyMap<string, WindowSpec> = new Map();
const NO_GROUPING = { groupBy: [], groupByAll: false } as const;

class Parser {
  readonly #sql: string;
  readonly #tokens: readonly Token[];
  readonly #zone: TimeZone;
  /** Arguments that were read already, by the place where they start. */
  readonly #known = new Map<number, { readonly value: Expr; readonly end: number }>();
  #at = 0;

  constructor(sql: string, zone: TimeZone) {
    this.#sql = sql;
    this.#tokens = tokenize(sql);
    this.#zone = zone;
  }

  // --- tokens ---

  get #token(): Token {
    return this.#tokens[this.#at];
  }

  #peek(offset: number): Token {
    return this.#tokens[Math.min(this.#at + offset, this.#tokens.length - 1)];
  }

  #fail(reason?: string): never {
    const token = this.#token;
    const found = token.kind === 'end' ? token.text : `'${token.text}'`;
    throw syntaxError(this.#sql, token.start, reason ?? `Unexpected ${found}`);
  }

  #isWord(word: string, offset = 0): boolean {
    return this.#peek(offset).upper === word;
  }

  #isSymbol(symbol: string, offset = 0): boolean {
    const token = this.#peek(offset);
    return token.kind === 'symbol' && token.text === symbol;
  }

  #takeWord(...words: string[]): boolean {
    if (!words.every((word, i) => this.#isWord(word, i))) {
      return false;
    }
    this.#at += words.length;
    return true;
  }

  #takeSymbol(symbol: string): boolean {
    if (!this.#isSymbol(symbol)) {
      return false;
    }
    this.#at++;
    return true;
  }

  #expectWord(word: string): void {
    if (!this.#takeWord(word)) {
      this.#fail(`Expected ${word} but found '${this.#token.text}'`);
    }
  }

  #expectSymbol(symbol: string): void {
    if (!this.#takeSymbol(symbol)) {
      this.#fail(`Expected '${symbol}' but found '${this.#token.text}'`);
    }
  }

  #name(): string {
    const token = this.#token;
    if (token.kind !== 'word' && token.kind !== 'quoted') {
      this.#fail(`Expected a name but found '${token.text}'`);
    }
    this.#at++;
    return token.text;
  }

  #string(): string {
    if (this.#token.kind !== 'string') {
      this.#fail(`Expected a string but found '${this.#token.text}'`);
    }
    let text = '';
    while (this.#token.kind === 'string') {
      text += this.#token.text;
      this.#at++;
    }
    return text;
  }

  #list<T>(item: () => T): T[] {
    const items = [item()];
    while (this.#takeSymbol(',')) {
      items.push(item());
    }
    return items;
  }

  finish<T>(value: T): T {
    if (this.#token.kind !== 'end') {
      this.#fail();
    }
    return value;
  }

  // --- expressions ---

  /** An expression with an optional alias, as in a SELECT list. */
  item(): Expr {
    const expr = this.expression();
    if (this.#takeWord('AS')) {
      return { kind: 'alias', expr, name: this.#name() };
    }
    const token = this.#token;
    if (token.kind === 'quoted' || (token.kind === 'word' && !CLAUSE_WORDS.has(token.upper))) {
      this.#at++;
      return { kind: 'alias', expr, name: token.text };
    }
    return expr;
  }

  expression(): Expr {
    const parts = [this.#conjunction()];
    while (this.#takeWord('OR')) {
      parts.push(this.#conjunction());
    }
    return balanced('or', parts);
  }

  #conjunction(): Expr {
    const parts = [this.#negation()];
    while (this.#takeWord('AND')) {
      parts.push(this.#negation());
    }
    return balanced('and', parts);
  }

  #negation(): Expr {
    if (this.#isWord('NOT') || this.#isSymbol('!')) {
      this.#at++;
      return { kind: 'unary', op: 'not', operand: this.#negation() };
    }
    if (this.#isWord('EXISTS') && this.#isSymbol('(', 1) && this.#startsQuery(2)) {
      this.#at += 2;
      const query = this.query();
      this.#expectSymbol(')');
      return { kind: 'exists', query };
    }
    return this.#predicated();
  }

  #predicated(): Expr {
    let value = this.#binary(0);
    for (;;) {
      const start = this.#at;
      if (this.#takeWord('IS')) {
        value = this.#isPredicate(value);
        continue;
      }
      const negated = this.#takeWord('NOT');
      const next = this.#predicate(value, negated);
      if (!next) {
        this.#at = start;
        return value;
      }
      value = next;
    }
  }

  #isPredicate(value: Expr): Expr {
    const negated = this.#takeWord('NOT');
    if (this.#takeWord('DISTINCT', 'FROM')) {
      return { kind: 'distinct-from', left: value, right: this.#binary(0), negated };
    }
    for (const test of ['null', 'true', 'false', 'unknown'] as const) {
      if (this.#takeWord(test.toUpperCase())) {
        return { kind: 'is', value, test, negated };
      }
    }
    return this.#fail(`Expected NULL, TRUE, FALSE, UNKNOWN or DISTINCT FROM after IS`);
  }

  #predicate(value: Expr, negated: boolean): Expr | undefined {
    if (this.#takeWord('BETWEEN')) {
      const low = this.#binary(0);
      this.#expectWord('AND');
      return { kind: 'between', value, low, high: this.#binary(0), negated };
    }
    if (this.#isWord('IN') && this.#isSymbol('(', 1)) {
      this.#at += 2;
      if (this.#startsQuery(0)) {
        const query = this.query();
        this.#expectSymbol(')');
        return { kind: 'in-query', value, query, negated };
      }
      const list = this.#list(() => this.expression());
      this.#expectSymbol(')');
      return { kind: 'in', value, list, negated };
    }
    if (this.#takeWord('RLIKE') || this.#takeWord('REGEXP')) {
      return { kind: 'like', op: 'rlike', value, patterns: [this.#binary(0)], negated };
    }
    for (const op of ['like', 'ilike'] as const) {
      if (this.#takeWord(op.toUpperCase())) {
        return this.#like(value, op, negated);
      }
    }
    return undefined;
  }

  #like(value: Expr, op: 'like' | 'ilike', negated: boolean): Expr {
    const isAll = this.#isWord('ALL');
    if ((isAll || this.#isWord('ANY') || this.#isWord('SOME')) && this.#isSymbol('(', 1)) {
      this.#at += 2;
      const patterns = this.#list(() => this.expression());
      this.#expectSymbol(')');
      return { kind: 'like', op, value, patterns, quantifier: isAll ? 'all' : 'any', negated };
    }
    const patterns = [this.#binary(0)];
    if (!this.#takeWord('ESCAPE')) {
      return { kind: 'like', op, value, patterns, negated };
    }
    const escape = this.#string();
    if (escape.length !== 1) {
      throw new SqlError(`The ESCAPE of LIKE must be one character, not '${escape}'`);
    }
    return { kind: 'like', op, value, patterns, escape, negated };
  }

  #binary(level: number): Expr {
    if (level === BINARY_LEVELS.length) {
      return this.#unary();
    }
    const known = level === 0 ? this.#known.get(this.#at) : undefined;
    if (known) {
      this.#at = known.end;
      return known.value;
    }
    const operators = BINARY_LEVELS[level];
    let left = this.#binary(level + 1);
    for (;;) {
      const token = this.#token;
      const text = token.kind === 'symbol' ? token.text : token.upper;
      if (!operators.includes(text)) {
        return left;
      }
      this.#at++;
      left = { kind: 'binary', op: operatorOf(text), left, right: this.#binary(level + 1) };
    }
  }

  #unary(): Expr {
    const token = this.#token;
    if (token.kind === 'symbol') {
      if (token.text === '-' && this.#peek(1).kind === 'number') {
        this.#at++;
        return this.#postfix(this.#number('-'));
      }
      if (token.text === '-' || token.text === '+' || token.text === '~') {
        this.#at++;
        return { kind: 'unary', op: token.text, operand: this.#unary() };
      }
    }
    return this.#postfix(this.#primary());
  }

  #postfix(start: Expr): Expr {
    let expr = start;
    for (;;) {
      if (this.#takeSymbol('[')) {
        const index = this.#binary(0);
        this.#expectSymbol(']');
        expr = { kind: 'subscript', base: expr, index };
      } else if (this.#takeSymbol('::')) {
        expr = { kind: 'cast', value: expr, type: this.#type(), try: false };
      } else if (this.#isSymbol('.') && !this.#isSymbol('*', 1)) {
        this.#at++;
        const name = this.#name();
        expr =
          expr.kind === 'column'
            ? { kind: 'column', parts: [...expr.parts, name] }
            : { kind: 'field', base: expr, name };
      } else {
        return expr;
      }
    }
  }

  #primary(): Expr {
    const token = this.#token;
    switch (token.kind) {
      case 'number':
        return this.#number('');
      case 'string':
        return { kind: 'literal', type: STRING, value: this.#string() };
      case 'quoted':
        return this.#nameOrCall();
      case 'word':
        return this.#keyword() ?? this.#nameOrCall();
      case 'symbol':
        if (token.text === '*') {
          this.#at++;
          return { kind: 'star', qualifier: [] };
        }
        if (token.text === '(') {
          return this.#parenthesized();
        }
        return this.#fail();
      default:
        return this.#fail();
    }
  }

  #parenthesized(): Expr {
    const lambda = this.#lambdaParameters();
    if (lambda) {
      return { kind: 'lambda', params: lambda, body: this.expression() };
    }
    this.#expectSymbol('(');
    if (this.#startsQuery(0)) {
      const query = this.query();
      this.#expectSymbol(')');
      return { kind: 'subquery', query };
    }
    const fields = this.#list(() => this.item());
    this.#expectSymbol(')');
    if (fields.length > 1) {
      return { kind: 'row', fields };
    }
    if (fields[0].kind === 'alias') {
      return this.#fail('An alias is not allowed here');
    }
    return fields[0];
  }

  /** The names in `(a, b) ->`, or undefined when the parentheses hold something else. */
  #lambdaParameters(): string[] | undefined {
    const names: string[] = [];
    let at = 1;
    for (;;) {
      const token = this.#peek(at);
      if (token.kind !== 'word' && token.kind !== 'quoted') {
        return undefined;
      }
      names.push(token.text);
      at++;
      if (this.#isSymbol(',', at)) {
        at++;
      } else if (this.#isSymbol(')', at) && this.#isSymbol('->', at + 1)) {
        this.#at += at + 2;
        return names;
      } else {
        return undefined;
      }
    }
  }

  #keyword(): Expr | undefined {
    const next = this.#peek(1);
    const isCall = next.kind === 'symbol' && next.text === '(';
    const word = this.#token.upper;
    switch (word) {
      case 'NULL':
        this.#at++;
        return { kind: 'literal', type: NULL, value: null };
      case 'TRUE':
      case 'FALSE':
        this.#at++;
        return { kind: 'literal', type: BOOLEAN, value: word === 'TRUE' };
      case 'CASE':
        return next.kind === 'symbol' && next.text !== '(' && next.text !== '-'
          ? undefined
          : this.#case();
      case 'CAST':
      case 'TRY_CAST':
        return isCall ? this.#cast(word === 'TRY_CAST') : undefined;
      case 'INTERVAL':
        return this.#interval();
      case 'DATE':
      case 'TIMESTAMP':
      case 'TIMESTAMP_LTZ':
      case 'TIMESTAMP_NTZ':
      case 'X':
        return next.kind === 'string' ? this.#typedLiteral(word) : undefined;
      case 'CURRENT_DATE':
      case 'CURRENT_TIMESTAMP':
      case 'CURRENT_USER':
        if (isCall) {
          return undefined;
        }
        this.#at++;
        return { ...call(word.toLowerCase(), []), isBare: true };
      case 'EXTRACT':
      case 'POSITION':
      case 'SUBSTR':
      case 'SUBSTRING':
      case 'TRIM':
      case 'OVERLAY':
      case 'STRUCT':
        return isCall ? this.#specialCall(word) : undefined;
      default:
        if (isCall && word in DATE_ARITHMETIC && DATE_UNITS.has(this.#peek(2).upper)) {
          return this.#isSymbol(',', 3) ? this.#dateArithmetic(word) : undefined;
        }
        return undefined;
    }
  }

  #case(): Expr {
    this.#at++;
    const operand = this.#isWord('WHEN') ? undefined : this.expression();
    const branches: { when: Expr; then: Expr }[] = [];
    while (this.#takeWord('WHEN')) {
      const when = this.expression();
      this.#expectWord('THEN');
      branches.push({ when, then: this.expression() });
    }
    if (branches.length === 0) {
      this.#fail('CASE needs at least one WHEN');
    }
    const otherwise = this.#takeWord('ELSE') ? this.expression() : undefined;
    this.#expectWord('END');
    return { kind: 'case', operand, branches, otherwise };
  }

  #cast(isTry: boolean): Expr {
    this.#at += 2;
    const value = this.expression();
    this.#expectWord('AS');
    const type = this.#type();
    this.#expectSymbol(')');
    return { kind: 'cast', value, type, try: isTry };
  }

  #typedLiteral(word: string): Expr {
    this.#at++;
    const text = this.#string();
    let type: DataType;
    let value: Cell;
    switch (word) {
      case 'DATE':
        type = DATE;
        value = parseDate(text);
        break;
      case 'TIMESTAMP_NTZ':
        type = TIMESTAMP_NTZ;
        value = parseTimestampNtz(text);
        break;
      case 'X': {
        const hex = text.length % 2 === 0 ? text : `0${text}`;
        type = BINARY;
        value = /^[0-9a-fA-F]*$/.test(hex)
          ? Uint8Array.from(hex.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16))
          : null;
        break;
      }
      default:
        type = TIMESTAMP;
        value = parseTimestamp(text, this.#zone);
    }
    if (value === null) {
      throw new SqlError(`Cannot parse the ${word} value '${text}'`);
    }
    return { kind: 'literal', type, value };
  }

  #specialCall(word: string): Expr {
    const start = this.#at;
    this.#at += 2;
    switch (word) {
      case 'EXTRACT': {
        const field = this.#token.kind === 'string' ? this.#string() : this.#name();
        this.#expectWord('FROM');
        const source = this.#binary(0);
        this.#expectSymbol(')');
        return call('date_part', [{ kind: 'literal', type: STRING, value: field }, source]);
      }
      case 'POSITION': {
        const part = this.#firstArgument();
        if (this.#takeWord('IN')) {
          const text = this.#binary(0);
          this.#expectSymbol(')');
          return call('position', [part, text]);
        }
        break;
      }
      case 'SUBSTR':
      case 'SUBSTRING': {
        const text = this.#firstArgument();
        if (this.#takeWord('FROM')) {
          const args = [text, this.#binary(0)];
          if (this.#takeWord('FOR')) {
            args.push(this.#binary(0));
          }
          this.#expectSymbol(')');
          return call('substring', args);
        }
        break;
      }
      case 'TRIM': {
        const names = { BOTH: 'trim', LEADING: 'ltrim', TRAILING: 'rtrim' } as const;
        let name: string = 'trim';
        for (const [option, target] of Object.entries(names)) {
          if (this.#isWord(option) && !this.#isSymbol(')', 1) && !this.#isSymbol(',', 1)) {
            this.#at++;
            name = target;
            break;
          }
        }
        const chars = this.#isWord('FROM') ? undefined : this.#firstArgument();
        if (this.#takeWord('FROM')) {
          const text = this.#binary(0);
          this.#expectSymbol(')');
          return call(name, chars ? [chars, text] : [text]);
        }
        break;
      }
      case 'OVERLAY': {
        const args = [this.#firstArgument()];
        if (this.#takeWord('PLACING')) {
          args.push(this.#binary(0));
          this.#expectWord('FROM');
          args.push(this.#binary(0));
          if (this.#takeWord('FOR')) {
            args.push(this.#binary(0));
          }
          this.#expectSymbol(')');
          return call('overlay', args);
        }
        break;
      }
      case 'STRUCT': {
        const args = this.#isSymbol(')') ? [] : this.#list(() => this.item());
        this.#expectSymbol(')');
        return call('struct', args);
      }
    }
    this.#at = start;
    return this.#nameOrCall();
  }

  /** Reads something that is kept, as the parser may have to go back and read it again. */
  #firstArgument(): Expr {
    const start = this.#at;
    const value = this.#binary(0);
    this.#known.set(start, { value, end: this.#at });
    return value;
  }

  /** `DATEADD(MONTH, 1, day)`; undefined for `dateadd(month, 1)`, where `month` is a column. */
  #dateArithmetic(word: string): Expr | undefined {
    const start = this.#at;
    this.#at += 2;
    const unit: Expr = { kind: 'literal', type: STRING, value: this.#name().toUpperCase() };
    this.#expectSymbol(',');
    const second = this.#firstArgument();
    if (!this.#takeSymbol(',')) {
      this.#at = start;
      return undefined;
    }
    const third = this.#binary(0);
    this.#expectSymbol(')');
    return call(DATE_ARITHMETIC[word], [unit, second, third]);
  }

  /** `INTERVAL '1 day'`, `INTERVAL 3 HOURS 2 MINUTES` or `INTERVAL '1-2' YEAR TO MONTH`. */
  #interval(): Expr | undefined {
    const next = this.#peek(1);
    if (next.kind === 'string') {
      const unit = intervalUnit(this.#peek(2).text);
      if (this.#peek(2).kind !== 'word' || unit === undefined) {
        this.#at++;
        const text = this.#string();
        const value = parseIntervalText(text);
        if (!value) {
          throw new SqlError(`Cannot parse the INTERVAL value '${text}'`);
        }
        return intervalLiteral(value);
      }
    }
    const start = this.#at;
    this.#at++;
    const parts: { value: Expr; unit: string }[] = [];
    while (this.#startsIntervalValue()) {
      const valueStart = this.#at;
      const value = this.#intervalValue();
      const unit =
        this.#token.kind === 'word' ? intervalUnit(this.#token.text) : undefined;
      if (unit === undefined) {
        this.#at = valueStart;
        break;
      }
      this.#at++;
      if (this.#takeWord('TO')) {
        const to = intervalUnit(this.#name());
        if (value.kind !== 'literal' || typeof value.value !== 'string' || to === undefined) {
          this.#fail('An interval range needs a quoted value and two units');
        }
        const range = parseIntervalText(value.value, unit, to);
        if (!range) {
          throw new SqlError(`Cannot parse the INTERVAL value '${value.value}'`);
        }
        return intervalLiteral(range);
      }
      parts.push({ value, unit });
    }
    if (parts.length === 0) {
      this.#at = start;
      return undefined;
    }
    return constantInterval(parts) ?? this.#fail('An INTERVAL needs constant amounts');
  }

  #startsIntervalValue(): boolean {
    const token = this.#token;
    return (
      token.kind === 'number' ||
      token.kind === 'string' ||
      token.kind === 'quoted' ||
      (token.kind === 'symbol' && ['-', '+', '('].includes(token.text)) ||
      (token.kind === 'word' &&
        this.#peek(1).kind === 'word' &&
        intervalUnit(this.#peek(1).text) !== undefined)
    );
  }

  #intervalValue(): Expr {
    if (this.#takeSymbol('+')) {
      return this.#intervalValue();
    }
    return this.#unary();
  }

  #number(sign: '' | '-'): Expr {
    const { text } = this.#token;
    this.#at++;
    const match = /^([\d.]+(?:[eE][+-]?\d+)?)(\D*)$/.exec(text);
    if (!match) {
      this.#at--;
      return this.#fail(`Invalid number '${text}'`);
    }
    const digits = sign + match[1];
    const suffix = match[2].toUpperCase();
    const integral = (type: DataType, bits: number): Expr => {
      const value = /^-?\d+$/.test(digits) ? BigInt(digits) : undefined;
      if (value === undefined || BigInt.asIntN(bits, value) !== value) {
        throw new SqlError(`The number ${digits} is out of range for ${type.name.toUpperCase()}`);
      }
      return { kind: 'literal', type, value: wideCell(value) };
    };
    switch (suffix) {
      case 'L':
        return integral(LONG, 64);
      case 'S':
        return integral(SHORT, 16);
      case 'Y':
        return integral(BYTE, 8);
      case 'D':
        return { kind: 'literal', type: DOUBLE, value: Number(digits) };
      case 'F':
        return { kind: 'literal', type: FLOAT, value: Math.fround(Number(digits)) };
      case 'BD':
        return decimalLiteral(digits);
      default:
        if (/e/i.test(digits)) {
          return { kind: 'literal', type: DOUBLE, value: Number(digits) };
        }
        return digits.includes('.') ? decimalLiteral(digits) : integerLiteral(digits);
    }
  }

  #nameOrCall(): Expr {
    if (this.#isSymbol('->', 1)) {
      const name = this.#name();
      this.#at++;
      return { kind: 'lambda', params: [name], body: this.expression() };
    }
    const parts = [this.#name()];
    while (this.#isSymbol('.')) {
      this.#at++;
      if (this.#takeSymbol('*')) {
        return { kind: 'star', qualifier: parts };
      }
      parts.push(this.#name());
    }
    if (!this.#isSymbol('(')) {
      return { kind: 'column', parts };
    }
    return this.#call(parts[parts.length - 1].toLowerCase());
  }

  #call(name: string): Expr {
    this.#expectSymbol('(');
    let distinct = false;
    const args: Expr[] = [];
    let ignoreNulls: boolean | undefined;
    if (!this.#isSymbol(')')) {
      if (this.#isWord('DISTINCT') || (this.#isWord('ALL') && !this.#isSymbol(')', 1))) {
        distinct = this.#isWord('DISTINCT');
        this.#at++;
      }
      args.push(...this.#list(() => this.#argument()));
      ignoreNulls = this.#nullsOption();
    }
    this.#expectSymbol(')');
    let withinGroup: SortItem | undefined;
    if (this.#takeWord('WITHIN', 'GROUP')) {
      this.#expectSymbol('(');
      this.#expectWord('ORDER');
      this.#expectWord('BY');
      withinGroup = this.#sortItem();
      this.#expectSymbol(')');
    }
    let filter: Expr | undefined;
    if (this.#isWord('FILTER') && this.#isSymbol('(', 1)) {
      this.#at += 2;
      this.#expectWord('WHERE');
      filter = this.expression();
      this.#expectSymbol(')');
    }
    ignoreNulls ??= this.#nullsOption();
    const over = this.#takeWord('OVER') ? this.#windowSpec() : undefined;
    return { kind: 'call', name, args, distinct, filter, over, ignoreNulls, withinGroup };
  }

  #argument(): Expr {
    if (this.#isSymbol('=>', 1)) {
      this.#at += 2;
    }
    return this.expression();
  }

  #nullsOption(): boolean | undefined {
    if (this.#takeWord('IGNORE', 'NULLS')) {
      return true;
    }
    return this.#takeWord('RESPECT', 'NULLS') ? false : undefined;
  }

  #windowSpec(): WindowSpec {
    if (!this.#takeSymbol('(')) {
      return { name: this.#name(), partitionBy: [], orderBy: [] };
    }
    let name: string | undefined;
    const first = this.#token;
    if (
      first.kind === 'quoted' ||
      (first.kind === 'word' &&
        !['PARTITION', 'DISTRIBUTE', 'ORDER', 'SORT', 'ROWS', 'RANGE'].includes(first.upper))
    ) {
      name = this.#name();
    }
    const partitionBy =
      this.#takeWord('PARTITION', 'BY') || this.#takeWord('DISTRIBUTE', 'BY')
        ? this.#list(() => this.expression())
        : [];
    const orderBy =
      this.#takeWord('ORDER', 'BY') || this.#takeWord('SORT', 'BY')
        ? this.#list(() => this.#sortItem())
        : [];
    let frame: WindowSpec['frame'];
    const unit = this.#isWord('ROWS') ? 'rows' : this.#isWord('RANGE') ? 'range' : undefined;
    if (unit) {
      this.#at++;
      if (this.#takeWord('BETWEEN')) {
        const start = this.#frameBound();
        this.#expectWord('AND');
        frame = { unit, start, end: this.#frameBound() };
      } else {
        frame = { unit, start: this.#frameBound(), end: { kind: 'current row' } };
      }
    }
    this.#expectSymbol(')');
    return { name, partitionBy, orderBy, frame };
  }

  #frameBound(): FrameBound {
    if (this.#takeWord('CURRENT', 'ROW')) {
      return { kind: 'current row' };
    }
    if (this.#takeWord('UNBOUNDED', 'PRECEDING')) {
      return { kind: 'unbounded preceding' };
    }
    if (this.#takeWord('UNBOUNDED', 'FOLLOWING')) {
      return { kind: 'unbounded following' };
    }
    const offset = this.expression();
    if (this.#takeWord('PRECEDING')) {
      return { kind: 'preceding', offset };
    }
    this.#expectWord('FOLLOWING');
    return { kind: 'following', offset };
  }

  #sortItem(): SortItem {
    const expr = this.expression();
    const descending = this.#takeWord('DESC');
    if (!descending) {
      this.#takeWord('ASC');
    }
    let nullsFirst = !descending;
    if (this.#takeWord('NULLS', 'FIRST')) {
      nullsFirst = true;
    } else if (this.#takeWord('NULLS', 'LAST')) {
      nullsFirst = false;
    }
    return { expr, descending, nullsFirst };
  }

  #type(): DataType {
    const name = this.#name();
    const key = name.toLowerCase();
    if (key === 'array' || key === 'map' || key === 'struct') {
      return this.#nestedType(key);
    }
    if (key === 'timestamp') {
      if (this.#takeWord('WITHOUT', 'TIME', 'ZONE')) {
        return TIMESTAMP_NTZ;
      }
      this.#takeWord('WITH', 'LOCAL', 'TIME', 'ZONE');
    }
    if (key === 'interval') {
      const from = intervalUnit(this.#token.text);
      if (this.#token.kind !== 'word' || from === undefined) {
        return intervalOf('calendar');
      }
      this.#at++;
      const to = this.#takeWord('TO') ? intervalUnit(this.#name()) : from;
      if (from === 'YEAR' || from === 'MONTH') {
        return intervalOf('year-month');
      }
      return intervalOf(to === 'DAY' ? 'day' : 'day-time');
    }
    const args: number[] = [];
    if (this.#takeSymbol('(')) {
      args.push(
        ...this.#list(() => {
          const { text } = this.#token;
          this.#at++;
          return Number(text);
        }),
      );
      this.#expectSymbol(')');
    }
    const type = typeFromName(name, args);
    if (!type) {
      throw new SqlError(`Unknown data type '${name}'`);
    }
    return type;
  }

  #nestedType(key: 'array' | 'map' | 'struct'): DataType {
    if (key === 'struct' && this.#takeSymbol('<>')) {
      return structOf([]);
    }
    this.#expectSymbol('<');
    if (key === 'array') {
      const element = this.#type();
      this.#expectSymbol('>');
      return arrayOf(element);
    }
    if (key === 'map') {
      const keyType = this.#type();
      this.#expectSymbol(',');
      const value = this.#type();
      this.#expectSymbol('>');
      return mapOf(keyType, value);
    }
    const fields = this.#list((): Field => {
      const name = this.#name();
      this.#takeSymbol(':');
      const type = this.#type();
      const nullable = !this.#takeWord('NOT', 'NULL');
      return { name, type, nullable };
    });
    this.#expectSymbol('>');
    return structOf(fields);
  }

  // --- queries ---

  #startsQuery(offset: number): boolean {
    let at = offset;
    while (this.#isSymbol('(', at)) {
      at++;
    }
    const word = this.#peek(at).upper;
    return (
      word === 'SELECT' ||
      (word === 'WITH' && this.#peek(at + 1).kind !== 'symbol') ||
      (word === 'VALUES' && this.#isSymbol('(', at + 1) && at === offset)
    );
  }

  query(): Query {
    const ctes: { name: string; columns: string[]; query: Query }[] = [];
    if (this.#takeWord('WITH')) {
      do {
        const name = this.#name();
        const columns = this.#takeSymbol('(') ? this.#list(() => this.#name()) : [];
        if (columns.length > 0) {
          this.#expectSymbol(')');
        }
        this.#takeWord('AS');
        this.#expectSymbol('(');
        const query = this.query();
        this.#expectSymbol(')');
        ctes.push({ name, columns, query });
      } while (this.#takeSymbol(','));
    }
    const body = this.#setOperation();
    const orderBy =
      this.#takeWord('ORDER', 'BY') || this.#takeWord('SORT', 'BY')
        ? this.#list(() => this.#sortItem())
        : [];
    const limit =
      this.#takeWord('LIMIT') && !this.#takeWord('ALL') ? this.expression() : undefined;
    const offset = this.#takeWord('OFFSET') ? this.expression() : undefined;
    return { with: ctes, body, orderBy, limit, offset };
  }

  #setOperation(): QueryBody {
    let left = this.#intersection();
    for (;;) {
      const op = this.#isWord('UNION')
        ? 'union'
        : this.#isWord('EXCEPT') || this.#isWord('MINUS')
          ? 'except'
          : undefined;
      if (!op) {
        return left;
      }
      this.#at++;
      const all = this.#setQuantifier();
      left = { kind: 'set', op, all, left, right: this.#intersection() };
    }
  }

  #intersection(): QueryBody {
    let left = this.#queryTerm();
    while (this.#takeWord('INTERSECT')) {
      const all = this.#setQuantifier();
      left = { kind: 'set', op: 'intersect', all, left, right: this.#queryTerm() };
    }
    return left;
  }

  #setQuantifier(): boolean {
    if (this.#takeWord('ALL')) {
      return true;
    }
    this.#takeWord('DISTINCT');
    return false;
  }

  #queryTerm(): QueryBody {
    if (this.#takeSymbol('(')) {
      const query = this.query();
      this.#expectSymbol(')');
      return { kind: 'nested', query };
    }
    if (this.#takeWord('VALUES')) {
      return { kind: 'values', rows: this.#valueRows() };
    }
    if (this.#takeWord('TABLE')) {
      const from: TableRef = { kind: 'table', name: this.#tableName() };
      return selectAll(from);
    }
    this.#expectWord('SELECT');
    return this.#select();
  }

  #valueRows(): Expr[][] {
    return this.#list(() => {
      const row = this.expression();
      return row.kind === 'row' ? [...row.fields] : [row];
    });
  }

  #select(): SelectBody {
    let distinct = false;
    if (this.#takeWord('DISTINCT')) {
      distinct = true;
    } else {
      this.#takeWord('ALL');
    }
    const items = this.#list(() => this.item());
    const from = this.#takeWord('FROM') ? this.#from() : undefined;
    const where = this.#takeWord('WHERE') ? this.expression() : undefined;
    const grouping = this.#takeWord('GROUP', 'BY') ? this.#grouping() : NO_GROUPING;
    const having = this.#takeWord('HAVING') ? this.expression() : undefined;
    const windows = this.#takeWord('WINDOW') ? this.#namedWindows() : NO_WINDOWS;
    return {
      kind: 'select',
      distinct,
      items,
      from,
      where,
      ...grouping,
      having,
      windows,
    };
  }

  #namedWindows(): ReadonlyMap<string, WindowSpec> {
    const windows = new Map<string, WindowSpec>();
    this.#list(() => {
      const name = this.#name();
      if (windows.has(name)) {
        throw new SqlError(`WINDOW defines ${name} twice`);
      }
      this.#expectWord('AS');
      windows.set(name, this.#windowSpec());
    });
    return windows;
  }

  #grouping(): Pick<SelectBody, 'groupBy' | 'groupByAll' | 'groupingSets'> {
    if (this.#isWord('ALL') && !this.#isSymbol(',', 1) && !this.#isSymbol('.', 1)) {
      this.#at++;
      return { groupBy: [], groupByAll: true };
    }
    const parts = this.#list(() => this.#groupingAnalytics() ?? this.expression());
    const exprs = parts.filter((part) => !Array.isArray(part)) as Expr[];
    for (const kind of ['ROLLUP', 'CUBE'] as const) {
      if (exprs.length === parts.length && this.#takeWord('WITH', kind)) {
        return numberSets(combinations(kind, exprs.map((expr) => [expr])));
      }
    }
    if (this.#takeWord('GROUPING', 'SETS')) {
      return numberSets(this.#groupingSets(), exprs);
    }
    if (exprs.length === parts.length) {
      return { groupBy: exprs, groupByAll: false };
    }
    // Every set of one part goes together with every set of the others.
    const sets = parts.reduce<Expr[][]>(
      (all, part) =>
        all.flatMap((set) =>
          (Array.isArray(part) ? part : [[part]]).map((more) => [...set, ...more]),
        ),
      [[]],
    );
    return numberSets(sets, parts.flat(2));
  }

  /** The sets of ROLLUP, CUBE or GROUPING SETS; undefined for anything else. */
  #groupingAnalytics(): Expr[][] | undefined {
    for (const kind of ['ROLLUP', 'CUBE'] as const) {
      if (this.#isWord(kind) && this.#isSymbol('(', 1)) {
        this.#at += 2;
        const parts = this.#list(() => fieldsOf(this.expression()));
        this.#expectSymbol(')');
        return combinations(kind, parts);
      }
    }
    return this.#takeWord('GROUPING', 'SETS') ? this.#groupingSets() : undefined;
  }

  #groupingSets(): Expr[][] {
    this.#expectSymbol('(');
    const sets = this.#list((): Expr[][] => {
      const nested = this.#groupingAnalytics();
      if (nested) {
        return nested;
      }
      if (this.#isSymbol('(') && this.#isSymbol(')', 1)) {
        this.#at += 2;
        return [[]];
      }
      return [fieldsOf(this.expression())];
    });
    this.#expectSymbol(')');
    return sets.flat();
  }

  #from(): TableRef {
    let left = this.#joined(this.#tableTerm());
    while (this.#takeSymbol(',')) {
      // As in Spark, a JOIN after the comma takes in everything before it.
      const right = this.#tableTerm();
      left = this.#joined({ kind: 'join', type: 'cross', natural: false, left, right });
    }
    return left;
  }

  #joined(first: TableRef): TableRef {
    let left = first;
    for (;;) {
      const natural = this.#takeWord('NATURAL');
      const type = this.#joinType();
      if (!type) {
        if (natural) {
          this.#fail('Expected JOIN after NATURAL');
        }
        return left;
      }
      const right = this.#tableTerm();
      if (this.#takeWord('ON')) {
        left = { kind: 'join', type, natural, left, right, on: this.expression() };
      } else if (this.#takeWord('USING')) {
        this.#expectSymbol('(');
        const using = this.#list(() => this.#name());
        this.#expectSymbol(')');
        left = { kind: 'join', type, natural, left, right, using };
      } else {
        left = { kind: 'join', type, natural, left, right };
      }
    }
  }

  #joinType(): JoinType | undefined {
    const start = this.#at;
    let type: JoinType = 'inner';
    if (this.#takeWord('CROSS')) {
      type = 'cross';
    } else if (this.#takeWord('LEFT')) {
      type = this.#takeWord('SEMI') ? 'semi' : this.#takeWord('ANTI') ? 'anti' : 'left';
    } else if (this.#takeWord('RIGHT')) {
      type = 'right';
    } else if (this.#takeWord('FULL')) {
      type = 'full';
    } else if (this.#takeWord('SEMI')) {
      type = 'semi';
    } else if (this.#takeWord('ANTI')) {
      type = 'anti';
    } else {
      this.#takeWord('INNER');
    }
    this.#takeWord('OUTER');
    if (this.#takeWord('JOIN')) {
      return type;
    }
    this.#at = start;
    return undefined;
  }

  #tableTerm(): TableRef {
    if (this.#takeSymbol('(')) {
      if (this.#startsQuery(0)) {
        const query = this.query();
        this.#expectSymbol(')');
        return { kind: 'subquery', query, alias: this.#tableAlias() };
      }
      const inner = this.#from();
      this.#expectSymbol(')');
      const alias = this.#tableAlias();
      return alias
        ? { kind: 'subquery', query: { with: [], body: selectAll(inner), orderBy: [] }, alias }
        : inner;
    }
    if (this.#isWord('VALUES') && this.#isSymbol('(', 1)) {
      this.#at++;
      const rows = this.#valueRows();
      return { kind: 'values', rows, alias: this.#tableAlias() };
    }
    return { kind: 'table', name: this.#tableName(), alias: this.#tableAlias() };
  }

  #tableName(): string {
    const parts = [this.#name()];
    while (this.#takeSymbol('.')) {
      parts.push(this.#name());
    }
    return parts.join('.');
  }

  #tableAlias(): TableAlias | undefined {
    const token = this.#token;
    if (!this.#takeWord('AS')) {
      if (
        token.kind !== 'quoted' &&
        (token.kind !== 'word' || CLAUSE_WORDS.has(token.upper))
      ) {
        return undefined;
      }
    }
    const name = this.#name();
    if (!this.#takeSymbol('(')) {
      return { name, columns: [] };
    }
    const columns = this.#list(() => this.#name());
    this.#expectSymbol(')');
    return { name, columns };
  }

  end(): void {
    this.#takeSymbol(';');
    this.finish(undefined);
  }
}

function operatorOf(text: string): BinaryOperator {
  switch (text) {
    case '==':
      return '=';
    case '<>':
      return '!=';
    case 'DIV':
      return 'div';
    default:
      return text as BinaryOperator;
  }
}

/** Joins conditions like Spark: as a tree of the least depth, whose order stays the same. */
function balanced(op: 'and' | 'or', parts: readonly Expr[]): Expr {
  if (parts.length === 1) {
    return parts[0];
  }
  const middle = Math.ceil(parts.length / 2);
  const [left, right] = [parts.slice(0, middle), parts.slice(middle)];
  return { kind: 'binary', op, left: balanced(op, left), right: balanced(op, right) };
}

function call(name: string, args: readonly Expr[]): CallExpr {
  return { kind: 'call', name, args, distinct: false };
}

function selectAll(from: TableRef): SelectBody {
  return {
    kind: 'select',
    distinct: false,
    items: [{ kind: 'star', qualifier: [] }],
    from,
    ...NO_GROUPING,
    windows: NO_WINDOWS,
  };
}

function fieldsOf(expr: Expr): Expr[] {
  return expr.kind === 'row' ? [...expr.fields] : [expr];
}

/** The sets that ROLLUP or CUBE stands for. */
function combinations(kind: 'ROLLUP' | 'CUBE', parts: readonly Expr[][]): Expr[][] {
  if (kind === 'ROLLUP') {
    return Array.from({ length: parts.length + 1 }, (_, i) =>
      parts.slice(0, parts.length - i).flat(),
    );
  }
  return parts.reduceRight<Expr[][]>(
    (sets, part) => [...sets.map((set) => [...part, ...set]), ...sets],
    [[]],
  );
}

/** Lists every expression once and describes the sets by positions in this list. */
function numberSets(
  sets: readonly (readonly Expr[])[],
  known: readonly Expr[] = [],
): Pick<SelectBody, 'groupBy' | 'groupByAll' | 'groupingSets'> {
  const groupBy: Expr[] = [];
  const shapes: string[] = [];
  const positionOf = (expr: Expr): number => {
    const shape = shapeOf(expr);
    const index = shapes.indexOf(shape);
    if (index >= 0) {
      return index;
    }
    shapes.push(shape);
    return groupBy.push(expr) - 1;
  };
  known.forEach(positionOf);
  return { groupBy, groupByAll: false, groupingSets: sets.map((set) => set.map(positionOf)) };
}

function integerLiteral(digits: string): Expr {
  const value = BigInt(digits);
  if (BigInt.asIntN(32, value) === value) {
    return { kind: 'literal', type: INTEGER, value: Number(value) };
  }
  if (BigInt.asIntN(64, value) === value) {
    return { kind: 'literal', type: LONG, value: wideCell(value) };
  }
  return decimalLiteral(digits);
}

function decimalLiteral(digits: string): Expr {
  const parsed = parseDecimal(digits);
  if (!parsed) {
    throw new SqlError(`Invalid number '${digits}'`);
  }
  const scale = Math.max(parsed.scale, 0);
  const length = digitCount(parsed.unscaled) + Math.max(-parsed.scale, 0);
  const precision = Math.max(length, scale, 1);
  if (precision > 38 || !fits(parsed.unscaled, 38)) {
    throw new SqlError(`The number ${digits} has more than 38 digits`);
  }
  const type = decimal(precision, scale);
  return { kind: 'literal', type, value: toDecimal(parsed, type) };
}

function intervalLiteral(value: IntervalCell, unit = intervalUnitOf(value)): Expr {
  const isDayTime = unit === 'day' || unit === 'day-time';
  return {
    kind: 'literal',
    type: intervalOf(unit),
    value: isDayTime ? new IntervalCell(0, 0, dayTimeMicros(value)) : value,
  };
}

function intervalUnitOf(value: IntervalCell): 'year-month' | 'day' | 'day-time' | 'calendar' {
  if (value.months !== 0) {
    return value.days === 0 && value.microseconds === 0n ? 'year-month' : 'calendar';
  }
  return value.microseconds === 0n ? 'day' : 'day-time';
}

function constantInterval(
  parts: readonly { readonly value: Expr; readonly unit: string }[],
): Expr | undefined {
  let sum = new IntervalCell(0, 0, 0n);
  let isYearMonth = true;
  let isDay = true;
  let isDayTime = true;
  for (const { value, unit } of parts) {
    if (value.kind !== 'literal' || value.value === null) {
      return undefined;
    }
    const text =
      value.type.name === 'decimal'
        ? `${value.value}e-${value.type.scale}`
        : String(value.value as string | number | bigint);
    const part = unitInterval(text, unit);
    if (!part) {
      throw new SqlError(`Cannot parse the INTERVAL value '${text}' ${unit}`);
    }
    sum = addIntervals(sum, part);
    isYearMonth &&= unit === 'YEAR' || unit === 'MONTH';
    isDay &&= unit === 'DAY' || unit === 'WEEK';
    isDayTime &&= unit !== 'YEAR' && unit !== 'MONTH' && unit !== 'QUARTER';
  }
  const kind = isYearMonth ? 'year-month' : isDay ? 'day' : isDayTime ? 'day-time' : 'calendar';
  return intervalLiteral(sum, kind);
}

/** Parses one expression, such as `price > 0 AND name IS NOT NULL`. */
export function parseExpression(sql: string, zone: TimeZone = UTC): Expr {
  return parse(sql, zone, (parser) => parser.finish(parser.expression()));
}

/** Parses an expression that may carry an alias: `price * 2 AS double_price`. */
export function parseSelectItem(sql: string, zone: TimeZone = UTC): Expr {
  return parse(sql, zone, (parser) => parser.finish(parser.item()));
}

/** Parses a SELECT statement. */
export function parseQuery(sql: string, zone: TimeZone = UTC): Query {
  return parse(sql, zone, (parser) => {
    const query = parser.query();
    parser.end();
    return query;
  });
}

function parse<Result>(sql: string, zone: TimeZone, read: (parser: Parser) => Result): Result {
  const parser = new Parser(sql, zone);
  try {
    return read(parser);
  } catch (error) {
    throw depthError(error);
  }
}

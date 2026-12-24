import type { Dataset } from '../data/dataset.ts';
import { xxHash64Vector } from '../sql/functions/hash.ts';
import { HyperLogLog } from '../stats/hyperloglog.ts';
import { type Scan, StandardScanShareableAnalyzer, type WhereOptions } from './analyzer.ts';
import { hasColumn, type Precondition } from './preconditions.ts';
import { caseClass, option } from './scala-text.ts';
import { columnOf, RowFilter } from './scan.ts';
import { ApproxCountDistinctState, type StateCodec } from './state.ts';

/** Deequ reserves eight times the bytes it needs. */
const STORED_BYTES = 3328;

const codec: StateCodec<ApproxCountDistinctState> = {
  write: ({ sketch }, out) => {
    const words = sketch.toWords();
    const bytes = new Uint8Array(STORED_BYTES);
    const view = new DataView(bytes.buffer);
    words.forEach((word, i) => view.setBigInt64(i * 8, word));
    out.block(bytes);
  },
  read: (input) => {
    const bytes = input.block();
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const count = new HyperLogLog().toWords().length;
    const words = Array.from({ length: count }, (_, i) => view.getBigInt64(i * 8));
    return new ApproxCountDistinctState(HyperLogLog.fromWords(words));
  },
};

/** About how many different values a column has, with an error of about 5%. */
export class ApproxCountDistinct<
  Column extends string = string,
> extends StandardScanShareableAnalyzer<ApproxCountDistinctState, Column> {
  readonly column: Column;
  readonly columns: readonly Column[];
  override readonly where?: string;
  override readonly stateCodec = codec;

  constructor(column: Column, options: WhereOptions = {}) {
    super('ApproxCountDistinct', column);
    this.column = column;
    this.columns = [column];
    this.where = options.where;
  }

  override preconditions(): Precondition[] {
    return [hasColumn(this.column)];
  }

  scan(data: Dataset<any>): Scan<ApproxCountDistinctState> {
    const column = columnOf(data, this.column);
    const filter = new RowFilter(data, this.where);
    const sketch = new HyperLogLog();
    return {
      update: (scope) => {
        const vector = scope.evaluate(column);
        const { nulls } = vector;
        const selected = filter.selected(scope);
        const { highs, lows } = xxHash64Vector([vector]);
        for (let i = 0; i < scope.length; i++) {
          if ((nulls === null || nulls[i] === 0) && (selected === undefined || selected[i] === 1)) {
            sketch.add(highs[i], lows[i]);
          }
        }
      },
      result: () => new ApproxCountDistinctState(sketch),
    };
  }

  toString(): string {
    return caseClass('ApproxCountDistinct', this.column, option(this.where));
  }
}

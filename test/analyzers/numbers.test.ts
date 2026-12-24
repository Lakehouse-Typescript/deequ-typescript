import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Analyzer } from '../../src/analyzers/analyzer.ts';
import { Maximum, Minimum, Range } from '../../src/analyzers/extremes.ts';
import { ExactQuantile, InterquartileRange } from '../../src/analyzers/quantiles.ts';
import {
  Correlation,
  Kurtosis,
  Skewness,
  StandardDeviation,
  Variance,
} from '../../src/analyzers/spread.ts';
import { Mean, RatioOfSums, Sum, ZerosCount } from '../../src/analyzers/sums.ts';
import type { Metric } from '../../src/metrics/metric.ts';
import {
  getDfFull,
  getDfWithConditionallyInformativeColumns,
  getDfWithConditionallyUninformativeColumns,
  getDfWithNumericValues,
} from '../fixtures.ts';
import {
  assertClose,
  assertFailed,
  column,
  parts,
  rowLevelValues,
  table,
  valueOf,
} from '../helpers.ts';

type NumberAnalyzer = Analyzer<any, Metric<number>>;

/** Every analyzer of a single column of numbers, with its value for the numbers from 1 to 6. */
const ANALYZERS: [
  name: string,
  create: (column: string, options?: { where?: string }) => NumberAnalyzer,
  value: number,
  valueWithoutSix: number,
][] = [
  ['Sum', (name, options) => new Sum(name, options), 21, 15],
  ['Mean', (name, options) => new Mean(name, options), 3.5, 3],
  ['Minimum', (name, options) => new Minimum(name, options), 1, 1],
  ['Maximum', (name, options) => new Maximum(name, options), 6, 5],
  ['Range', (name, options) => new Range(name, options), 5, 4],
  ['Variance', (name, options) => new Variance(name, options), 2.9166666666666665, 2],
  [
    'StandardDeviation',
    (name, options) => new StandardDeviation(name, options),
    1.707825127659933,
    1.4142135623730951,
  ],
  ['Skewness', (name, options) => new Skewness(name, options), 0, 0],
  ['Kurtosis', (name, options) => new Kurtosis(name, options), -1.2685714285714285, -1.3],
  ['InterquartileRange', (name, options) => new InterquartileRange(name, options), 2.5, 2],
];

for (const [name, create, value, valueWithoutSix] of ANALYZERS) {
  describe(name, () => {
    test('of numbers', async () => {
      const metric = await create('att1').calculate(getDfWithNumericValues());
      assert.deepEqual(parts(metric), ['Column', name, 'att1', value]);
    });

    test('of the filtered rows only', async () => {
      const analyzer = create('att1', { where: "item != '6'" });
      assert.equal(await valueOf(analyzer, getDfWithNumericValues()), valueWithoutSix);
    });

    test('fails for other types', async () => {
      assertFailed(
        await create('att1').calculate(getDfFull()),
        'WRONG_COLUMN_TYPE',
        'Expected type of column att1 to be one of ' +
          '(ByteType,ShortType,IntegerType,LongType,FloatType,DoubleType,DecimalType), ' +
          'but found StringType instead!',
      );
      assertFailed(await create('att7').calculate(getDfFull()), 'NO_SUCH_COLUMN');
    });

    test('has no state when all values are NULL', async () => {
      const data = column('value DOUBLE', [null, null, null]);
      assert.equal(await create('value').computeStateFrom(data), undefined);
      assertFailed(
        await create('value').calculate(data),
        'EMPTY_STATE',
        new RegExp(`^Empty state for analyzer ${name}\\(value,None(,None)?\\), all input values `),
      );
    });

    test('works with every type of numbers', async () => {
      const numbers = [1, 2, 3, 4, 5, 6];
      for (const type of ['TINYINT', 'SMALLINT', 'BIGINT', 'FLOAT', 'DOUBLE', 'DECIMAL(10, 2)']) {
        assert.equal(await valueOf(create('v'), column(`v ${type}`, numbers)), value, type);
      }
    });

    test('ignores NULL', async () => {
      const data = column('value DOUBLE', [1, null, 2, 3, null, 4, 5, 6]);
      assert.equal(await valueOf(create('value'), data), value);
    });

    test('quotes the name of the column where necessary', async () => {
      const data = column('` length` INT', [1, 2, 3, 4, 5, 6]);
      assert.equal(await valueOf(create('` length`'), data), value);
    });
  });
}

describe('single and equal values', () => {
  const spreads: ((name: string) => NumberAnalyzer)[] = [
    (name) => new Range(name),
    (name) => new Variance(name),
    (name) => new StandardDeviation(name),
    (name) => new Skewness(name),
    (name) => new Kurtosis(name),
    (name) => new InterquartileRange(name),
  ];
  for (const create of spreads) {
    test(`${create('value')} is 0`, async () => {
      assert.equal(await valueOf(create('value'), column('value DOUBLE', [42])), 0);
      assert.equal(await valueOf(create('value'), column('value DOUBLE', [5, 5, 5, 5])), 0);
    });
  }
});

describe('Range', () => {
  test('is the maximum minus the minimum', async () => {
    const data = getDfWithNumericValues();
    const smallest = await valueOf(new Minimum('att2'), data);
    const largest = await valueOf(new Maximum('att2'), data);
    assert.equal(await valueOf(new Range('att2'), data), largest - smallest);
  });
});

describe('Variance', () => {
  test('is the square of the standard deviation', async () => {
    const data = getDfWithNumericValues();
    const deviation = await valueOf(new StandardDeviation('att2'), data);
    assertClose(await valueOf(new Variance('att2'), data), deviation ** 2);
  });

  test('of some numbers between NULLs', async () => {
    const data = column('value DOUBLE', [1, null, 3, null, 5]);
    assertClose(await valueOf(new Variance('value'), data), 8 / 3);
  });
});

describe('Skewness', () => {
  test('is above 0 for a tail of large numbers and below 0 for one of small numbers', async () => {
    const large = column('value DOUBLE', [1, 1, 1, 1, 10]);
    const small = column('value DOUBLE', [1, 10, 10, 10, 10]);
    assertClose(await valueOf(new Skewness('value'), large), 1.5);
    assertClose(await valueOf(new Skewness('value'), small), -1.5);
  });
});

describe('InterquartileRange', () => {
  test('is the third quartile minus the first', async () => {
    const data = column('value DOUBLE', [1, 3, 5, 7, 9]);
    assert.equal(await valueOf(new InterquartileRange('value'), data), 4);
    const ten = column('` length` INT', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.equal(await valueOf(new InterquartileRange('` length`'), ten), 4.5);
  });

  test('with a text in the condition', async () => {
    const data = table('item STRING, att1 INT', [['a', 1], ['b', 2], ['a', 3], ['b', 4], ['a', 5]]);
    const analyzer = new InterquartileRange('att1', { where: "item != 'b'" });
    assert.equal(await valueOf(analyzer, data), 2);
  });
});

describe('ExactQuantile', () => {
  test('lies between two values where necessary', async () => {
    const data = column('` length` INT', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.equal(await valueOf(new ExactQuantile('` length`', 0.5), data), 5.5);
    assert.equal(await valueOf(new ExactQuantile('` length`', 0), data), 1);
    assert.equal(await valueOf(new ExactQuantile('` length`', 1), data), 10);
  });

  test('with a text in the condition', async () => {
    const data = table('item STRING, att1 INT', [['a', 1], ['b', 2], ['a', 3], ['b', 4], ['a', 5]]);
    const analyzer = new ExactQuantile('att1', 0.5, { where: "item != 'b'" });
    assert.deepEqual(
      parts(await analyzer.calculate(data)),
      ['Column', 'ExactQuantile', 'att1', 3],
    );
  });

  test('fails for quantiles that are not between 0 and 1', async () => {
    assertFailed(
      await new ExactQuantile('att1', 1.1).calculate(getDfWithNumericValues()),
      'ILLEGAL_ANALYZER_PARAMETER',
    );
  });
});

describe('ZerosCount', () => {
  const zeros = (type: string, values: (number | null)[]) =>
    valueOf(new ZerosCount('value'), column(`value ${type}`, values));

  test('counts the zeros', async () => {
    const data = getDfWithNumericValues();
    assert.deepEqual(
      parts(await new ZerosCount('att2').calculate(data)),
      ['Column', 'ZerosCount', 'att2', 3],
    );
    assert.equal(await valueOf(new ZerosCount('att1'), data), 0);
    assert.equal(await valueOf(new ZerosCount('att2', { where: "item != '1'" }), data), 2);
  });

  test('fails for other types', async () => {
    assertFailed(await new ZerosCount('att1').calculate(getDfFull()), 'WRONG_COLUMN_TYPE');
  });

  test('ignores NULL', async () => {
    assert.equal(await zeros('DOUBLE', [0, null, 0, null, 5]), 2);
    assert.equal(await zeros('DOUBLE', [null, null, null]), 0);
  });

  test('works with every type of numbers', async () => {
    assert.equal(await zeros('INT', [0, 1, 0, 2, 0]), 3);
    assert.equal(await zeros('BIGINT', [0, 1, 0]), 2);
    assert.equal(await zeros('FLOAT', [0, 1, 0]), 2);
    assert.equal(await zeros('DOUBLE', [0, -0, 0]), 3);
    assert.equal(await zeros('DECIMAL(10, 2)', [0, 1, 0]), 2);
  });
});

describe('Minimum and Maximum', () => {
  test('of decimals', async () => {
    const data = column('num DECIMAL(38, 18)', ['123.45', '99', '678']);
    assert.equal(await valueOf(new Minimum('num'), data), 99);
    assert.equal(await valueOf(new Maximum('num'), data), 678);
  });

  test('give every row its number', async () => {
    const data = getDfWithNumericValues();
    for (const Extreme of [Minimum, Maximum]) {
      const rows = async (name: string) => {
        const metric = await new Extreme(name).calculate(data);
        return rowLevelValues(metric.rowLevelColumn, data);
      };
      assert.deepEqual(await rows('att1'), [1, 2, 3, 4, 5, 6]);
      assert.deepEqual(await rows('attNull'), [null, null, null, 5, 6, 7]);
    }
  });

  test('fail when the filter leaves no row, but keep the row-level column', async () => {
    const data = getDfWithNumericValues();
    for (const Extreme of [Minimum, Maximum]) {
      const analyzer = new Extreme('att1', { where: 'att1 > 100' });
      assert.equal(await analyzer.computeStateFrom(data), undefined);
      const metric = await analyzer.calculate(data);
      assertFailed(metric, 'EMPTY_STATE');
      assert.deepEqual(await rowLevelValues(metric.rowLevelColumn, data), [1, 2, 3, 4, 5, 6]);
    }
  });
});

describe('RatioOfSums', () => {
  test('divides one sum by the other', async () => {
    const analyzer = new RatioOfSums('att1', 'att2');
    assert.deepEqual(
      parts(await analyzer.calculate(getDfWithNumericValues())),
      ['Multicolumn', 'RatioOfSums', 'att1,att2', 21 / 18],
    );
  });

  test('fails for other types', async () => {
    const metric = await new RatioOfSums('att1', 'att2').calculate(getDfFull());
    assertFailed(metric, 'WRONG_COLUMN_TYPE');
  });

  test('is infinite when the denominator is 0', async () => {
    const analyzer = new RatioOfSums('att1', 'att2', { where: "item IN ('1', '2')" });
    assert.equal(await valueOf(analyzer, getDfWithNumericValues()), Infinity);
  });
});

describe('Correlation', () => {
  test('is NaN when one column is constant', async () => {
    const data = getDfWithConditionallyUninformativeColumns();
    assert.equal(await valueOf(new Correlation('att1', 'att2'), data), NaN);
  });

  test('is 1 when the columns rise together', async () => {
    const metric = await new Correlation('att1', 'att2')
      .calculate(getDfWithConditionallyInformativeColumns());
    assert.deepEqual(parts(metric), ['Multicolumn', 'Correlation', 'att1,att2', 1]);
  });

  test('is the same in both directions', async () => {
    const data = getDfWithNumericValues();
    const [there, back] = [new Correlation('att1', 'att2'), new Correlation('att2', 'att1')];
    assert.equal(await valueOf(there, data), await valueOf(back, data));
  });

  test('looks at rows with both numbers only', async () => {
    const data = table('a INT, b INT', [[1, 3], [2, 2], [3, 1], [9, null], [null, 9]]);
    assert.equal(await valueOf(new Correlation('a', 'b'), data), -1);
  });
});

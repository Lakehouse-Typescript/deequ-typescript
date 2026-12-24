import type { Dataset } from '../src/data/dataset.ts';
import { JavaRandom } from './anomaly/java-random.ts';
import { column, table } from './helpers.ts';

export function getEmptyColumnDataDf(): Dataset {
  return table('id INT, att1 STRING, att2 STRING, att3 STRING', [
    [0, '', 'a', 'f'],
    [1, '', 'b', 'd'],
    [2, '', 'a', null],
    [3, '', 'a', 'f'],
    [4, '', 'b', null],
    [5, '', 'a', 'f'],
  ]);
}

export function getDfEmpty(): Dataset {
  return table('column1 STRING, column2 STRING', []);
}

export function getDfWithNRows(n: number): Dataset {
  return table(
    'c0 STRING, c1 STRING, c2 STRING',
    Array.from({ length: n }, (_, i) => [`${i + 1}`, `c1-r${i + 1}`, `c2-r${i + 1}`]),
  );
}

/** Upstream leaves the nested data in one text column; here it has the type it is meant to have. */
export function getDfWithNestedColumn(): Dataset {
  const sensor =
    'STRUCT<description: STRING, weblink: STRING, ip: STRING, id: LONG, temp: LONG, ' +
    'c02_level: LONG, geo: STRUCT<lat: DOUBLE, long: DOUBLE>>';
  return table(`dc_id STRING, lang STRING, source MAP<STRING, ${sensor}>`, [
    [
      'dc-101',
      'en-us',
      {
        'sensor-igauge': {
          id: 10,
          ip: '68.28.91.22',
          description: 'Sensor attached to the container ceilings',
          weblink: 'http://www.testing-url.dk/',
          temp: 35,
          c02_level: 1475,
          geo: { lat: 38, long: 97 },
        },
      },
    ],
  ]);
}

export function getDfMissing(): Dataset {
  return table('item STRING, att1 STRING, att2 STRING', [
    ['1', 'a', 'f'],
    ['2', 'b', 'd'],
    ['3', null, 'f'],
    ['4', 'a', null],
    ['5', 'a', 'f'],
    ['6', null, 'd'],
    ['7', null, 'd'],
    ['8', 'b', null],
    ['9', 'a', 'f'],
    ['10', null, null],
    ['11', null, 'f'],
    ['12', null, 'd'],
  ]);
}

const FULL = [
  ['1', 'a', 'c'],
  ['2', 'a', 'c'],
  ['3', 'a', 'c'],
  ['4', 'b', 'd'],
];

export function getDfFull(): Dataset {
  return table('item STRING, att1 STRING, att2 STRING', FULL);
}

export function getDfWithNegativeNumbers(): Dataset {
  return table('item STRING, att1 STRING, att2 STRING', [
    ['1', '-1', '-1.0'],
    ['2', '-2', '-2.0'],
    ['3', '-3', '-3.0'],
    ['4', '-4', '-4.0'],
  ]);
}

const COMPLETE_AND_INCOMPLETE = [
  ['1', 'a', 'f'],
  ['2', 'b', 'd'],
  ['3', 'a', null],
  ['4', 'a', 'f'],
  ['5', 'b', null],
  ['6', 'a', 'f'],
];

export function getDfCompleteAndInCompleteColumns(): Dataset {
  return table('item STRING, att1 STRING, att2 STRING', COMPLETE_AND_INCOMPLETE);
}

export function getDfCompleteAndInCompleteColumnsWithIntId(): Dataset {
  return table(
    'item INT, att1 STRING, att2 STRING',
    COMPLETE_AND_INCOMPLETE.map(([item, ...rest]) => [Number(item), ...rest]),
  );
}

export function getDfCompleteAndInCompleteColumnsWithSpacesInNames(): Dataset {
  return table('`some item` STRING, `att 1` STRING, `att 2` STRING', [
    ['1', 'ab', 'abc1'],
    ['2', 'bc', null],
    ['3', 'ab', 'def2ghi'],
    ['4', 'ab', null],
    ['5', 'bcd', 'ab'],
    ['6', 'a', 'pqrs'],
  ]);
}

export function getDfCompleteAndInCompleteColumnsAndVarLengthStrings(): Dataset {
  return table('item STRING, att1 STRING, att2 STRING, val1 INT, val2 INT', [
    ['1', 'a', 'f', 1, 1],
    ['22', 'b', 'd', 2, null],
    ['333', 'a', null, 3, 3],
    ['4444', 'a', 'f', 4, 4],
    ['55555', 'b', null, 5, null],
    ['666666', 'a', 'f', 6, 6],
  ]);
}

export function getDateDf(): Dataset {
  return table('id INT, product STRING, product_id STRING, units INT, date STRING', [
    [100, 'Furniture', 'Product 1', 25, null],
    [101, 'Cosmetics', 'Product 2', 20, '2022-01-05'],
    [102, 'Furniture', 'Product 3', 30, null],
    [103, 'Electronics', 'Product 4', 10, null],
    [104, 'Electronics', 'Product 5', 50, null],
  ]);
}

export function getDfCompleteAndInCompleteColumnsDelta(): Dataset {
  return table('item STRING, att1 STRING, att2 STRING', [
    ['7', 'a', null],
    ['8', 'b', 'd'],
    ['9', 'a', null],
  ]);
}

export function getDfFractionalIntegralTypes(): Dataset {
  return table('item STRING, att1 STRING', [
    ['1', '1.0'],
    ['2', '1'],
  ]);
}

export function getDfFractionalStringTypes(): Dataset {
  return table('item STRING, att1 STRING', [
    ['1', '1.0'],
    ['2', 'a'],
  ]);
}

export function getDfIntegralStringTypes(): Dataset {
  return table('item STRING, att1 STRING', [
    ['1', '1'],
    ['2', 'a'],
  ]);
}

/** The values of att2 are never less than those of att3. */
export function getDfWithNumericValues(): Dataset {
  return table('item STRING, att1 INT, att2 INT, att3 INT, attNull INT', [
    ['1', 1, 0, 0, null],
    ['2', 2, 0, 0, null],
    ['3', 3, 0, 0, null],
    ['4', 4, 5, 4, 5],
    ['5', 5, 6, 6, 6],
    ['6', 6, 7, 7, 7],
  ]);
}

export function getDfWithEscapeCharacters(): Dataset {
  return table('name STRING, age INT', [
    ["'foo'", 50],
    ["Yes This's My Name", 29],
    ["It's foo", 33],
    ['foo', 22],
    ["foo '' name", 22],
    ["'''", 25],
    ['', 25],
    [
      'Trying !o include: @ll the #$peci@l charac%ers possib^e & test* that ' +
        '(out)~[here] {which} i`s great?";',
      25,
    ],
  ]);
}

/** The numbers from 1 to `count` next to a repeating pattern of six numbers. */
function fractionalValues(count: number): Dataset {
  const pattern = [0, 0, 0, 5, 6, 7];
  return table(
    'item STRING, att1 DOUBLE, att2 DOUBLE',
    Array.from({ length: count }, (_, i) => [`${i + 1}`, i + 1, pattern[i % 6]]),
  );
}

export function getDfWithNumericFractionalValues(): Dataset {
  return fractionalValues(6);
}

export function getDfWithNumericFractionalValuesForKLL(): Dataset {
  return fractionalValues(30);
}

export function getDfWithUniqueColumns(): Dataset {
  return table(
    {
      unique: 'string',
      nonUnique: 'string',
      nonUniqueWithNulls: 'string',
      uniqueWithNulls: 'string',
      onlyUniqueWithOtherNonUnique: 'string',
      halfUniqueCombinedWithNonUnique: 'string',
    },
    [
      ['1', '0', '3', '1', '5', '0'],
      ['2', '0', '3', '2', '6', '0'],
      ['3', '0', '3', null, '7', '0'],
      ['4', '5', null, '3', '0', '4'],
      ['5', '6', null, '4', '0', '5'],
      ['6', '7', null, '5', '0', '6'],
    ],
  );
}

export function getDfWithDistinctValues(): Dataset {
  return table('att1 STRING, att2 STRING', [
    ['a', null],
    ['a', null],
    [null, 'x'],
    ['b', 'x'],
    ['b', 'x'],
    ['c', 'y'],
  ]);
}

export function getDfWithDistinctValuesQuotes(): Dataset {
  return table('att1 STRING, att2 STRING, reason STRING', [
    ['a', null, 'Already Has '],
    ['a', null, " Can't Proceed"],
    [null, "can't", 'Already Has '],
    ['b', 'help', " Can't Proceed"],
    ['b', 'but', 'Already Has '],
    ['c', "wouldn't", " Can't Proceed"],
  ]);
}

export function getDfWithConditionallyUninformativeColumns(): Dataset {
  return table('att1 INT, att2 INT', [
    [1, 0],
    [2, 0],
    [3, 0],
  ]);
}

export function getDfWithConditionallyInformativeColumns(): Dataset {
  return table('att1 INT, att2 INT', [
    [1, 4],
    [2, 5],
    [3, 6],
  ]);
}

/** Takes a random category for each row, the same ones as upstream. */
export function getDfWithCategoricalColumn(
  numberOfRows: number,
  categories: readonly string[],
): Dataset {
  const random = new JavaRandom(0);
  return table(
    'att1 STRING, categoricalColumn STRING',
    Array.from({ length: numberOfRows }, (_, i) => [`${i + 1}`, random.shuffle(categories)[0]]),
  );
}

export function getDfWithVariableStringLengthValues(): Dataset {
  return column('att1 STRING', ['', 'a', 'bb', 'ccc', 'dddd']);
}

export function getDfWithStringColumns(): Dataset {
  return table(
    'id INT, Country STRING, `Address Line 1` STRING, `Address Line 2` STRING, ' +
      '`Address Line 3` STRING',
    [
      [0, 'India', 'Xavier House, 2nd Floor', 'St. Peter Colony, Perry Road', 'Bandra (West)'],
      [1, 'India', '503 Godavari', 'Sir Pochkhanwala Road', 'Worli'],
      [2, 'India', '4/4 Seema Society', 'N Dutta Road, Four Bungalows', 'Andheri'],
      [3, 'India', '1001D Abhishek Apartments', 'Juhu Versova Road', 'Andheri'],
      [4, 'India', '95, Hill Road', null, null],
      [5, 'India', '90 Cuffe Parade', 'Taj President Hotel', 'Cuffe Parade'],
      [6, 'India', '4, Seven PM', 'Sir Pochkhanwala Rd', 'Worli'],
      [7, 'India', '1453 Sahar Road', null, null],
    ],
  );
}

export function getDfWithPeriodInName(): Dataset {
  return table('`item.one` STRING, att1 STRING, att2 STRING', FULL);
}

export function getDfForWhereClause(): Dataset {
  return table('ID INT, Company STRING, ZipCode STRING, State STRING, City STRING', [
    [1, 'Acme', '90210', 'CA', 'Los Angeles'],
    [2, 'Acme', '90211', 'CA', 'Los Angeles'],
    [3, 'Robocorp', null, 'NJ', null],
    [4, 'Robocorp', null, 'NY', 'New York'],
  ]);
}

export function getDfCompleteAndInCompleteColumnsWithPeriod(): Dataset {
  return table('`item.one` STRING, `att.1` STRING, `att.2` STRING', COMPLETE_AND_INCOMPLETE);
}

export function getDfWithNameAndAge(): Dataset {
  return table('name STRING, age INT', [
    ['foo', 50],
    ['bar', 20],
  ]);
}

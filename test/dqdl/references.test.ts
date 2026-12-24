import { describe, test } from 'node:test';
import { DQRule } from '../../src/dqdl/model/rule.ts';
import { column, table } from '../helpers.ts';
import { testRules, unmetRatio } from './outcomes.ts';

const unsupported = (reason: string) => `Rule (or nested rule) not supported due to: ${reason}`;

describe('RowCountMatch', () => {
  const people = (count: number) =>
    table(
      'id STRING, name STRING',
      Array.from({ length: count }, (_, i) => [`${i + 1}`, `name ${i + 1}`]),
    );
  const ratio = (value: number) => ({ 'Dataset.ref.RowCountMatch': value });

  test('conditions on the ratio', async () => {
    await testRules(
      people(4),
      [
        ['RowCountMatch "ref" >= 0.5', 'passed', ratio(4 / 7)],
        ['RowCountMatch "ref" between 0.5 and 0.6', 'passed', ratio(4 / 7)],
        ['RowCountMatch "ref" between 0.6 and 0.7', 'failed', ratio(4 / 7), unmetRatio(4 / 7)],
      ],
      { ref: people(7) },
    );
    await testRules(
      people(2),
      [
        ['RowCountMatch "ref" not between 0.8 and 0.9', 'passed', ratio(0.5)],
        ['RowCountMatch "ref" not between 0.4 and 0.9', 'failed', ratio(0.5), unmetRatio(0.5)],
        ['RowCountMatch "ref" = 1.0', 'failed', ratio(0.5), unmetRatio(0.5)],
      ],
      { ref: people(4) },
    );
  });

  test('a missing dataset', async () => {
    const reason = "Reference dataset 'missing' not found in additional data sources";
    const rule = 'RowCountMatch "missing" >= 0.5';
    await testRules(people(1), [[rule, 'failed', {}, reason]]);
    await testRules(people(1), [[rule, 'failed', {}, reason]], { ref: people(1) });
  });
});

test('SchemaMatch', async () => {
  const states = table('`State Name` STRING, `State Abbreviation` STRING, ID INT', [
    ['California', 'CA', 1],
  ]);
  const ref = table('`State Name` STRING, `State Abbreviation` STRING, Description STRING', []);
  const ratio = { 'Dataset.ref.SchemaMatch': 2 / 3 };
  const unmet = '66.67% of columns passed the threshold';
  await testRules(
    states,
    [
      ...['!= 1.0', '> 0.65', '< 0.7', '<= 0.67', 'between 0.6 and 0.7'].map(
        (condition) => [`SchemaMatch "ref" ${condition}`, 'passed', ratio] as const,
      ),
      ...['not between 0.7 and 0.9', 'not between 0.1 and 0.6'].map(
        (condition) => [`SchemaMatch "ref" ${condition}`, 'passed', ratio] as const,
      ),
      ...['= 1.0', '>= 0.67', 'between 0.7 and 0.9'].map(
        (condition) => [`SchemaMatch "ref" ${condition}`, 'failed', ratio, unmet] as const,
      ),
      ['SchemaMatch "missing" = 1.0', 'failed', {}, "Reference dataset 'missing' not found"],
    ],
    { ref },
  );
});

describe('ReferentialIntegrity', () => {
  const ratio = (value: number) => ({ 'Column.ref.ReferentialIntegrity': value });
  const states = (...rows: [string, string][]) =>
    table('`State Name` STRING, `State Abbreviation` STRING', rows);
  const codes = (name: string) => column(`\`${name}\` STRING`, ['CA', 'NY', 'FL']);

  test('one column', async () => {
    await testRules(
      column('state STRING', ['CA', 'NY']),
      [['ReferentialIntegrity "state" "ref.state_code" > 0.95', 'passed', ratio(1)]],
      { ref: codes('state_code') },
    );
    const columns = '"State Abbreviation" "ref.State Abbreviation"';
    await testRules(
      states(['California', 'CA'], ['New York', 'NY'], ['New York', 'NY'], ['Texas', 'TX']),
      [
        [`ReferentialIntegrity ${columns} > 0.6`, 'passed', ratio(0.75)],
        [`ReferentialIntegrity ${columns} > 0.9`, 'failed', ratio(0.75), unmetRatio(0.75)],
      ],
      { ref: codes('State Abbreviation') },
    );
  });

  test('several columns', async () => {
    const ref = states(['California', 'CA'], ['New York', 'NY'], ['Texas', 'TX']);
    const columns = '"State Name,State Abbreviation" "ref.{State Name,State Abbreviation}"';
    await testRules(
      states(['Canada', 'CA'], ['New York', 'NY']),
      [
        [`ReferentialIntegrity ${columns} > 0.4`, 'passed', ratio(0.5)],
        [`ReferentialIntegrity ${columns} > 0.5`, 'failed', ratio(0.5), unmetRatio(0.5)],
      ],
      { ref },
    );
    await testRules(
      table('city STRING, state STRING', [
        ['Seattle', 'WA'],
        ['Portland', 'OR'],
      ]),
      [
        [
          'ReferentialIntegrity "city,state" "ref.{ref_city,ref_state}" = 1.0',
          'passed',
          ratio(1),
        ],
      ],
      {
        ref: table('ref_city STRING, ref_state STRING', [
          ['Seattle', 'WA'],
          ['Portland', 'OR'],
          ['Denver', 'CO'],
        ]),
      },
    );
  });

  test('missing datasets and columns', async () => {
    const data = column('state STRING', ['CA', 'NY']);
    const ref = codes('state_code');
    await testRules(
      data,
      [
        [
          'ReferentialIntegrity "state" "missing.state_code" >= 0.9',
          'failed',
          {},
          'missing not found in additional sources',
        ],
        [
          'ReferentialIntegrity "NonExistentColumn" "ref.state_code" > 0.9',
          'failed',
          {},
          'Column NonExistentColumn does not exist in primary data frame.',
        ],
        [
          'ReferentialIntegrity "state" "ref.NonExistentColumn" > 0.9',
          'failed',
          {},
          'Column NonExistentColumn does not exist in reference data frame.',
        ],
        [
          'ReferentialIntegrity "state" "state_code" > 0.9',
          'failed',
          {},
          unsupported('Could not parse ReferenceDatasetColumns parameter'),
        ],
      ],
      { ref },
    );
  });
});

describe('DatasetMatch', () => {
  const ratio = (value: number) => ({ 'Dataset.ref.DatasetMatch': value });
  const STATES = [
    [1, 'California', 'CA'],
    [2, 'New York', 'NY'],
    [3, 'New Jersey', 'NJ'],
    [4, 'Texas', 'TX'],
  ];
  const states = table('ID INT, `State Name` STRING, `State Abbreviation` STRING', STATES);

  test('all other columns are compared', async () => {
    await testRules(states, [['DatasetMatch "ref" "ID" >= 0.9', 'passed', ratio(1)]], {
      ref: states,
    });
    const ref = table('ID INT, `State Name` STRING, `State Abbreviation` STRING', [
      ...STATES.slice(0, 3),
      [4, 'Texas', 'TEX'],
    ]);
    await testRules(
      states,
      [
        ['DatasetMatch "ref" "ID" >= 0.7', 'passed', ratio(0.75)],
        ['DatasetMatch "ref" "ID" > 0.9', 'failed', ratio(0.75), unmetRatio(0.75)],
        ['DatasetMatch "ref" "ID" "State Name" > 0.9', 'passed', ratio(1)],
      ],
      { ref },
    );
  });

  test('other names in the reference', async () => {
    const ref = table('ID_ref INT, Name STRING, Abbr STRING', [
      ...STATES.slice(0, 3),
      [4, 'Texas', 'TEX'],
    ]);
    const names = '"State Name->Name"';
    const both = '"State Name->Name,State Abbreviation->Abbr"';
    await testRules(
      states,
      [
        [`DatasetMatch "ref" "ID->ID_ref" ${names} >= 0.9`, 'passed', ratio(1)],
        [
          `DatasetMatch "ref" "ID->ID_ref" ${both} >= 0.9`,
          'failed',
          ratio(0.75),
          unmetRatio(0.75),
        ],
      ],
      { ref },
    );
    await testRules(
      table('ID INT, State STRING', [
        [1, 'California'],
        [2, 'New York'],
      ]),
      [['DatasetMatch "ref" "ID->ID_ref" >= 0.9', 'passed', ratio(1)]],
      {
        ref: table('ID_ref INT, State STRING', [
          [1, 'California'],
          [2, 'New York'],
        ]),
      },
    );
  });

  test('several keys', async () => {
    const keys = '"ID_1->ID_ref1,ID_2->ID_ref2"';
    const amounts = [
      [1, 1, 100],
      [1, 2, 200],
      [2, 1, 300],
    ];
    await testRules(
      table('ID_1 INT, ID_2 INT, Amount DOUBLE', amounts),
      [[`DatasetMatch "ref" ${keys} >= 0.9`, 'passed', ratio(1)]],
      { ref: table('ID_ref1 INT, ID_ref2 INT, Amount DOUBLE', amounts) },
    );
    await testRules(
      table('ID_1 INT, ID_2 INT, Amount1 DOUBLE', amounts),
      [[`DatasetMatch "ref" ${keys} "Amount1->Amount2" >= 0.6`, 'passed', ratio(2 / 3)]],
      {
        ref: table('ID_ref1 INT, ID_ref2 INT, Amount2 DOUBLE', [
          ...amounts.slice(0, 2),
          [2, 1, 999],
        ]),
      },
    );
  });

  test('missing datasets and columns', async () => {
    const data = table('ID INT, state STRING', [[1, 'CA']]);
    const lacks = (which: string, name: string) =>
      `The following columns were not found in the ${which} dataset: ${name}`;
    for (const [rule, ref, reason] of [
      ['"missing" "ID" >= 0.9', data, 'missing not found in additional sources'],
      [
        '"ref" "ID" >= 0.9',
        table('ID_ref INT, state STRING', [[1, 'CA']]),
        'The following key columns were not found in the second dataset: ID',
      ],
      [
        '"ref" "ID" "missing->amount" >= 0.9',
        table('ID INT, amount STRING', [[1, 'CA']]),
        lacks('first', 'missing'),
      ],
      [
        '"ref" "ID" "state->missing" >= 0.9',
        table('ID INT, other STRING', [[1, 'CA']]),
        lacks('second', 'missing'),
      ],
      [
        '"ref" "ID" >= 0.9',
        table('ID INT, other STRING', [[1, 'NY']]),
        lacks('second', 'state'),
      ],
      ['"ref" "" >= 0.9', data, unsupported('Could not parse KeyColumnMappings')],
    ] as const) {
      await testRules(data, [[`DatasetMatch ${rule}`, 'failed', {}, reason]], { ref });
    }
  });

  test('no rows', async () => {
    await testRules(
      states.limit(0),
      [
        [
          'DatasetMatch "ref" "ID" >= 0.9',
          'failed',
          {},
          'Cannot evaluate: primary DataFrame is empty',
        ],
      ],
      { ref: states },
    );
  });
});

describe('AggregateMatch', () => {
  const ratio = (name: string, value: number) => ({ [`Column.${name}.AggregateMatch`]: value });
  const amounts = (...values: (number | null)[]) => column('amount DOUBLE', values);

  test('columns of the data', async () => {
    const data = table('colA DOUBLE, colB DOUBLE', [
      [10, 20],
      [20, 40],
      [30, 60],
    ]);
    const half = ratio('colA,colB', 0.5);
    await testRules(data, [
      ['AggregateMatch "avg(colA)" "avg(colB)" = 0.5', 'passed', half],
      ['AggregateMatch "SUM(colA)" "SUM(colB)" = 0.5', 'passed', half],
      ['AggregateMatch "sum(colA)" "sum(colB)" > 0.9', 'failed', half, unmetRatio(0.5)],
      ['AggregateMatch "sum(colA)" "avg(colA)" = 3', 'passed', ratio('colA', 3)],
      ['AggregateMatch "sum(colA)" "sum(colA)" = 1.0', 'passed', ratio('colA', 1)],
    ]);
    const same = table('colA DOUBLE, colB DOUBLE', [
      [100, 100],
      [200, 200],
      [300, 300],
    ]);
    await testRules(same, [
      ['AggregateMatch "sum(colA)" "sum(colB)" = 1.0', 'passed', ratio('colA,colB', 1)],
    ]);
  });

  test('another dataset', async () => {
    const share = ratio('amount', 0.75);
    const columns = '"sum(amount)" "sum(ref.amount)"';
    await testRules(
      amounts(100, 200),
      [
        [`AggregateMatch ${columns} > 0.7`, 'passed', share],
        [`AggregateMatch ${columns} between 0.7 and 0.8`, 'passed', share],
        [`AggregateMatch ${columns} > 0.75`, 'failed', share, unmetRatio(0.75)],
        ['AggregateMatch "sum(primary.amount)" "sum(ref.amount)" > 0.7', 'passed', share],
      ],
      { ref: amounts(150, 250) },
    );
  });

  test('nothing to divide', async () => {
    const one = ratio('amount', 1);
    const zero = ratio('amount', 0);
    for (const [data, ref, rule, outcome, metrics, reason] of [
      [amounts(0), amounts(0), 'sum = 1.0', 'passed', one],
      [amounts(5), amounts(0), 'sum = 1.0', 'failed', zero, unmetRatio('0.0')],
      [amounts(10, null, 20, null), amounts(15, 15), 'avg = 1.0', 'passed', one],
      [amounts(), amounts(100), 'sum = 1.0', 'failed', zero, unmetRatio('0.0')],
      [amounts(null, null), amounts(100), 'sum > 0.5', 'failed', zero, unmetRatio('0.0')],
    ] as const) {
      const [aggregate, ...condition] = rule.split(' ');
      const expressions = `"${aggregate}(amount)" "${aggregate}(ref.amount)"`;
      await testRules(
        data,
        [[`AggregateMatch ${expressions} ${condition.join(' ')}`, outcome, metrics, reason]],
        { ref },
      );
    }
  });

  test('missing datasets and columns', async () => {
    const data = amounts(100);
    await testRules(
      data,
      [
        [
          'AggregateMatch "sum(amount)" "sum(missing.amount)" > 0.5',
          'failed',
          {},
          'missing not found in additional sources',
        ],
        [
          'AggregateMatch "sum(nonexistent)" "sum(amount)" = 1.0',
          'failed',
          {},
          'Exception: Cannot resolve the column `nonexistent`',
        ],
        [
          'AggregateMatch "sum(amount)" "sum(ref.amount)" > 0.5',
          'failed',
          {},
          'Exception: Cannot resolve the column `amount`',
        ],
        [
          'AggregateMatch "max(amount)" "sum(amount)" > 0.5',
          'failed',
          {},
          unsupported(
            "AggregateMatch takes 'sum(column)' or 'avg(source.column)', not 'max(amount)'",
          ),
        ],
      ],
      { ref: column('other_column DOUBLE', [100]) },
    );
  });
});

test('rules that compare need a condition', async () => {
  const data = column('x INT', [1]);
  const rule = new DQRule('RowCountMatch', { parameters: { ReferenceDatasetAlias: 'ref' } });
  await testRules(
    data,
    [
      [
        rule,
        'failed',
        {},
        unsupported('RowCountMatch needs a condition on a number, such as > 0.9'),
      ],
    ],
    { ref: data },
  );
});

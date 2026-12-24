import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type DQRuleType, findRuleType, ruleTypes } from '../../src/dqdl/model/rule-type.ts';

/** The names of the rule types that something holds for, once each. */
const namesWhere = (holds: (type: DQRuleType) => unknown): string[] => [
  ...new Set(ruleTypes.filter(holds).map(({ ruleTypeName }) => ruleTypeName)),
];

test('rule types are found by name and number of parameters', () => {
  for (const [name, count, parameters] of [
    ['ColumnCount', 0, []],
    ['ColumnCount', 1, undefined],
    ['ColumnCorrelation', 2, ['TargetColumn1', 'TargetColumn2']],
    ['ColumnCorrelation', 1, undefined],
    ['Uniqueness', 0, undefined],
    ['Uniqueness', 1, ['TargetColumn']],
    ['Uniqueness', 5, ['TargetColumn']],
    ['DuplicateRowCount', 0, []],
    ['DuplicateRowCount', 3, ['TargetColumn']],
    ['DatasetMatch', 2, ['ReferenceDatasetAlias', 'KeyColumnMappings']],
    ['DatasetMatch', 3, ['ReferenceDatasetAlias', 'KeyColumnMappings', 'MatchColumnMappings']],
    ['DatasetMatch', 4, undefined],
    ['FileMatch', 0, []],
    ['FileMatch', 1, ['DataPath']],
    ['FileMatch', 2, ['DataPath', 'CompareDataPath']],
    ['rowCount', 0, undefined],
    ['JobStatus', 0, undefined],
  ] as const) {
    const type = findRuleType(name, count);
    assert.deepEqual(type?.parameters.map((parameter) => parameter.name), parameters);
    assert.equal(type?.ruleTypeName, parameters && name);
  }
});

test('only the last parameter can take more values', () => {
  for (const { parameters } of ruleTypes) {
    assert.ok(parameters.slice(0, -1).every(({ isVarArg }) => !isVarArg));
  }
  assert.deepEqual(namesWhere(({ parameters }) => parameters.at(-1)?.isVarArg), [
    'DuplicateRowCount',
    'Uniqueness',
    'IsUnique',
    'IsPrimaryKey',
    'DetectAnomalies',
  ]);
});

test('some rule types support thresholds and where clauses', () => {
  assert.deepEqual(namesWhere(({ isThresholdSupported }) => isThresholdSupported), [
    'ColumnDataType',
    'ColumnValues',
    'CustomSql',
    'FileFreshness',
    'FileSize',
  ]);
  assert.deepEqual(namesWhere(({ isWhereClauseSupported }) => !isWhereClauseSupported), [
    'RowCountMatch',
    'ColumnCount',
    'ColumnNamesMatchPattern',
    'ColumnExists',
    'CustomSql',
    'ReferentialIntegrity',
    'DatasetMatch',
    'SchemaMatch',
    'AggregateMatch',
    'DetectAnomalies',
    'AllStatistics',
    'FileMatch',
    'FileUniqueness',
    'FileFreshness',
    'FileSize',
  ]);
});

test('some rule types are left out at row level in composite rules', () => {
  assert.deepEqual(
    ruleTypes
      .filter(({ isExcludedAtRowLevelInCompositeRules }) => isExcludedAtRowLevelInCompositeRules)
      .map(({ ruleTypeName, parameters }) => [ruleTypeName, parameters.length]),
    [['Completeness', 1], ['Uniqueness', 1], ['ReferentialIntegrity', 2], ['DatasetMatch', 2]],
  );
});

test('rule types look at a table, a column or files', () => {
  assert.deepEqual(namesWhere(({ scope }) => scope === 'table'), [
    'RowCount',
    'DuplicateRowCount',
    'ColumnCount',
    'ColumnNamesMatchPattern',
    'CustomSql',
    'ReferentialIntegrity',
    'DatasetMatch',
    'SchemaMatch',
  ]);
  assert.deepEqual(namesWhere(({ scope }) => scope === 'file'), [
    'FileMatch',
    'FileUniqueness',
    'FileFreshness',
    'FileSize',
  ]);
});

test('rule types say what they are for and what they return', () => {
  for (const { description, parameters, returnTypes } of ruleTypes) {
    assert.ok([{ description }, ...parameters].every((part) => part.description.length > 0));
    assert.ok(returnTypes.length > 0);
  }
  assert.deepEqual(findRuleType('ColumnValues', 1)?.returnTypes, ['string', 'number', 'date']);
  assert.deepEqual(findRuleType('CustomSql', 1)?.returnTypes, ['number', 'boolean']);
  assert.deepEqual(namesWhere(({ isAnalyzerOnly }) => isAnalyzerOnly), ['AllStatistics']);
});

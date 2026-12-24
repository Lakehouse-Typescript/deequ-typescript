/** What a rule returns to its condition; rules that return `boolean` have none. */
export type DQReturnType = 'boolean' | 'number' | 'string' | 'date' | 'duration' | 'size';

/** What a rule of some type has to be told, such as the name of a column. */
export interface DQRuleParameter {
  readonly name: string;
  readonly description: string;
  /** Whether more values can follow, which get the names `TargetColumn1`, `TargetColumn2` etc. */
  readonly isVarArg?: boolean;
}

/** The names of all types of rules. */
export type DQRuleTypeName =
  | 'RowCount'
  | 'DuplicateRowCount'
  | 'RowCountMatch'
  | 'ColumnCount'
  | 'Completeness'
  | 'IsComplete'
  | 'ColumnDataType'
  | 'ColumnNamesMatchPattern'
  | 'ColumnExists'
  | 'ColumnCorrelation'
  | 'Uniqueness'
  | 'IsUnique'
  | 'Mean'
  | 'Sum'
  | 'StandardDeviation'
  | 'Variance'
  | 'Entropy'
  | 'DistinctValuesCount'
  | 'UniqueValueRatio'
  | 'InterquartileRange'
  | 'Kurtosis'
  | 'Range'
  | 'Skewness'
  | 'ZerosCount'
  | 'ColumnLength'
  | 'IsPrimaryKey'
  | 'ColumnValues'
  | 'DataFreshness'
  | 'CustomSql'
  | 'ReferentialIntegrity'
  | 'DatasetMatch'
  | 'SchemaMatch'
  | 'AggregateMatch'
  | 'DetectAnomalies'
  | 'AllStatistics'
  | 'FileMatch'
  | 'FileUniqueness'
  | 'FileFreshness'
  | 'FileSize';

/** A type of rules and how they are written. */
export interface DQRuleType {
  readonly ruleTypeName: DQRuleTypeName;
  readonly description: string;
  readonly parameters: readonly DQRuleParameter[];
  readonly returnTypes: readonly DQReturnType[];
  readonly isWhereClauseSupported?: boolean;
  readonly isThresholdSupported?: boolean;
  /** Whether it can only stand among the analyzers. */
  readonly isAnalyzerOnly?: boolean;
}

/**
 * All types of rules, those with several forms once for each. AWS Glue knows all of them but
 * `InterquartileRange`, `Kurtosis`, `Range`, `Skewness` and `ZerosCount`.
 */
export const ruleTypes: readonly DQRuleType[] = [
  {
    ruleTypeName: 'RowCount',
    description: 'Check the number of rows in the dataset',
    parameters: [],
    returnTypes: ['number'],
    isWhereClauseSupported: true,
  },
  {
    ruleTypeName: 'DuplicateRowCount',
    description: 'Check the number of duplicate rows in the dataset',
    parameters: [],
    returnTypes: ['number'],
    isWhereClauseSupported: true,
  },
  {
    ruleTypeName: 'DuplicateRowCount',
    description: 'Check the number of duplicate rows in the dataset based on specified columns',
    parameters: [
      {
        name: 'TargetColumn',
        description: 'Name of column(s) to check for duplicates',
        isVarArg: true,
      },
    ],
    returnTypes: ['number'],
    isWhereClauseSupported: true,
  },
  {
    ruleTypeName: 'RowCountMatch',
    description:
      'Checks the percentage match of the row count of the primary dataset against a ' +
      'reference dataset',
    parameters: [
      { name: 'ReferenceDatasetAlias', description: 'Alias of reference dataset' },
    ],
    returnTypes: ['number'],
  },
  {
    ruleTypeName: 'ColumnCount',
    description: 'Checks the number of columns in the dataset',
    parameters: [],
    returnTypes: ['number'],
  },
  {
    ruleTypeName: 'Completeness',
    description: 'Check the percentage of complete (non-null) values in a given column',
    parameters: [
      { name: 'TargetColumn', description: 'Name of column to check completeness of' },
    ],
    returnTypes: ['number'],
    isWhereClauseSupported: true,
  },
  {
    ruleTypeName: 'IsComplete',
    description: 'Check if all values in a given column are complete (non-null)',
    parameters: [
      { name: 'TargetColumn', description: 'Name of column to check completeness of' },
    ],
    returnTypes: ['boolean'],
    isWhereClauseSupported: true,
  },
  {
    ruleTypeName: 'ColumnDataType',
    description:
      'Check the data type of the given column. Supported values: Boolean, Date, Timestamp, ' +
      'Integer, Double, Float, Long',
    parameters: [
      { name: 'TargetColumn', description: 'Name of column to check data type of' },
    ],
    returnTypes: ['string'],
    isWhereClauseSupported: true,
    isThresholdSupported: true,
  },
  {
    ruleTypeName: 'ColumnNamesMatchPattern',
    description: 'Checks if the names of the columns in the dataset match a given pattern',
    parameters: [
      { name: 'PatternToMatch', description: 'Pattern to match against the names of the columns' },
    ],
    returnTypes: ['boolean'],
  },
  {
    ruleTypeName: 'ColumnExists',
    description: 'Check the existence of a given column',
    parameters: [
      { name: 'TargetColumn', description: 'Name of column to check existence of' },
    ],
    returnTypes: ['boolean'],
  },
  {
    ruleTypeName: 'ColumnCorrelation',
    description: 'Check the correlation between two given columns',
    parameters: [
      { name: 'TargetColumn1', description: 'Name of first column' },
      { name: 'TargetColumn2', description: 'Name of second column' },
    ],
    returnTypes: ['number'],
    isWhereClauseSupported: true,
  },
  {
    ruleTypeName: 'Uniqueness',
    description: 'Check the percentage of unique values in a given column',
    parameters: [
      {
        name: 'TargetColumn',
        description: 'Name of column(s) to check uniqueness of',
        isVarArg: true,
      },
    ],
    returnTypes: ['number'],
    isWhereClauseSupported: true,
  },
  {
    ruleTypeName: 'IsUnique',
    description: 'Check if all values in a given column are unique',
    parameters: [
      {
        name: 'TargetColumn',
        description: 'Name of column(s) to check uniqueness of',
        isVarArg: true,
      },
    ],
    returnTypes: ['boolean'],
    isWhereClauseSupported: true,
  },
  {
    ruleTypeName: 'Mean',
    description: 'Check the mean (average) of all values in a given column',
    parameters: [
      { name: 'TargetColumn', description: 'Name of column to check mean of' },
    ],
    returnTypes: ['number'],
    isWhereClauseSupported: true,
  },
  {
    ruleTypeName: 'Sum',
    description: 'Check the sum of all values in a given column',
    parameters: [
      { name: 'TargetColumn', description: 'Name of column to check sum of' },
    ],
    returnTypes: ['number'],
    isWhereClauseSupported: true,
  },
  {
    ruleTypeName: 'StandardDeviation',
    description: 'Check the standard deviation of all values in a given column',
    parameters: [
      { name: 'TargetColumn', description: 'Name of column to check standard deviation of' },
    ],
    returnTypes: ['number'],
    isWhereClauseSupported: true,
  },
  {
    ruleTypeName: 'Variance',
    description: 'Check the variance of all values in a given column',
    parameters: [
      { name: 'TargetColumn', description: 'Name of column to check variance of' },
    ],
    returnTypes: ['number'],
    isWhereClauseSupported: true,
  },
  {
    ruleTypeName: 'Entropy',
    description: 'Check the entropy of all values in a given column',
    parameters: [
      { name: 'TargetColumn', description: 'Name of column to check entropy of' },
    ],
    returnTypes: ['number'],
    isWhereClauseSupported: true,
  },
  {
    ruleTypeName: 'DistinctValuesCount',
    description: 'Check the number of distinct values in a given column',
    parameters: [
      { name: 'TargetColumn', description: 'Name of column to check distinct values count of' },
    ],
    returnTypes: ['number'],
    isWhereClauseSupported: true,
  },
  {
    ruleTypeName: 'UniqueValueRatio',
    description: 'Check the ratio of unique values in a given column',
    parameters: [
      { name: 'TargetColumn', description: 'Name of column to check unique value ratio of' },
    ],
    returnTypes: ['number'],
    isWhereClauseSupported: true,
  },
  {
    ruleTypeName: 'InterquartileRange',
    description: 'Check the interquartile range of all values in a given column',
    parameters: [
      { name: 'TargetColumn', description: 'Name of column to check interquartile range of' },
    ],
    returnTypes: ['number'],
    isWhereClauseSupported: true,
  },
  {
    ruleTypeName: 'Kurtosis',
    description: 'Check the kurtosis of all values in a given column',
    parameters: [
      { name: 'TargetColumn', description: 'Name of column to check kurtosis of' },
    ],
    returnTypes: ['number'],
    isWhereClauseSupported: true,
  },
  {
    ruleTypeName: 'Range',
    description: 'Check the range (maximum minus minimum) of all values in a given column',
    parameters: [
      { name: 'TargetColumn', description: 'Name of column to check range of' },
    ],
    returnTypes: ['number'],
    isWhereClauseSupported: true,
  },
  {
    ruleTypeName: 'Skewness',
    description: 'Check the skewness of all values in a given column',
    parameters: [
      { name: 'TargetColumn', description: 'Name of column to check skewness of' },
    ],
    returnTypes: ['number'],
    isWhereClauseSupported: true,
  },
  {
    ruleTypeName: 'ZerosCount',
    description: 'Check the number of zeros in a given column',
    parameters: [
      { name: 'TargetColumn', description: 'Name of column to count the zeros of' },
    ],
    returnTypes: ['number'],
    isWhereClauseSupported: true,
  },
  {
    ruleTypeName: 'ColumnLength',
    description: 'Check the length of values of a given column',
    parameters: [
      { name: 'TargetColumn', description: 'Name of column to check the length of the values of' },
    ],
    returnTypes: ['number'],
    isWhereClauseSupported: true,
  },
  {
    ruleTypeName: 'IsPrimaryKey',
    description:
      'Check if a given column contains a primary key, by checking for uniqueness and ' +
      'completeness',
    parameters: [
      {
        name: 'TargetColumn',
        description: 'Name of column(s) to check if it is (they are) unique and complete',
        isVarArg: true,
      },
    ],
    returnTypes: ['boolean'],
    isWhereClauseSupported: true,
  },
  {
    ruleTypeName: 'ColumnValues',
    description: 'Returns the column values of a given column',
    parameters: [
      { name: 'TargetColumn', description: 'Name of column to return the values of' },
    ],
    returnTypes: ['string', 'number', 'date'],
    isWhereClauseSupported: true,
    isThresholdSupported: true,
  },
  {
    ruleTypeName: 'DataFreshness',
    description: 'Check the freshness of a date column',
    parameters: [
      { name: 'TargetColumn', description: 'Name of column to check the freshness of' },
    ],
    returnTypes: ['duration'],
    isWhereClauseSupported: true,
  },
  {
    ruleTypeName: 'CustomSql',
    description: 'Runs a custom SQL against the dataset and returns a single value',
    parameters: [
      {
        name: 'CustomSqlStatement',
        description: 'Custom SQL statement to run against the dataset',
      },
    ],
    returnTypes: ['number', 'boolean'],
    isThresholdSupported: true,
  },
  {
    ruleTypeName: 'ReferentialIntegrity',
    description: 'Check the referential integrity of given columns against a reference dataset',
    parameters: [
      {
        name: 'PrimaryDatasetColumns',
        description: 'Names of columns from primary dataset separated by commas',
      },
      {
        name: 'ReferenceDatasetColumns',
        description:
          'Alias of reference dataset and comma separated names of columns from reference ' +
          'dataset. The alias and the names should be separated by a period. The names ' +
          'should be enclosed in curly brackets',
      },
    ],
    returnTypes: ['number'],
  },
  {
    ruleTypeName: 'DatasetMatch',
    description:
      'Check the percentage of records in the primary dataset that are equal to records in ' +
      'the reference dataset by joining the datasets using a primary/composite key',
    parameters: [
      { name: 'ReferenceDatasetAlias', description: 'Alias of reference dataset' },
      {
        name: 'KeyColumnMappings',
        description: 'Mappings of key columns used for joining the two datasets',
      },
    ],
    returnTypes: ['number'],
  },
  {
    ruleTypeName: 'DatasetMatch',
    description:
      'Check the percentage of records in the primary dataset that are equal to records in ' +
      'the reference dataset by joining the datasets using a primary/composite key',
    parameters: [
      { name: 'ReferenceDatasetAlias', description: 'Alias of reference dataset' },
      {
        name: 'KeyColumnMappings',
        description: 'Mappings of key columns used for joining the two datasets',
      },
      { name: 'MatchColumnMappings', description: 'Mappings of columns used for matching' },
    ],
    returnTypes: ['number'],
  },
  {
    ruleTypeName: 'SchemaMatch',
    description:
      'Checks the percentage match of the schema of the primary dataset against a reference ' +
      'dataset',
    parameters: [
      { name: 'ReferenceDatasetAlias', description: 'Alias of reference dataset' },
    ],
    returnTypes: ['number'],
  },
  {
    ruleTypeName: 'AggregateMatch',
    description: 'Checks the percentage match of two aggregate expressions',
    parameters: [
      { name: 'AggregateExpression1', description: 'The first aggregate expression' },
      { name: 'AggregateExpression2', description: 'The second aggregate expression' },
    ],
    returnTypes: ['number'],
  },
  {
    ruleTypeName: 'DetectAnomalies',
    description:
      'Checks if the current value of the metric is anomalous with respect to the ' +
      'historical values',
    parameters: [
      {
        name: 'MetricParameter',
        description:
          'The parameters required to evaluate the metric. The first parameter must be the ' +
          'metric name',
        isVarArg: true,
      },
    ],
    returnTypes: ['boolean'],
  },
  {
    ruleTypeName: 'AllStatistics',
    description: 'Analyzer Only. Produces a collection of statistics',
    parameters: [
      { name: 'TargetColumn', description: 'Name of the column to analyze' },
    ],
    returnTypes: ['number'],
    isAnalyzerOnly: true,
  },
  {
    ruleTypeName: 'FileMatch',
    description: 'Match Files/Directories against Files/Directories',
    parameters: [
      { name: 'DataPath', description: 'File/Directory for comparison' },
      { name: 'CompareDataPath', description: 'Other File/Directory for comparison' },
    ],
    returnTypes: ['boolean'],
  },
  {
    ruleTypeName: 'FileMatch',
    description:
      'Match Files/Directories inferred from DataFrames against a list of checksum values',
    parameters: [
      { name: 'DataPath', description: 'File/Directory for comparison' },
    ],
    returnTypes: ['string'],
  },
  {
    ruleTypeName: 'FileMatch',
    description:
      'Match Files/Directories inferred from DataFrames against a list of checksum values',
    parameters: [],
    returnTypes: ['string'],
  },
  {
    ruleTypeName: 'FileUniqueness',
    description: 'Checks the contents of a folder and the uniqueness of each file within',
    parameters: [
      { name: 'DataPath', description: 'Data Path for FileUniqueness' },
    ],
    returnTypes: ['number'],
  },
  {
    ruleTypeName: 'FileUniqueness',
    description: 'Checks the contents of an inferred folder and the uniqueness of each file within',
    parameters: [],
    returnTypes: ['number'],
  },
  {
    ruleTypeName: 'FileFreshness',
    description: 'Checks the age of a filepath against a specified date',
    parameters: [
      { name: 'DataPath', description: 'Data Path for FileFreshness' },
    ],
    returnTypes: ['date'],
    isThresholdSupported: true,
  },
  {
    ruleTypeName: 'FileFreshness',
    description: 'Checks the age of an inferred file against a specified date',
    parameters: [],
    returnTypes: ['date'],
    isThresholdSupported: true,
  },
  {
    ruleTypeName: 'FileSize',
    description: 'Checks the size of a filepath',
    parameters: [
      { name: 'DataPath', description: 'Data Path for FileSize' },
    ],
    returnTypes: ['size'],
    isThresholdSupported: true,
  },
  {
    ruleTypeName: 'FileSize',
    description: 'Checks the size of an inferred file',
    parameters: [],
    returnTypes: ['size'],
    isThresholdSupported: true,
  },
];

/** Finds the form of a rule type that takes a number of parameters. */
export function findRuleType(name: string, parameterCount: number): DQRuleType | undefined {
  return ruleTypes.find(
    ({ ruleTypeName, parameters }) =>
      ruleTypeName === name &&
      (parameters.at(-1)?.isVarArg
        ? parameterCount >= parameters.length
        : parameterCount === parameters.length),
  );
}

/** The names of the parameters of a rule, in the order in which they are written. */
export function parameterNames(
  { ruleTypeName, parameters }: DQRuleType,
  parameterCount: number,
): string[] {
  const isNumbered =
    parameterCount > 1 || (ruleTypeName !== 'Uniqueness' && ruleTypeName !== 'IsUnique');
  return parameters.flatMap(({ name, isVarArg }, i) =>
    isVarArg
      ? Array.from({ length: parameterCount - i }, (_, j) =>
          isNumbered ? `${name}${i + j + 1}` : name,
        )
      : [name],
  );
}

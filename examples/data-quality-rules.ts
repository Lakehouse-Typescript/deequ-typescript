import { Dataset } from 'deequ-typescript';
import { EvaluateDataQuality, ruleOutcomesAsRows } from 'deequ-typescript/dqdl';
import { items } from './items.ts';

const ruleset = `
  Rules = [
    RowCount between 1 and 100,
    IsPrimaryKey "id",
    Completeness "productName" > 0.9,
    ColumnValues "priority" in ["high", "low"] with threshold > 0.7,
    CustomSql "select count(*) from primary where numViews < 0" = 0,
    (Mean "numViews" > 3) and (ColumnLength "productName" <= 20)
  ]`;

const outcomes = await EvaluateDataQuality.process(Dataset.fromRows(items), ruleset);
console.table(ruleOutcomesAsRows(outcomes));

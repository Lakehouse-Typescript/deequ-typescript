import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AnalysisRunner,
  ConstraintSuggestionRunner,
  Rules,
  Size,
  VerificationSuite,
} from '../../src/index.ts';
import { ValuesPlan } from '../../src/sql/plan.ts';
import { bindRelation } from '../../src/sql/relations.ts';
import { INTEGER } from '../../src/types/data-type.ts';

const width = 180_000;

test('bulk registration exceeds the engine argument limit', () => {
  const rows = [{ x: 1 }];
  const analyzers = Array<Size>(width).fill(new Size());
  const analysis = AnalysisRunner.onData(rows);
  const verification = new VerificationSuite().onData(rows);
  const suggestions = new ConstraintSuggestionRunner().onData(rows);
  analysis.addAnalyzer(new Size());
  verification.addRequiredAnalyzer(new Size());
  suggestions.addConstraintRule(Rules.DEFAULT[0]);
  assert.equal(analysis.addAnalyzers(analyzers), analysis);
  assert.equal(verification.addRequiredAnalyzers(analyzers), verification);
  assert.equal(suggestions.addConstraintRules(Array(width).fill(Rules.DEFAULT[0])), suggestions);
});

test('wide tables append their columns after previously bound tables', () => {
  const types = [INTEGER];
  const columns = Array.from({ length: width }, (_, i) => ({ name: String(i), type: INTEGER }));
  const relation = bindRelation({ kind: 'table', name: 't' }, {
    types,
    table: () => ({ columns, plan: new ValuesPlan([], columns.map((c) => c.type)) }),
    binder: () => assert.fail(),
    query: () => assert.fail(),
  });
  assert.equal(types.length, width + 1);
  assert.equal(relation.source.columns.size, width);
  assert.equal(relation.source.columns.has(0), false);
  assert.equal(relation.columns.at(-1)?.column, width);
});

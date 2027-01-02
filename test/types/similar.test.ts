import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { editDistance, similarName, withSimilarName } from '../../src/types/similar.ts';

describe('similar names', () => {
  it('finds the name that was probably meant, regardless of case', () => {
    assert.equal(similarName('amont', ['id', 'Amount', 'status']), 'Amount');
    assert.equal(similarName('statuss', ['state', 'status']), 'status');
    assert.equal(similarName('ID ', ['id', 'name']), 'id');
  });

  it('counts code points and keeps the first equally close name', () => {
    assert.equal(similarName('ab😀', ['abc', 'abd']), 'abc');
    assert.equal(similarName('😀a', ['😀b']), undefined);
    assert.equal(similarName('ab😀', ['abc', 'AB😀']), 'AB😀');
  });

  it('finds nothing when no name is close', () => {
    assert.equal(similarName('missing', ['id', 'amount', 'status']), undefined);
    assert.equal(similarName('a', ['b', 'c']), undefined);
    assert.equal(similarName('c1', []), undefined);
  });

  it('adds the name to a message', () => {
    const names = ['amount', 'id'];
    const hint = 'Did you mean `amount`?';
    assert.equal(withSimilarName('No column amont!', 'amont', names), `No column amont! ${hint}`);
    assert.equal(withSimilarName('No column amont', 'amont', names), `No column amont. ${hint}`);
    assert.equal(withSimilarName('No column price', 'price', names), 'No column price');
  });

  it('counts the characters to change', () => {
    assert.equal(editDistance('kitten', 'sitting'), 3);
    assert.equal(editDistance('prefix-tail', 'prefixXYZ-tail', 3), 3);
    assert.equal(editDistance('prefix-tail', 'prefixXYZ-tail', 2), -1);
    assert.equal(editDistance('aXb', 'aYb', 0), -1);
    assert.equal(editDistance('', 'abc'), 3);
    assert.equal(editDistance('abc', 'abc'), 0);
    assert.equal(editDistance('kitten', 'sitting', 3), 3);
    assert.equal(editDistance('kitten', 'sitting', 2), -1);
    assert.equal(editDistance('abc', 'abc', -1), -1);
  });
});

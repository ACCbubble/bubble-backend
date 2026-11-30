import assert from 'node:assert/strict';
import test from 'node:test';
import { questionPoll } from './automaticPolls.js';
import { explicitMessageSignals } from './messageSignals.js';

test('group choices and open decisions become polls without made-up choices', () => {
  assert.deepEqual(questionPoll('where should we go?')?.options, []);
  assert.deepEqual(questionPoll('Should we do pizza or tacos?')?.options.map(o => o.optionText), ['pizza', 'tacos']);
  assert.deepEqual(questionPoll('Should we cancel?')?.options.map(o => o.optionText), ['Yes', 'No']);
  for (const text of ['Where is the venue?', 'Can you send me the address?', 'I can bring chips.', 'Are you coming?', 'Does it start at 7 or 8?']) {
    assert.equal(questionPoll(text), null, text);
  }
});

test('explicit badge fallback uses the sender’s exact words and avoids ambiguous commitments', () => {
  const types = ['coming', 'needs_ride', 'has_question'].map((name, i) => ({ name, id: i + 1 }));
  for (const [text, type] of [['I’ll be there!', 'coming'], ['I need a ride', 'needs_ride'], ['where should we go?', 'has_question']]) {
    const badge = explicitMessageSignals(text, types)[0];
    assert.equal(badge?.name, type);
    assert.ok(text.includes(badge.quote));
  }
  assert.deepEqual(explicitMessageSignals("I'll be there if my shift ends", types), []);
});

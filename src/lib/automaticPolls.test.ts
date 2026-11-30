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

test('casual event replies support multiple signals without inventing attendance', () => {
  const names = ['not_coming','coming','bringing_food','bringing_drinks','bringing_pet'];
  const types = names.map((name, id) => ({ name, id: id + 1 }));
  for (const [message, expected] of [
    ['Im not going', ['not_coming']],
    ['Im bringiing food', ['bringing_food']],
    ['im bringing steak and water', ['bringing_food','bringing_drinks']],
    ['im bringing food', ['bringing_food']],
    ['im bringing my dog', ['bringing_pet']],
    ["I’m bringing hot dogs", []],
    ["I'm bringing my dog if she's calm", []],
    ["I'm not bringing my dog", []],
    ["I'm in Chicago", []],
  ] as const) {
    assert.deepEqual(explicitMessageSignals(message, types).map(signal => signal.name), expected, message);
  }
});

test('Agent 1 handles an unpunctuated group question and grounds model-only choices', async () => {
  const { groundedModelPoll } = await import('./automaticPolls.js');
  assert.deepEqual(questionPoll('should we go to mcdonalds')?.options.map(o=>o.optionText),['Yes','No']);
  const quote='Any preference between pasta and tacos?';
  assert.deepEqual(groundedModelPoll(quote,{quote,options:['pasta','tacos']})?.options.map(o=>o.optionText),['pasta','tacos']);
  assert.equal(groundedModelPoll(quote,{quote,options:['pasta','sushi']}),null);
  assert.equal(groundedModelPoll('Unrelated message',{quote,options:['pasta','tacos']}),null);
});

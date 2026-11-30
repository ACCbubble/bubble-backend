import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveConditionalRsvps, isRsvpReviewRelevant, type RsvpMessage } from './conditionalRsvp.js';
const msg = (id: number, userId: number, content: string): RsvpMessage => ({ id, userId, content });
const base = [msg(1, 101, 'actually i can go'), msg(2, 101, 'i cant go if anyone is bringing a cat')];

test('keeps an explicit yes when cat is unreported, citing the exact caveat', () => {
  assert.deepEqual(deriveConditionalRsvps(base), [{
    userId: 101, status: 'coming', baselineMessageId: 1, conditionMessageId: 2,
    factMessageId: null, conditionQuote: base[1].content, subject: 'cat', fact: 'unreported',
  }]);
});
test('flips when a cat is confirmed and restores RSVP only when confirmations are withdrawn', () => {
  const alice = msg(3, 201, 'I’m bringing my cat');
  const bob = msg(4, 202, 'I will bring a cat');
  const back = msg(5, 201, 'Actually, I’m not bringing my cat');
  const bobBack = msg(6, 202, "I won't bring my cat");
  const read = (...tail: RsvpMessage[]) => deriveConditionalRsvps([...base, ...tail])[0];
  assert.equal(read(alice).status, 'not_coming');
  assert.equal(read(alice, bob, back).factMessageId, bob.id);
  assert.equal(read(alice, bob, back, bobBack).status, 'coming');
  assert.equal(read(alice, bob, back, bobBack).fact, 'unreported');
  assert.equal(read(alice, bob, back, bobBack, msg(7, 201, 'Nobody is bringing a cat')).fact, 'absent');
});
test('rejects indirect claims, questions, tentative statements, and dog-only facts', () => {
  const statements = ['Is anyone bringing a cat?', 'I might bring a cat', 'Alice is bringing a cat', 'I’m bringing my dog', 'She texted "I will bring a cat"', "I cant go if someone brings a catfish"];
  assert.equal(deriveConditionalRsvps([...base, ...statements.map((value, i) => msg(i + 3, 201, value))])[0].fact, 'unreported');
});
test('unknown without baseline; newer explicit no clears condition; later caveat does not erase a no', () => {
  assert.equal(deriveConditionalRsvps([base[1]])[0].status, null);
  assert.deepEqual(deriveConditionalRsvps([...base, msg(3, 101, 'Actually I cannot go'), msg(4, 201, 'Nobody is bringing a cat')]), []);
  assert.equal(deriveConditionalRsvps([msg(1, 101, 'I cannot go'), base[1]])[0].status, 'not_coming');
});
test('expedites evidence-bearing RSVP text only', () => {
  assert.equal(isRsvpReviewRelevant('actually i can go'), true);
  assert.equal(isRsvpReviewRelevant(base[1].content), true);
  assert.equal(isRsvpReviewRelevant('I’m bringing my cat'), true);
  assert.equal(isRsvpReviewRelevant("I won't bring my cat"), true);
  assert.equal(isRsvpReviewRelevant('Can anyone bring a cat?'), false);
});

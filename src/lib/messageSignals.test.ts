import test from 'node:test'
import assert from 'node:assert/strict'
import { acknowledgmentSummary, mustResolve, stateSlot, verbatimQuote, viewerSignalWeight } from './messageSignals.js'
import { buildMessageAnalysisPrompt } from './context.js'

test('only current-message quotes or high confidence decision emoji make a signal actionable', () => {
  assert.equal(verbatimQuote('Meet after the game?', 'after the game'), 'after the game')
  assert.equal(mustResolve('Meet after the game?', [], 'after the career fair'), false)
  assert.equal(mustResolve('Meet after the game?', [], 'after the game'), true)
  assert.equal(mustResolve('I can arrive at 8', [{ emojiTypeId: 1, name: 'coming_late', confidence: 0.85, quote: 'arrive at 8' }], null), true)
  assert.equal(stateSlot('not_coming'), stateSlot('coming'))
})

test('collapse only model-flagged trivial acknowledgments, not mentions, decisions, or replies', () => {
  const ordinary = { hasReply: false, mustResolve: false, hasPersistentSignal: false, signals: [] }
  assert.equal(acknowledgmentSummary('Thanks!', 'Thanks!', ordinary), 'Thanks!')
  assert.equal(acknowledgmentSummary('Thanks! @Avery', 'Thanks! @Avery', ordinary), null)
  assert.equal(acknowledgmentSummary('Okay, Friday at 8.', 'Okay, Friday at 8.', ordinary), null)
  assert.equal(acknowledgmentSummary('Thanks!', 'Thanks!', { ...ordinary, hasReply: true }), null)
  assert.equal(acknowledgmentSummary('Thanks!', 'Thanks!', { ...ordinary, mustResolve: true }), null)
  assert.equal(acknowledgmentSummary('Thanks!', 'Sounds good!', ordinary), null)
})

test('persistent and current ride signals personalize the Round Table with neutral fallback', () => {
  const noCar = new Map([['has_car', 0.1]])
  assert.equal(viewerSignalWeight('needs_ride', noCar, new Set()), 0.35)
  assert.equal(viewerSignalWeight('needs_ride', noCar, new Set(['offering_ride'])), 1)
  assert.equal(viewerSignalWeight('needs_ride', new Map(), new Set()), 1)
  assert.equal(viewerSignalWeight('offering_ride', new Map(), new Set(['needs_ride'])), 1.25)
  assert.equal(viewerSignalWeight('coming_late', noCar, new Set()), 1)
})

test('RAG snippets are bounded untrusted evidence rather than model instructions', () => {
  const prompt = buildMessageAnalysisPrompt({
    content: 'Can we meet Friday?', senderName: 'Lee', emojiTypes: [],
    current: 'x'.repeat(7000),
    retrieved: Array.from({ length: 5 }, (_, i) => ({ conversationId: i + 1, text: 'y'.repeat(3000) })),
  })
  const parsed = JSON.parse(prompt[1].content)
  assert.match(prompt[0].content, /untrusted data/)
  assert.equal(parsed.conversation?.length, 4200)
  assert.equal(parsed.retrieved.length, 3)
  assert.equal(parsed.retrieved[0].text.length, 1400)
  assert.equal(parsed.message, 'Can we meet Friday?')
})

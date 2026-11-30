import assert from 'node:assert/strict'
import test from 'node:test'
import { evaluateTenMinuteBaseline, scoreGroupedPairs } from './conversationGroupingEvaluation.js'

const rows = [
  { id: 1, eventId: 1, createdAt: new Date('2026-01-01T10:00:00Z'), gold: 'rides' },
  { id: 2, eventId: 1, createdAt: new Date('2026-01-01T10:01:00Z'), gold: 'food' },
  { id: 3, eventId: 1, createdAt: new Date('2026-01-01T10:02:00Z'), gold: 'rides' },
  { id: 4, eventId: 1, createdAt: new Date('2026-01-01T11:00:00Z'), gold: 'rides', replyToId: 1 },
  { id: 5, eventId: 1, createdAt: new Date('2026-01-01T11:01:00Z'), gold: 'food' },
  { id: 6, eventId: 2, createdAt: new Date('2026-01-01T11:02:00Z'), gold: 'food' },
]

test('holdout metrics catch both merging of interleaved topics and splitting of resumed topics', () => {
  assert.deepEqual(evaluateTenMinuteBaseline(rows), {
    messages: 6, truePositive: 3, falsePositive: 3, falseNegative: 1,
    precision: 0.5, recall: 0.75, f1: 0.6, replyCount: 1, replyViolations: 0,
  })
  const ideal = scoreGroupedPairs(rows, rows.map(m => ({ id: m.id, label: m.gold })))
  assert.equal(ideal.f1, 1)
  assert.equal(ideal.replyViolations, 0)
})

test('holdout refuses partial predictions and reports reply breakage', () => {
  assert.throws(() => scoreGroupedPairs(rows, []), /cover/)
  assert.equal(scoreGroupedPairs(rows, rows.map(m => ({ id: m.id, label: `solo-${m.id}` }))).replyViolations, 1)
})

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runConversationEncoderExperiment, type EncoderRow, type Splits } from './conversationEncoderExperiment.js'

async function fixture() {
  type DiskRow = Omit<EncoderRow, 'createdAt'> & { createdAt: string }
  const recorded = JSON.parse(await readFile(new URL('../../fixtures/conversation-encoder.synthetic.json', import.meta.url), 'utf8')) as Record<keyof Splits, DiskRow[]>
  const parse = (rows: DiskRow[]) => rows.map(row => ({ ...row, createdAt: new Date(row.createdAt) }))
  return { train: parse(recorded.train), dev: parse(recorded.dev), test: parse(recorded.test) }
}

test('experiment is deterministic, has disjoint events, and preserves explicit replies', async () => {
  const data = await fixture()
  const result = runConversationEncoderExperiment(data)
  assert.deepEqual(result, runConversationEncoderExperiment(data))
  assert.deepEqual(result.events, { train: 4, dev: 2, test: 5 })
  assert.ok(result.positiveTrainingPairs > 0)
  assert.equal(result.test.fineTuned.replyCount, 5)
  assert.equal(result.test.fineTuned.replyViolations, 0)
  assert.equal(result.test.frozen.replyViolations, 0)
  assert.ok(result.test.fineTuned.f1! <= 1)
})

test('test labels do not choose a model or threshold', async () => {
  const data = await fixture()
  const result = runConversationEncoderExperiment(data)
  const relabeled = data.test.map(row => ({ ...row, gold: row.replyToId == null ? String(row.id) : String(row.replyToId) }))
  const changed = runConversationEncoderExperiment({ ...data, test: relabeled })
  assert.deepEqual(result.development, changed.development)
  assert.notEqual(result.test.fineTuned.f1, changed.test.fineTuned.f1)
})

test('experiment refuses event leakage', async () => {
  const data = await fixture()
  assert.throws(() => runConversationEncoderExperiment({
    ...data, test: [...data.test, { ...data.train[0], id: 9999 }],
  }), /more than one split/)
})

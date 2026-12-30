import assert from 'node:assert/strict'
import test from 'node:test'
import { buildConversationRetriever } from './conversationMemory.js'

type RetrieverStore = Parameters<typeof buildConversationRetriever>[0]
type Row = Awaited<ReturnType<RetrieverStore['load']>>[number]
type Cached = Awaited<ReturnType<RetrieverStore['read']>>[number]
const row = (conversation_id: number, content: string, message_id = conversation_id): Row =>
  ({ conversation_id, message_id, sender_id: 1, content })

function fixture(rows: Row[]) {
  const values = new Map<number, Cached>()
  const calls: string[][] = []
  const store: RetrieverStore = {
    load: async (eventId) => { assert.equal(eventId, 87); return rows },
    read: async (ids) => ids.flatMap(id => values.has(id) ? [values.get(id)!] : []),
    write: async (c, model, vector) => {
      values.set(c.conversationId, {
        conversation_id: c.conversationId, model, content_hash: c.hash, vector,
      })
    },
  }
  const embed = async (texts: string[]) => {
    calls.push(texts)
    return texts.map(text => /ride|carpool|hitch/.test(text) ? [1, 0] : [0, 1])
  }
  return { store, calls, embed, values }
}

test('uses semantic matches, omits current from results, and caches unchanged revisions', async () => {
  const rows = [row(101, 'need a ride'), row(44, 'can carpool'), row(55, 'bring foldable tables')]
  const { store, embed, calls, values } = fixture(rows)
  const retrieve = buildConversationRetriever(store, embed, 'fake-model')
  const scope = { eventId: 87, conversationId: 101, query: 'need a ride' }
  const first = await retrieve(scope)
  assert.deepEqual(first, {
    current: 'user 1: need a ride',
    retrieved: [{ conversationId: 44, text: 'user 1: can carpool' }],
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].length, 4)
  const before = values.get(44)?.content_hash
  assert.deepEqual(await retrieve(scope), first)
  assert.deepEqual(calls[1], [scope.query])
  rows.push(row(44, 'I can fit four in the carpool', 200))
  const revised = await retrieve(scope)
  assert.equal(calls[2].length, 2)
  assert.notEqual(before, values.get(44)?.content_hash)
  assert.match(revised.retrieved[0].text, /fit four/)
})

test('deduplicates concurrent embedding work for identical inputs', async () => {
  const { store, calls, embed } = fixture([row(101, 'can you get a ride?'), row(44, 'I can carpool')])
  const retrieve = buildConversationRetriever(store, async texts => {
    await new Promise(r => setTimeout(r, 10))
    return embed(texts)
  })
  const scope = { eventId: 87, conversationId: 101, query: 'ride' }
  const [a, b] = await Promise.all([retrieve(scope), retrieve(scope)])
  assert.deepEqual(a, b)
  assert.equal(calls.length, 1)
})

test('falls back to bounded lexical results and backs off failed embeddings', async () => {
  const { store } = fixture([row(101, 'room number? '.repeat(400)), row(40, 'noise'),
    ...Array.from({ length: 7 }, (_, i) => row(i + 1, 'room number '.repeat(200)))])
  let attempts = 0
  const retrieve = buildConversationRetriever(store, async () => { attempts++; throw Error('offline') })
  const scope = { eventId: 87, conversationId: 101, query: 'room number' }
  const result = await retrieve(scope)
  assert.equal(result.current.length, 3000)
  assert.deepEqual(result.retrieved.map(r => r.conversationId), [7, 6, 5])
  assert.equal(result.retrieved[0].text.length, 1500)
  assert.deepEqual(await retrieve(scope), result)
  assert.equal(attempts, 1)
})

test('invalid scopes and conversations with no public transcript return no context', async () => {
  const { store, calls, embed } = fixture([row(123, 'room')])
  const retrieve = buildConversationRetriever(store, embed)
  assert.deepEqual(await retrieve({ eventId: 87, conversationId: 99, query: 'room' }), { current: '', retrieved: [] })
  assert.deepEqual(await retrieve({ eventId: -1, conversationId: 123, query: 'room' }), { current: '', retrieved: [] })
  assert.equal(calls.length, 0)
})

test('expands weak full windows without increasing the embedding request budget', async () => {
  const recent = [row(101, 'where is the telescope'), ...Array.from({ length: 20 }, (_, i) => row(100 - i, 'dinner menu'))]
  const { store, calls } = fixture(recent)
  const loads: number[] = []
  store.load = async (eventId, conversationId, limit = 20) => {
    assert.equal(eventId, 87)
    assert.equal(conversationId, 101)
    loads.push(limit)
    return limit > 20 ? [...recent, row(12, 'telescope is at the observatory')] : recent
  }
  const retrieve = buildConversationRetriever(store, async texts => {
    calls.push(texts)
    return texts.map(text => text.includes('telescope') ? [1, 0] : [0, 1])
  })
  const result = await retrieve({ eventId: 87, conversationId: 101, query: 'telescope' })
  assert.deepEqual(loads, [20, 60])
  assert.deepEqual(result.retrieved.map(r => r.conversationId), [12])
  assert.equal(calls.length, 1)
  assert.ok(calls[0].length <= 5)
})

test('does not expand a full window with a strong lexical match', async () => {
  const rows = [row(101, 'telescope'), row(100, 'telescope'), ...Array.from({ length: 19 }, (_, i) => row(99 - i, 'dinner menu'))]
  const { store } = fixture(rows)
  const loads: number[] = []
  store.load = async (_eventId, _conversationId, limit = 20) => { loads.push(limit); return rows }
  const retrieve = buildConversationRetriever(store)
  const result = await retrieve({ eventId: 87, conversationId: 101, query: 'telescope' })
  assert.deepEqual(loads, [20])
  assert.equal(result.retrieved[0].conversationId, 100)
})

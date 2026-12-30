import { createHash } from 'node:crypto'
import OpenAI from 'openai'
import { Prisma } from '@prisma/client'
import { prisma } from './prisma.js'

const TOP_K = 3
const MAX_CANDIDATES = 20
const EXPANDED_CANDIDATES = 60
// A retrieval heuristic, not a calibrated probability.
const EXPANSION_THRESHOLD = 0.6
const MAX_MESSAGES = 12
const MAX_MESSAGE_CHARS = 420
const CURRENT_CHARS = 3000
const RESULT_CHARS = 1500
const QUERY_CHARS = 600
const MAX_REFRESH = 4
const MODEL = process.env.BUBBLE_EMBEDDING_MODEL?.trim() || 'text-embedding-3-small'

type Scope = { conversationId: number; eventId: number; query: string }
type MessageRow = { conversation_id: number; message_id: number; sender_id: number; content: string }
type Candidate = { conversationId: number; text: string; fullText?: string; hash: string }
type CacheRow = { conversation_id: number; model: string; content_hash: string; vector: number[] }
type Context = { current: string; retrieved: Array<{ conversationId: number; text: string }> }
type Embed = (input: string[]) => Promise<number[][]>
type Store = {
  load: (eventId: number, conversationId: number, candidateLimit?: number) => Promise<MessageRow[]>
  read: (ids: number[]) => Promise<CacheRow[]>
  write: (candidate: Candidate, model: string, vector: number[]) => Promise<void>
}

const empty = (): Context => ({ current: '', retrieved: [] })

const postgresStore: Store = {
  async load(eventId, conversationId, candidateLimit = MAX_CANDIDATES) {
    // The current conversation and each candidate are independently bounded.
    // Both sides of the join must match the event. Private messages can never
    // enter the transcript, embed inputs, ranking, or the cache fingerprint.
    return prisma.$queryRaw<MessageRow[]>(Prisma.sql`
      WITH candidates AS (
        (SELECT c.id
         FROM conversations c
         WHERE c.id = ${conversationId} AND c.event_id = ${eventId})
        UNION ALL
        (SELECT c.id
         FROM conversations c
         WHERE c.event_id = ${eventId} AND c.id <> ${conversationId}
           AND EXISTS (SELECT 1 FROM messages m
                       WHERE m.conversation_id = c.id AND m.event_id = ${eventId}
                         AND m.recipient_id IS NULL)
         ORDER BY c.id DESC
         LIMIT ${candidateLimit})
      )
      SELECT c.id AS conversation_id, m.id AS message_id, m.sender_id,
             LEFT(m.content, ${MAX_MESSAGE_CHARS}::integer) AS content
      FROM candidates c
      CROSS JOIN LATERAL (
        SELECT m.id, m.sender_id, m.content, m.created_at
        FROM messages m
        WHERE m.conversation_id = c.id AND m.event_id = ${eventId}
          AND m.recipient_id IS NULL
        ORDER BY m.created_at DESC, m.id DESC
        LIMIT ${MAX_MESSAGES}
      ) m
      ORDER BY c.id DESC, m.created_at ASC, m.id ASC
    `)
  },
  async read(ids) {
    if (!ids.length) return []
    return prisma.$queryRaw<CacheRow[]>(Prisma.sql`
      SELECT conversation_id, model, content_hash, vector
      FROM conversation_memory_embeddings
      WHERE conversation_id IN (${Prisma.join(ids)})
    `)
  },
  async write(candidate, model, vector) {
    await prisma.$executeRaw(Prisma.sql`
      INSERT INTO conversation_memory_embeddings (conversation_id, model, content_hash, vector)
      VALUES (${candidate.conversationId}, ${model}, ${candidate.hash}, ARRAY[${Prisma.join(vector)}]::double precision[])
      ON CONFLICT (conversation_id) DO UPDATE
      SET model = EXCLUDED.model, content_hash = EXCLUDED.content_hash,
          vector = EXCLUDED.vector, updated_at = CURRENT_TIMESTAMP
      WHERE (conversation_memory_embeddings.model, conversation_memory_embeddings.content_hash)
          IS DISTINCT FROM (EXCLUDED.model, EXCLUDED.content_hash)
    `)
  },
}

const STOP_WORDS = new Set('a about an and are as at be been but by can could do does for from had has have he her here him how i if in is it its me my of on or our she so that the their them then there they this to up us was we were what when where which who will with would you your'.split(' '))
function terms(text: string): Set<string> {
  return new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter(term => term.length >= 2 && !STOP_WORDS.has(term)))
}

function lexicalScore(queryTerms: Set<string>, text: string) {
  if (!queryTerms.size) return 0
  // Avoid matching the synthetic speaker tag.
  const words = terms(text.replace(/^user \d+: /gm, ''))
  let overlap = 0
  for (const word of queryTerms) if (words.has(word)) overlap++
  return overlap / queryTerms.size
}

function goodVector(vector: unknown): vector is number[] {
  return Array.isArray(vector) && vector.length > 0 && vector.length <= 4096 &&
    vector.every(value => typeof value === 'number' && Number.isFinite(value)) &&
    vector.some(value => value !== 0)
}

function cosine(a: number[] | undefined, b: number[] | undefined): number {
  if (!a || !b || a.length !== b.length) return 0
  let dot = 0, normA = 0, normB = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
    normA += a[i] * a[i]
    normB += b[i] * b[i]
  }
  const score = dot / Math.sqrt(normA * normB)
  return Number.isFinite(score) ? score : 0
}

function makeCandidates(rows: MessageRow[], currentId: number): Candidate[] {
  const byConversation = new Map<number, MessageRow[]>()
  for (const row of rows) {
    const group = byConversation.get(row.conversation_id) ?? []
    group.push(row)
    byConversation.set(row.conversation_id, group)
  }
  return [...byConversation.entries()].map(([conversationId, messages]) => {
    const transcript = messages
      .map(m => `user ${m.sender_id}: ${m.content.replace(/\s+/g, ' ').trim()}`)
      .join('\n')
      .slice(-CURRENT_CHARS)
    const text = transcript.slice(-RESULT_CHARS)
    const hash = createHash('sha256').update(text).digest('hex')
    return { conversationId, text, hash, ...(conversationId === currentId ? { fullText: transcript } : {}) }
  })
}

/**
 * The caller supplies a query derived only from public chat in the given event.
 * If a private message arrives, skip this function entirely. The store loads
 * authorized public history; it is deliberately not a cross-event user memory.
 */
export function buildConversationRetriever(store: Store, embed?: Embed, model = MODEL) {
  // Deduplicate concurrent cache fills and identical query embeddings in this service
  // process, without retaining live chat text as a map key.
  const flights = new Map<string, Promise<number[] | undefined>>()
  let failuresUntil = 0

  async function vectorize(candidates: Candidate[], query: string) {
    const pending: Array<{ key: string; input: string; candidate?: Candidate; settle: (v: number[] | undefined) => void }> = []
    const schedule = (key: string, input: string, candidate?: Candidate): Promise<number[] | undefined> => {
      const existing = flights.get(key)
      if (existing) return existing
      if (!embed || Date.now() < failuresUntil) return Promise.resolve(undefined)
      const promise = new Promise<number[] | undefined>(settle => pending.push({ key, input, candidate, settle }))
      flights.set(key, promise)
      return promise
    }
    // Register synchronously so two concurrent lookups share each in-flight fill.
    const result = [schedule(`query:${createHash('sha256').update(query).digest('hex')}`, query),
      ...candidates.map(c => schedule(`${c.conversationId}:${c.hash}`, c.text, c))]
    if (pending.length && embed) {
      let vectors: number[][] = []
      try {
        vectors = await embed(pending.map(job => job.input))
      } catch {
        // Do not retry the external dependency on every incoming chat message.
        failuresUntil = Date.now() + 30_000
      } finally {
        await Promise.all(pending.map(async (job, i) => {
          const vector = goodVector(vectors[i]) ? vectors[i] : undefined
          if (vector && job.candidate) {
            try { await store.write(job.candidate, model, vector) } catch { /* cache is optional */ }
          }
          job.settle(vector)
          flights.delete(job.key)
        }))
      }
    }
    return Promise.all(result)
  }

  return async ({ conversationId, eventId, query }: Scope): Promise<Context> => {
    if (!Number.isSafeInteger(conversationId) || conversationId <= 0 ||
        !Number.isSafeInteger(eventId) || eventId <= 0 || typeof query !== 'string') return empty()
    let conversations: Candidate[]
    try { conversations = makeCandidates(await store.load(eventId, conversationId, MAX_CANDIDATES), conversationId) } catch { return empty() }
    const current = conversations.find(c => c.conversationId === conversationId)
    // No public current transcript means the scope is invalid, empty or private-only.
    if (!current) return empty()
    const others = conversations.filter(c => c.conversationId !== conversationId)
    const search = query.replace(/\s+/g, ' ').trim().slice(0, QUERY_CHARS)
    if (!search) return { current: current.fullText ?? current.text, retrieved: [] }
    const queryTerms = terms(search)
    const vectors = new Map<number, number[]>()
    let cached: CacheRow[] = []
    if (embed) {
      try { cached = await store.read(conversations.map(c => c.conversationId)) } catch { /* use lexical ranking */ }
    }
    const cachedById = new Map(cached.map(row => [row.conversation_id, row]))
    for (const c of conversations) {
      const hit = cachedById.get(c.conversationId)
      if (hit?.model === model && hit.content_hash === c.hash && goodVector(hit.vector)) {
        vectors.set(c.conversationId, hit.vector)
      }
    }
    const refresh = [current, ...others.slice().sort((a, b) =>
      lexicalScore(queryTerms, b.text) - lexicalScore(queryTerms, a.text) || b.conversationId - a.conversationId)]
      .filter(c => !vectors.has(c.conversationId)).slice(0, MAX_REFRESH)
    const [queryVector, ...filled] = embed ? await vectorize(refresh, search) : []
    refresh.forEach((c, i) => { if (filled[i]) vectors.set(c.conversationId, filled[i]!) })

    const rank = (candidates: Candidate[]) => candidates
      .map(c => ({
        ...c,
        semantic: cosine(queryVector, vectors.get(c.conversationId)),
        lexical: lexicalScore(queryTerms, c.text),
      }))
      .filter(c => c.semantic >= 0.35 || c.lexical >= 1 / 3)
      .map(c => ({ ...c, relevance: Math.max(c.semantic, 0.8 * c.lexical) }))
      .sort((a, b) => b.relevance - a.relevance || b.conversationId - a.conversationId)

    let ranked = rank(others)
    // Expand only if the recent window is full and its best evidence is weak.
    // Older transcripts reuse valid cached vectors or lexical scoring; the
    // expansion never spends a second external embedding batch.
    if (others.length >= MAX_CANDIDATES && (ranked[0]?.relevance ?? 0) < EXPANSION_THRESHOLD) {
      try {
        const known = new Set(conversations.map(c => c.conversationId))
        const expanded = makeCandidates(await store.load(eventId, conversationId, EXPANDED_CANDIDATES), conversationId)
          .filter(c => !known.has(c.conversationId))
        if (embed && expanded.length) {
          try {
            const cache = new Map((await store.read(expanded.map(c => c.conversationId)))
              .map(row => [row.conversation_id, row]))
            for (const c of expanded) {
              const hit = cache.get(c.conversationId)
              if (hit?.model === model && hit.content_hash === c.hash && goodVector(hit.vector)) {
                vectors.set(c.conversationId, hit.vector)
              }
            }
          } catch { /* lexical ranking remains available */ }
        }
        ranked = rank([...others, ...expanded])
      } catch { /* retain the initial results */ }
    }

    const retrieved = ranked.slice(0, TOP_K).map(({ conversationId, text }) => ({ conversationId, text }))
    return { current: current.fullText ?? current.text, retrieved }
  }
}

let client: OpenAI | undefined
const sharedRetriever = buildConversationRetriever(postgresStore, process.env.OPENAI_API_KEY?.trim()
  ? async (input) => {
      client ??= new OpenAI({ apiKey: process.env.OPENAI_API_KEY, timeout: 4_000, maxRetries: 0 })
      const result = await client.embeddings.create({ model: MODEL, input, encoding_format: 'float' })
      if (result.data.length !== input.length) throw new Error('Embedding result length mismatch')
      return result.data.slice().sort((a, b) => a.index - b.index).map(item => item.embedding)
    }
  : undefined)

export const retrieveConversationContext = sharedRetriever

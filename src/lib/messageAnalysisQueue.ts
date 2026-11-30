import { findOpenQuestionPoll, groundedModelPoll } from './automaticPolls.js'
import { writePoll } from './pollWorkflows.js'
import { isConditionalRsvp, isRsvpReviewRelevant } from './conditionalRsvp.js'
import OpenAI from 'openai'
import { randomUUID } from 'node:crypto'
import type { Prisma } from '@prisma/client'
import { prisma } from './prisma.js'
import { contextBus } from './contextBroadcast.js'
import { ATTRIBUTE_DEFS, classifyMessageForAnalysis, type MessageAnalysisInput } from './context.js'
import { retrieveConversationContext } from './conversationMemory.js'
import { schedulePlannerForMessage } from './eventPlanner.js'
import { acknowledgmentSummary, explicitMessageSignals, mustResolve, stateSlot, verbatimQuote, type Signal } from './messageSignals.js'

const MAX_ATTEMPTS = 5
const ATTRIBUTE_DEFAULTS = new Map(ATTRIBUTE_DEFS.map(attribute => [attribute.key, attribute.defaultScore]))
type Attr = {key: string; signal: 'positive' | 'negative'; confidence: number; quote: string}
type PublicMessage = {
  id: number; event_id: number; conversation_id: number; sender_id: number; sender_name: string; content: string
  has_reply: boolean
}
type Job = { message_id: number; attempt: number; analyzed_at: Date | null; must_resolve: boolean; planner_sent_at: Date | null }
type Dependencies = {
  memory: typeof retrieveConversationContext
  classify: typeof classifyMessageForAnalysis
  schedulePlanner: typeof schedulePlannerForMessage
}
const defaults = { memory: retrieveConversationContext, classify: classifyMessageForAnalysis, schedulePlanner: schedulePlannerForMessage }
const asObject = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}
const confidenceAt = (v: unknown, min: number): v is number => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= 1

export function normalizeMessageAnalysis(raw: unknown, userMessage: string, emojiTypes: MessageAnalysisInput['emojiTypes']) {
  const result = asObject(raw)
  const attr = new Map<string, Attr>()
  for (const rawAttr of (Array.isArray(result.attributes) ? result.attributes.slice(0, 16) : [])) {
    const { key, signal, confidence, quote: claim } = asObject(rawAttr)
    const quote = verbatimQuote(userMessage, claim)
    if (typeof key !== 'string' || !ATTRIBUTE_DEFAULTS.has(key) || (signal !== 'positive' && signal !== 'negative')
      || !confidenceAt(confidence, 0.83) || !quote || attr.has(key)) continue
    attr.set(key, { key, signal, confidence, quote })
  }
  const signals = new Map<string, Signal>()
  const conditional = isConditionalRsvp(userMessage) ||
    (/\b(?:if|unless|provided that|as long as|depending on)\b/i.test(userMessage) &&
      /\b(?:go|going|come|coming|attend|make it|be there)\b/i.test(userMessage))
  for (const rawSignal of (Array.isArray(result.emojis) ? result.emojis.slice(0, 12) : [])) {
    const { emojiId, confidence, quote: claim } = asObject(rawSignal)
    const quote = verbatimQuote(userMessage, claim)
    const id = typeof emojiId === 'string' && /^\d+$/.test(emojiId) ? Number(emojiId) : emojiId
    const emoji = emojiTypes.find(e => e.id === id)
    if (!emoji || !confidenceAt(confidence, 0.67) || !quote) continue
    const slot = stateSlot(emoji.name)
    if (conditional && slot === "attendance") continue
    const current = signals.get(slot)
    if (!current || confidence > current.confidence) signals.set(slot, { emojiTypeId: emoji.id, name: emoji.name, confidence, quote })
  }
  for (const signal of explicitMessageSignals(userMessage, emojiTypes)) {
    const slot = stateSlot(signal.name)
    if (conditional && slot === "attendance") continue
    if (!signals.has(slot) && (signal.name !== "has_question" || signals.size === 0)) signals.set(slot, signal)
  }
  const relevance: Array<[string, number]> = []
  for (const [key, score] of Object.entries(asObject(result.viewerRelevance))) {
    if (relevance.length >= 8) break
    if (!ATTRIBUTE_DEFAULTS.has(key) || !confidenceAt(score, 0.3)) continue
    relevance.push([key, score])
  }
  return {
    attributes: [...attr.values()],
    signals: [...signals.values()],
    relevance,
    decisionQuote: result.decisionQuote,
    collapseQuote: result.collapseQuote,
    poll: groundedModelPoll(userMessage, result.poll),
  }
}

export async function enqueueMessageAnalysis(messageId: number, db: Prisma.TransactionClient = prisma) {
  if (!Number.isSafeInteger(messageId) || messageId <= 0) return
  await db.$executeRaw`
    INSERT INTO message_analysis_jobs (message_id)
    SELECT id FROM messages
    WHERE id = ${messageId} AND recipient_id IS NULL AND conversation_id IS NOT NULL
      AND content NOT LIKE '[AUTO_POLL:%'
    ON CONFLICT (message_id) DO NOTHING
  `
}

async function nextJob(lease: string) {
  const [job] = await prisma.$queryRaw<Job[]>`
    WITH next AS (
      SELECT message_id FROM message_analysis_jobs
      WHERE completed_at IS NULL AND failed_at IS NULL AND next_attempt_at <= now()
        AND (lease_until IS NULL OR lease_until < now())
      ORDER BY next_attempt_at, message_id
      LIMIT 1 FOR UPDATE SKIP LOCKED
    )
    UPDATE message_analysis_jobs job
    SET attempt = job.attempt + 1, lease_token = ${lease}::uuid, lease_until = now() + interval '4 minutes'
    FROM next WHERE job.message_id = next.message_id
    RETURNING job.message_id, job.attempt, job.analyzed_at, job.must_resolve, job.planner_sent_at
  `
  return job
}

async function settle(lease: string, job: Job, failure = false) {
  if (!failure) {
    await prisma.$executeRaw`UPDATE message_analysis_jobs
      SET completed_at = now(), lease_token = NULL, lease_until = NULL
      WHERE message_id = ${job.message_id} AND lease_token = ${lease}::uuid`
    return
  }
  const retry = new Date(Date.now() + (2 ** Math.min(job.attempt, 6)) * 15_000)
  await prisma.$executeRaw`UPDATE message_analysis_jobs
    SET failed_at = CASE WHEN attempt >= ${MAX_ATTEMPTS} THEN now() ELSE NULL END,
        next_attempt_at = ${retry}, lease_token = NULL, lease_until = NULL
    WHERE message_id = ${job.message_id} AND lease_token = ${lease}::uuid`
}

async function publicMessage(messageId: number) {
  const [message] = await prisma.$queryRaw<PublicMessage[]>`
    SELECT m.id, m.event_id, m.conversation_id, m.sender_id, u.name AS sender_name, m.content,
      (m.reply_to_id IS NOT NULL OR EXISTS (SELECT 1 FROM messages reply WHERE reply.reply_to_id = m.id)) AS has_reply
    FROM messages m
    JOIN users u ON u.id = m.sender_id
    JOIN conversations c ON c.id = m.conversation_id AND c.event_id = m.event_id
    WHERE m.id = ${messageId} AND m.recipient_id IS NULL AND m.content NOT LIKE '[AUTO_POLL:%'
  `
  return message
}

async function applyAnalysis(message: PublicMessage, lease: string,
  analysis: ReturnType<typeof normalizeMessageAnalysis>, important: boolean) {
  return prisma.$transaction(async tx => {
    // Rule updates and lease ownership advance atomically. A retry cannot double-count evidence.
    const [owned] = await tx.$queryRaw<{ message_id: number }[]>`
      SELECT message_id FROM message_analysis_jobs WHERE message_id = ${message.id}
        AND analyzed_at IS NULL AND lease_token = ${lease}::uuid
      FOR UPDATE
    `
    if (!owned) return false
    const [{ permitted } = { permitted: false }] = await tx.$queryRaw<{ permitted: boolean }[]>`
      SELECT recipient_id IS NULL AS permitted FROM messages WHERE id = ${message.id} FOR SHARE
    `
    if (!permitted) return false

    for (const attr of analysis.attributes.sort((a, b) => a.key.localeCompare(b.key))) {
      const prior = ATTRIBUTE_DEFAULTS.get(attr.key) ?? 0.5
      const confidence = attr.signal === 'negative' ? -attr.confidence : attr.confidence
      const start = Math.min(0.99, Math.max(0.01, prior + confidence * prior * (1 - prior)))
      await tx.$executeRaw`INSERT INTO user_attributes (user_id, key, score, updated_at)
        VALUES (${message.sender_id}, ${attr.key}, ${start}, now())
        ON CONFLICT (user_id, key) DO UPDATE SET updated_at = now(),
          score = greatest(0.01, least(0.99, user_attributes.score + ${confidence} * user_attributes.score * (1 - user_attributes.score)))`
      await tx.messageContextEvidence.create({ data: {
        messageId: message.id, attributeKey: attr.key, direction: attr.signal,
        confidence: attr.confidence, displayQuote: attr.quote,
      } })
    }
    for (const signal of analysis.signals.sort((a, b) => a.name.localeCompare(b.name))) {
      await tx.$executeRaw`INSERT INTO conversation_user_state
        (conversation_id, event_id, user_id, slot, emoji_type_id, message_id, confidence, display_quote)
        VALUES (${message.conversation_id}, ${message.event_id}, ${message.sender_id}, ${stateSlot(signal.name)}, ${signal.emojiTypeId},
          ${message.id}, ${signal.confidence}, ${signal.quote})
        ON CONFLICT (conversation_id, user_id, slot) DO UPDATE SET emoji_type_id = excluded.emoji_type_id,
          message_id = excluded.message_id, confidence = excluded.confidence, display_quote = excluded.display_quote
        WHERE excluded.message_id > conversation_user_state.message_id`
      await tx.messageContextEvidence.create({ data: {
        messageId: message.id, emojiTypeId: signal.emojiTypeId, confidence: signal.confidence, displayQuote: signal.quote,
      } })
    }
    for (const [attributeKey, score] of analysis.relevance) {
      await tx.messageViewerRelevance.upsert({ where: { messageId_attributeKey: { messageId: message.id, attributeKey } },
        create: { messageId: message.id, attributeKey, score }, update: { score } })
    }
    const summary = acknowledgmentSummary(message.content, analysis.collapseQuote, {
      hasReply: message.has_reply, mustResolve: important, hasPersistentSignal: analysis.attributes.length > 0, signals: analysis.signals,
    })
    if (summary) {
      const keys = analysis.relevance.filter(entry => entry[1] >= 0.65).map(entry => entry[0])
      // A verified trivial acknowledgment can be collapsed for people not in that conversation.
      // Keep it expanded for its author, participants, and viewers with a positively matching profile.
      await tx.$executeRaw`INSERT INTO message_presentation (event_id, message_id, viewer_id, hidden, hidden_summary)
        SELECT ${message.event_id}, ${message.id}, gm.user_id, true, ${summary}
        FROM group_members gm JOIN events e ON e.group_id = gm.group_id AND e.id = ${message.event_id}
        WHERE gm.user_id <> ${message.sender_id}
          AND NOT EXISTS(SELECT 1 FROM messages child WHERE child.reply_to_id = ${message.id})
          AND NOT EXISTS (SELECT 1 FROM messages participation
            WHERE participation.event_id = ${message.event_id} AND participation.conversation_id = ${message.conversation_id}
              AND participation.sender_id = gm.user_id AND participation.recipient_id IS NULL)
          AND NOT EXISTS (SELECT 1 FROM user_attributes a WHERE a.user_id = gm.user_id AND a.score >= 0.75
            AND a.key = ANY(${keys}::text[]))
        ON CONFLICT (message_id, viewer_id) DO NOTHING`

    }
    await tx.$executeRaw`UPDATE message_analysis_jobs SET analyzed_at = now(), must_resolve = ${important}
      WHERE message_id = ${message.id} AND lease_token = ${lease}::uuid`
    let pollId: number | undefined;
    if (analysis.poll) {
      await tx.$queryRaw`SELECT id FROM events WHERE id=${message.event_id} FOR UPDATE`;
      if (!await findOpenQuestionPoll(tx, message.event_id, analysis.poll.question)) {
        const poll = await writePoll({ ...analysis.poll, eventId:message.event_id, userId:message.sender_id },tx);
        await tx.message.create({data:{eventId:message.event_id,senderId:message.sender_id,conversationId:message.conversation_id,
          content:`[AUTO_POLL:${poll.id}] ${poll.question}` }});
        pollId=poll.id;
      }
    }
    return { pollId }
  })
}

export async function runOneMessageAnalysis(deps: Dependencies = defaults) {
  const lease = randomUUID()
  const job = await nextJob(lease)
  if (!job) return false
  let message: PublicMessage | undefined
  let stage = 'load'
  try {
    message = await publicMessage(job.message_id)
    if (!message) { await settle(lease, job); return true }
    let important = job.must_resolve
    let priorityAlreadyScheduled = false
    if (!job.analyzed_at) {
      // Repeated ordinary scheduling is idempotent; quiet-window work can continue during model outages.
      const rsvpPriority = isRsvpReviewRelevant(message.content)
      const plannerScheduled = await deps.schedulePlanner(message.event_id, message.conversation_id, message.id, rsvpPriority)
        .then(() => true, () => false)
      priorityAlreadyScheduled = rsvpPriority && plannerScheduled
      stage = 'classify'
      const [emojiTypes, memory] = await Promise.all([
        prisma.emojiType.findMany({ orderBy: { id: 'asc' } }),
        deps.memory({ conversationId: message.conversation_id, eventId: message.event_id, query: message.content.slice(0, 2200) })
          .catch(() => ({ current: '', retrieved: [] })),
      ])
      const raw = await deps.classify({ content: message.content, senderName: message.sender_name, emojiTypes, ...memory })
        .catch(error => {
          if (!explicitMessageSignals(message!.content, emojiTypes).length) throw error
          console.warn('[message-analysis] explicit signal fallback', { status: error instanceof OpenAI.APIError ? error.status : undefined })
          return {}
        })
      stage = 'persist'
      const analysis = normalizeMessageAnalysis(raw, message.content.slice(0, 2200), emojiTypes)
      important = rsvpPriority || mustResolve(message.content, analysis.signals, analysis.decisionQuote)
      const applied = await applyAnalysis(message, lease, analysis, important);
      if (!applied) return true
      if (applied.pollId !== undefined) contextBus.emit('poll_updated',{eventId:message.event_id,pollId:applied.pollId})
      contextBus.emit('context_updated', { eventId: message.event_id, userId: message.sender_id })
      if (!plannerScheduled && !important) {
        stage = 'planner'
        await deps.schedulePlanner(message.event_id, message.conversation_id, message.id, false)
      }
    }
    stage = 'planner'
    if (!job.planner_sent_at) {
      if ((important && !priorityAlreadyScheduled) || job.analyzed_at) await deps.schedulePlanner(message.event_id, message.conversation_id, message.id, important)
      await prisma.$executeRaw`UPDATE message_analysis_jobs SET planner_sent_at = now()
        WHERE message_id = ${message.id} AND lease_token = ${lease}::uuid`
    }
    await settle(lease, job)
  } catch (error) {
    // Avoid leaking chat, model output, credentials or full database errors to shared logs.
    console.warn('[message-analysis] retry or terminal failure', {
      id: job.message_id, attempt: job.attempt, stage,
      status: error instanceof OpenAI.APIError ? error.status : undefined,
      code: error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' && /^P\d{4}$/.test(error.code)
        ? error.code : undefined,
    })
    // A model outage should not make the planner permanently miss normal activity.
    if (message && job.attempt >= MAX_ATTEMPTS && !job.planner_sent_at) {
      await deps.schedulePlanner(message.event_id, message.conversation_id, message.id, false).catch(() => {})
    }
    await settle(lease, job, true)
  }
  return true
}

export function startMessageAnalysisWorker() {
  let active = false
  let stopped = false
  const tick = async () => {
    if (active || stopped) return
    active = true
    try {
      for (let index = 0; index < 6 && !stopped; index += 1) {
        if (!await runOneMessageAnalysis()) break
      }
    } catch { console.warn('[message-analysis] worker tick failed') }
    finally { active = false }
  }
  const timer = setInterval(() => void tick(), 2500)
  timer.unref()
  void tick()
  return () => { stopped = true; clearInterval(timer) }
}

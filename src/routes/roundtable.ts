import { Prisma } from '@prisma/client'
import type { FastifyInstance } from 'fastify'
import { prisma } from '../lib/prisma.js'
import { getDemoGroupId, getOptionalViewer, isGroupMember } from '../lib/chatAccess.js'
import { explicitMessageSignals, stateSlot, viewerSignalWeight } from '../lib/messageSignals.js'

const HALF_LIFE_HOURS = 24
const MAX_EMOJIS = 4

type Evidence = {
  user_id: number; emoji_type_id: number; name: string; confidence: number
  display_quote: string; created_at: Date; slot: string; message_id: number; overridden: boolean
}

function recencyWeight(createdAt: Date) {
  const age = Math.max(0, Date.now() - createdAt.getTime()) / 3_600_000
  return 2 ** (-age / HALF_LIFE_HOURS)
}

export async function roundtableRoutes(app: FastifyInstance) {
  app.get('/roundtable', async (request, reply) => {
    const input = request.query as { eventId?: string; groupId?: string }
    if (!input.eventId && !input.groupId) {
      return reply.status(400).send({ error: 'eventId or groupId required' })
    }

    let eid: number | null = null
    let gid: number
    if (input.eventId) {
      eid = Number(input.eventId)
      if (!Number.isSafeInteger(eid) || eid <= 0) return reply.status(400).send({ error: 'Invalid eventId' })
      const event = await prisma.event.findUnique({ where: { id: eid }, select: { groupId: true } })
      if (!event) return reply.status(404).send({ error: 'Event not found' })
      gid = event.groupId
    } else {
      gid = Number(input.groupId)
      if (!Number.isSafeInteger(gid) || gid <= 0) return reply.status(400).send({ error: 'Invalid groupId' })
    }

    const viewer = await getOptionalViewer(request)
    const memberViewer = viewer !== undefined && await isGroupMember(gid, viewer) ? viewer : undefined
    if (memberViewer === undefined && await getDemoGroupId() !== gid) {
      return reply.status(viewer === undefined ? 401 : 403).send({ error: 'Chat membership required' })
    }

    const scope = eid == null ? Prisma.sql`e.group_id = ${gid}` : Prisma.sql`e.id = ${eid}`
    const visible = memberViewer === undefined ? Prisma.empty : Prisma.sql`AND NOT EXISTS (
      SELECT 1 FROM message_presentation p WHERE p.event_id = m.event_id AND p.message_id = m.id
        AND p.viewer_id = ${memberViewer} AND p.hidden
    )`
    const [members, stored, profile, promotedMessages, recent, types] = await Promise.all([
      prisma.groupMember.findMany({ where: { groupId: gid }, include: { user: { select: { id: true, name: true } } } }),
      prisma.$queryRaw<Evidence[]>`
        WITH current_state AS (
          SELECT s.user_id, s.emoji_type_id, t.name, s.confidence, s.display_quote,
            m.created_at, s.slot, m.id AS message_id, FALSE AS overridden
          FROM conversation_user_state s
          JOIN messages m ON m.id = s.message_id AND m.event_id = s.event_id
          JOIN events e ON e.id = m.event_id
          JOIN emoji_types t ON t.id = s.emoji_type_id
          WHERE ${scope} AND m.recipient_id IS NULL ${visible}
          UNION ALL
          SELECT m.sender_id, x.emoji_type_id, t.name, x.confidence,
            coalesce(nullif(trim(x.display_quote), ''), left(trim(m.content), 100)),
            m.created_at, CASE WHEN t.name IN ('coming','not_coming','maybe') THEN 'attendance' ELSE t.name END,
            m.id, FALSE
          FROM message_context_evidence x
          JOIN messages m ON m.id = x.message_id
          JOIN events e ON e.id = m.event_id
          JOIN emoji_types t ON t.id = x.emoji_type_id
          WHERE ${scope} AND m.recipient_id IS NULL ${visible}
            AND (x.display_quote = 'Event Suggester' OR NOT EXISTS (
              SELECT 1 FROM message_analysis_jobs j WHERE j.message_id = m.id AND j.analyzed_at IS NOT NULL
            ))
          UNION ALL
          SELECT o.user_id, o.emoji_type_id, t.name, 0.99,
            left(trim(m.content), 100), o.assigned_at, o.slot, m.id, TRUE
          FROM planner_signal_overrides o
          JOIN messages m ON m.id=o.message_id AND m.event_id=o.event_id AND m.sender_id=o.user_id
          JOIN events e ON e.id=m.event_id
          JOIN emoji_types t ON t.id=o.emoji_type_id
          WHERE ${scope} AND m.recipient_id IS NULL ${visible}
        )
        SELECT DISTINCT ON (user_id, slot) user_id, emoji_type_id, name, confidence, display_quote, created_at, slot, message_id, overridden
        FROM current_state ORDER BY user_id, slot, overridden DESC, created_at DESC, message_id DESC, confidence DESC`,
      memberViewer === undefined
        ? Promise.resolve([])
        : prisma.userAttribute.findMany({ where: { userId: memberViewer }, select: { key: true, score: true } }),
      prisma.$queryRaw<{ id: number; senderId: number; senderName: string; content: string }[]>`
        SELECT m.id,m.sender_id AS "senderId",u.name AS "senderName",left(m.content, 280) AS content
        FROM planner_message_state ps
        JOIN messages m ON m.id = ps.message_id AND m.event_id = ps.event_id
        JOIN events e ON e.id = m.event_id
        JOIN users u ON u.id = m.sender_id
        WHERE ${scope} AND ps.promoted AND m.recipient_id IS NULL ${visible}
        ORDER BY m.created_at DESC, m.id DESC LIMIT 8`,
      // Recover explicit signals on read, even when the provider rejected the message
      // before any emoji was stored. Limit work and apply the same visibility filters.
      prisma.$queryRaw<{id: number; sender_id: number; created_at: Date; content: string}[]>`
        SELECT id, sender_id, created_at, content FROM (
          SELECT m.id, m.sender_id, m.created_at, left(m.content, 101) AS content,
            row_number() OVER (PARTITION BY m.sender_id ORDER BY m.created_at DESC, m.id DESC) AS sequence
          FROM messages m JOIN events e ON e.id = m.event_id
          WHERE ${scope} AND m.recipient_id IS NULL AND m.content NOT LIKE '[AUTO_POLL:%'
            AND char_length(m.content) <= 101 ${visible}
        ) AS recent_signals WHERE sequence <= 40
        ORDER BY created_at DESC, id DESC LIMIT 600`,
      prisma.emojiType.findMany({ select: { id: true, name: true } }),
    ])
    const best = new Map(stored.map(row => [`${row.user_id}:${row.slot}`, row]));
    for (const message of recent) {
      for (const signal of explicitMessageSignals(message.content, types)) {
        const slot = stateSlot(signal.name);
        const key = `${message.sender_id}:${slot}`;
        const previous = best.get(key);
        if (previous?.overridden || (previous && (
          previous.created_at > message.created_at ||
          (previous.created_at.getTime() === message.created_at.getTime() && previous.message_id >= message.id)
        ))) continue;
        best.set(key, {
          user_id: message.sender_id, emoji_type_id: signal.emojiTypeId, name: signal.name,
          confidence: signal.confidence, display_quote: signal.quote, created_at: message.created_at,
          slot, message_id: message.id, overridden: false,
        });
      }
    }
    const evidence = [...best.values()];
    const attrs = new Map(profile.map(a => [a.key, a.score]))
    const now = new Set(evidence.filter(r => r.user_id === memberViewer && recencyWeight(r.created_at) > 0.5).map(r => r.name))
    const grouped = new Map<number, Evidence[]>()
    for (const row of evidence) {
      const current = grouped.get(row.user_id) ?? []
      current.push(row)
      grouped.set(row.user_id, current)
    }

    return { promotedMessages, members: members.map(member => ({
      userId: member.user.id,
      name: member.user.name,
      emojis: (grouped.get(member.user.id) ?? [])
        .map(row => {
          const relevance = viewerSignalWeight(row.name, attrs, now)
          const freshness = row.slot === 'attendance' ? 1 : recencyWeight(row.created_at)
          return {
            emojiId: row.emoji_type_id,
            score: Math.min(0.99, row.confidence * freshness),
            rank: row.confidence * freshness * relevance,
            attendance: row.slot === 'attendance',
            visible: relevance >= 0.5 || member.user.id === memberViewer,
            topQuotes: row.display_quote ? [row.display_quote] : [],
          }
        })
        .filter(r => r.visible && r.score > 0.05)
        .sort((a, b) => Number(b.attendance) - Number(a.attendance) || b.rank - a.rank)
        .slice(0, MAX_EMOJIS)
        .map(({ emojiId, score, topQuotes }) => ({ emojiId, score, topQuotes })),
    })) }
  })

  app.get('/emoji-types', async () => {
    return prisma.emojiType.findMany({ select: { id: true, name: true, emoji: true } })
  })

  app.get('/attributes', { preHandler: [app.authenticate] }, async (request, reply) => {
    const { userId } = request.query as { userId?: string }
    const viewerId = request.user.userId
    if (userId !== undefined && Number(userId) !== viewerId) {
      return reply.status(403).send({ error: 'You can only view your own attributes' })
    }
    const attributes = await prisma.userAttribute.findMany({
      where: { userId: viewerId },
      select: { key: true, score: true },
    })
    return { attributes }
  })
}

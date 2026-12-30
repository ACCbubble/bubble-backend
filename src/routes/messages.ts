import { questionPoll, findOpenQuestionPoll } from "../lib/automaticPolls.js";
import { writePoll } from "../lib/pollWorkflows.js";

import { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { Prisma } from "@prisma/client";
import { getDemoGroupId, getOptionalViewer, isGroupMember } from "../lib/chatAccess.js";
import { enqueueMessageAnalysis } from "../lib/messageAnalysisQueue.js";
import { prisma } from "../lib/prisma.js";
import { contextBus } from "../lib/contextBroadcast.js";
import { formatPollState } from "../lib/polls.js";
import {
  ConversationError,
  createMessageWithConversation,
} from "../lib/conversations.js";

function parsePollMessageId(content: string): number | null {
  const match = content.match(/^\[AUTO_POLL:(\d+)\]/);
  if (!match) return null;
  return Number(match[1]);
}

async function getPrimaryEvent(groupId: number): Promise<{ id: number; groupId: number } | null> {
  return prisma.event.findFirst({
    where: { groupId },
    orderBy: { createdAt: "asc" },
    select: { id: true, groupId: true },
  });
}

async function getEventById(eventId: number): Promise<{ id: number; groupId: number } | null> {
  return prisma.event.findUnique({
    where: { id: eventId },
    select: { id: true, groupId: true },
  });
}

async function buildPollMessageMap(input: {
  pollIds: number[];
  viewerUserId?: number;
}) {
  if (input.pollIds.length === 0) return new Map<number, ReturnType<typeof formatPollState>>();

  const polls = await prisma.polls.findMany({
    where: { id: { in: input.pollIds } },
    include: {
      options: {
        include: {
          votes: true,
        },
      },
    },
  });

  return new Map(
    polls.map((poll) => [poll.id, formatPollState(poll, input.viewerUserId)]),
  );
}

async function fetchFeedMessagesByEvent(eventId: number) {
  return prisma.message.findMany({
    where: { eventId, recipientId: null },
    orderBy: { createdAt: "desc" },
    include: {
      sender: { select: { id: true, name: true } },
      viewerRelevance: true,
      contextEvidence: {
        where: { emojiTypeId: { not: null } },
        include: { emojiType: { select: { id: true, name: true, emoji: true } } },
      },
    },
  });
}

async function fetchFeedMessagesByGroup(groupId: number) {
  return prisma.message.findMany({
    where: { event: { groupId }, recipientId: null },
    orderBy: { createdAt: "desc" },
    include: {
      sender: { select: { id: true, name: true } },
      viewerRelevance: true,
      contextEvidence: {
        where: { emojiTypeId: { not: null } },
        include: { emojiType: { select: { id: true, name: true, emoji: true } } },
      },
    },
  });
}

type FeedMessage = Awaited<ReturnType<typeof fetchFeedMessagesByEvent>>[number];

async function enrichFeedMessages(messages: FeedMessage[], viewerUserId?: number) {
  const pollIds = messages
    .map((message) => parsePollMessageId(message.content))
    .filter((pollId): pollId is number => Number.isInteger(pollId));

  const pollById = await buildPollMessageMap({ pollIds, viewerUserId });

  return messages.map((message) => {
    const pollId = parsePollMessageId(message.content);
    const poll = pollId ? pollById.get(pollId) : null;
    if (!poll || poll.eventId !== message.eventId) return message;

    return {
      ...message,
      isAutoPoll: true,
      poll,
    };
  });
}

function scoreFeedMessages(messages: Awaited<ReturnType<typeof enrichFeedMessages>>, attrMap: Record<string, number>, viewerName: string) {
  const LAMBDA = Math.LN2 / 48;

  function recency(createdAt: Date) {
    return Math.exp(-LAMBDA * (Date.now() - createdAt.getTime()) / 3_600_000);
  }

  const scored = messages.map((message) => {
    const contentLower = message.content.toLowerCase();
    let score = recency(message.createdAt) * 0.4;

    if (viewerName && (contentLower.includes(viewerName) || contentLower.includes(`@${viewerName}`))) {
      score += 2.0;
    }

    if (message.content.includes("?")) {
      score += 0.3;
    }

    // Polls the viewer has voted on rank high — they're engaged with it
    if ("poll" in message && message.poll) {
      const poll = message.poll as { isActive: boolean; viewerVoteOptionIds: number[] };
      if (poll.viewerVoteOptionIds.length > 0) {
        score += 2.5;
      } else if (poll.isActive) {
        // Active polls the viewer hasn't voted on yet are also surfaced prominently
        score += 1.0;
      }
    }

    for (const relevance of message.viewerRelevance) {
      const viewerScore = attrMap[relevance.attributeKey] ?? 0;
      score += viewerScore * relevance.score;
    }

    const { contextEvidence, viewerRelevance: _, ...rest } = message;
    const emojiSignals = contextEvidence
      .filter((evidence) => evidence.emojiType)
      .map((evidence) => ({
        emojiId: evidence.emojiType!.id,
        name: evidence.emojiType!.name,
        emoji: evidence.emojiType!.emoji,
        confidence: evidence.confidence,
      }));

    return { ...rest, relevanceScore: score, emojiSignals };
  });

  scored.sort((a, b) => b.relevanceScore - a.relevanceScore);
  return scored;
}

async function fetchTimeline(scope: { eventId: number } | { event: { groupId: number } }, viewer?: number) {
  const publicQuery = prisma.message.findMany({
    where: { ...scope, recipientId: null },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    include: { sender: { select: { id: true, name: true } } },
  });
  if (viewer === undefined) return publicQuery;
  const [publicMessages, privateMessages] = await Promise.all([publicQuery, prisma.privateMessage.findMany({
    where: { ...scope, OR: [{ recipientId: viewer }, { senderId: viewer }] },
    include: { sender: { select: { id: true, name: true } } },
  })]);
  return [...publicMessages, ...privateMessages]
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id - b.id);
}

async function applyPresentation<T extends { id: number; eventId: number; recipientId: number | null }>(
  messages: T[], viewer?: number,
): Promise<Array<T & { hidden?: boolean; hiddenSummary?: string | null }>> {
  if (viewer === undefined || messages.length === 0) return messages;
  const eventIds = [...new Set(messages.map(message => message.eventId))];
  const prefs = await prisma.$queryRaw<{message_id:number;hidden:boolean;hidden_summary:string|null}[]>(
    Prisma.sql`SELECT p.message_id, p.hidden, p.hidden_summary
    FROM message_presentation p
    JOIN messages m ON m.id=p.message_id AND m.event_id=p.event_id
    WHERE p.viewer_id=${viewer} AND p.event_id IN (${Prisma.join(eventIds)})
      AND m.recipient_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM messages r WHERE r.reply_to_id=m.id AND r.recipient_id IS NULL)`,
  );
  const byId = new Map(prefs.map(row => [row.message_id, row]));
  return messages.map(message => {
    const pref = byId.get(message.id);
    return pref ? { ...message, hidden: pref.hidden, hiddenSummary: pref.hidden_summary } : message;
  });
}

type TimelineMessage = Awaited<ReturnType<typeof fetchTimeline>>[number];

async function attachPolls(messages: TimelineMessage[], viewerUserId?: number) {
  const pollIds = messages
    .map((message) => message.recipientId === null ? parsePollMessageId(message.content) : null)
    .filter((id): id is number => Number.isInteger(id));

  const pollById = await buildPollMessageMap({ pollIds, viewerUserId });

  return messages.map((message) => {
    const pollId = message.recipientId === null ? parsePollMessageId(message.content) : null;
    const poll = pollId ? pollById.get(pollId) : null;
    if (!poll || poll.eventId !== message.eventId) return message;

    return {
      ...message,
      isAutoPoll: true,
      poll,
    };
  });
}

export async function messageRoutes(app: FastifyInstance) {
  const positiveId = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 2147483647;

  const sendMessage = (isPrivate: boolean) => async (request: FastifyRequest, reply: FastifyReply) => {
    const body = request.body as Record<string, unknown> | null;
    if (!body || typeof body !== "object") return reply.status(400).send({ error: "Invalid message" });
    const { eventId, groupId, senderId, content, replyToId, recipientId } = body;
    const viewer = request.user.userId;
    if (request.user.guest) {
      const sent = await prisma.message.count({ where: { senderId: viewer } });
      if (sent >= 80) return reply.status(429).send({ error: "This temporary demo has reached its message limit." });
    }
    if (senderId !== undefined && senderId !== viewer) {
      return reply.status(403).send({ error: "Sender does not match the signed-in user" });
    }
    if ((!positiveId(eventId) && !positiveId(groupId))
      || (eventId !== undefined && !positiveId(eventId))
      || (groupId !== undefined && !positiveId(groupId))
      || (replyToId !== undefined && !positiveId(replyToId))
      || typeof content !== "string" || !content.trim() || content.length > 4000) {
      return reply.status(400).send({ error: "Enter a message of up to 4,000 characters in a valid chat" });
    }
    if (isPrivate ? !positiveId(recipientId) || recipientId === viewer : recipientId !== undefined) {
      return reply.status(400).send({ error: isPrivate ? "Choose another group member" : "Use the private message endpoint" });
    }
    if (!isPrivate && parsePollMessageId(content.trim()) !== null) {
      return reply.status(400).send({ error: "Use the poll form to post a poll" });
    }
    try {
      const event = positiveId(eventId) ? await getEventById(eventId) : await getPrimaryEvent(groupId as number);
      if (!event) return reply.status(404).send({ error: "Chat not found" });
      if ((positiveId(groupId) && groupId !== event.groupId)
        || !await isGroupMember(event.groupId, viewer)) {
        return reply.status(403).send({ error: "You are not a member of this chat" });
      }
      if (isPrivate && !await isGroupMember(event.groupId, recipientId as number)) {
        return reply.status(400).send({ error: "Private recipient is not available in this chat" });
      }
      const draft = isPrivate ? null : questionPoll(content);
      let pollId: number | undefined;
      const message = await createMessageWithConversation({
        eventId: event.id,
        senderId: viewer,
        content: content.trim(),
        replyToId: replyToId as number | undefined,
        recipientId: isPrivate ? recipientId as number : undefined,
        afterCreate: isPrivate ? undefined : async (tx, id) => {
          await enqueueMessageAnalysis(id, tx);
          if (draft && !await findOpenQuestionPoll(tx, event.id, draft.question)) {
            const poll = await writePoll({ ...draft, eventId: event.id, userId: viewer }, tx);
            const source = await tx.message.findUniqueOrThrow({ where: { id }, select: { conversationId: true } });
            await tx.message.create({ data: {
              eventId: event.id, senderId: viewer, conversationId: source.conversationId,
              content: `[AUTO_POLL:${poll.id}] ${poll.question}`,
            } });
            pollId = poll.id;
          }
        },
      });
      // Private messages are delivered only by the authenticated timeline, never a public broadcast.
      if (!isPrivate) contextBus.emit("message_created", { eventId: event.id, message });
      if (pollId !== undefined) contextBus.emit("poll_updated", { eventId: event.id, pollId });
      return message;
    } catch (error) {
      if (error instanceof ConversationError) return reply.status(400).send({ error: error.message });
      request.log.error(error, "Message creation failed");
      return reply.status(500).send({ error: "Message could not be sent" });
    }
  };

  app.post("/messages", { preHandler: [app.authenticate] }, sendMessage(false));
  app.post("/messages/private", { preHandler: [app.authenticate] }, sendMessage(true));

  app.get("/events/:id/feed", { preHandler: [app.authenticate] }, async (request, reply) => {
    const eventId = Number((request.params as { id: string }).id);
    const { userId } = request.query as { userId?: string };
    const uid = request.user.userId;
    if (userId != null && Number(userId) !== uid) return reply.status(403).send({ error: "Wrong viewer" });
    const scope = await getEventById(eventId);
    if (!scope || !await isGroupMember(scope.groupId, uid)) return reply.status(403).send({ error: "Not a member" });
    const viewer = await prisma.user.findUnique({ where: { id: uid }, select: { name: true } });
    const viewerName = viewer?.name?.toLowerCase() ?? "";

    const attrs = await prisma.userAttribute.findMany({ where: { userId: uid } });
    const attrMap: Record<string, number> = {};
    for (const attr of attrs) attrMap[attr.key] = attr.score;

    const messages = await fetchFeedMessagesByEvent(eventId);
    const enriched = await enrichFeedMessages(messages, uid);
    return scoreFeedMessages(enriched, attrMap, viewerName);
  });

  app.get("/groups/:id/feed", { preHandler: [app.authenticate] }, async (request, reply) => {
    const groupId = Number((request.params as { id: string }).id);
    const { userId } = request.query as { userId?: string };
    const uid = request.user.userId;
    if (userId != null && Number(userId) !== uid) return reply.status(403).send({ error: "Wrong viewer" });
    if (!await isGroupMember(groupId, uid)) return reply.status(403).send({ error: "Not a member" });
    const viewer = await prisma.user.findUnique({ where: { id: uid }, select: { name: true } });
    const viewerName = viewer?.name?.toLowerCase() ?? "";

    const attrs = await prisma.userAttribute.findMany({ where: { userId: uid } });
    const attrMap: Record<string, number> = {};
    for (const attr of attrs) attrMap[attr.key] = attr.score;

    const messages = await fetchFeedMessagesByGroup(groupId);
    const enriched = await enrichFeedMessages(messages, uid);
    return scoreFeedMessages(enriched, attrMap, viewerName);
  });

  const readTimeline = (byEvent: boolean) => async (request: FastifyRequest, reply: FastifyReply) => {
    const id = Number((request.params as { id: string }).id);
    if (!positiveId(id)) return reply.status(400).send({ error: "Invalid chat" });
    try {
      const event = byEvent ? await getEventById(id) : null;
      if (byEvent && !event) return reply.status(404).send({ error: "Chat not found" });
      const groupId = event?.groupId ?? id;
      const candidate = await getOptionalViewer(request);
      const viewer = candidate !== undefined && await isGroupMember(groupId, candidate) ? candidate : undefined;
      if (viewer === undefined && (await getDemoGroupId()) !== groupId) {
        return reply.status(candidate === undefined ? 401 : 403).send({ error: "Not a member" });
      }
      reply.header("Cache-Control", "private, no-store");
      const messages = await fetchTimeline(byEvent ? { eventId: id } : { event: { groupId } }, viewer);
      return applyPresentation(await attachPolls(messages, viewer), viewer);
    } catch (error) {
      request.log.error(error, "Fetching messages failed");
      return reply.status(500).send({ error: "Fetching messages failed" });
    }
  };
  app.get("/events/:id/messages", readTimeline(true));
  app.get("/groups/:id/messages", readTimeline(false));
}

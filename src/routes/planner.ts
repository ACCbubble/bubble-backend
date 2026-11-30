import type { FastifyInstance } from "fastify";
import type { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { contextBus } from "../lib/contextBroadcast.js";
import { createMessageWithConversation } from "../lib/conversations.js";
import { createPollForEvent } from "../lib/pollWorkflows.js";
import { addChecklistDependency, ensureChecklist, getChecklist, writeChecklist } from "../lib/eventPlanner.js";

class BadAction extends Error {}
const id = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 2147483647 ? value : null;
const clean = (value: unknown, max: number): string | null =>
  typeof value === "string" && value.trim() && value.length <= max ? value.trim() : null;

async function member(eventId: number, userId: number) {
  const [row] = await prisma.$queryRaw<{ groupId: number; role: string; isCreator: boolean }[]>`
    SELECT e.group_id AS "groupId", gm.role, e.creator_id=${userId} AS "isCreator"
    FROM events e JOIN group_members gm ON e.group_id=gm.group_id
    WHERE e.id=${eventId} AND gm.user_id=${userId}`;
  return row;
}

async function requirePublicMessage(eventId: number, messageId: number | null) {
  if (!messageId) throw new BadAction("A valid message ID is required.");
  const [row] = await prisma.$queryRaw<{ id: number; content: string; senderId: number }[]>`
    SELECT m.id,m.content,m.sender_id AS "senderId" FROM messages m WHERE m.event_id=${eventId} AND m.id=${messageId} AND m.recipient_id IS NULL`;
  if (!row) throw new BadAction("Choose a public message in this event.");
  return row;
}

async function targetMember(groupId: number, target: unknown) {
  const userId = id(target);
  if (!userId || !await prisma.groupMember.findUnique({ where: { userId_groupId: { userId, groupId } }, select: { id: true } })) {
    throw new BadAction("Choose a member of this group.");
  }
  return userId;
}

function raise(message: string): never { throw new BadAction(message); }

export async function plannerRoutes(app: FastifyInstance) {
  const auth = { preHandler: [app.authenticate] };

  app.get("/events/:id/planner", auth, async (request, reply) => {
    const eventId = id(Number((request.params as { id: string }).id));
    const userId = request.user.userId;
    if (!eventId) return reply.status(400).send({ error: "Invalid event ID." });
    if (!await member(eventId, userId)) return reply.status(403).send({ error: "Not a member of this event." });
    await ensureChecklist(eventId);
    const [items, opening, promotions] = await Promise.all([
      getChecklist(eventId),
      prisma.$queryRaw<{ messageId: number }[]>`SELECT p.message_id AS "messageId" FROM planner_opening_position p
        JOIN messages m ON m.id=p.message_id AND m.event_id=p.event_id
        WHERE p.event_id=${eventId} AND m.recipient_id IS NULL`,
      prisma.$queryRaw<{ messageId: number }[]>`SELECT p.message_id AS "messageId" FROM planner_message_state p
        JOIN messages m ON m.id=p.message_id AND m.event_id=p.event_id
        WHERE p.event_id=${eventId} AND p.promoted AND m.recipient_id IS NULL ORDER BY m.created_at DESC LIMIT 5`,
    ]);
    return { items, openAtMessageId: opening[0]?.messageId ?? null, promotedMessageIds: promotions.map(p => p.messageId) };
  });

  app.post("/events/:id/planner/actions", auth, async (request, reply) => {
    const eventId = id(Number((request.params as { id: string }).id));
    const userId = request.user.userId;
    if (!eventId) return reply.status(400).send({ error: "Invalid event ID." });
    const membership = await member(eventId, userId);
    if (!membership || !(membership.isCreator || ["admin", "owner"].includes(membership.role))) {
      return reply.status(403).send({ error: "Only event organizers may take planner actions." });
    }
    const body = request.body as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) return reply.status(400).send({ error: "Choose a planner action." });

    try {
      switch (body.type) {
        case "checklist": {
          const key = clean(body.key, 45);
          if (!key || !/^[a-z][a-z0-9_-]*$/.test(key)) raise("Choose a valid checklist key.");
          const status = body.status;
          if (status !== "open" && status !== "resolved") raise("Choose open or resolved.");
          const value = status === "resolved" ? clean(body.value, 200) : null;
          if (status === "resolved" && !value) raise("Explain what was decided.");
          const label = body.label === undefined ? undefined : clean(body.label, 100) ?? raise("Provide a short checklist label.");
          const evidenceMessageId = body.evidenceMessageId === undefined ? null : (await requirePublicMessage(eventId, id(body.evidenceMessageId))).id;
          const dependsOn = body.dependsOn === undefined ? [] : body.dependsOn;
          if (!Array.isArray(dependsOn) || dependsOn.length > 8 || dependsOn.some(key => typeof key !== "string")) raise("Choose valid checklist prerequisites.");
          await prisma.$transaction(async tx => {
            await tx.$queryRaw`SELECT id FROM events WHERE id=${eventId} FOR UPDATE`;
            await ensureChecklist(eventId, tx);
            const present = await getChecklist(eventId, tx);
            if (!present.some(item => item.key === key) && (!label || present.length >= 24)) raise("Add a checklist label or select an existing item.");
            await writeChecklist(tx, eventId, { key, status, value, evidenceMessageId }, label);
            for (const prerequisite of new Set(dependsOn as string[])) {
              if (!present.some(item => item.key === prerequisite) || !await addChecklistDependency(tx, eventId, prerequisite, key)) {
                raise("Checklist prerequisites must exist and cannot form a cycle.");
              }
            }
          });
          contextBus.emit("context_updated", { eventId, userId });
          return { ok: true };
        }
        case "event_fields": {
          const data: Prisma.EventUpdateInput = {};
          if (Object.hasOwn(body, "name")) data.name = clean(body.name, 160) ?? raise("Provide a short event name.");
          for (const [key, maximum] of [["location", 250], ["description", 1200]] as const) {
            if (Object.hasOwn(body, key)) data[key] = body[key] === null ? null : clean(body[key], maximum) ?? raise(`Invalid ${key}.`);
          }
          if (Object.hasOwn(body, "eventTime")) {
            const input = body.eventTime;
            if (input === null) data.eventTime = null;
            else {
              if (typeof input !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d.*(?:Z|[+-]\d\d:\d\d)$/.test(input)) raise("Use a date and time with a time zone.");
              const date = new Date(input);
              if (Number.isNaN(date.getTime())) raise("Use a valid event time.");
              data.eventTime = date;
            }
          }
          if (!Object.keys(data).length) raise("Choose an event field to update.");
          const event = await prisma.$transaction(async tx => {
            await tx.$queryRaw`SELECT id FROM events WHERE id=${eventId} FOR UPDATE`;
            await ensureChecklist(eventId, tx);
            const before = await tx.event.findUniqueOrThrow({ where: { id: eventId } });
            const updated = await tx.event.update({ where: { id: eventId }, data });
            if (updated.eventTime?.getTime() !== before.eventTime?.getTime()) {
              await writeChecklist(tx, eventId, { key: "time", status: updated.eventTime ? "resolved" : "open", value: updated.eventTime?.toISOString() ?? null, evidenceMessageId: null });
            }
            if (updated.name !== before.name) {
              await writeChecklist(tx, eventId, { key: "activity", status: "resolved", value: updated.name, evidenceMessageId: null });
            }
            return updated;
          });
          contextBus.emit("context_updated", { eventId, userId });
          return { ok: true, event };
        }
        case "poll": {
          const question = clean(body.question, 180) ?? raise("Provide a poll question.");
          if (!Array.isArray(body.options) || body.options.length < 2 || body.options.length > 6) raise("Use two to six poll choices.");
          const options = body.options.map(choice => clean(choice, 100) ?? raise("Use short poll choices."));
          if (new Set(options.map(option => option.toLowerCase())).size !== options.length) raise("Poll choices must be distinct.");
          const recentPoll = await prisma.polls.findFirst({ where: { event_id: eventId, user_id: userId, question, created_at: { gte: new Date(Date.now() - 60_000) } }, select: { id: true } });
          if (recentPoll) return { ok: true, pollId: recentPoll.id };
          const poll = await createPollForEvent({ eventId, userId, question, options: options.map(optionText => ({ optionText })), isAutoPoll: false });
          return { ok: true, pollId: poll.pollId };
        }
        case "private_mention": {
          const recipientId = await targetMember(membership.groupId, body.recipientId);
          if (recipientId === userId) raise("Choose another member.");
          const content = clean(body.content, 600) ?? raise("Write a short message.");
          const message = await createMessageWithConversation({ eventId, senderId: userId, content, recipientId });
          contextBus.emit("message_created", { eventId, message });
          return { ok: true, messageId: message.id };
        }
        case "promote": {
          const { id: messageId } = await requirePublicMessage(eventId, id(body.messageId));
          if (typeof body.promoted !== "boolean") raise("Choose promote or remove.");
          await prisma.$executeRaw`INSERT INTO planner_message_state(event_id,message_id,promoted) VALUES(${eventId},${messageId},${body.promoted})
            ON CONFLICT(event_id,message_id) DO UPDATE SET promoted=EXCLUDED.promoted`;
          contextBus.emit("context_updated", { eventId, userId });
          return { ok: true };
        }
        case "roundtable_emoji": {
          const source = await requirePublicMessage(eventId, id(body.messageId));
          const emojiId = id(body.emojiTypeId) ?? raise("Choose a Round Table emoji.");
          const emoji = await prisma.emojiType.findUnique({ where: { id: emojiId }, select: { name: true } });
          if (!emoji || typeof body.show !== "boolean") raise("Choose a valid emoji and action.");
          await targetMember(membership.groupId, source.senderId);
          const slot = ["coming","not_coming","maybe"].includes(emoji.name) ? "attendance" : emoji.name;
          if (body.show) {
            await prisma.$executeRaw`INSERT INTO planner_signal_overrides(event_id,user_id,slot,emoji_type_id,message_id)
              VALUES(${eventId},${source.senderId},${slot},${emojiId},${source.id})
              ON CONFLICT(event_id,user_id,slot) DO UPDATE SET emoji_type_id=EXCLUDED.emoji_type_id,
              message_id=EXCLUDED.message_id,assigned_at=NOW(),automated=false,suppressed=false`;
          } else {
            await prisma.$executeRaw`DELETE FROM planner_signal_overrides WHERE event_id=${eventId}
              AND user_id=${source.senderId} AND slot=${slot} AND emoji_type_id=${emojiId}`;
          }
          contextBus.emit("context_updated", { eventId, userId: source.senderId });
          return { ok: true };
        }
        case "visibility": {
          const { id: messageId, content } = await requirePublicMessage(eventId, id(body.messageId));
          const viewerId = await targetMember(membership.groupId, body.viewerId);
          if (typeof body.hidden !== "boolean") raise("Choose hide or show.");
          const hiddenSummary = body.hidden ? (clean(body.summary, 160) ?? content.replace(/\s+/g, " ").slice(0, 100)) : null;
          await prisma.$executeRaw`INSERT INTO message_presentation(event_id,message_id,viewer_id,hidden,hidden_summary)
            VALUES(${eventId},${messageId},${viewerId},${body.hidden},${hiddenSummary})
            ON CONFLICT(message_id,viewer_id) DO UPDATE SET hidden=EXCLUDED.hidden,hidden_summary=EXCLUDED.hidden_summary`;
          contextBus.emit("context_updated", { eventId, userId: viewerId });
          return { ok: true };
        }
        case "opening_position": {
          if (body.messageId === null) {
            await prisma.$executeRaw`DELETE FROM planner_opening_position WHERE event_id=${eventId}`;
            contextBus.emit("context_updated", { eventId, userId });
            return { ok: true };
          }
          const { id: messageId } = await requirePublicMessage(eventId, id(body.messageId));
          await prisma.$executeRaw`INSERT INTO planner_opening_position(event_id,message_id) VALUES(${eventId},${messageId})
            ON CONFLICT(event_id) DO UPDATE SET message_id=EXCLUDED.message_id`;
          contextBus.emit("context_updated", { eventId, userId });
          return { ok: true };
        }
        default: return reply.status(400).send({ error: "Unknown planner action." });
      }
    } catch (error) {
      if (error instanceof BadAction) return reply.status(400).send({ error: error.message });
      request.log.error({ eventId, type: body.type }, "Planner action failed");
      return reply.status(500).send({ error: "The planner could not apply this action." });
    }
  });
}

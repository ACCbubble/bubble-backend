import { createSetupPolls } from "../lib/automaticPolls.js";
import { initializeEventPlanner } from "../lib/eventPlanner.js";
import { createMessageWithConversation } from "../lib/conversations.js";
import { FastifyInstance } from "fastify";
import { prisma } from "../lib/prisma.js";
import { analyzeEventSetup } from "../lib/context.js";
import { enqueueMessageAnalysis } from "../lib/messageAnalysisQueue.js";
import { getDemoGroupId, getOptionalViewer, isGroupMember } from "../lib/chatAccess.js";
import { contextBus } from "../lib/contextBroadcast.js";

export async function eventRoutes(app: FastifyInstance) {
  // GET /groups/:id/events — list events in a group (members only)
  app.get(
    "/groups/:id/events",
    { preHandler: [app.authenticate] },
    async (request, reply) => {
      const groupId = Number((request.params as { id: string }).id);
      const userId = request.user.userId;

      const membership = await prisma.groupMember.findUnique({
        where: { userId_groupId: { userId, groupId } },
      });
      if (!membership) return reply.status(403).send({ error: "Not a member" });

      return prisma.event.findMany({
        where: { groupId },
        orderBy: { createdAt: "desc" },
      });
    }
  );

  // POST /groups/:id/events — create event in a group
  app.post(
    "/groups/:id/events",
    { preHandler: [app.authenticate] },
    async (request, reply) => {
      const groupId = Number((request.params as { id: string }).id);
      const creatorId = request.user.userId;
      if (request.user.guest && await prisma.event.count({ where: { creatorId } }) >= 3) return reply.status(429).send({ error: "Temporary demos can create up to three events." });
      const { name, location, eventTime, description, initialMessage } = request.body as {
        name: string;
        location?: string;
        eventTime?: string;
        description?: string;
        initialMessage?: string;
      };

      const membership = await prisma.groupMember.findUnique({
        where: { userId_groupId: { userId: creatorId, groupId } },
      });
      if (!membership) return reply.status(403).send({ error: "Not a member" });

      try {
        const msgTrimmed = initialMessage?.trim() ?? "";
        if (msgTrimmed.startsWith("[AUTO_POLL:")) return reply.status(400).send({ error: "Use ordinary text for the opening message" });

        // Analyze the initial message via GPT to extract event fields and generate polls
        let setupAnalysis = null;
        if (msgTrimmed) {
          try {
            const group = await prisma.group.findUnique({ where: { id: groupId }, select: { name: true } });
            setupAnalysis = await analyzeEventSetup({
              groupName: group?.name ?? name,
              initialMessage: msgTrimmed,
            });
          } catch {
            // GPT failure is non-fatal — event still gets created
          }
        }

        const finalName = name || setupAnalysis?.extracted.name || "New Event";
        const resolvedLocation = location ?? setupAnalysis?.extracted.location ?? undefined;
        const resolvedEventTime = eventTime ?? setupAnalysis?.extracted.eventTime ?? undefined;
        const resolvedDescription = description ?? setupAnalysis?.extracted.description ?? undefined;

        const event = await prisma.event.create({
          data: {
            groupId,
            creatorId,
            name: finalName,
            ...(resolvedLocation !== undefined && { location: resolvedLocation }),
            ...(resolvedEventTime !== undefined && { eventTime: resolvedEventTime ? new Date(resolvedEventTime) : null }),
            ...(resolvedDescription !== undefined && { description: resolvedDescription }),
          },
        });

        await initializeEventPlanner(event.id);

        // Create the initial message and mark the creator as "coming"
        if (msgTrimmed) {
          const message = await createMessageWithConversation({
            eventId: event.id, senderId: creatorId, content: msgTrimmed,
            afterCreate: async (tx, id) => { await enqueueMessageAnalysis(id, tx); },
          });
          contextBus.emit("message_created", { eventId: event.id, message });

          // Give the creator a "coming" signal automatically
          const comingEmoji = await prisma.emojiType.findUnique({ where: { name: "coming" } });
          if (comingEmoji) {
            await prisma.messageContextEvidence.create({
              data: {
                messageId: message.id,
                emojiTypeId: comingEmoji.id,
                confidence: 0.95,
                displayQuote: "Event Suggester",
              },
            });
          }
        }

        await createSetupPolls({ event, userId: creatorId, setup: setupAnalysis, text: msgTrimmed });
        return event;
      } catch {
        reply.status(400).send({ error: "Event creation failed" });
      }
    }
  );

  app.get("/events/:id", async (request, reply) => {
    const id = Number((request.params as { id: string }).id);
    if (!Number.isInteger(id) || id <= 0) return reply.status(400).send({ error: "Invalid event" });
    const event = await prisma.event.findUnique({ where: { id } });
    if (!event) return reply.status(404).send({ error: "Event not found" });
    const viewer = await getOptionalViewer(request);
    if (!(viewer !== undefined && await isGroupMember(event.groupId, viewer))
      && (await getDemoGroupId()) !== event.groupId) {
      return reply.status(viewer === undefined ? 401 : 403).send({ error: "Not a member" });
    }
    return event;
  });

  // PATCH /events/:id — update event details
  app.patch(
    "/events/:id",
    { preHandler: [app.authenticate] },
    async (request, reply) => {
      return reply.status(403).send({ error: "Event details are managed by poll results" });
    }
  );
}

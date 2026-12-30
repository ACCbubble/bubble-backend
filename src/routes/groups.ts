import { createSetupPolls } from "../lib/automaticPolls.js";
import { initializeEventPlanner } from "../lib/eventPlanner.js";
import { createMessageWithConversation } from "../lib/conversations.js";
import { FastifyInstance } from "fastify";
import { prisma } from "../lib/prisma.js";
import { addUserToGroup } from "./groupMembers.js";
import { isGuestPhone } from "../lib/guestAccount.js";
import { analyzeEventSetup } from "../lib/context.js";
import { enqueueMessageAnalysis } from "../lib/messageAnalysisQueue.js";

async function groupView(groupId: number) {
  const group = await prisma.group.findUnique({
    where: { id: groupId },
    include: { events: { orderBy: { createdAt: "asc" }, take: 1 } },
  });
  if (!group) return null;

  const primaryEvent = group.events[0] ?? null;
  return {
    id: group.id,
    name: group.name,
    location: primaryEvent?.location ?? null,
    eventTime: primaryEvent?.eventTime ?? null,
    description: primaryEvent?.description ?? null,
  };
}

export async function groupRoutes(app: FastifyInstance) {
  app.post(
    "/groups",
    { preHandler: [app.authenticate] },
    async (request, reply) => {
      const { name, initialMessage } = request.body as { name: string; initialMessage?: string };
      const creatorId = request.user.userId;
      if (request.user.guest) return reply.status(403).send({ error: "The temporary demo already has a group." });
      const trimmedName = name?.trim();
      const trimmedInitialMessage = initialMessage?.trim() ?? "";
      if (trimmedInitialMessage.startsWith("[AUTO_POLL:")) return reply.status(400).send({ error: "Use ordinary text for the opening message" });

      if (!trimmedName || trimmedName.toLowerCase() === "demo") {
        return reply.status(400).send({ error: "Group name is required" });
      }

      try {
        const setup = trimmedInitialMessage
          ? await analyzeEventSetup({ groupName: trimmedName, initialMessage: trimmedInitialMessage }).catch(() => null)
          : null;

        const group = await prisma.group.create({ data: { creatorId, name: trimmedName } });
        await addUserToGroup(creatorId, group.id, "owner");

        const event = await prisma.event.create({
          data: {
            groupId: group.id,
            creatorId,
            name: setup?.extracted.name ?? `${trimmedName} Plan`,
            location: setup?.extracted.location ?? null,
            eventTime: setup?.extracted.eventTime ? new Date(setup.extracted.eventTime) : null,
            description: setup?.extracted.description ?? null,
          },
        });

        await initializeEventPlanner(event.id);

        if (trimmedInitialMessage) {
          await createMessageWithConversation({
            eventId: event.id, senderId: creatorId, content: trimmedInitialMessage,
            afterCreate: async (tx, id) => { await enqueueMessageAnalysis(id, tx); },
          });
        }

        if (trimmedInitialMessage) {
          await createSetupPolls({ event, userId: creatorId, setup, text: trimmedInitialMessage });
        }
        return groupView(group.id);
      } catch {
        reply.status(400).send({ error: "Group creation failed" });
      }
    }
  );

  app.get("/groups", { preHandler: [app.authenticate] }, async (request) => {
    const userId = request.user.userId;
    const memberships = await prisma.groupMember.findMany({
      where: { userId },
      include: {
        group: {
          include: { events: { orderBy: { createdAt: "asc" }, take: 1 } },
        },
      },
    });

    return memberships.map((membership) => ({
      id: membership.group.id,
      name: membership.group.name,
      location: membership.group.events[0]?.location ?? null,
      eventTime: membership.group.events[0]?.eventTime ?? null,
      description: membership.group.events[0]?.description ?? null,
    }));
  });

  app.get(
    "/groups/:id",
    { preHandler: [app.authenticate] },
    async (request, reply) => {
      const id = Number((request.params as { id: string }).id);
      const userId = request.user.userId;

      const membership = await prisma.groupMember.findUnique({
        where: { userId_groupId: { userId, groupId: id } },
      });
      if (!membership) return reply.status(403).send({ error: "Not a member" });

      const view = await groupView(id);
      if (!view) return reply.status(404).send({ error: "Group not found" });
      return view;
    }
  );

  app.patch(
    "/groups/:id",
    { preHandler: [app.authenticate] },
    async (request, reply) => {
      const id = Number((request.params as { id: string }).id);
      const userId = request.user.userId;
      const { name, location, eventTime, description } = request.body as {
        name?: string;
        location?: string | null;
        eventTime?: string | null;
        description?: string | null;
      };
      const membership = await prisma.groupMember.findUnique({
        where: { userId_groupId: { userId, groupId: id } },
      });
      if (!membership || !["owner", "admin"].includes(membership.role)) {
        return reply.status(403).send({ error: "You cannot update this group" });
      }
      if (location !== undefined || eventTime !== undefined || description !== undefined) {
        return reply.status(403).send({ error: "Event details are managed by the planner or poll results" });
      }
      if (typeof name !== "string" || !name.trim() || name.trim().toLowerCase() === "demo") {
        return reply.status(400).send({ error: "Choose a valid group name" });
      }
      try {
        await prisma.group.update({ where: { id }, data: { name: name.trim() } });
        return groupView(id);
      } catch {
        reply.status(400).send({ error: "Update failed" });
      }
    }
  );

  app.post(
    "/groups/:id/invite",
    { preHandler: [app.authenticate] },
    async (request, reply) => {
      const groupId = Number((request.params as { id: string }).id);
      const { phone } = request.body as { phone: string };
      const requesterId = request.user.userId;
      if (request.user.guest || isGuestPhone(phone)) return reply.status(403).send({ error: "Guest groups cannot invite people." });

      const requesterMembership = await prisma.groupMember.findUnique({
        where: { userId_groupId: { userId: requesterId, groupId } },
      });
      if (!requesterMembership) {
        return reply.status(403).send({ error: "Not a member of this group" });
      }

      const user = await prisma.user.findUnique({ where: { phone } });
      if (!user) return reply.status(404).send({ error: "No user with that phone number" });

      try {
        const membership = await prisma.groupMember.upsert({
          where: { userId_groupId: { userId: user.id, groupId } },
          update: {},
          create: { userId: user.id, groupId, role: "member" },
        });
        return { success: true, membership, user: { id: user.id, name: user.name } };
      } catch {
        reply.status(400).send({ error: "Failed to add user to group" });
      }
    }
  );
}

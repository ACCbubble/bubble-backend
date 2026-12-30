import { FastifyInstance } from "fastify";
import { prisma } from "../lib/prisma.js";
import { isGuestPhone } from "../lib/guestAccount.js";

export async function addUserToGroup(
  userId: number,
  groupId: number,
  role: string = "owner"
) {
  return await prisma.groupMember.create({
    data: { userId, groupId, role },
  });
}

export async function groupMemberRoutes(app: FastifyInstance) {
  const profile = { user: { select: { id: true, name: true } } } as const;
  app.get("/groupMembers", { preHandler: [app.authenticate] }, async (request) => {
    return prisma.groupMember.findMany({
      where: { group: { members: { some: { userId: request.user.userId } } } },
      include: profile,
    });
  });

  app.post("/groups/:id/members", { preHandler: [app.authenticate] }, async (request, reply) => {
    const groupId = Number((request.params as { id: string }).id);
    const body = request.body as { userId?: unknown; role?: unknown } | null;
    if (!Number.isInteger(groupId) || groupId <= 0 || typeof body?.userId !== "number"
      || !Number.isInteger(body.userId) || body.userId <= 0
      || (body.role !== undefined && body.role !== "member")) {
      return reply.status(400).send({ error: "Valid group and member required" });
    }
    const target = await prisma.user.findUnique({ where: { id: body.userId }, select: { phone: true } });
    if (request.user.guest || !target || isGuestPhone(target.phone)) return reply.status(403).send({ error: "Guest groups cannot invite people." });
    const actor = await prisma.groupMember.findUnique({
      where: { userId_groupId: { userId: request.user.userId, groupId } },
      select: { role: true },
    });
    if (!actor || !["owner", "admin"].includes(actor.role)) {
      return reply.status(403).send({ error: "Only group owners or admins can add members here" });
    }
    try {
      return await prisma.groupMember.upsert({
        where: { userId_groupId: { userId: body.userId, groupId } },
        update: {},
        create: { userId: body.userId, groupId, role: "member" },
        include: profile,
      });
    } catch {
      return reply.status(400).send({ error: "Adding member failed" });
    }
  });

  app.get("/groups/:id/members", { preHandler: [app.authenticate] }, async (request, reply) => {
    const groupId = Number((request.params as { id: string }).id);
    if (!Number.isInteger(groupId) || groupId <= 0) return reply.status(400).send({ error: "Invalid group" });
    const member = await prisma.groupMember.findUnique({
      where: { userId_groupId: { userId: request.user.userId, groupId } }, select: { id: true },
    });
    if (!member) return reply.status(403).send({ error: "Not a member" });
    return prisma.groupMember.findMany({
      where: { groupId }, include: profile, orderBy: [{ user: { name: "asc" } }, { userId: "asc" }],
    });
  });
}

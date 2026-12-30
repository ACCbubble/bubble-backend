import type { FastifyInstance } from "fastify";
import crypto from "node:crypto";
import { prisma } from "../lib/prisma.js";
import { getOptionalViewer } from "../lib/chatAccess.js";
import { createGuestChat, GUEST_TTL_MS, isGuestPhone } from "../lib/guestAccount.js";

const recent = new Map<string, { count: number; until: number }>();
export async function guestRoutes(app: FastifyInstance) {
  app.post("/auth/guest", async (request, reply) => {
    const viewer = await getOptionalViewer(request);
    if (viewer) {
      const user = await prisma.user.findUnique({ where: { id: viewer } });
      if (user && !isGuestPhone(user.phone)) return reply.status(409).send({ error: "Sign out before starting a temporary demo." });
      if (user && isGuestPhone(user.phone) && Date.now() - user.createdAt.getTime() < GUEST_TTL_MS) {
        const group = await prisma.group.findFirst({ where: { creatorId: viewer }, include: { events: { take: 1, orderBy: { id: "asc" } } } });
        if (group?.events[0]) return { groupId: group.id, eventId: group.events[0].id };
      }
    }
    const now = Date.now();
    for (const [key, value] of recent) if (value.until < now) recent.delete(key);
    // Reverse-proxy visitors share an address; cap global session creation in the database too.
    const key = request.ip;
    const entry = recent.get(key) ?? { count: 0, until: now + 60_000 };
    if (entry.count >= 12 || (!recent.has(key) && recent.size >= 1000)) return reply.status(429).send({ error: "Too many demo requests. Try again shortly." });
    recent.set(key, { ...entry, count: entry.count + 1 });
    try {
      const timezone = (request.body as { timezone?: unknown } | null)?.timezone;
      const { user, groupId, eventId } = await createGuestChat(typeof timezone === "string" && timezone.length <= 100 ? timezone : undefined);
      const token = app.jwt.sign({ userId: user.id, name: user.name, jti: crypto.randomUUID(), guest: true }, { expiresIn: "4h" });
      const secure = process.env.NODE_ENV === "production";
      reply.setCookie("access_token", token, { httpOnly: true, path: "/", secure, sameSite: secure ? "none" : "strict", maxAge: GUEST_TTL_MS / 1000 })
        .clearCookie("refresh_token", { path: "/", secure, sameSite: secure ? "none" : "strict" });
      return { groupId, eventId };
    } catch (error) {
      request.log.error(error, "Unable to create guest chat");
      return reply.status(503).send({ error: "Demo unavailable. Please try again shortly." });
    }
  });
}

import Fastify, { FastifyRequest, FastifyReply } from "fastify";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import jwt from "@fastify/jwt";
import cookie from "@fastify/cookie";
import { WebSocketServer, WebSocket } from "ws";

import { healthRoutes } from "./routes/health.js";
import { userRoutes } from "./routes/users.js";
import { groupRoutes } from "./routes/groups.js";
import { groupMemberRoutes } from "./routes/groupMembers.js";
import { authRoutes } from "./routes/auth.js";
import { isRevoked } from "./lib/tokenRevocation.js";
import { messageRoutes } from "./routes/messages.js";
import { roundtableRoutes } from "./routes/roundtable.js";
import { eventRoutes } from "./routes/events.js";
import { prisma } from "./lib/prisma.js";
import { EMOJI_TYPE_SEEDS } from "./lib/context.js";
import { contextBus } from "./lib/contextBroadcast.js";
import { pollRoutes } from "./routes/polls.js";
import { demoRoutes } from "./routes/demo.js";
import { guestRoutes } from "./routes/guest.js";
import { plannerRoutes } from "./routes/planner.js";
import { startEventPlanner } from "./lib/eventPlanner.js";
import { startMessageAnalysisWorker } from "./lib/messageAnalysisQueue.js";
import { getDemoGroupId, isGroupMember } from "./lib/chatAccess.js";

const app = Fastify({ logger: true });

const allowedOrigins = (process.env.CORS_ORIGINS ?? "http://localhost:5173")
  .split(",")
  .map((o) => o.trim());

await app.register(cors, {
  origin: (origin, cb) => {
    if (!origin || allowedOrigins.includes(origin)) {
      cb(null, true);
    } else {
      cb(new Error("Not allowed by CORS"), false);
    }
  },
  credentials: true,
  methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
});
await app.register(helmet);
await app.register(cookie);
await app.register(jwt, {
  secret: process.env.JWT_SECRET ?? "dev-secret-change-in-production",
  cookie: { cookieName: "access_token", signed: false },
});

app.decorate(
  "authenticate",
  async function (request: FastifyRequest, reply: FastifyReply) {
    try {
      await request.jwtVerify();
      const { jti } = request.user as { jti?: string };
      if (jti && isRevoked(jti)) {
        return reply.status(401).send({ error: "Unauthorized" });
      }
    } catch {
      reply.status(401).send({ error: "Unauthorized" });
    }
  }
);

await app.register(authRoutes);
await app.register(healthRoutes);
await app.register(userRoutes);
await app.register(groupRoutes);
await app.register(groupMemberRoutes);
await app.register(eventRoutes);
await app.register(messageRoutes);
await app.register(roundtableRoutes);
await app.register(pollRoutes);
await app.register(demoRoutes);
await app.register(guestRoutes);
await app.register(plannerRoutes);

const stopPlanner = startEventPlanner(app.log);
const stopAnalysis = startMessageAnalysisWorker();
app.addHook("onClose", async () => { stopAnalysis(); stopPlanner(); });

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? "0.0.0.0";

try {
  await app.listen({ port, host });
} catch (error) {
  app.log.error(error);
  process.exit(1);
}

// Seed emoji types (upsert so safe to run every startup)
for (const seed of EMOJI_TYPE_SEEDS) {
  await prisma.emojiType.upsert({
    where: { name: seed.name },
    update: {},
    create: seed,
  });
}

// WebSocket server — clients connect to ws://host:3000/ws?eventId=X
const wss = new WebSocketServer({ server: app.server });
const connections = new Map<number, Set<WebSocket>>();

wss.on("connection", (ws, req) => {
  void (async () => {
    const origin = req.headers.origin;
    if (origin && !allowedOrigins.includes(origin)) return ws.close(1008, "Not available");
    const url = new URL(req.url ?? "/", "http://x");
    const eventId = Number(url.searchParams.get("eventId"));
    if (!Number.isInteger(eventId) || eventId <= 0 || eventId > 2147483647) {
      return ws.close(1008, "Not available");
    }
    const event = await prisma.event.findUnique({ where: { id: eventId }, select: { groupId: true } });
    if (!event) return ws.close(1008, "Not available");
    let member = false;
    const token = app.parseCookie(req.headers.cookie ?? "").access_token;
    if (token) {
      try {
        const actor = app.jwt.verify<{userId:number;jti?:string}>(token);
        member = !(actor.jti && isRevoked(actor.jti)) && await isGroupMember(event.groupId, actor.userId);
      } catch { /* a public demo socket can still connect */ }
    }
    if (!member && (await getDemoGroupId()) !== event.groupId) return ws.close(1008, "Not available");
    if (ws.readyState !== WebSocket.OPEN) return;
    const clients = connections.get(eventId) ?? new Set<WebSocket>();
    connections.set(eventId, clients);
    clients.add(ws);
    ws.on("close", () => { clients.delete(ws); if (clients.size === 0) connections.delete(eventId); });
  })().catch(() => ws.close(1011, "Chat unavailable"));
});

contextBus.on("context_updated", ({ eventId, userId }: { eventId: number; userId: number }) => {
  const payload = JSON.stringify({ type: "context_updated", eventId, userId });
  connections.get(eventId)?.forEach(ws => {
    if (ws.readyState === WebSocket.OPEN) ws.send(payload);
  });
});

contextBus.on("message_created", ({ eventId, message }: { eventId: number; message: {recipientId?: number | null} }) => {
  if (message.recipientId != null) return;
  const payload = JSON.stringify({ type: "new_message", message });
  connections.get(eventId)?.forEach(ws => {
    if (ws.readyState === WebSocket.OPEN) ws.send(payload);
  });
});

contextBus.on("poll_updated", ({ eventId, pollId }: { eventId: number | null; pollId: number }) => {
  if (!eventId) return;
  const payload = JSON.stringify({ type: "poll_updated", eventId, pollId });
  connections.get(eventId)?.forEach(ws => {
    if (ws.readyState === WebSocket.OPEN) ws.send(payload);
  });
});

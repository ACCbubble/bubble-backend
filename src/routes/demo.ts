import { demoOwnerPhone, getDemoGroupId } from "../lib/chatAccess.js";
import { FastifyInstance } from "fastify";
import bcrypt from "bcrypt";
import crypto from "crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { ATTRIBUTE_DEFS } from "../lib/context.js";
import { writePoll } from "../lib/pollWorkflows.js";
import { isGuestPhone } from "../lib/guestAccount.js";

const SALT_ROUNDS = 12;
const DEMO_MEMBER_LIMIT = 30;
const ACCESS_TOKEN_TTL = "15m";
const REFRESH_TOKEN_DAYS = 30;

function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

const isProd = process.env.NODE_ENV === "production";
const COOKIE_OPTS = {
  httpOnly: true,
  sameSite: isProd ? "none" : "strict",
  path: "/",
  secure: isProd,
} as const;

export async function demoRoutes(app: FastifyInstance) {
  // GET /demo — public endpoint returning the Demo event info for the demo screen
  app.get("/demo", async (_request, reply) => {
    const demoId = await getDemoGroupId();
    const group = demoId ? await prisma.group.findUnique({ where: { id: demoId } }) : null;
    if (!group) return reply.status(404).send({ error: "Demo not set up yet. Run: npx tsx prisma/demo-seed.ts" });

    const event = await prisma.event.findFirst({
      where: { groupId: group.id },
      orderBy: { createdAt: "asc" },
    });
    if (!event) return reply.status(404).send({ error: "Demo event not found" });

    return { groupId: group.id, eventId: event.id, eventName: event.name };
  });

  // POST /auth/demo-signup — register + auto-login + join Demo group in one step
  app.post("/auth/demo-signup", async (request, reply) => {
    const { name, phone, password } = request.body as {
      name: string;
      phone: string;
      password: string;
    };

    if (!name || !phone || !password || isGuestPhone(phone)) {
      return reply.status(400).send({ error: "name, phone, and password are required" });
    }

    const demoId = await getDemoGroupId();
    const demoGroup = demoId ? await prisma.group.findUnique({ where: { id: demoId } }) : null;
    if (!demoGroup) {
      return reply.status(404).send({ error: "Demo not set up yet. Run: npx tsx prisma/demo-seed.ts" });
    }

    const memberCount = await prisma.groupMember.count({ where: { groupId: demoGroup.id } });
    if (memberCount >= DEMO_MEMBER_LIMIT) {
      return reply.status(409).send({ error: `The demo is full (${DEMO_MEMBER_LIMIT} people max). Check back later!` });
    }

    const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);

    let user: Prisma.UserGetPayload<object>;
    try {
      user = await prisma.user.create({ data: { name, phone, passwordHash } });
      await prisma.userAttribute.createMany({
        data: ATTRIBUTE_DEFS.map((a) => ({ userId: user.id, key: a.key, score: a.defaultScore })),
        skipDuplicates: true,
      });
    } catch {
      return reply.status(409).send({ error: "Phone number already registered" });
    }

    // Add new user to the Demo group
    await prisma.groupMember.upsert({
      where: { userId_groupId: { userId: user.id, groupId: demoGroup.id } },
      update: {},
      create: { userId: user.id, groupId: demoGroup.id, role: "member" },
    });

    // Issue auth cookies (same flow as /auth/login)
    const accessToken = app.jwt.sign(
      { userId: user.id, name: user.name, jti: crypto.randomUUID() },
      { expiresIn: ACCESS_TOKEN_TTL }
    );
    const rawRefresh = crypto.randomBytes(40).toString("hex");
    await prisma.refreshToken.create({
      data: {
        userId: user.id,
        tokenHash: hashToken(rawRefresh),
        expiresAt: new Date(Date.now() + REFRESH_TOKEN_DAYS * 24 * 60 * 60 * 1000),
      },
    });

    reply
      .setCookie("access_token", accessToken, { ...COOKIE_OPTS, maxAge: 15 * 60 })
      .setCookie("refresh_token", rawRefresh, { ...COOKIE_OPTS, maxAge: REFRESH_TOKEN_DAYS * 24 * 60 * 60 });

    const event = await prisma.event.findFirst({
      where: { groupId: demoGroup.id },
      orderBy: { createdAt: "asc" },
    });

    return { id: user.id, name: user.name, groupId: demoGroup.id, eventId: event?.id ?? null };
  });

  // Reset only the public Demo. A full reset additionally removes group
  // memberships, never the underlying accounts. It requires an event-bound key.
  app.post("/demo/reset", async (request, reply) => {
    const header = request.headers["x-demo-secret"];
    const supplied = typeof header === "string" ? header : "";
    const regular = process.env.DEMO_RESET_SECRET;
    const onceHash = process.env.DEMO_RESET_ONCE_SHA256 ?? "";
    const onceEventId = Number(process.env.DEMO_RESET_ONCE_EVENT_ID);
    const mode = (request.query as { mode?: string }).mode;
    const full = mode === "full";
    const empty = full || mode === "empty";
    const secretMatches = (sha: string) => /^[a-f0-9]{64}$/.test(sha)
      && !!supplied
      && crypto.timingSafeEqual(Buffer.from(hashToken(supplied), "hex"), Buffer.from(sha, "hex"));
    const repeatable = !!regular && secretMatches(hashToken(regular));
    const oneTime = Number.isSafeInteger(onceEventId) && onceEventId > 0 && secretMatches(onceHash);
    if (!regular && !onceHash) return reply.status(503).send({ error: "Demo reset not configured" });
    if (full ? !oneTime : !repeatable && !oneTime) return reply.status(401).send({ error: "Invalid secret" });

    const demoId = await getDemoGroupId();
    if (!demoId) return reply.status(404).send({ error: "Demo group not found" });

    const initialMessage = "Thank you all so much for being a part of our Bubble team this semester and making it a memorable experience. We weren't always the best or most organized team but learning and failing and iterating together was what made this project and experience a success and rewarding. Thank you all again so much for just being here on this journey with us. We want to host one last bubble meetup this semester to thank you all and get you your T-shirts, and we thought the most fitting way to plan it would be no other way but on Bubble. - Colin and Andy";

    const result = await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM groups WHERE id = ${demoId} FOR UPDATE`;
      const group = await tx.group.findFirst({
        where: { id: demoId, name: "Demo", creator: { phone: demoOwnerPhone } },
        select: { id: true, creatorId: true },
      });
      if (!group) return null;

      const events = await tx.$queryRaw<{ id: number }[]>`
        SELECT id FROM events WHERE group_id = ${group.id}
        ORDER BY created_at, id FOR UPDATE`;
      if ((full || !repeatable) && events[0]?.id !== onceEventId) return { alreadyReset: true } as const;
      const eventIds = events.map(e => e.id);
      const polls = await tx.polls.findMany({ where: { event_id: { in: eventIds } }, select: { id: true } });
      const pollIds = polls.map(p => p.id);
      const options = await tx.options.findMany({ where: { poll_id: { in: pollIds } }, select: { id: true } });
      await tx.votes.deleteMany({ where: { OR: [
        { poll_id: { in: pollIds } }, { option_id: { in: options.map(o => o.id) } },
      ] } });
      await tx.options.deleteMany({ where: { poll_id: { in: pollIds } } });
      await tx.polls.deleteMany({ where: { id: { in: pollIds } } });
      await tx.event.deleteMany({ where: { groupId: group.id, id: { in: eventIds } } });

      const event = await tx.event.create({ data: {
        groupId: group.id,
        creatorId: group.creatorId,
        name: empty ? "Demo" : "Final Bubble Meetup",
        location: empty ? null : "The Rev at Northgate Rooftop",
        description: empty ? null : "Final Bubble Meeting",
      } });
      if (full) {
        const removed = await tx.groupMember.deleteMany({ where: { groupId: group.id } });
        const memberCount = await tx.groupMember.count({ where: { groupId: group.id } });
        if (memberCount !== 0) throw new Error("Demo membership reset incomplete");
        return { ok: true, groupId: group.id, eventId: event.id, removedMembers: removed.count, memberCount } as const;
      }
      if (empty) return { ok: true, groupId: group.id, eventId: event.id } as const;
      const conversation = await tx.conversation.create({ data: { eventId: event.id } });
      const common = { eventId: event.id, senderId: group.creatorId, conversationId: conversation.id };
      const message = await tx.message.create({ data: { ...common, content: initialMessage } });
      const comingEmoji = await tx.emojiType.findUnique({ where: { name: "coming" } });
      if (comingEmoji) {
        await tx.messageContextEvidence.create({ data: {
          messageId: message.id, emojiTypeId: comingEmoji.id, confidence: 0.95, displayQuote: "Event Suggester",
        } });
      }
      const poll = await writePoll({
        eventId: event.id, userId: group.creatorId, question: "When should we meet?",
        options: [], setupField: "eventTime", allowsSuggestions: true, isAutoPoll: true,
      }, tx);
      await tx.message.create({ data: { ...common, content: `[AUTO_POLL:${poll.id}] ${poll.question}` } });
      return { ok: true, groupId: group.id, eventId: event.id } as const;
    });

    if (!result) return reply.status(404).send({ error: "Demo group not found" });
    if ("alreadyReset" in result) return reply.status(409).send({ error: "Demo event already changed" });
    return result;
  });
}

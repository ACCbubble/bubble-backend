import crypto from "node:crypto";
import { prisma } from "./prisma.js";
import { ATTRIBUTE_DEFS } from "./context.js";
import { ensureChecklist } from "./eventPlanner.js";
import { writePoll } from "./pollWorkflows.js";

export const GUEST_TTL_MS = 4 * 60 * 60 * 1000;
export const GUEST_PHONE_PREFIX = "guest:";
export const isGuestPhone = (phone: string | undefined) => !!phone?.startsWith(GUEST_PHONE_PREFIX);

export async function createGuestChat(timezone = "America/Chicago") {
  // The visitor sees noon and 1 PM in their own time zone, even across DST.
  try { timezone = new Intl.DateTimeFormat("en-US", { timeZone: timezone }).resolvedOptions().timeZone; }
  catch { timezone = "America/Chicago"; }
  const key = crypto.randomUUID();
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(93704126)::text`;
    // Cleanup only disposable, expired sessions created by this feature.
    const expired = await tx.user.findMany({
      where: { phone: { startsWith: GUEST_PHONE_PREFIX, endsWith: ":you" }, createdAt: { lt: new Date(Date.now() - GUEST_TTL_MS) } },
      select: { id: true, phone: true }, take: 10,
    });
    for (const owner of expired) {
      const prefix = owner.phone.slice(0, -3);
      if (!/^guest:[0-9a-f-]{36}:$/.test(prefix)) continue;
      const members = await tx.user.findMany({ where: { phone: { startsWith: prefix } }, select: { id: true } });
      const ids = members.map(member => member.id);
      const groups = await tx.group.findMany({ where: { creatorId: owner.id }, select: { id: true, members: { select: { userId: true } } } });
      // Fail closed if any account outside this session has been added.
      if (groups.some(group => group.members.some(member => !ids.includes(member.userId)))) continue;
      const groupIds = groups.map(group => group.id);
      const events = await tx.event.findMany({ where: { groupId: { in: groupIds } }, select: { id: true } });
      const polls = await tx.polls.findMany({ where: { event_id: { in: events.map(event => event.id) } }, select: { id: true } });
      const pollIds = polls.map(poll => poll.id);
      const options = await tx.options.findMany({ where: { poll_id: { in: pollIds } }, select: { id: true } });
      await tx.votes.deleteMany({ where: { OR: [{ poll_id: { in: pollIds } }, { option_id: { in: options.map(option => option.id) } }] } });
      await tx.options.deleteMany({ where: { poll_id: { in: pollIds } } });
      await tx.polls.deleteMany({ where: { id: { in: pollIds } } });
      await tx.group.deleteMany({ where: { id: { in: groupIds }, creatorId: owner.id } });
      await tx.user.deleteMany({ where: { id: { in: ids }, phone: { startsWith: prefix } } });
    }
    const count = await tx.user.count({ where: { phone: { startsWith: GUEST_PHONE_PREFIX, endsWith: ":you" } } });
    if (count >= 100) throw new Error("Demo capacity reached");
    // No sign-in credentials for fixture accounts; the guest receives only a short-lived JWT.
    const users = await Promise.all(["You", "Colin", "Andy"].map(name => tx.user.create({
      data: { name, phone: `guest:${key}:${name.toLowerCase()}`, passwordHash: "guest-login-disabled" },
    })));
    const [you, colin, andy] = users;
    await tx.userAttribute.createMany({ data: users.flatMap(user => ATTRIBUTE_DEFS.map(a => ({ userId: user.id, key: a.key, score: a.defaultScore }))) });
    const group = await tx.group.create({ data: { creatorId: you.id, name: "Saturday Meetup" } });
    await tx.groupMember.createMany({ data: users.map(user => ({ groupId: group.id, userId: user.id, role: user.id === you.id ? "owner" : "member" })) });
    const event = await tx.event.create({ data: { groupId: group.id, creatorId: you.id, name: "Saturday Picnic", location: "Lake picnic area", description: "Picnic with friends. Vote on a time and help finish the plan." } });
    const conversation = await tx.conversation.create({ data: { eventId: event.id } });
    const common = { eventId: event.id, conversationId: conversation.id };
    const opening = await tx.message.create({ data: { ...common, senderId: colin.id, content: "Let's have a picnic by the lake on Saturday! I'll bring snacks, and I'm definitely coming." } });
    const offer = await tx.message.create({ data: { ...common, senderId: andy.id, content: "I'm in! I can bring drinks and give someone a ride.", replyToId: opening.id } });
    await tx.message.create({ data: { ...common, senderId: colin.id, content: "Let's vote on a time for Saturday." } });
    const [times] = await tx.$queryRaw<{ noon: Date; one: Date }[]>`
      WITH local_day AS (SELECT (now() AT TIME ZONE ${timezone})::date AS day),
      saturday AS (SELECT day + ((12 - extract(dow FROM day)::int) % 7 + 1) AS day FROM local_day)
      SELECT (day + time '12:00') AT TIME ZONE ${timezone} AS noon,
             (day + time '13:00') AT TIME ZONE ${timezone} AS one FROM saturday`;
    const poll = await writePoll({ eventId: event.id, userId: colin.id, question: "What time should we meet?", setupField: "eventTime",
      options: [times.noon, times.one].map(time => ({ optionText: time.toISOString(), optionValue: time.toISOString() })) }, tx);
    await tx.votes.createMany({ data: [{ user_id: colin.id, poll_id: poll.id, option_id: poll.options[0].id }, { user_id: andy.id, poll_id: poll.id, option_id: poll.options[1].id }] });
    await tx.message.create({ data: { ...common, senderId: colin.id, content: `[AUTO_POLL:${poll.id}] ${poll.question}` } });
    const badges = await tx.emojiType.findMany({ where: { name: { in: ["coming", "bringing_food", "bringing_drinks", "offering_ride"] } } });
    for (const [message, names] of [[opening, ["coming", "bringing_food"]], [offer, ["coming", "bringing_drinks", "offering_ride"]]] as const) {
      for (const name of names) {
        const badge = badges.find(b => b.name === name);
        if (badge) await tx.messageContextEvidence.create({ data: { messageId: message.id, emojiTypeId: badge.id, confidence: 0.95, displayQuote: message.content.slice(0, 120) } });
      }
    }
    await ensureChecklist(event.id, tx);
    await tx.$executeRaw`UPDATE planner_checklist SET status='resolved',value='Picnic by the lake',evidence_message_id=${opening.id} WHERE event_id=${event.id} AND key='activity'`;
    await tx.$executeRaw`INSERT INTO planner_checklist(event_id,key,label,status,value,evidence_message_id) VALUES (${event.id},'drinks','Who brings drinks?','resolved','Andy',${offer.id})`;
    await tx.$executeRaw`INSERT INTO planner_message_state(event_id,message_id,promoted) VALUES(${event.id},${opening.id},TRUE),(${event.id},${offer.id},TRUE)`;
    await tx.$executeRaw`INSERT INTO planner_opening_position(event_id,message_id) VALUES(${event.id},${opening.id})`;
    return { user: you, groupId: group.id, eventId: event.id };
  }, { timeout: 15000 });
}

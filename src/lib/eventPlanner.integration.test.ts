import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import Fastify from "fastify";
import { prisma } from "./prisma.js";
import { createMessageWithConversation } from "./conversations.js";
import { getChecklist, initializeEventPlanner, processEventPlannerQueueOnce, schedulePlannerForMessage } from "./eventPlanner.js";
import { plannerRoutes } from "../routes/planner.js";

const url = process.env.DATABASE_URL;
const enabled = process.env.BUBBLE_TEST_DATABASE === "1" && Boolean(url && new URL(url).pathname === "/bubble_test");

test("planner persists a checklist, guards actions, scopes private state and escalates durable work", { skip: !enabled }, async () => {
  const prefix = `planner-fixture-${Date.now()}-${process.pid}`;
  const [owner, viewer, outsider] = await Promise.all(["owner", "viewer", "out"].map(key => prisma.user.create({
    data: { name: key, phone: `${prefix}-${key}`, passwordHash: "test-only" },
  })));
  const app = Fastify();
  let viewerId = owner.id;
  app.decorate("authenticate", async request => { request.user = { userId: viewerId, name: "Fixture", jti: "local-fixture" }; });
  await app.register(plannerRoutes);
  const group = await prisma.group.create({ data: { name: prefix, creatorId: owner.id } });
  try {
    await prisma.groupMember.createMany({ data: [
      { groupId: group.id, userId: owner.id, role: "owner" }, { groupId: group.id, userId: viewer.id },
    ] });
    const event = await prisma.event.create({ data: { creatorId: owner.id, groupId: group.id, name: "Fixture" } });
    await initializeEventPlanner(event.id);
    assert.equal((await getChecklist(event.id)).length, 3);
    const path = `/events/${event.id}/planner`;
    const actions = async (body: Record<string, unknown>) => {
      const r = await app.inject({ method: "POST", url: path + "/actions", payload: body });
      assert.equal(r.statusCode, 200, r.body);
      return r.json();
    };
    const first = await createMessageWithConversation({ eventId: event.id, senderId: owner.id, content: "Meet at 6 PM." });
    assert.ok(first.conversationId);
    await schedulePlannerForMessage(event.id, first.conversationId, first.id);
    await schedulePlannerForMessage(event.id, first.conversationId, first.id);
    let [queued] = await prisma.$queryRaw<{ reason: string; generation: number; count: number }[]>`
      SELECT reason,generation,message_count AS count FROM planner_queue WHERE event_id=${event.id}`;
    assert.deepEqual(queued, { reason: "quiet", generation: 2, count: 1 });
    await schedulePlannerForMessage(event.id, first.conversationId, first.id, true);
    await schedulePlannerForMessage(event.id, first.conversationId, first.id, true);
    [queued] = await prisma.$queryRaw`SELECT reason,generation,message_count AS count FROM planner_queue WHERE event_id=${event.id}`;
    assert.deepEqual(queued, { reason: "must_resolve", generation: 3, count: 1 });

    // Real worker and OpenAI SDK, but the only model destination is this local fixture.
    const priorKey = process.env.OPENAI_API_KEY;
    const priorBase = process.env.OPENAI_BASE_URL;
    let seenProposalRequest = false;
    const mock = createServer(async (request, response) => {
      let body = "";
      for await (const part of request) body += String(part);
      response.setHeader("Content-Type", "application/json");
      if (request.url?.endsWith("/embeddings")) {
        const inputs = JSON.parse(body).input as string[];
        response.end(JSON.stringify({ data: inputs.map((_item, index) => ({ index, embedding: [1, 0] })) }));
        return;
      }
      seenProposalRequest = body.includes("Meet at 6 PM.");
      const content = JSON.stringify({ updates: [
        { key: "time", status: "resolved", value: "6 PM", quote: "Meet at 6 PM.", evidenceMessageId: first.id },
        { key: "activity", status: "resolved", value: "Camping", quote: "Go camping.", evidenceMessageId: first.id },
      ], actions: [
        {type:"promote", messageId:first.id, quote:first.content, show:true},
        {type:"opening_position", messageId:first.id, quote:first.content},
        {type:"promote", messageId:first.id, quote:"Made-up note about camping", show:true},
      ] });
      response.end(JSON.stringify({ choices: [{ message: { content, role: "assistant" } }] }));
    });
    const listening = once(mock, "listening");
    mock.listen(0, "127.0.0.1");
    await listening;
    try {
      const address = mock.address();
      assert.ok(address && typeof address !== "string");
      process.env.OPENAI_API_KEY = "local-fixture-only";
      process.env.OPENAI_BASE_URL = `http://127.0.0.1:${address.port}/v1`;
      await processEventPlannerQueueOnce();
      assert.equal(seenProposalRequest, true);
      const [autonomous] = await prisma.$queryRaw<{ promoted:boolean; opening:number }[]>`
        SELECT m.promoted, p.message_id AS opening FROM planner_message_state m
        JOIN planner_opening_position p ON p.event_id=m.event_id WHERE m.event_id=${event.id}`;
      assert.deepEqual(autonomous,{promoted:true,opening:first.id});
      const completed = await getChecklist(event.id);
      assert.equal(completed.find(row => row.key === "time")?.value, "6 PM");
      assert.equal(completed.find(row => row.key === "activity")?.status, "open");
      const [idle] = await prisma.$queryRaw<{ reason: string; locked: boolean }[]>`
        SELECT reason,(lease_until IS NOT NULL) AS locked FROM planner_queue WHERE event_id=${event.id}`;
      assert.deepEqual(idle, { reason: "stale", locked: false });
    } finally {
      mock.close();
      if (priorKey === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = priorKey;
      if (priorBase === undefined) delete process.env.OPENAI_BASE_URL; else process.env.OPENAI_BASE_URL = priorBase;
    }

    const coming = await prisma.emojiType.upsert({ where: { name: "coming" },
      create: { name: "coming", description: "Coming", emoji: "✅" }, update: {} });
    await actions({ type: "roundtable_emoji", messageId: first.id, emojiTypeId: coming.id, show: true });
    assert.equal((await prisma.$queryRaw<unknown[]>`SELECT * FROM planner_signal_overrides WHERE event_id=${event.id} AND slot='attendance'`).length, 1);
    await actions({ type: "checklist", key: "attendance", status: "resolved", value: "All coming" });
    await actions({ type: "event_fields", eventTime: "2026-12-12T18:00:00-06:00" });
    assert.equal((await prisma.$queryRaw<unknown[]>`SELECT * FROM planner_signal_overrides WHERE event_id=${event.id} AND slot='attendance'`).length, 0);
    const checklist = await getChecklist(event.id);
    assert.equal(checklist.find(row => row.key === "time")?.status, "resolved");
    assert.equal(checklist.find(row => row.key === "attendance")?.status, "open");
    await actions({ type: "checklist", key: "bring-food", label: "Who brings food?", status: "resolved", value: "Owner", dependsOn: ["attendance"] });
    await actions({ type: "checklist", key: "attendance", status: "resolved", value: "Two coming" });
    const reopened = await getChecklist(event.id);
    assert.equal(reopened.find(row => row.key === "bring-food")?.status, "open");
    await actions({ type: "promote", messageId: first.id, promoted: true });
    await actions({ type: "opening_position", messageId: first.id });
    await actions({ type: "visibility", messageId: first.id, viewerId: viewer.id, hidden: true });
    const [presentation] = await prisma.$queryRaw<{ hidden: boolean; summary: string }[]>`
      SELECT hidden,hidden_summary AS summary FROM message_presentation WHERE message_id=${first.id} AND viewer_id=${viewer.id}`;
    assert.deepEqual(presentation, { hidden: true, summary: "Meet at 6 PM." });
    const mention = await actions({ type: "private_mention", recipientId: viewer.id, content: "Can you bring snacks?" });
    const privateMessage = await prisma.privateMessage.findUniqueOrThrow({ where: { id: mention.messageId } });
    assert.equal(privateMessage.recipientId, viewer.id);
    await schedulePlannerForMessage(event.id, privateMessage.conversationId, privateMessage.id, true);
    const [count] = await prisma.$queryRaw<{ count: number }[]>`SELECT COUNT(*)::int AS count FROM planner_wake_signals WHERE event_id=${event.id}`;
    assert.equal(count.count, 2);
    const poll = await actions({ type: "poll", question: "Which snacks?", options: ["Fruit", "Crackers"] });
    assert.ok(poll.pollId > 0);

    viewerId = viewer.id;
    const state = await app.inject({ method: "GET", url: path });
    assert.equal(state.statusCode, 200);
    assert.equal(state.json().openAtMessageId, first.id);
    assert.deepEqual(state.json().promotedMessageIds, [first.id]);
    assert.ok(state.json().items.some((row: { key: string }) => row.key === "bring-food"));
    viewerId = outsider.id;
    assert.equal((await app.inject({ method: "GET", url: path })).statusCode, 403);
  } finally {
    await app.close();
    const polls = await prisma.polls.findMany({ where: { user_id: owner.id }, select: { id: true } });
    await prisma.options.deleteMany({ where: { poll_id: { in: polls.map(poll => poll.id) } } });
    await prisma.polls.deleteMany({ where: { user_id: owner.id } });
    await prisma.group.delete({ where: { id: group.id } });
    await prisma.user.deleteMany({ where: { id: { in: [owner.id, viewer.id, outsider.id] } } });
    await prisma.$disconnect();
  }
});

import test from "node:test";
import assert from "node:assert/strict";
import { prisma } from "./prisma.js";
import { createMessageWithConversation } from "./conversations.js";
import { questionPoll } from "./automaticPolls.js";
import { applyPlannerAutonomousActions } from "./plannerAutonomousActions.js";

const enabled = process.env.BUBBLE_TEST_DATABASE === "1" && (() => {
  try {
    const url = new URL(process.env.DATABASE_URL ?? "");
    return ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) && url.pathname === "/bubble_test";
  } catch { return false; }
})();

test("Agent 2 applies and deduplicates grounded actions in a real event transaction", { skip: !enabled }, async () => {
  const key = "agent2-fixture-" + Date.now() + "-" + process.pid;
  const owner = await prisma.user.create({ data: { name: "Owner", phone: key + "-owner", passwordHash: "local-only" } });
  const guest = await prisma.user.create({ data: { name: "Taylor", phone: key + "-guest", passwordHash: "local-only" } });
  const outsider = await prisma.user.create({ data: { name: "Outsider", phone: key + "-outside", passwordHash: "local-only" } });
  const group = await prisma.group.create({ data: { creatorId: owner.id, name: key } });
  try {
    await prisma.groupMember.createMany({ data: [{ groupId: group.id, userId: owner.id, role: "owner" }, { groupId: group.id, userId: guest.id }] });
    const event = await prisma.event.create({ data: { groupId: group.id, creatorId: owner.id, name: key } });
    const post = (content: string, senderId = owner.id) => createMessageWithConversation({ eventId: event.id, senderId, content });
    await prisma.emojiType.upsert({ where: { name: "bringing_food" }, create: { name: "bringing_food", emoji: "🍕", description: "Food" }, update: {} });
    const info = await post("The side entrance is the only one with parking.");
    const food = await post("I'm bringing food.", guest.id);
    const thanks = await post("Thanks!", guest.id);
    const title = await post("Let's call the event Taco Night.");
    const time = await post("The event starts at 2027-06-12T18:00-05:00");
    const poll = await post("Bubble, poll: Pizza or tacos?");
    const reminder = await post("Bubble, privately remind @Taylor to RSVP.");
    const privateEvidence = await createMessageWithConversation({ eventId: event.id, senderId: owner.id, recipientId: guest.id, content: "This is private and cannot be promoted." });
    const all = [info, food, thanks, title, time, poll, reminder, privateEvidence];
    const action = (type: string, msg: {id: number; content: string}, extra: Record<string, unknown> = {}) =>
      ({ type, messageId: msg.id, quote: msg.content, ...extra });
    const apply = (actions: unknown[], evidence = all) => prisma.$transaction(tx =>
      applyPlannerAutonomousActions(tx, { eventId: event.id, evidence, proposal: { actions } }));
    const first = await apply([
      action("promote", privateEvidence, {show: true}),
      action("promote", info, {show: true}),
      action("roundtable_emoji", food, {emojiName: "bringing_food", show: true}),
      action("visibility", thanks, {viewerId: owner.id, hidden: true}),
      action("opening_position", info),
      action("event_fields", title),
      action("event_fields", time),
      action("poll", poll),
    ]);
    assert.equal(first.changed, true);
    assert.equal(first.pollIds.length, 1);
    const [state] = await prisma.$queryRaw<{ promoted: number; scopedHidden: number; opened: number; food: boolean }[]>`
      SELECT (SELECT count(*)::int FROM planner_message_state WHERE event_id=${event.id} AND promoted) AS promoted,
        (SELECT count(*)::int FROM message_presentation WHERE event_id=${event.id} AND message_id=${thanks.id} AND viewer_id=${owner.id} AND hidden) AS "scopedHidden",
        (SELECT message_id FROM planner_opening_position WHERE event_id=${event.id}) AS opened,
        EXISTS (SELECT 1 FROM planner_signal_overrides WHERE event_id=${event.id} AND user_id=${guest.id} AND message_id=${food.id} AND automated AND NOT suppressed) AS food`;
    assert.deepEqual(state, { promoted: 1, scopedHidden: 1, opened: info.id, food: true });
    const updated = await prisma.event.findUniqueOrThrow({ where: { id: event.id } });
    assert.equal(updated.name, "Taco Night");
    assert.equal(updated.eventTime?.toISOString(), "2027-06-12T23:00:00.000Z");
    const reminderAction = action("private_mention", reminder, { recipientId: guest.id });
    await apply([action("private_mention", reminder, { recipientId: outsider.id }), reminderAction, reminderAction]);
    await apply([reminderAction, action("poll", poll)]);
    assert.equal(await prisma.privateMessage.count({ where: { eventId: event.id, recipientId: guest.id } }), 2);
    assert.equal(await prisma.privateMessage.count({ where: { eventId: event.id, recipientId: outsider.id } }), 0);
    assert.equal(await prisma.polls.count({ where: { event_id: event.id } }), 1);
    // This group decision has no question mark and no options in its own message.
    // It becomes a poll only when Agent 2 combines the separate public suggestions.
    const choice = await post("We need to pick a dinner spot.");
    const one = await post("How about Taqueria?", guest.id);
    const two = await post("My pick is Green Street.");
    assert.equal(questionPoll(choice.content), null);
    const across = action("poll", choice, { optionEvidence: [
      { messageId: one.id, quote: "Taqueria" }, { messageId: two.id, quote: "Green Street" },
    ] });
    const choices = [...all, choice, one, two];
    const synthesized = await apply([across], choices);
    assert.equal(synthesized.pollIds.length, 1);
    const synthesizedPoll = await prisma.polls.findUniqueOrThrow({ where: { id: synthesized.pollIds[0] }, include: { options:true } });
    assert.deepEqual(synthesizedPoll.options.map(o => o.option_text).sort(), ["Green Street", "Taqueria"]);
    assert.equal((await apply([across], choices)).pollIds.length, 0);
    const loose = await post("should we go to mcdonalds");
    const yesNo = await apply([action("poll", loose)], [...choices, loose]);
    assert.equal(yesNo.pollIds.length, 1);
    const yesNoPoll = await prisma.polls.findUniqueOrThrow({ where: { id:yesNo.pollIds[0] }, include:{ options:true } });
    assert.deepEqual(yesNoPoll.options.map(o => o.option_text).sort(), ["No", "Yes"]);

    const correction = await post("Actually the side entrance is closed; correction: use the main entrance.");
    const reversal = await post("I'm not bringing food.", guest.id);
    await apply([
      action("promote", correction, { show: false, targetMessageId: info.id }),
      action("visibility", thanks, { viewerId: owner.id, hidden: false }),
      action("roundtable_emoji", reversal, { emojiName: "bringing_food", show: false }),
    ], [...all, correction, reversal]);
    const [after] = await prisma.$queryRaw<{ promoted: boolean; hidden: boolean; suppressed: boolean }[]>`
      SELECT (SELECT promoted FROM planner_message_state WHERE event_id=${event.id} AND message_id=${info.id}) AS promoted,
        (SELECT hidden FROM message_presentation WHERE event_id=${event.id} AND message_id=${thanks.id} AND viewer_id=${owner.id}) AS hidden,
        (SELECT suppressed FROM planner_signal_overrides WHERE event_id=${event.id} AND user_id=${guest.id} AND slot='bringing_food') AS suppressed`;
    assert.deepEqual(after, { promoted: false, hidden: false, suppressed: true });
  } finally {
    await prisma.options.deleteMany({ where: { polls: { events: { groupId: group.id } } } });
    await prisma.polls.deleteMany({ where: { events: { groupId: group.id } } });
    await prisma.group.delete({ where: { id: group.id } });
    await prisma.user.deleteMany({ where: { id: { in: [owner.id, guest.id, outsider.id] } } });
    await prisma.$disconnect();
  }
});

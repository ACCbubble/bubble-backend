import test from "node:test";
import assert from "node:assert/strict";
import { parsePlannerAutonomousActions, plannerExplicitEventFields } from "./plannerAutonomousActions.js";

test("Agent 2 action proposals must cite verbatim in-scope public evidence and use typed fields", () => {
  const evidence = [{ id: 1, content: "I can drive two people." }, { id: 2, content: "Thanks!" }];
  const actions = [
    { type: "promote", messageId: 1, quote: "drive two", show: true },
    { type: "roundtable_emoji", messageId: 1, quote: "drive two", show: true, emojiName: "offering_ride" },
    { type: "visibility", messageId: 2, quote: "Thanks!", hidden: true, viewerId: 4 },
    { type: "visibility", messageId: 2, quote: "Thanks!", hidden: true, viewerId: "4" },
    { type: "promote", messageId: 3, quote: "drive two", show: true },
    { type: "opening_position", messageId: 1, quote: "drive three" },
    { type: "arbitrary_edit", messageId: 1, quote: "drive two" },
    { type: "private_mention", messageId: 1, quote: "drive two", recipientId: 0 },
    { type: "promote", messageId: 2, quote: "Thanks!", show: false, targetMessageId: 3 },
  ];
  assert.deepEqual(parsePlannerAutonomousActions({ actions }, evidence).map(x => x.type), ["promote", "roundtable_emoji", "visibility"]);
});

test("Agent 2 event tools never invent date, timezone or agreement", () => {
  assert.deepEqual(plannerExplicitEventFields("Let's call the event Taco Night."), { name: "Taco Night" });
  assert.deepEqual(plannerExplicitEventFields("The event starts at 2027-06-12T18:00-05:00"), { eventTime: new Date("2027-06-12T23:00:00Z") });
  for (const text of ["The event starts at 2027-06-12T18:00", "The event starts at 2027-02-30T18:00Z", "The event starts at 2027-06-12T18:00Z?", "Maybe rename the event to Taco Night."]) {
    assert.deepEqual(plannerExplicitEventFields(text), {}, text);
  }
});

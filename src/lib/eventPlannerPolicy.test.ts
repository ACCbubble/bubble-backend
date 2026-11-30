import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_KEYS, parsePlannerProposals, reopensAttendance } from "./eventPlannerPolicy.js";

test("checklist updates require the exact cited text and an established key", () => {
  const evidence = [{ id: 43, content: "Confirmed: Saturday at 6 PM." }];
  const base = { key: "time", status: "resolved", value: "Saturday at 6 PM", evidenceMessageId: 43, quote: "Saturday at 6 PM" };
  assert.deepEqual(parsePlannerProposals({ updates: [
    { ...base, evidenceMessageId: 44 }, { ...base, quote: "Sunday" },
    { ...base, key: "private_mention" }, { ...base, value: "" },
    { ...base, status: "closed" }, base, { ...base, value: "duplicate" },
  ] }, evidence, DEFAULT_KEYS), [{ key: "time", status: "resolved", value: "Saturday at 6 PM", evidenceMessageId: 43 }]);
});

test("changing time or activity requires rechecking attendance", () => {
  const prior = { status: "resolved", value: "Saturday" };
  assert.equal(reopensAttendance("time", prior, { status: "resolved", value: "Sunday" }), true);
  assert.equal(reopensAttendance("activity", prior, { status: "open", value: null }), true);
  assert.equal(reopensAttendance("time", prior, prior), false);
  assert.equal(reopensAttendance("attendance", prior, { status: "open", value: null }), false);
});

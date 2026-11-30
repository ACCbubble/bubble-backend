import type { Prisma } from '@prisma/client';
import { deriveConditionalRsvps, type RsvpMessage } from './conditionalRsvp.js';
import { prisma } from './prisma.js';

export async function recentRsvpEvidence(eventId: number, throughId: number) {
  const rows = await prisma.$queryRaw<RsvpMessage[]>`
    SELECT id, sender_id AS "userId", content FROM messages
    WHERE event_id=${eventId} AND id<=${throughId} AND recipient_id IS NULL
      AND content NOT LIKE '[AUTO_POLL:%' AND char_length(content)<=100
    ORDER BY id DESC LIMIT 300`;
  return rows.reverse();
}

export async function reconcileRsvps(tx: Prisma.TransactionClient, eventId: number, evidence: readonly RsvpMessage[]) {
  const records = deriveConditionalRsvps(evidence);
  const tracked = records.map(row => row.userId);
  let changed = await tx.$executeRaw`DELETE FROM planner_conditional_rsvps
    WHERE event_id=${eventId} AND NOT(user_id=ANY(${tracked}::integer[]))`;
  for (const row of records) {
    changed += await tx.$executeRaw`INSERT INTO planner_conditional_rsvps
      (event_id,user_id,condition_message_id,baseline_message_id,fact_message_id,status,fact,subject)
      VALUES(${eventId},${row.userId},${row.conditionMessageId},${row.baselineMessageId},${row.factMessageId},${row.status},${row.fact},${row.subject})
      ON CONFLICT(event_id,user_id) DO UPDATE SET condition_message_id=EXCLUDED.condition_message_id,
        baseline_message_id=EXCLUDED.baseline_message_id,fact_message_id=EXCLUDED.fact_message_id,
        status=EXCLUDED.status,fact=EXCLUDED.fact,subject=EXCLUDED.subject
      WHERE (planner_conditional_rsvps.condition_message_id,planner_conditional_rsvps.baseline_message_id,
        planner_conditional_rsvps.fact_message_id,planner_conditional_rsvps.status,planner_conditional_rsvps.fact,planner_conditional_rsvps.subject)
      IS DISTINCT FROM (EXCLUDED.condition_message_id,EXCLUDED.baseline_message_id,
        EXCLUDED.fact_message_id,EXCLUDED.status,EXCLUDED.fact,EXCLUDED.subject)`;
  }
  return changed > 0;
}

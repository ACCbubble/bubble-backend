import { Prisma } from "@prisma/client";
import { questionPoll, findOpenQuestionPoll, pollKey } from "./automaticPolls.js";
import { demoOwnerPhone } from "./chatAccess.js";
import { writeChecklist, ensureChecklist } from "./eventPlanner.js";
import { writePoll } from "./pollWorkflows.js";
import { explicitMessageSignals, stateSlot } from "./messageSignals.js";

type Db = Prisma.TransactionClient;
type Evidence = { id: number; content: string };
type Proposal = {
  type: "promote" | "roundtable_emoji" | "visibility" | "opening_position" | "event_fields" | "poll" | "private_mention";
  messageId: number;
  quote: string;
  show?: boolean;
  emojiName?: string;
  targetMessageId?: number;
  viewerId?: number;
  recipientId?: number;
  hidden?: boolean;
  optionEvidence?: { messageId: number; quote: string }[];
};

const isId = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) > 0 && Number(v) <= 2147483647;
const kinds = new Set(["promote", "roundtable_emoji", "visibility", "opening_position", "event_fields", "poll", "private_mention"]);
const ack = /^(?:thanks|thank you|got it|ok|okay|sounds good)[.!]*$/iu;
const commitment = /^(?:confirmed[:,]?|final decision[:,]?|we(?:'re| are) (?:going with|meeting)|I(?:'ll| will) bring|count me in|I(?:'m| am) coming)\b/i;
const uncertain = /\b(?:if|unless|maybe|might|perhaps|I think|not sure)\b/i;

export function parsePlannerAutonomousActions(result: unknown, evidence: readonly Evidence[]): Proposal[] {
  if (typeof result !== "object" || result === null || !("actions" in result) || !Array.isArray(result.actions)) return [];
  const text = new Map(evidence.map(row => [row.id, row.content]));
  const output: Proposal[] = [];
  for (const raw of result.actions.slice(0, 8)) {
    if (!raw || typeof raw !== "object" || !kinds.has(raw.type) || !isId(raw.messageId)
      || typeof raw.quote !== "string" || raw.quote.trim().length < 2 || raw.quote.length > 250
      || !text.get(raw.messageId)?.includes(raw.quote)) continue;
    if ((raw.type === "promote" || raw.type === "roundtable_emoji") && typeof raw.show !== "boolean") continue;
    if (raw.type === "promote" && raw.show === false && (!isId(raw.targetMessageId) || !text.has(raw.targetMessageId))) continue;
    if (raw.type === "roundtable_emoji" && (typeof raw.emojiName !== "string" || !/^[a-z_]{2,40}$/.test(raw.emojiName))) continue;
    if (raw.type === "visibility" && (!isId(raw.viewerId) || typeof raw.hidden !== "boolean")) continue;
    if (raw.type === "private_mention" && !isId(raw.recipientId)) continue;
    let optionEvidence: Proposal["optionEvidence"];
    if (raw.type === "poll" && raw.optionEvidence !== undefined) {
      if (!Array.isArray(raw.optionEvidence) || raw.optionEvidence.length < 2 || raw.optionEvidence.length > 6
        || !raw.optionEvidence.every((item: unknown) => {
          if (!item || typeof item !== "object") return false;
          const {messageId,quote} = item as Record<string, unknown>;
          return isId(messageId) && typeof quote === "string" && quote.trim() === quote && quote.length >= 2 && quote.length <= 60
            && !/[\r\n<>]/.test(quote) && text.get(messageId)?.includes(quote);
        })) continue;
      optionEvidence = raw.optionEvidence.map(({ messageId, quote }: {messageId:number; quote:string}) => ({ messageId, quote }));
    }
    output.push({
      type: raw.type, messageId: raw.messageId, quote: raw.quote, show: raw.show,
      emojiName: raw.emojiName, targetMessageId: raw.targetMessageId, viewerId: raw.viewerId, recipientId: raw.recipientId, hidden: raw.hidden, optionEvidence,
    });
  }
  return output;
}

export function plannerExplicitEventFields(text: string) {
  // Exact declarations only. Do not infer a place/date or guess a missing timezone.
  const label = text.match(/^(?:Let['’]?s (?:call|name) (?:this|the) event|Rename (?:this|the) event to)\s+["“]?([^"”\n]{2,120}?)["”]?[.!]?$/i)?.[1].trim();
  const stamp = text.match(/^(?:Confirmed[:,]?\s+)?(?:The |This )?event (?:starts at|is at) (\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?(?:Z|[+-]\d\d:\d\d))[.!]?$/i)?.[1];
  if (uncertain.test(text) || text.includes("?")) return {};
  if (label) return { name: label };
  if (!stamp) return {};
  const date = new Date(stamp);
  if (!Number.isFinite(date.getTime())) return {};
  const [year, month, day] = stamp.slice(0, 10).split("-").map(Number);
  const dayCheck = new Date(Date.UTC(year, month - 1, day));
  if (dayCheck.getUTCMonth() !== month - 1 || dayCheck.getUTCDate() !== day) return {};
  return { eventTime: date };
}

async function reserve(tx: Db, eventId: number, actionKey: string, source: number) {
  return Boolean(await tx.$executeRaw`
    INSERT INTO planner_autonomous_receipts(event_id,action_key,evidence_message_id)
    VALUES(${eventId},${actionKey},${source}) ON CONFLICT (event_id,action_key) DO NOTHING`);
}

function emojiReversal(name: string, message: string) {
  const text = message.trim().replace(/[’‘]/gu, "'");
  if (uncertain.test(text) || text.endsWith("?")) return false;
  const checks: Record<string, RegExp> = {
    needs_ride: /^(?:I (?:no longer need|don't need) a (?:ride|lift)|I found a ride)\b/i,
    offering_ride: /^I (?:can'?t|cannot) (?:give .*a ride|drive anyone)\b/i,
    coming_late: /^I(?:'?ll| will) (?:be|arrive) on time\b/i,
    bringing_pet: /^I(?:(?:'?m| am) not bringing|(?:'?ll| will) leave) (?:my |our |the )?(?:dog|cat|pet)\b/i,
    bringing_food: /^I(?:(?:'?m| am) not bringing| won'?t bring) (?:food|snacks|pizza)\b/i,
    coming: /^ignore my (?:earlier|last) (?:RSVP|confirmation)\b/i,
    not_coming: /^ignore my (?:earlier|last) (?:RSVP|confirmation)\b/i,
    maybe: /^ignore my (?:earlier|last) (?:RSVP|confirmation)\b/i,
    bringing_drinks: /^I(?:(?:'?m| am) not bringing| won'?t bring) (?:drinks|water|soda)\b/i,
  };
  return checks[name]?.test(text) === true;
}

export async function applyPlannerAutonomousActions(tx: Db, input: {
  eventId: number;
  evidence: readonly Evidence[];
  proposal: unknown;
  checklistKeys?: ReadonlySet<string>;
}): Promise<{ changed: boolean; pollIds: number[] }> {
  const { eventId } = input;
  const result = { changed: false, pollIds: [] as number[] };
  const proposals = parsePlannerAutonomousActions(input.proposal, input.evidence);
  if (!proposals.length) return result;
  const event = await tx.event.findUnique({
    where: { id: eventId },
    select: { name: true, eventTime: true, creatorId: true, groupId: true,
      group: { select: { name: true, creator: { select: { phone: true } } } } },
  });
  if (!event || event.groupId === Number(process.env.DEMO_GROUP_ID)
      || (event.group.name === "Demo" && event.group.creator.phone === demoOwnerPhone)) return result;
  const members = await tx.groupMember.findMany({
    where: { groupId: event.groupId },
    select: { userId: true, role: true, user: { select: { name: true } } },
  });
  const roster = new Map(members.map(member => [member.userId, member]));
  const messageIds = new Set(proposals.flatMap(p => [
    p.messageId, ...(p.type === "promote" && !p.show && p.targetMessageId ? [p.targetMessageId] : []),
    ...(p.optionEvidence ?? []).map(o => o.messageId),
  ]));
  const sources = new Map((await tx.message.findMany({
    where: { id: { in: [...messageIds] }, eventId, recipientId: null, content: { not: { startsWith: "[AUTO_POLL:" } } },
    select: { id: true, content: true, senderId: true, conversationId: true, replyToId: true, createdAt: true },
  })).map(message => [message.id, message]));
  const emojis = await tx.emojiType.findMany({ select: { id: true, name: true } });
  for (const p of proposals) {
    const msg = sources.get(p.messageId);
    if (!msg || !msg.content.includes(p.quote) || !roster.has(msg.senderId)) continue;
    const text = msg.content.trim();
    const organizer = msg.senderId === event.creatorId || ["owner", "admin"].includes(roster.get(msg.senderId)?.role ?? "");
    const decision = commitment.test(text) && !uncertain.test(text) && !text.endsWith("?");
    // The model can find useful context even when it does not match a fixed phrase.
    // Source checks reject chatter, short UI-like commands and made-up quotes.
    const useful = text.length >= 12 && !ack.test(text) && !/^Bubble[, :]/iu.test(text)
      && /[\p{L}\p{N}]/u.test(text) && p.quote.trim().length >= Math.min(12, text.length);
    switch (p.type) {
      case "promote": {
        const target = p.show ? msg : sources.get(p.targetMessageId!);
        if (!target) break;
        if (p.show) {
          if (!useful) break;
        } else if (target.id >= msg.id || (!organizer && target.senderId !== msg.senderId)
          || !/\b(?:never mind|scratch that|correction|actually|no longer|change of plans|ignore my (?:last|earlier) message|unhighlight|unpin)\b/i.test(text)) {
          break;
        }
        // The source stays attributed to the original sender.
        if (!await reserve(tx, eventId, `promote:${target.id}:${msg.id}:${p.show}`, msg.id)) break;
        const changed = await tx.$executeRaw`
          INSERT INTO planner_message_state(event_id,message_id,promoted) VALUES(${eventId},${target.id},${Boolean(p.show)})
          ON CONFLICT (event_id,message_id) DO UPDATE SET promoted=EXCLUDED.promoted
          WHERE planner_message_state.promoted IS DISTINCT FROM EXCLUDED.promoted`;
        result.changed ||= changed > 0;
        break;
      }
      case "roundtable_emoji": {
        const emoji = emojis.find(e => e.name === p.emojiName);
        if (!emoji) break;
        const slot = stateSlot(emoji.name);
        // Explicit RSVP statements may be promoted like other badges; conditional
        // statements cannot pass the explicit signal validator and have a separate resolver.
        if (p.show ? !explicitMessageSignals(text, emojis).some(e => e.name === emoji.name) : !emojiReversal(emoji.name, text)) break;
        if (!await reserve(tx, eventId, `emoji:${msg.id}:${emoji.name}:${p.show}`, msg.id)) break;
        const n = await tx.$executeRaw`
          INSERT INTO planner_signal_overrides(event_id,user_id,slot,emoji_type_id,message_id,automated,suppressed)
          VALUES(${eventId},${msg.senderId},${slot},${emoji.id},${msg.id},true,${!p.show})
          ON CONFLICT(event_id,user_id,slot) DO UPDATE SET emoji_type_id=EXCLUDED.emoji_type_id,
            message_id=EXCLUDED.message_id, suppressed=EXCLUDED.suppressed, assigned_at=NOW()
            WHERE planner_signal_overrides.automated AND planner_signal_overrides.message_id<EXCLUDED.message_id`;
        result.changed ||= n > 0;
        break;
      }
      case "visibility": {
        const viewerId = p.viewerId!;
        if (!roster.has(viewerId) || viewerId === msg.senderId || !ack.test(text) || msg.replyToId) break;
        if (await tx.message.findFirst({ where: { eventId, replyToId: msg.id }, select: { id: true } })) break;
        if (!await reserve(tx, eventId, `visibility:${msg.id}:${viewerId}:${p.hidden}`, msg.id)) break;
        const n = await tx.$executeRaw`
          INSERT INTO message_presentation(event_id,message_id,viewer_id,hidden,hidden_summary)
          VALUES(${eventId},${msg.id},${viewerId},${Boolean(p.hidden)},${p.hidden ? text : null})
          ON CONFLICT(message_id,viewer_id) DO UPDATE SET hidden=EXCLUDED.hidden,hidden_summary=EXCLUDED.hidden_summary
          WHERE message_presentation.hidden IS DISTINCT FROM EXCLUDED.hidden`;
        result.changed ||= n > 0;
        break;
      }
      case "opening_position": {
        if (!decision && !useful && !(organizer && Object.keys(plannerExplicitEventFields(text)).length)) break;
        if (!await reserve(tx, eventId, `opening:${msg.id}`, msg.id)) break;
        const n = await tx.$executeRaw`
          INSERT INTO planner_opening_position(event_id,message_id) VALUES(${eventId},${msg.id})
          ON CONFLICT(event_id) DO UPDATE SET message_id=EXCLUDED.message_id
          WHERE planner_opening_position.message_id<EXCLUDED.message_id`;
        result.changed ||= n > 0;
        break;
      }
      case "event_fields": {
        if (!organizer) break;
        const data = plannerExplicitEventFields(text);
        if (!data.name && !data.eventTime) break;
        const field = data.name ? "activity" : "time";
        // Older declarations must not overwrite a more recent organizer update.
        const [later] = await tx.$queryRaw<{ present: boolean }[]>`
          SELECT EXISTS (SELECT 1 FROM planner_checklist WHERE event_id=${eventId} AND key=${field}
            AND status='resolved' AND (evidence_message_id > ${msg.id}
              OR (evidence_message_id IS NULL AND updated_at > (SELECT created_at FROM messages WHERE id=${msg.id})))) AS present`;
        if (later?.present || !await reserve(tx, eventId, `field:${field}:${msg.id}`, msg.id)) break;
        await tx.event.update({ where: { id: eventId }, data });
        await ensureChecklist(eventId, tx);
        await writeChecklist(tx, eventId, { key: field, status: "resolved",
          value: data.name ?? data.eventTime!.toISOString(), evidenceMessageId: msg.id });
        result.changed = true;
        break;
      }
      case "poll": {
        const explicit = organizer ? text.match(/^Bubble[, :]\s+(?:post a )?poll[: ]+(.+\?)$/i)?.[1] : undefined;
        if (msg.conversationId === null) break;
        const looseGroupQuestion = /^(?:should|shall) we (?:go|meet|do|pick|choose|order|have|eat|start|end|move|cancel)\b[^?!\n]{1,130}[.!]?$/i.test(text)
          ? text.replace(/[.!]$/, "") + "?" : null;
        let draft = questionPoll(explicit ?? looseGroupQuestion ?? text);
        if (p.optionEvidence) {
          const unmatched = text.match(/^(?:we (?:need|have) to (?:pick|choose|decide on|agree on)|let['’]?s (?:pick|choose|decide on|vote on))\s+([^?!.\n]{2,100})[.!]?$/i)?.[1];
          const groupChoice = unmatched ? "What should we choose for " + unmatched + "?" : draft?.question;
          if (!groupChoice || p.optionEvidence.length < 2) break;
          const options = p.optionEvidence.flatMap(o => {
            const supporting = sources.get(o.messageId);
            if (!supporting || supporting.id === msg.id || !roster.has(supporting.senderId) || !supporting.content.includes(o.quote)) return [];
            const option = o.quote.replace(/[.!?]$/, "");
            const simpleReply = supporting.replyToId === msg.id && supporting.content.trim() === o.quote && option.split(/\s+/).length <= 6;
            const suggestion = supporting.content.trim().match(/^(?:how about|what about|my pick is|I (?:suggest|nominate|vote for|would pick)|option:)\s+(.+?)[.!?]?$/i)?.[1];
            return option && (simpleReply || suggestion === option) ? [{ optionText: option }] : [];
          });
          if (options.length !== p.optionEvidence.length || new Set(options.map(o => o.optionText.toLowerCase())).size !== options.length) break;
          draft = { question: groupChoice, options, allowsSuggestions: true };
        }
        if (!draft || (!explicit && draft.options.length < 2)) break;
        if (await findOpenQuestionPoll(tx, eventId, draft.question)) break;
        if (!await reserve(tx, eventId, `poll:${pollKey(draft.question)}`, msg.id)) break;
        const poll = await writePoll({ ...draft, eventId, userId: msg.senderId }, tx);
        await tx.message.create({ data: {
          eventId, senderId: msg.senderId, conversationId: msg.conversationId, content: `[AUTO_POLL:${poll.id}] ${draft.question}`,
        } });
        result.pollIds.push(poll.id);
        result.changed = true;
        break;
      }
      case "private_mention": {
        const recipientId = p.recipientId!;
        const recipient = roster.get(recipientId);
        if (!organizer || !recipient || recipientId === msg.senderId || Date.now() - msg.createdAt.getTime() > 86_400_000) break;
        const name = text.match(/^Bubble[, :]\s+privately remind @(.{1,80}?) to RSVP[.!]?$/i)?.[1].trim();
        if (!name || name.normalize("NFKC").toLowerCase() !== recipient.user.name.normalize("NFKC").trim().toLowerCase()
            || members.filter(m => m.user.name.normalize("NFKC").trim().toLowerCase() === name.normalize("NFKC").toLowerCase()).length !== 1) break;
        const [cooldown] = await tx.$queryRaw<{ recent: boolean }[]>`
          SELECT EXISTS(SELECT 1 FROM planner_autonomous_receipts WHERE event_id=${eventId}
            AND action_key LIKE 'mention:%' AND applied_at>=NOW()-INTERVAL '24 hours') AS recent`;
        if (cooldown?.recent || !await reserve(tx, eventId, `mention:${recipientId}:${msg.id}`, msg.id)) break;
        const conversation = await tx.conversation.create({ data: { eventId } });
        await tx.privateMessage.create({ data: {
          eventId, senderId: msg.senderId, recipientId, conversationId: conversation.id,
          content: "Bubble reminder (requested by the organizer): Can you confirm whether you’re coming?",
        } });
        // No public message event; recipient fetches through the authorized timeline.
        break;
      }
    }
  }
  return result;
}

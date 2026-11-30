import type { Prisma } from '@prisma/client';
import { prisma } from './prisma.js';
import { demoOwnerPhone } from './chatAccess.js';
import { writePoll } from './pollWorkflows.js';
import { pollKey } from './automaticPolls.js';
import { ensureChecklist, writeChecklist } from './eventPlanner.js';

type Db = Prisma.TransactionClient;
type Candidate = {
  id:number; question:string; choice:string; evidenceId:number; conversationId:number; ownerId:number;
  acceptedAt:Date; createdAt:Date; count:number; members:number;
};
type Meaning = { field:'activity'|'location'|'time'; value:string; venueKind?:string; followup?:'location'|'time' };
const clean = (value:unknown): value is string => typeof value==='string' && value===value.trim() &&
  value.length>=2 && value.length<=120 && /^[\p{L}\p{N}][\p{L}\p{N} &'’().,:+/-]*$/u.test(value);
const normalized = (value:string) => value.trim().toLowerCase().replace(/\s+/g,' ');
const iso = /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?(?:Z|[+-]\d\d:\d\d)$/;

export function pollMeaning(question:string, choice:string, proposed?:unknown): Meaning|null {
  const answer=normalized(choice);
  if (/^(?:no|neither|none|not sure|maybe)$/.test(answer)) return null;
  const statement=answer==='yes' ? question.replace(/\?$/,'').trim() : choice;
  const fallback = answer==='yes'
    ? statement.match(/^(?:should|shall|could) we (?:go to|visit|try) (?:the |a |an )?(zoo|aquarium|museum|cinema|movie theater|bowling alley|botanical garden)(?: instead)?$/i)?.[1]
    : /(?:which activity|what should we do|what are we doing)/i.test(question) ? choice : undefined;
  if (fallback) return {field:'activity',value:fallback,venueKind:answer==='yes'?fallback:undefined};
  if (answer==='yes' && /\b(?:not|cancel|skip|avoid|reschedule|postpone|invite|exclude|book|buy|pay|send)\b/i.test(statement)) return null;
  if (!proposed || typeof proposed!=='object') return null;
  const {field,value,venueKind,followup}=proposed as Record<string,unknown>;
  if (!clean(value) || !normalized(statement).includes(normalized(value))) return null;
  if(field==='time') return iso.test(value) && !Number.isNaN(Date.parse(value)) ? {field,value} : null;
  if(field==='location' && !/^(?:the |a |an )?(?:zoo|aquarium|museum|cinema|theater|restaurant|park|library|bowling alley|beach|somewhere)$/i.test(value)) return {field,value};
  if(field!=='activity') return null;
  const result:Meaning={field,value,venueKind:clean(venueKind) && venueKind.length<=35 &&
    normalized(value).includes(normalized(venueKind)) ? venueKind : undefined};
  if(followup==='location'||followup==='time') result.followup=followup;
  return result;
}

export async function confirmedDecisionPolls(eventId:number, db:Db=prisma):Promise<Candidate[]> {
  return db.$queryRaw<Candidate[]>`
    SELECT p.id, p.question, o.option_text AS choice, m.id AS "evidenceId", m.conversation_id AS "conversationId",
      p.user_id AS "ownerId", max(v.created_at) AS "acceptedAt", p.created_at AS "createdAt",
      count(DISTINCT v.user_id)::int AS count, roster.size AS members
    FROM polls p JOIN events e ON e.id=p.event_id
    JOIN groups g ON g.id=e.group_id JOIN users owner ON owner.id=g.creator_id
    JOIN LATERAL (SELECT count(*)::int AS size FROM group_members gm WHERE gm.group_id=e.group_id) roster ON true
    JOIN options o ON o.poll_id=p.id JOIN votes v ON v.option_id=o.id AND v.poll_id=p.id
    JOIN group_members voter ON voter.group_id=e.group_id AND voter.user_id=v.user_id
    AND NOT EXISTS (SELECT 1 FROM votes other WHERE other.poll_id=p.id AND other.user_id=v.user_id AND other.option_id<>v.option_id)
    JOIN LATERAL (SELECT id,conversation_id FROM messages WHERE event_id=e.id AND recipient_id IS NULL
      AND conversation_id IS NOT NULL AND content LIKE '[AUTO_POLL:' || p.id::text || '] %'
      ORDER BY id LIMIT 1) m ON true
    WHERE p.event_id=${eventId} AND p.setup_field IS NULL AND p.is_active AND NOT coalesce(p.allows_multiple,false)
      AND p.created_at > now()-interval '7 days' AND (p.expires_at IS NULL OR p.expires_at > now())
      AND p.question IS NOT NULL AND p.user_id IS NOT NULL AND o.option_text IS NOT NULL
      AND NOT (g.name='Demo' AND owner.phone=${demoOwnerPhone}) AND g.id<>${Number(process.env.DEMO_GROUP_ID)||0}
      AND NOT EXISTS (SELECT 1 FROM planner_autonomous_receipts r WHERE r.event_id=e.id AND r.action_key='poll-decision:'||p.id::text)
    GROUP BY p.id,o.id,m.id,m.conversation_id,roster.size
    HAVING count(DISTINCT v.user_id)>=2 AND count(DISTINCT v.user_id)*2>roster.size
    ORDER BY max(v.created_at) DESC,p.id DESC LIMIT 12`;
}

// Poll votes are substantive new evidence even though the voter did not send a chat message.
export async function wakePlannerForPoll(pollId:number) {
  await prisma.$executeRaw`
    INSERT INTO planner_queue(event_id,conversation_id,last_message_id,reason,due_at,message_count)
    SELECT p.event_id, m.conversation_id,m.id,'must_resolve',now(),0
    FROM polls p JOIN LATERAL (
      SELECT id,conversation_id FROM messages WHERE event_id=p.event_id AND recipient_id IS NULL AND conversation_id IS NOT NULL
      AND content LIKE '[AUTO_POLL:' || p.id::text || '] %' ORDER BY id LIMIT 1
    ) m ON true WHERE p.id=${pollId} AND p.setup_field IS NULL AND p.is_active
    ON CONFLICT(event_id) DO UPDATE SET due_at=now(),reason='must_resolve',generation=planner_queue.generation+1,
      conversation_id=CASE WHEN EXCLUDED.last_message_id>COALESCE(planner_queue.last_message_id,0)
        THEN EXCLUDED.conversation_id ELSE planner_queue.conversation_id END,
      last_message_id=greatest(planner_queue.last_message_id,EXCLUDED.last_message_id),last_message_at=now(),attempts=0`;
}

// On rollout recover only freshly voted open polls, not historical decisions from dormant events.
export async function wakeRecentlyVotedPolls() {
  const rows=await prisma.$queryRaw<{id:number}[]>`
    SELECT p.id FROM polls p JOIN votes v ON v.poll_id=p.id
    WHERE p.setup_field IS NULL AND p.is_active AND NOT coalesce(p.allows_multiple,false)
      AND v.created_at>now()-interval '45 minutes'
    GROUP BY p.id HAVING count(DISTINCT v.user_id)>=2 ORDER BY max(v.created_at) DESC LIMIT 30`;
  for(const {id} of rows) await wakePlannerForPoll(id);
}

export async function applyConfirmedPollDecision(tx:Db,eventId:number, proposed?:unknown) {
  const candidates=await confirmedDecisionPolls(eventId,tx);
  const plan = proposed && typeof proposed==='object' && 'pollDecision' in proposed ? proposed.pollDecision : null;
  const id = plan && typeof plan==='object' && 'pollId' in plan ? plan.pollId : null;
  let decision:{candidate:Candidate; meaning:Meaning}|undefined;
  for(const candidate of candidates){
    const meaning=pollMeaning(candidate.question,candidate.choice,id===candidate.id?plan:undefined);
    if(meaning){decision={candidate,meaning};break;}
  }
  if(!decision) return [];
  const {candidate:p,meaning}=decision;
  await tx.$queryRaw`SELECT id FROM polls WHERE id=${p.id} FOR UPDATE`;
  // Votes may change while the review is waiting; validate the same winner under the vote lock.
  if(!(await confirmedDecisionPolls(eventId,tx)).some(current=>current.id===p.id && current.choice===p.choice)) return [];
  const [newer]=await tx.$queryRaw<{found:boolean}[]>`SELECT EXISTS(
    SELECT 1 FROM planner_checklist WHERE event_id=${eventId} AND key=${meaning.field}
      AND status='resolved' AND updated_at>${p.acceptedAt}
  ) AS found`;
  if(newer?.found) return [];
  // Record this result once. The checklist freshness guard rejects older results on future wakes.
  const applied=await tx.$executeRaw`INSERT INTO planner_autonomous_receipts(event_id,action_key,evidence_message_id)
    VALUES(${eventId},${'poll-decision:'+p.id},${p.evidenceId}) ON CONFLICT DO NOTHING`;
  if(!applied) return [];
  await ensureChecklist(eventId,tx);
  const event=await tx.event.findUniqueOrThrow({where:{id:eventId},select:{location:true,eventTime:true}});
  const value=meaning.value.trim();
  const title=value[0].toUpperCase()+value.slice(1);
  if(meaning.field==='activity'){
    await tx.event.update({where:{id:eventId},data:{name:meaning.venueKind ? title+' outing' : title,description:'Plan: '+value+'.'}});
    await writeChecklist(tx,eventId,{key:'description',status:'resolved',value:'Plan: '+value+'.',evidenceMessageId:p.evidenceId},'Description');
  }else if(meaning.field==='location'){
    await tx.event.update({where:{id:eventId},data:{location:value}});
  }else{
    await tx.event.update({where:{id:eventId},data:{eventTime:new Date(value)}});
  }
  await writeChecklist(tx,eventId,{key:meaning.field,status:'resolved',value,evidenceMessageId:p.evidenceId},
    meaning.field==='location'?'Location':undefined);
  await tx.polls.update({where:{id:p.id},data:{is_active:false}});
  if(meaning.field!=='activity') return [p.id];
  const next=(!event.location && (meaning.venueKind || meaning.followup==='location')) ? 'location'
    : (!event.eventTime && meaning.followup==='time') ? 'eventTime' : null;
  if(!next) return [p.id];
  const question=next==='eventTime' ? 'When should we do this?'
    : meaning.venueKind ? 'Which '+meaning.venueKind.toLowerCase()+'?' : 'Where should we do this?';
  const open=await tx.polls.findMany({where:{event_id:eventId,is_active:true,
    OR:[{expires_at:null},{expires_at:{gt:new Date()}}]},
    select:{id:true,question:true,setup_field:true,_count:{select:{options:true}}}});
  if(open.some(p=>p.question && pollKey(p.question)===pollKey(question))) return [p.id];
  const emptyLocation=open.find(p=>p.setup_field===next && p._count.options===0);
  if(emptyLocation){
    await tx.polls.update({where:{id:emptyLocation.id},data:{question,allows_suggestions:true}});
    return [p.id,emptyLocation.id];
  }
  if(open.some(p=>p.setup_field===next)) return [p.id];
  const followup=await writePoll({eventId,userId:p.ownerId,question,options:[],setupField:next,allowsSuggestions:true},tx);
  await tx.message.create({data:{eventId,senderId:p.ownerId,conversationId:p.conversationId,content:`[AUTO_POLL:${followup.id}] ${question}`}});
  return [p.id,followup.id];
}

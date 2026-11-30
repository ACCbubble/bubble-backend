type Status = 'coming' | 'not_coming';
type Fact = 'present' | 'absent' | 'unreported';
export type RsvpMessage = { id: number; userId: number; content: string };
export type ConditionalRsvp = {
  userId: number; status: Status | null; baselineMessageId: number | null;
  conditionMessageId: number; factMessageId: number | null; conditionQuote: string;
  subject: string; fact: Fact;
};
const pet = '((?:a |any )?(?:cats?|dogs?))';
const condition = new RegExp(
  "^(?:i (?:can'?t|cannot|won'?t) (?:go|come|attend|be there) if|i (?:can|will|'ll|ll) (?:go|come|attend|be there) unless)" +
  " (?:anyone|someone|somebody|one of us) (?:is bringing|brings|will bring) " + pet + "[.!]?$", "i"
);
const personalFact = new RegExp("^(?:(?:actually|update|sorry|no)[, ]+)*(?:i(?:'?m| am) (not )?bringing|i (will not |won'?t |am not |will )?bring|i'?ll bring) (?:my |our |the )?" + pet + "[.!]?$", "i");
const eventNo = /^(?:(?:actually|update)[, ]+)*(?:no one|nobody) (?:is bringing|will bring|is bringing along) (?:a )?(cats?|dogs?)[.!]?$/i;
const yes = /^(?:(?:actually|update|yes|yep)[, ]+)*(?:i can (?:go|come|attend|make it|be there)|i(?:'?m| am) (?:going|coming|in)|i(?:'?ll| will) (?:go|come|be there)|count me in)[.!]?$/i;
const no = /^(?:(?:actually|update|no|sorry)[, ]+)*(?:i (?:can'?t|cannot|won'?t) (?:go|come|attend|make it|be there)|i(?:'?m| am) not (?:going|coming|attending)|count me out)[.!]?$/i;
const normalize = (text: string) => text.trim().replace(/[‘’]/g, "'").replace(/\s+/g, ' ');
const subjectKey = (s: string): string => s.toLowerCase().replace(/^(?:a|any) /, '').replace(/s$/, '');

// Recognize an explicitly stated fact even if a separate sentence asks a question.
const clauses = (content:string) => content.trim().split(/(?<=[.!?])\s+|\n+/u).map(normalize).filter(text=>text.length<=100);

export const isRsvpReviewRelevant = (content: string): boolean => {
  return !content.trimStart().startsWith("[AUTO_POLL:") && clauses(content).some(text=>condition.test(text) || personalFact.test(text) || eventNo.test(text) || explicitRsvp(text) !== null);
};

export const isConditionalRsvp = (content: string) => clauses(content).some(text=>condition.test(text));

export function explicitRsvp(content: string): Status | null {
  const text = normalize(content);
  return yes.test(text) ? 'coming' : no.test(text) ? 'not_coming' : null;
}

export function deriveConditionalRsvps(messages: readonly RsvpMessage[]): ConditionalRsvp[] {
  const baselines = new Map<number, { status: Status; id: number }>();
  const active = new Map<number, { message: RsvpMessage; subject: string }>();
  const personal = new Map<string, Map<number, { present: boolean; id: number }>>();
  const eventAbsence = new Map<string, number>();

  for (const message of messages) {
    // Ignore synthetic announcements; accept only short, complete, anchored
    // statements as facts, not mentions, requests, quotes, or speculation.
    if (message.content.length > 600 || message.content.trimStart().startsWith('[AUTO_POLL:')) continue;
    for (const text of clauses(message.content)) {
    const clause = text.match(condition);
    if (clause) {
      active.set(message.userId, { message, subject: subjectKey(clause[1]) });
      continue;
    }
    const explicit = explicitRsvp(text);
    if (explicit) {
      baselines.set(message.userId, { status: explicit, id: message.id });
      active.delete(message.userId);
      continue;
    }
    const assignment = text.match(personalFact);
    if (assignment) {
      const subject = subjectKey(assignment[3]);
      const claims = personal.get(subject) ?? new Map();
      claims.set(message.userId, { present: !assignment[1] && !/not|won/i.test(assignment[2] ?? ''), id: message.id });
      personal.set(subject, claims);
    }
    const cancellation = text.match(eventNo);
    if (cancellation) eventAbsence.set(subjectKey(cancellation[1]), message.id);
    }
  }

  return [...active].map(([userId, { message, subject }]) => {
    const baseline = baselines.get(userId);
    const sources = [...(personal.get(subject)?.values() ?? [])];
    const confirmed = sources.filter(source => source.present).sort((a, b) => b.id - a.id)[0];
    // A blanket 'nobody' doesn't erase someone's still-current first-person
    // confirmation. A person withdrawing their own claim does erase it.
    const absenceId = eventAbsence.get(subject);
    const fact: Fact = confirmed ? 'present' : absenceId ? 'absent' : 'unreported';
    const conditionalStatus = baseline?.status === 'not_coming' ? 'not_coming' :
      confirmed ? 'not_coming' : baseline?.status ?? null;
    return {
      userId, status: conditionalStatus, baselineMessageId: baseline?.id ?? null, conditionMessageId: message.id,
      factMessageId: confirmed?.id ?? absenceId ?? null, conditionQuote: message.content.trim(), subject, fact,
    };
  });
}

import type { Prisma } from '@prisma/client';
import type { EventSetupAnalysis } from './context.js';
import { createPollForEvent } from './pollWorkflows.js';

export function questionPoll(content: string) {
  // Only turn group decisions into votes, not factual questions or a request directed at one person.
  const question = content.trim().match(/(?:^|[.!]\s+)([^.!?\n]{4,200}\?)\s*$/u)?.[1].trim();
  if (!question) return null;
  const open = /^(?:(?:hey|so|ok(?:ay)?)[, ]+)?(?:where|when|what(?: time| day| date| place)?|which(?: day| date| time| place| one| restaurant| activity)?)\s+(?:should|shall|could|can|do|are|would)\s+(?:we|you all|everyone|y'all)\b/i.test(question);
  const yesNo = /^(?:should|shall|can|could|do)\s+(?:we|you all|everyone|y'all)\b/i.test(question);
  const explicit = question.match(/^(?:(?:(?:should|shall|do) we (?:do|pick|choose|go with|want)|would (?:you all|everyone) prefer)\s+)?([^,?:]+?)\s+or\s+([^,?:]+)\?$/i);
  // Bare alternatives can be compact ("Pizza or tacos?"), but not arbitrary long sentences.
  const choices = explicit?.slice(1).map(value => value.trim());
  const validChoices = choices && choices.every(value => value.length <= 60 && value.split(/\s+/).length <= 6)
    && choices[0].toLowerCase() !== choices[1].toLowerCase()
    && (open || yesNo || !/^(?:who|what|where|when|how|why|did|does|is|are|have|has|can|could|will|would|should)\b/i.test(question));
  if (!open && !yesNo && !validChoices) return null;
  return {
    question,
    options: (validChoices ? choices! : yesNo ? ['Yes', 'No'] : []).map(optionText => ({ optionText })),
    allowsSuggestions: true,
  };
}

export const pollKey = (s: string) => s.toLowerCase().replace(/[?!.]+$/u, '').trim().replace(/\s+/g, ' ');

export async function createSetupPolls(input: {
  event: { id: number; location: string | null; eventTime: Date | null; description: string | null };
  userId: number;
  setup: EventSetupAnalysis | null;
  text: string;
}) {
  const { event, userId, setup, text } = input;
  const meal = /\b(breakfast|lunch|dinner|brunch|coffee|drinks|food|eat|eating|meal|tacos|pizza|sushi)\b/i.test(text);
  const fields = [
    ['location', 'Where?', Boolean(event.location)],
    ['eventTime', 'Time?', Boolean(event.eventTime)],
    ['description', 'What are we doing?', Boolean(event.description) || (meal && !event.location)],
  ] as const;
  const posted = new Set<string>();
  for (const [field, question, filled] of fields) {
    if (filled) continue;
    const model = setup?.fieldPolls.find(poll => poll.field === field);
    await createPollForEvent({
      eventId: event.id, userId, question: model?.question ?? question,
      options: model?.options ?? [], setupField: field, allowsSuggestions: true,
    });
    posted.add(field);
  }
  const local = questionPoll(text);
  const drafts = [...(setup?.questionPolls ?? []).map(draft => ({ ...draft, options: draft.options.map(optionText => ({ optionText })) })), ...(local ? [local] : [])];
  const keys = new Set<string>();
  for (const draft of drafts) {
    const key = pollKey(draft.question);
    const field = /^(?:where|which place)\b/i.test(key) ? 'location'
      : /^(?:when|what time|which day|what day)\b/i.test(key) ? 'eventTime'
      : /^what (?:are|should) we do(?:ing)?\b/i.test(key) ? 'description' : null;
    if (keys.has(key) || (field && posted.has(field))) continue;
    keys.add(key);
    await createPollForEvent({ ...draft, eventId: event.id, userId, allowsSuggestions: true });
  }
}

export async function findOpenQuestionPoll(tx: Prisma.TransactionClient, eventId: number, question: string) {
  // Conversation creation already serializes writes for this event. Only dedupe existing open cards.
  return (await tx.polls.findMany({
    where: { event_id: eventId, is_active: true, OR: [{ expires_at: null }, { expires_at: { gt: new Date() } }] },
    select: { question: true },
  })).some(poll => poll.question !== null && pollKey(poll.question) === pollKey(question));
}

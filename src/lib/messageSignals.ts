export type Signal = {
  emojiTypeId: number
  name: string
  confidence: number
  quote: string
}

export const ATTENDANCE = new Set(['coming', 'not_coming', 'maybe'])
const DECISION_TAGS = new Set([
  'coming', 'not_coming', 'maybe', 'coming_late', 'leaving_early',
  'has_question', 'making_suggestion', 'hosting', 'has_budget_concern',
])
const ACK = /^(?:thank(?:s| you)(?: (?:all|everyone|so much))?|ok(?:ay)?|got it|acknowledged|lol|haha+|thanks for the update|appreciate it)[.!\s]*$/iu

export function stateSlot(name: string) {
  return ATTENDANCE.has(name) ? 'attendance' : name
}

export function verbatimQuote(content: string, value: unknown): string | null {
  if (typeof value !== 'string') return null
  const quote = value.trim().replace(/\s+/g, ' ')
  const normalized = content.trim().replace(/\s+/g, ' ')
  return quote.length >= 4 && quote.length <= 100 && normalized.includes(quote) ? quote : null
}

export function mustResolve(content: string, signals: readonly Signal[], proposedQuote: unknown) {
  // A model flag only counts when grounded in the current message, not pulled from retrieved chat.
  const grounded = verbatimQuote(content, proposedQuote)
  return !!grounded || signals.some(s => DECISION_TAGS.has(s.name) && s.confidence >= 0.8)
}

export function acknowledgmentSummary(content: string, collapseQuote: unknown, options: {
  hasReply: boolean; mustResolve: boolean; hasPersistentSignal: boolean; signals: readonly Signal[]
}) {
  if (options.hasReply || options.mustResolve || options.hasPersistentSignal
    || options.signals.some(s => s.name !== 'grateful') || !ACK.test(content.trim())) return null
  const whole = content.trim().replace(/\s+/g, ' ')
  const quoted = verbatimQuote(content, collapseQuote)
  return quoted && quoted === whole ? quoted : null
}

export function viewerSignalWeight(emoji: string, attributes: ReadonlyMap<string, number>, now: ReadonlySet<string>) {
  // Unknown is neutral. Only a strong opposing signal suppresses targeted requests.
  if (emoji === 'needs_ride' && !now.has('offering_ride') && (attributes.get('has_car') ?? 0.5) < 0.25) return 0.35
  if (emoji === 'offering_ride' && (now.has('needs_ride') || (attributes.get('needs_ride') ?? 0.5) > 0.75)) return 1.25
  return 1
}

// Keep unambiguous, useful planning signals available even when the model is throttled.
export function explicitMessageSignals(content: string, emojiTypes: ReadonlyArray<{ id: number; name: string }>): Signal[] {
  const text = content.trim().replace(/[’‘]/gu, "'");
  const cases: Array<[string, RegExp]> = [
    ['not_coming', /^(?:sorry[, ]+)?(?:I (?:can'?t|cannot|won'?t) (?:make it|come|attend|be there)|I(?:'?m| am) not (?:coming|going|attending))\b/i],
    ['maybe', /^(?:I might (?:come|make it|be there)|(?:I(?:'?m| am) )?not sure (?:if I|I can))\b/i],
    ['coming_late', /^(?:I(?:'?ll| will) (?:be|arrive) late|(?:I(?:'?m| am) )?running late)\b/i],
    ['coming', /^(?:I(?:'?ll| will) be there|I(?:'?m| am) (?:in(?=[.!]?$)|coming)|count me in)\b/i],
    ['needs_ride', /^I need a (?:ride|lift)\b/i],
    ['offering_ride', /^I can (?:give (?:you|people|someone|anyone) a ride|drive (?:you|people|anyone|everyone))\b/i],
    ['excited', /^(?:I(?:'?m| am) (?:so )?excited|can'?t wait)\b/i],
  ];
  const results: Signal[] = [];
  const add = (name: string, quote: string) => {
    const emoji = emojiTypes.find(type => type.name === name);
    if (emoji && quote.length <= 100) results.push({ name, emojiTypeId: emoji.id, confidence: 0.84, quote });
  };
  if (text.length <= 100 && !text.endsWith('?') && !/\b(?:unless|if|maybe|but|instead|not anymore|just kidding)\b/i.test(text)) {
    const plain = content.trim();
    const basic = cases.find(([, pattern]) => pattern.test(text));
    if (basic) add(basic[0], plain);
    const items = text.match(/^I(?:(?:'?m| am) (?:bringi(?:i)?ng)|(?:'?ll| will| can) bring)\s+([^.?!]+)[.!]?$/i)?.[1];
    if (items && !/\b(?:not|no|don'?t|won'?t|can'?t|might)\b/i.test(items)) {
      if (/\b(?:food|snacks?|pizzas?|tacos?|chips|sandwich(?:es)?|steaks?|burgers?|salad|pasta|chicken|fruit)\b/i.test(items)) add('bringing_food', plain);
      if (/\b(?:drinks?|water|soda|juice|lemonade)\b/i.test(items)) add('bringing_drinks', plain);
      if (/\b(?:(?:my|our|the|a) )?(?:dogs?|puppy|cats?|kitten|pets?)\b/i.test(items) && !/\b(?:hot dogs?|dog food|cat food|pet food)\b/i.test(items)) add('bringing_pet', plain);
    }
  }
  if (results.length) return results;
  const question = content.trim().match(/(?:^|[.!]\s+)([^.!?\n]{4,99}\?)\s*$/u)?.[1];
  if (question && /^can (?:someone|anyone) give me a (?:ride|lift)\b/i.test(question)) { add('needs_ride', question); return results; }
  if (question && /^(?:where|when|what|which|should|can|could|are|do)\b/i.test(question)) add('has_question', question);
  return results;
}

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
    ['not_coming', /^(?:sorry[, ]+)?(?:I (?:can'?t|cannot|won't) (?:make it|come|attend|be there)|I(?:'m| am) not coming)\b/i],
    ['maybe', /^(?:I might (?:come|make it|be there)|(?:I(?:'m| am) )?not sure (?:if I|I can))\b/i],
    ['coming_late', /^(?:I(?:'ll| will) (?:be|arrive) late|(?:I(?:'m| am) )?running late)\b/i],
    ['coming', /^(?:I(?:'ll| will) be there|I(?:'m| am) (?:in(?=[.!]?$)|coming)|count me in)\b/i],
    ['needs_ride', /^(?:I need a (?:ride|lift)|can (?:someone|anyone) give me a ride)\b/i],
    ['offering_ride', /^I can (?:give (?:you|people|someone|anyone) a ride|drive (?:you|people|anyone|everyone))\b/i],
    ['bringing_food', /^I(?:'ll| will| can) bring (?:some )?(?:food|snacks|pizza|tacos|chips|sandwiches)\b/i],
    ['bringing_drinks', /^I(?:'ll| will| can) bring (?:some )?(?:drinks|water|soda|juice)\b/i],
    ['excited', /^(?:I(?:'m| am) (?:so )?excited|can'?t wait)\b/i],
  ];
  if (text.length <= 180 && !/\b(?:unless|if|maybe|not sure|but)\b/i.test(text)) {
    for (const [name, pattern] of cases) {
      const match = text.match(pattern);
      const emoji = emojiTypes.find(type => type.name === name);
      if (match && emoji && !text.endsWith('?')) {
        return [{ name, emojiTypeId: emoji.id, confidence: 0.84, quote: content.trim().slice(0, match[0].length) }];
      }
    }
  }
  const question = content.trim().match(/(?:^|[.!]\s+)([^.!?\n]{4,99}\?)\s*$/u)?.[1];
  const questionEmoji = emojiTypes.find(type => type.name === 'has_question');
  if (question && questionEmoji && /^(?:where|when|what|which|should|can|could|are|do)\b/i.test(question)) {
    return [{ name: questionEmoji.name, emojiTypeId: questionEmoji.id, confidence: 0.83, quote: question }];
  }
  return [];
}

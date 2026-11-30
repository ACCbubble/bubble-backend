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

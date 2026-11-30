import { groupMessages, type ConversationMessage } from './conversationGrouping.js'

export type LabelledMessage = ConversationMessage & { gold: string }
export type ThreadPrediction = { id: number; label: string }

export function scoreGroupedPairs(labels: LabelledMessage[], predictions: ThreadPrediction[]) {
  const byId = new Map(labels.map(row => [row.id, row]))
  if (byId.size !== labels.length) throw Error('Duplicate message IDs in holdout')
  if (predictions.length !== labels.length) throw Error('Predictions must cover the holdout exactly')
  const assigned = new Map<number, string>()
  for (const { id, label } of predictions) {
    if (!byId.has(id) || assigned.has(id) || typeof label !== 'string' || !label.trim()) {
      throw Error('Predictions must contain one non-empty label per holdout message')
    }
    assigned.set(id, label)
  }

  const goldCounts = new Map<string, number>()
  const predictedCounts = new Map<string, number>()
  const jointCounts = new Map<string, number>()
  const add = (counts: Map<string, number>, key: unknown[]) => {
    const k = JSON.stringify(key)
    counts.set(k, (counts.get(k) ?? 0) + 1)
  }
  let replyCount = 0
  let replyViolations = 0
  for (const row of labels) {
    if (!row.gold.trim()) throw Error('A holdout message has an empty gold label')
    const label = assigned.get(row.id)!
    add(goldCounts, [row.eventId, row.gold])
    add(predictedCounts, [row.eventId, label])
    add(jointCounts, [row.eventId, row.gold, label])
    if (row.replyToId != null) {
      const parent = byId.get(row.replyToId)
      if (!parent || parent.eventId !== row.eventId || parent.gold !== row.gold) {
        throw Error('Holdout must preserve real reply relationships')
      }
      replyCount++
      if (assigned.get(parent.id) !== label) replyViolations++
    }
  }

  const pairs = (counts: Map<string, number>) =>
    [...counts.values()].reduce((sum, n) => sum + n * (n - 1) / 2, 0)
  const truePositive = pairs(jointCounts)
  const falsePositive = pairs(predictedCounts) - truePositive
  const falseNegative = pairs(goldCounts) - truePositive
  const precision = truePositive + falsePositive > 0 ? truePositive / (truePositive + falsePositive) : null
  const recall = truePositive + falseNegative > 0 ? truePositive / (truePositive + falseNegative) : null
  const denominator = 2 * truePositive + falseNegative + falsePositive
  return {
    messages: labels.length, truePositive, falsePositive, falseNegative,
    precision, recall, f1: denominator > 0 ? 2 * truePositive / denominator : null,
    replyCount, replyViolations,
  }
}

export function evaluateTenMinuteBaseline(labels: LabelledMessage[]) {
  return scoreGroupedPairs(labels, groupMessages(labels).map(m => ({
    id: m.id, label: String(m.conversationId),
  })))
}

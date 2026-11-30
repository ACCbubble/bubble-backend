import { readFile } from 'node:fs/promises'
import { evaluateTenMinuteBaseline, scoreGroupedPairs, type LabelledMessage, type ThreadPrediction } from '../lib/conversationGroupingEvaluation.js'

const [holdoutPath, predictionsPath] = process.argv.slice(2)
if (!holdoutPath) {
  console.error('Usage: node --import tsx src/scripts/evaluateConversationGrouping.ts HOLDOUT.json [PREDICTIONS.json]')
  process.exit(1)
}
const inRows = JSON.parse(await readFile(holdoutPath, 'utf8')) as Array<Omit<LabelledMessage, 'createdAt'> & { createdAt: string }>
if (!Array.isArray(inRows) || !inRows.length) throw Error('Holdout must be a non-empty JSON array')
const rows = inRows.map(row => {
  const date = new Date(row.createdAt)
  if (!Number.isSafeInteger(row.id) || row.id <= 0 ||
      !Number.isSafeInteger(row.eventId) || row.eventId <= 0 ||
      !Number.isFinite(date.getTime()) || typeof row.gold !== 'string' || !row.gold.trim()) {
    throw Error('Invalid id, eventId, createdAt, or gold in holdout')
  }
  return { ...row, createdAt: date }
})
const baseline = evaluateTenMinuteBaseline(rows)
const candidate = predictionsPath
  ? scoreGroupedPairs(rows, JSON.parse(await readFile(predictionsPath, 'utf8')) as ThreadPrediction[])
  : undefined
console.log(JSON.stringify({
  baseline, candidate,
  f1Improvement: baseline.f1 != null && candidate?.f1 != null ? candidate.f1 - baseline.f1 : null,
}, null, 2))

// Offline prototype only. This module is not imported by chat or the API.
import { evaluateTenMinuteBaseline, scoreGroupedPairs, type LabelledMessage, type ThreadPrediction } from './conversationGroupingEvaluation.js'

const DIM = 192
const PAIR_MINUTES = 60
const STOP = new Set('a an and are at can for from i in is it my of on or our please so the this to we with you your'.split(' '))
export type EncoderRow = LabelledMessage & { text: string; speaker?: string }
export type Splits = { train: EncoderRow[]; dev: EncoderRow[]; test: EncoderRow[] }
type Encoded = Map<number, number>
type Pair = { a: EncoderRow; b: EncoderRow; x: Encoded; y: Encoded; positive: number }

function hash(word: string) {
  let value = 2166136261
  for (const char of word) value = Math.imul(value ^ char.codePointAt(0)!, 16777619)
  return (value >>> 0) % DIM
}

function encode(text: string): Encoded {
  const features: Encoded = new Map()
  const tokens = (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter(word => word.length >= 2 && !STOP.has(word)).slice(0, 200)
  for (const token of tokens) {
    const bucket = hash(token)
    features.set(bucket, Math.min(3, 1 + (features.get(bucket) ?? 0)))
  }
  return features
}

function similarity(x: Encoded, y: Encoded, weights: number[]) {
  let xx = 0, yy = 0, xy = 0
  for (const [i, v] of x) {
    xx += v * v * weights[i]
    xy += v * (y.get(i) ?? 0) * weights[i]
  }
  for (const [i, v] of y) yy += v * v * weights[i]
  const norm = Math.sqrt(xx * yy)
  return { xx, yy, norm, cosine: norm ? xy / norm : 0 }
}

function distance(a: EncoderRow, b: EncoderRow) {
  return Math.abs(a.createdAt.getTime() - b.createdAt.getTime()) / 60_000
}

function logistic(n: number) { return 1 / (1 + Math.exp(-n)) }
function clip(x: number, min: number, max: number) { return Math.max(min, Math.min(max, x)) }
function chronological(a: EncoderRow, b: EncoderRow) { return a.createdAt.getTime() - b.createdAt.getTime() || a.id - b.id }

function validate(splits: Splits) {
  const eventOwner = new Map<number, string>()
  const ids = new Set<number>()
  for (const name of ['train', 'dev', 'test'] as const) {
    const rows = splits[name]
    if (!rows.length) throw Error(`Empty grouping split: ${name}`)
    const earlier = new Map<number, EncoderRow>()
    for (const row of [...rows].sort(chronological)) {
      if (!Number.isSafeInteger(row.id) || row.id <= 0 || ids.has(row.id) ||
          !Number.isSafeInteger(row.eventId) || row.eventId <= 0 ||
          !Number.isFinite(row.createdAt.getTime()) ||
          typeof row.text !== 'string' || !row.text.trim() ||
          typeof row.gold !== 'string' || !row.gold.trim()) {
        throw Error('Invalid row or repeated message ID in grouping fixture')
      }
      ids.add(row.id)
      if (eventOwner.has(row.eventId) && eventOwner.get(row.eventId) !== name) {
        throw Error('Event appears in more than one split')
      }
      eventOwner.set(row.eventId, name)
      if (row.replyToId != null) {
        const parent = earlier.get(row.replyToId)
        if (!parent || parent.eventId !== row.eventId || parent.gold !== row.gold) {
          throw Error('A reply must follow and share the human label of its parent')
        }
      }
      earlier.set(row.id, row)
    }
  }
}

function trainingPairs(rows: EncoderRow[]) {
  const pairs: Pair[] = []
  const previous = new Map<number, Array<{ row: EncoderRow; tokens: Encoded }>>()
  for (const row of [...rows].sort(chronological)) {
    const tokens = encode(row.text)
    const recent = (previous.get(row.eventId) ?? []).filter(item => distance(item.row, row) <= PAIR_MINUTES)
    // Explicit replies are deterministic in production. They are excluded as query
    // examples so this candidate trains for the ambiguities the rule cannot settle.
    if (row.replyToId == null) {
      for (const { row: old, tokens: oldTokens } of recent) {
        pairs.push({ a: old, b: row, x: oldTokens, y: tokens, positive: Number(row.gold === old.gold) })
      }
    }
    previous.set(row.eventId, [...recent, { row, tokens }])
  }
  return pairs
}

function initialModel() {
  // Weighted bag-of-words starts as L2-normalized hashed token overlap.
  // The diagonal projection adapts it with pairwise supervision.
  return { weights: Array<number>(DIM).fill(1), bias: -1.5, lexical: 5, temporal: 0.45, speaker: 0 }
}
type Model = ReturnType<typeof initialModel>

function extras(a: EncoderRow, b: EncoderRow) {
  return { time: Math.exp(-distance(a, b) / 25), speaker: Number(a.speaker != null && a.speaker === b.speaker) }
}

function fit(rows: EncoderRow[]) {
  const pairs = trainingPairs(rows)
  const model = initialModel()
  const positives = pairs.filter(row => row.positive).length
  if (!positives || positives === pairs.length) throw Error('Training needs both positive and negative message pairs')
  let seed = 173
  const lr = 0.04
  for (let epoch = 0; epoch < 28; epoch++) {
    for (let j = pairs.length - 1; j > 0; j--) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      const k = seed % (j + 1)
      ;[pairs[j], pairs[k]] = [pairs[k], pairs[j]]
    }
    for (const { a, b, x, y, positive } of pairs) {
      const s = similarity(x, y, model.weights)
      const f = extras(a, b)
      const pred = logistic(model.bias + model.lexical * s.cosine + model.temporal * f.time + model.speaker * f.speaker)
      const err = pred - positive
      if (s.norm) {
        for (const i of new Set([...x.keys(), ...y.keys()])) {
          const u = x.get(i) ?? 0, v = y.get(i) ?? 0
          const grad = u * v / s.norm - s.cosine * 0.5 * (u * u / s.xx + v * v / s.yy)
          model.weights[i] = clip(model.weights[i] - lr * (err * model.lexical * grad + 0.01 * (model.weights[i] - 1)), 0.25, 3)
        }
      }
      model.bias = clip(model.bias - lr * err, -6, 6)
      model.lexical = clip(model.lexical - lr * err * s.cosine, 0, 12)
      model.temporal = clip(model.temporal - lr * err * f.time, -3, 3)
      model.speaker = clip(model.speaker - lr * err * f.speaker, -3, 3)
    }
  }
  return { model, pairCount: pairs.length, positives }
}

function predict(model: Model, rows: EncoderRow[], threshold: number): ThreadPrediction[] {
  const output = new Map<number, string>()
  const previous = new Map<number, Array<{ row: EncoderRow; tokens: Encoded; label: string }>>()
  for (const row of [...rows].sort(chronological)) {
    const tokens = encode(row.text)
    const recent = (previous.get(row.eventId) ?? []).filter(item => distance(item.row, row) <= PAIR_MINUTES)
    let label = row.replyToId == null ? undefined : output.get(row.replyToId)
    if (label === undefined) {
      let best = threshold
      for (const item of recent) {
        const f = extras(item.row, row)
        const sim = similarity(tokens, item.tokens, model.weights).cosine
        const score = logistic(model.bias + model.lexical * sim + model.temporal * f.time + model.speaker * f.speaker)
        if (score > best) { best = score; label = item.label }
      }
    }
    label ??= `topic-${row.id}`
    output.set(row.id, label)
    previous.set(row.eventId, [...recent, { row, tokens, label }])
  }
  return [...output].map(([id, label]) => ({ id, label }))
}

function calibrate(model: Model, rows: EncoderRow[]) {
  let threshold = 0.4
  let devF1 = -1
  for (const t of [0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6, 0.65, 0.7]) {
    const metrics = scoreGroupedPairs(rows, predict(model, rows, t))
    if ((metrics.f1 ?? 0) > devF1) { threshold = t; devF1 = metrics.f1 ?? 0 }
  }
  return { threshold, devF1 }
}

export function runConversationEncoderExperiment(splits: Splits) {
  validate(splits)
  const { model, pairCount, positives } = fit(splits.train)
  const frozen = initialModel()
  // Calibrate both models separately on dev; neither sees test annotations or text
  // until its model and threshold are frozen.
  const frozenDev = calibrate(frozen, splits.dev)
  const fineTunedDev = calibrate(model, splits.dev)
  return {
    dimensions: DIM, trainingPairCount: pairCount, positiveTrainingPairs: positives,
    development: { frozen: frozenDev, fineTuned: fineTunedDev },
    events: Object.fromEntries(Object.entries(splits).map(([name, rows]) => [name, new Set(rows.map(row => row.eventId)).size])),
    test: {
      baseline: evaluateTenMinuteBaseline(splits.test),
      frozen: scoreGroupedPairs(splits.test, predict(frozen, splits.test, frozenDev.threshold)),
      fineTuned: scoreGroupedPairs(splits.test, predict(model, splits.test, fineTunedDev.threshold)),
    },
  }
}

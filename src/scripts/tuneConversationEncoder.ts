import { readFile } from 'node:fs/promises'
import { runConversationEncoderExperiment, type EncoderRow, type Splits } from '../lib/conversationEncoderExperiment.js'

const [fixturePath = 'fixtures/conversation-encoder.synthetic.json'] = process.argv.slice(2)
type DiskRow = Omit<EncoderRow, 'createdAt'> & { createdAt: string }
const fixture = JSON.parse(await readFile(fixturePath, 'utf8')) as {
  source: string; train: DiskRow[]; dev: DiskRow[]; test: DiskRow[]
}
const splits = Object.fromEntries(['train', 'dev', 'test'].map(key => {
  const rows = fixture[key as keyof Splits]
  if (!Array.isArray(rows)) throw Error('Expected train, dev, test arrays')
  return [key, rows.map(row => ({ ...row, createdAt: new Date(row.createdAt) }))]
})) as Splits
console.log(JSON.stringify({ source: fixture.source, ...runConversationEncoderExperiment(splits) }, null, 2))

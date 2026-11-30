import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import test from 'node:test'
import { prisma } from './prisma.js'

const enabled = (() => {
  try {
    const db = new URL(process.env.DATABASE_URL ?? '')
    return process.env.BUBBLE_TEST_DATABASE === '1' &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(db.hostname) && db.pathname === '/bubble_test'
  } catch { return false }
})()

test('PostgreSQL and embedding boundary: event-local public text only; persisted vectors reused', { skip: !enabled }, async () => {
  const calls: string[][] = []
  const server = createServer(async (req, res) => {
    assert.equal(req.url, '/v1/embeddings')
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const body = JSON.parse(Buffer.concat(chunks).toString()) as { input: string[] }
    calls.push(body.input)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      object: 'list', model: 'local-stub', usage: { prompt_tokens: 0, total_tokens: 0 },
      data: body.input.map((input, index) => ({
        object: 'embedding', index, embedding: /ride|carpool/.test(input) ? [1, 0] : [0, 1],
      })),
    }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const oldUrl = process.env.OPENAI_BASE_URL
  const oldKey = process.env.OPENAI_API_KEY
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
  process.env.OPENAI_API_KEY = 'isolated-test-only'
  let userId: number | undefined
  let groupId: number | undefined
  let recipientId: number | undefined
  try {
    const { retrieveConversationContext } = await import('./conversationMemory.js')
    const label = `memory-test-${process.pid}-${Date.now()}`
    const user = await prisma.user.create({ data: { name: label, phone: label, passwordHash: 'local-test' } })
    userId = user.id
    const recipient = await prisma.user.create({ data: { name: label + '-recipient', phone: label + '-recipient', passwordHash: 'local-test' } })
    recipientId = recipient.id
    const group = await prisma.group.create({ data: { name: label, creatorId: user.id } })
    groupId = group.id
    const event = await prisma.event.create({ data: { name: label, groupId: group.id, creatorId: user.id } })
    const otherEvent = await prisma.event.create({ data: { name: label, groupId: group.id, creatorId: user.id } })
    const current = await prisma.conversation.create({ data: { eventId: event.id } })
    const older = await prisma.conversation.create({ data: { eventId: event.id } })
    const other = await prisma.conversation.create({ data: { eventId: otherEvent.id } })
    const newMessage = (eventId: number, conversationId: number, content: string) =>
      prisma.message.create({ data: { eventId, senderId: user.id, conversationId, content } })
    await newMessage(event.id, current.id, 'Can I get a ride?')
    await newMessage(event.id, older.id, 'I have room in the carpool')
    await newMessage(otherEvent.id, other.id, 'OTHER-EVENT: extra seats for a ride')
    // Seed a private message in its real production table without making this test
    // depend on Prisma generated types from the other workstream.
    await prisma.$executeRaw`
      INSERT INTO private_messages (event_id, sender_id, recipient_id, conversation_id, content)
      VALUES (${event.id}, ${user.id}, ${recipient.id}, ${older.id}, 'PRIVATE-SNIPPET: extra seats for a ride')
    `
    const query = { eventId: event.id, conversationId: current.id, query: 'ride' }
    const result = await retrieveConversationContext(query)
    assert.match(result.current, /get a ride/)
    assert.deepEqual(result.retrieved.map(r => r.conversationId), [older.id])
    assert.match(result.retrieved[0].text, /room in the carpool/)
    assert.doesNotMatch(JSON.stringify(calls), /PRIVATE-SNIPPET|OTHER-EVENT/)
    const cache = await prisma.$queryRaw<{ count: bigint }[]>`
      SELECT count(*) FROM conversation_memory_embeddings
      WHERE conversation_id IN (${current.id}, ${older.id})
    `
    assert.equal(Number(cache[0].count), 2)
    assert.deepEqual(await retrieveConversationContext(query), result)
    assert.deepEqual(calls[1], ['ride'])
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    if (oldUrl === undefined) delete process.env.OPENAI_BASE_URL
    else process.env.OPENAI_BASE_URL = oldUrl
    if (oldKey === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = oldKey
    if (groupId !== undefined) await prisma.group.delete({ where: { id: groupId } })
    if (userId !== undefined) await prisma.user.delete({ where: { id: userId } })
    if (recipientId !== undefined) await prisma.user.delete({ where: { id: recipientId } })
    await prisma.$disconnect()
  }
})

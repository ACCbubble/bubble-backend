import assert from 'node:assert/strict'
import test from 'node:test'
import Fastify from 'fastify'
import jwt from '@fastify/jwt'
import { prisma } from './prisma.js'
import { createMessageWithConversation } from './conversations.js'
import { enqueueMessageAnalysis, runOneMessageAnalysis } from './messageAnalysisQueue.js'
import { roundtableRoutes } from '../routes/roundtable.js'

const safe = (() => {
  if (process.env.BUBBLE_TEST_DATABASE !== '1') return false
  try {
    const url = new URL(process.env.DATABASE_URL ?? '')
    return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && url.pathname === '/bubble_test'
  } catch { return false }
})()

test('message worker applies grounded state once, protects private chat, and personalizes the Round Table', { skip: !safe }, async () => {
  const key = 'analysis-' + process.pid + '-' + Date.now()
  const [author, lowViewer, participant] = await Promise.all(['writer', 'viewer', 'participant'].map(name => prisma.user.create({
    data: { name, phone: key + '-' + name, passwordHash: 'local-only' },
  })))
  const group = await prisma.group.create({ data: { name: key, creatorId: author.id } })
  const app = Fastify()
  try {
    await app.register(jwt, { secret: 'fixture-only-not-production' })
    app.decorate('authenticate', async () => {})
    await app.register(roundtableRoutes)
    await app.ready()
    await prisma.groupMember.createMany({ data: [author, lowViewer, participant].map(user => ({ groupId: group.id, userId: user.id })) })
    const event = await prisma.event.create({ data: { groupId: group.id, creatorId: author.id, name: key } })
    await prisma.userAttribute.create({ data: { userId: lowViewer.id, key: 'has_car', score: 0.1 } })
    const needRide = await prisma.emojiType.upsert({ where: { name: 'needs_ride' },
      create: { name: 'needs_ride', description: 'Needs a ride', emoji: '🚘' }, update: {} })
    const mentionSecret = 'this is a private reminder'
    const grounded = 'I always use the bus. Can someone give me a ride Friday?'
    const source = await createMessageWithConversation({ eventId: event.id, senderId: author.id, content: grounded })
    await createMessageWithConversation({ eventId: event.id, senderId: participant.id, content: 'I can help.' })
    const ack = await createMessageWithConversation({ eventId: event.id, senderId: author.id, content: 'Thanks!' })
    const privateMessage = await createMessageWithConversation({ eventId: event.id, senderId: author.id, recipientId: lowViewer.id, content: mentionSecret })
    await enqueueMessageAnalysis(source.id)
    await enqueueMessageAnalysis(source.id)
    await enqueueMessageAnalysis(ack.id)
    await enqueueMessageAnalysis(privateMessage.id)
    const called: string[] = []
    const wake: Array<[number, boolean | undefined]> = []
    const deps: Parameters<typeof runOneMessageAnalysis>[0] = {
      memory: async request => {
        assert.equal(request.eventId, event.id)
        assert.equal(request.conversationId, source.conversationId)
        return { current: 'I can help.', retrieved: [{ conversationId: 2000, text: 'Weather discussion' }] }
      },
      classify: async input => {
        called.push(input.content)
        assert.equal(input.retrieved[0]?.text, 'Weather discussion')
        if (input.content === 'Thanks!') return { collapseQuote: 'Thanks!' }
        return {
          attributes: [
            { key: 'uses_transit', signal: 'positive', confidence: 0.93, quote: 'I always use the bus' },
            { key: 'has_car', signal: 'negative', confidence: 0.95, quote: 'I am selling my truck' },
          ],
          emojis: [{ emojiId: needRide.id, confidence: 0.91, quote: 'give me a ride Friday?' }],
          decisionQuote: 'give me a ride Friday?',
        }
      },
      schedulePlanner: async (_eventId, _conversationId, messageId, important) => { wake.push([messageId, important]) },
    }
    assert.equal(await runOneMessageAnalysis(deps), true)
    assert.equal(await runOneMessageAnalysis(deps), true)
    assert.equal(await runOneMessageAnalysis(deps), false)
    assert.deepEqual(called, [grounded, 'Thanks!'])
    assert.deepEqual(wake, [[source.id, false], [source.id, true], [ack.id, false]])
    const persisted = await prisma.userAttribute.findMany({ where: { userId: author.id } })
    assert.equal(persisted.length, 1)
    assert.equal(persisted[0].key, 'uses_transit')
    assert.ok(persisted[0].score > 0.35)
    const states = await prisma.$queryRaw<{ emoji_type_id: number }[]>`
      SELECT emoji_type_id FROM conversation_user_state WHERE event_id = ${event.id}`
    assert.deepEqual(states, [{ emoji_type_id: needRide.id }])
    const hidden = await prisma.$queryRaw<{ viewer_id: number; hidden_summary: string }[]>`
      SELECT viewer_id,hidden_summary FROM message_presentation WHERE message_id = ${ack.id}`
    assert.deepEqual(hidden, [{ viewer_id: lowViewer.id, hidden_summary: 'Thanks!' }])

    const table = async (userId: number) => {
      const response = await app.inject({ method: 'GET', url: '/roundtable?eventId=' + event.id,
        headers: { authorization: 'Bearer ' + app.jwt.sign({ userId, name: 'fixture', jti: 'local-' + userId }) } })
      assert.equal(response.statusCode, 200, response.payload)
      assert.ok(!response.payload.includes(mentionSecret))
      const data: { members: Array<{ userId: number; emojis: Array<{ emojiId: number }> }> } = response.json()
      return data.members.find(m => m.userId === author.id)?.emojis
    }
    assert.deepEqual(await table(lowViewer.id), [])
    assert.equal((await table(participant.id))?.[0].emojiId, needRide.id)
  } finally {
    await app.close()
    await prisma.group.delete({ where: { id: group.id } })
    await prisma.user.deleteMany({ where: { id: { in: [author.id, lowViewer.id, participant.id] } } })
    await prisma.$disconnect()
  }
})

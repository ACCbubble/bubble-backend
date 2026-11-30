import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import Fastify from 'fastify';
import { prisma } from '../lib/prisma.js';
import { demoOwnerPhone } from '../lib/chatAccess.js';
import { writePoll } from '../lib/pollWorkflows.js';
import { createMessageWithConversation } from '../lib/conversations.js';

const url = new URL(process.env.DATABASE_URL ?? 'postgres://localhost/unavailable');
const enabled = process.env.BUBBLE_TEST_DATABASE === '1' && url.pathname === '/bubble_test'
  && ['127.0.0.1','localhost'].includes(url.hostname);

test('one-time demo reset atomically reseeds chat and poll, preserving accounts, memberships and unrelated events', {skip:!enabled}, async () => {
  const { demoRoutes } = await import('./demo.js');
  const owner = await prisma.user.create({data:{name:'Demo owner',phone:demoOwnerPhone,passwordHash:'unchanged'}});
  const guest = await prisma.user.create({data:{name:'Guest',phone:'disposable-demo-reset-guest',passwordHash:'unchanged'}});
  const group = await prisma.group.create({data:{name:'Demo',creatorId:owner.id}});
  const other = await prisma.group.create({data:{name:'Unrelated',creatorId:owner.id}});
  const app = Fastify();
  try {
    await app.register(demoRoutes);
    const event = await prisma.event.create({data:{name:'Old Demo',groupId:group.id,creatorId:owner.id}});
    const untouched = await prisma.event.create({data:{name:'Other',groupId:other.id,creatorId:owner.id}});
    await prisma.groupMember.create({data:{groupId:group.id,userId:guest.id}});
    const source = await createMessageWithConversation({eventId:event.id,senderId:owner.id,content:'Old public'});
    await createMessageWithConversation({eventId:event.id,senderId:owner.id,recipientId:guest.id,content:'Old private'});
    await createMessageWithConversation({eventId:event.id,senderId:guest.id,replyToId:source.id,content:'Old reply'});
    const poll = await writePoll({eventId:event.id,userId:owner.id,question:'Old poll',options:[{optionText:'Yes'}]});
    await prisma.votes.create({data:{poll_id:poll.id,option_id:poll.options[0].id,user_id:guest.id}});
    process.env.DEMO_RESET_ONCE_EVENT_ID = String(event.id);
    process.env.DEMO_RESET_ONCE_SHA256 = createHash('sha256').update('local-once-only').digest('hex');

    const reset = (key: string) => app.inject({method:'POST',url:'/demo/reset',headers:{'x-demo-secret':key}});
    assert.equal((await reset('wrong')).statusCode, 401);
    const attempts = await Promise.all([reset('local-once-only'),reset('local-once-only')]);
    assert.deepEqual(attempts.map(r=>r.statusCode).sort(),[200,409],attempts.map(r=>r.body).join(', '));
    const outcome = attempts.find(r=>r.statusCode === 200)?.json();
    assert.equal(outcome.groupId,group.id);
    assert.notEqual(outcome.eventId,event.id);
    assert.equal((await app.inject('/demo')).json().eventId,outcome.eventId);
    assert.equal(await prisma.event.count({where:{id:event.id}}),0);
    assert.equal(await prisma.event.count({where:{id:untouched.id}}),1);
    assert.equal(await prisma.privateMessage.count({where:{eventId:event.id}}),0);
    assert.equal(await prisma.votes.count({where:{poll_id:poll.id}}),0);
    assert.equal(await prisma.groupMember.count({where:{groupId:group.id,userId:guest.id}}),1);
    assert.equal((await prisma.user.findUniqueOrThrow({where:{id:owner.id}})).passwordHash,'unchanged');
    const restored = await prisma.polls.findFirstOrThrow({where:{event_id:outcome.eventId}});
    assert.equal(restored.question,'When should we meet?');
    assert.equal(restored.setup_field,'eventTime');
    assert.equal(await prisma.message.count({where:{eventId:outcome.eventId}}),2);
    assert.equal(await prisma.conversation.count({where:{eventId:outcome.eventId}}),1);
    process.env.DEMO_RESET_ONCE_EVENT_ID = String(outcome.eventId);
    assert.equal((await app.inject({ method:'POST', url:'/demo/reset?mode=empty' })).statusCode,401);
    const cleared = await app.inject({ method:'POST', url:'/demo/reset?mode=empty',
      headers:{'x-demo-secret':'local-once-only'} });
    assert.equal(cleared.statusCode,200,cleared.body);
    const emptyId = cleared.json().eventId;
    assert.equal((await app.inject('/demo')).json().eventId,emptyId);
    const empty = await prisma.event.findUniqueOrThrow({where:{id:emptyId}});
    assert.equal(empty.name,'Demo');
    assert.equal(empty.description,null);
    assert.equal(empty.location,null);
    assert.equal(empty.eventTime,null);
    assert.equal(await prisma.message.count({where:{eventId:emptyId}}),0);
    assert.equal(await prisma.polls.count({where:{event_id:emptyId}}),0);
    assert.equal(await prisma.groupMember.count({where:{groupId:group.id,userId:guest.id}}),1);

    await prisma.groupMember.create({data:{groupId:group.id,userId:owner.id,role:'owner'}});
    await prisma.groupMember.create({data:{groupId:other.id,userId:guest.id}});
    process.env.DEMO_RESET_SECRET = 'local-repeatable-key';
    const full = (key: string) => app.inject({method:'POST',url:'/demo/reset?mode=full',headers:{'x-demo-secret':key}});
    assert.equal((await full('local-repeatable-key')).statusCode,401);
    assert.equal((await full('local-once-only')).statusCode,409);
    process.env.DEMO_RESET_ONCE_EVENT_ID = String(emptyId);
    const clearedFully = await full('local-once-only');
    assert.equal(clearedFully.statusCode,200,clearedFully.body);
    const fullyReset = clearedFully.json();
    assert.equal(fullyReset.removedMembers,2);
    assert.equal(fullyReset.memberCount,0);
    assert.equal(await prisma.groupMember.count({where:{groupId:group.id}}),0);
    assert.equal(await prisma.groupMember.count({where:{groupId:other.id,userId:guest.id}}),1);
    assert.equal(await prisma.user.count({where:{id:{in:[owner.id,guest.id]}}}),2);
    assert.equal(await prisma.event.count({where:{id:untouched.id}}),1);
    assert.equal((await app.inject('/demo')).json().eventId,fullyReset.eventId);
    assert.equal(await prisma.message.count({where:{eventId:fullyReset.eventId}}),0);
    assert.equal(await prisma.polls.count({where:{event_id:fullyReset.eventId}}),0);
    assert.equal((await full('local-once-only')).statusCode,409);

  } finally {
    delete process.env.DEMO_RESET_SECRET;
    delete process.env.DEMO_RESET_ONCE_SHA256;
    delete process.env.DEMO_RESET_ONCE_EVENT_ID;
    await app.close();
    await prisma.$disconnect();
  }
});

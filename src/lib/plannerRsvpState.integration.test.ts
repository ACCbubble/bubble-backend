import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import jwt from '@fastify/jwt';
import { prisma } from './prisma.js';
import { createMessageWithConversation } from './conversations.js';
import { normalizeMessageAnalysis } from './messageAnalysisQueue.js';
import { schedulePlannerForMessage, processEventPlannerQueueOnce } from './eventPlanner.js';
import { roundtableRoutes } from '../routes/roundtable.js';

const url = new URL(process.env.DATABASE_URL ?? 'postgres://localhost/unavailable');
const enabled = process.env.BUBBLE_TEST_DATABASE === '1' && url.pathname === '/bubble_test' && ['127.0.0.1','localhost'].includes(url.hostname);

test('Agent 2 and the real Round Table reconcile explicit yes, condition, confirmation, retraction, and explicit no', {skip:!enabled}, async () => {
  const suffix='rsvp-fixture-'+Date.now();
  const users=await Promise.all(['Colin','Andy'].map(name=>prisma.user.create({data:{name,phone:suffix+name,passwordHash:'test-only'}})));
  const [colin,andy]=users;
  const group=await prisma.group.create({data:{name:suffix,creatorId:colin.id}});
  const app=Fastify();
  const originalBase=process.env.OPENAI_BASE_URL;
  const originalKey=process.env.OPENAI_API_KEY;
  // Deliberately unavailable: the planner must persist reconciled explicit state before trying AI.
  process.env.OPENAI_API_KEY='test-only';
  process.env.OPENAI_BASE_URL='http://127.0.0.1:9/v1';
  try {
    await app.register(jwt,{secret:'local-test-only'});
    app.decorate("authenticate",async()=>{});
    await app.register(roundtableRoutes);
    await app.ready();
    await prisma.groupMember.createMany({data:users.map(u=>({groupId:group.id,userId:u.id}))});
    const event=await prisma.event.create({data:{groupId:group.id,creatorId:colin.id,name:'Dinner'}});
    const upsert=(name:string,emoji:string)=>prisma.emojiType.upsert({where:{name},create:{name,emoji,description:name},update:{}});
    const [yes,no]=await Promise.all([upsert('coming','✅'),upsert('not_coming','❌')]);
    const chat=(senderId:number,content:string,recipientId?:number)=>createMessageWithConversation({eventId:event.id,senderId,content,recipientId});
    const latest=async (m: Awaited<ReturnType<typeof chat>>) => {
      await schedulePlannerForMessage(event.id,m.conversationId,m.id,true);
      await processEventPlannerQueueOnce({warn:()=>{}});
    };
    const badge=async()=>{
      const r=await app.inject({url:`/roundtable?eventId=${event.id}`,headers:{authorization:'Bearer '+app.jwt.sign({userId:colin.id,name:'Colin',jti:'fixture-rsvp'})}});
      assert.equal(r.statusCode,200,r.body);
      return (r.json().members as Array<{userId:number,emojis:Array<{emojiId:number,topQuotes:string[]}>}>)
        .find(m=>m.userId===colin.id)?.emojis.find(b=>[yes.id,no.id].includes(b.emojiId));
    };
    await chat(colin.id,'actually i can go');
    const condition=await chat(colin.id,'i cant go if anyone is bringing a cat');
    await chat(andy.id,"I'm bringing my cat",colin.id); // private evidence must not flip public status
    const fake = [{emojiId:no.id,confidence:0.99,quote:condition.content}];
    assert.deepEqual(normalizeMessageAnalysis({emojis:fake}, condition.content,[yes,no]).signals,[]);
    // Simulate bad evidence left behind by the earlier release.
    await prisma.messageContextEvidence.create({data:{messageId:condition.id,emojiTypeId:no.id,confidence:.99,displayQuote:condition.content}});
    assert.equal((await badge())?.emojiId, yes.id, 'older messages should recover even before next wake');
    await latest(condition);
    assert.deepEqual(await prisma.$queryRaw`SELECT status, fact FROM planner_conditional_rsvps WHERE event_id=${event.id}`,
      [{status:'coming',fact:'unreported'}]);
    assert.equal((await badge())?.emojiId,yes.id);
    assert.deepEqual((await badge())?.topQuotes,['actually i can go',condition.content]);
    await latest(await chat(andy.id,"im bringing my cat. Should we go to the zoo instead"));
    assert.equal((await badge())?.emojiId,no.id);
    await latest(await chat(andy.id,"Actually I'm not bringing my cat"));
    assert.equal((await badge())?.emojiId,yes.id);
    await latest(await chat(colin.id,"I can't go"));
    assert.equal((await badge())?.emojiId,no.id);
  } finally {
    if(originalBase===undefined) delete process.env.OPENAI_BASE_URL; else process.env.OPENAI_BASE_URL=originalBase;
    if(originalKey===undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY=originalKey;
    await app.close(); await prisma.group.delete({where:{id:group.id}}); await prisma.user.deleteMany({where:{id:{in:users.map(u=>u.id)}}}); await prisma.$disconnect();
  }
});

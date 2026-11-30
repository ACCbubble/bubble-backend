import assert from 'node:assert/strict';
import test from 'node:test';
import { applyConfirmedPollDecision, pollMeaning, wakePlannerForPoll } from './plannerPollDecisions.js';
import { processEventPlannerQueueOnce } from './eventPlanner.js';
import { createPollForEvent } from './pollWorkflows.js';
import { prisma } from './prisma.js';

test('interpret only the accepted decision, not adjacent details',()=>{
  assert.deepEqual(pollMeaning('Should we go to the zoo instead?','Yes'),{field:'activity',value:'zoo',venueKind:'zoo'});
  assert.deepEqual(pollMeaning('Should we visit an aquarium?','Yes'),{field:'activity',value:'aquarium',venueKind:'aquarium'});
  assert.equal(pollMeaning('Should we go to the zoo instead?','No'),null);
  assert.equal(pollMeaning('Which venue?','The zoo',{field:'location',value:'the zoo'}),null);
  assert.equal(pollMeaning('Which venue?','Riverside Park',{field:'time',value:'Riverside Park'}),null);
  assert.equal(pollMeaning('Which activity?','Workshop',{field:'activity',value:'Workshop',venueKind:'Oak Street'} )?.venueKind,undefined);
  assert.deepEqual(pollMeaning('Should we do an origami workshop?','Yes',{field:'activity',value:'origami workshop'}),{field:'activity',value:'origami workshop',venueKind:undefined});
  assert.equal(pollMeaning('Should we do an origami workshop?','Yes',{field:'activity',value:'dinner'}),null);
});
const url=new URL(process.env.DATABASE_URL??'postgres://localhost/unavailable');
const enabled=process.env.BUBBLE_TEST_DATABASE==='1'&&url.pathname==='/bubble_test'&&['127.0.0.1','localhost'].includes(url.hostname);
test('planner reads votes, waits for a group majority, changes activity only and posts one reusable venue poll',{skip:!enabled},async()=>{
  const prefix='planner-poll-'+Date.now();
  const users=await Promise.all([1,2,3].map(i=>prisma.user.create({data:{name:'Fixture '+i,phone:prefix+i,passwordHash:'test'}})));
  const group=await prisma.group.create({data:{name:prefix,creatorId:users[0].id}});
  const saved=[process.env.OPENAI_BASE_URL,process.env.OPENAI_API_KEY];
  process.env.OPENAI_BASE_URL='http://127.0.0.1:9/v1'; process.env.OPENAI_API_KEY='test-only';
  try {
    await prisma.groupMember.createMany({data:users.map(user=>({groupId:group.id,userId:user.id}))});
    const event=await prisma.event.create({data:{groupId:group.id,name:'Dinner',creatorId:users[0].id,eventTime:new Date('2026-12-02T15:00:00Z')}});
    const placeholder=await createPollForEvent({eventId:event.id,userId:users[0].id,question:'Where?',options:[],setupField:'location',allowsSuggestions:true});
    const poll=await createPollForEvent({eventId:event.id,userId:users[0].id,question:'Should we go to the zoo instead?',options:[{optionText:'Yes'},{optionText:'No'}]});
    const yes=poll.pollState.options.find(o=>o.optionText==='Yes')!.id;
    const vote=(userId:number)=>prisma.votes.create({data:{poll_id:poll.pollId,option_id:yes,user_id:userId,created_at:new Date()}});
    await vote(users[0].id);
    await wakePlannerForPoll(poll.pollId);
    await processEventPlannerQueueOnce({warn:()=>{}});
    assert.equal((await prisma.event.findUniqueOrThrow({where:{id:event.id}})).name,'Dinner');
    await vote(users[1].id);
    await wakePlannerForPoll(poll.pollId);
    await processEventPlannerQueueOnce({warn:()=>{}});
    const updated=await prisma.event.findUniqueOrThrow({where:{id:event.id}});
    assert.deepEqual([updated.name,updated.description,updated.location,updated.eventTime],[ 'Zoo outing','Plan: zoo.',null,event.eventTime ]);
    assert.equal((await prisma.polls.findUniqueOrThrow({where:{id:poll.pollId}})).is_active,false);
    const where=await prisma.polls.findUniqueOrThrow({where:{id:placeholder.pollId}});
    assert.deepEqual([where.question,where.setup_field,where.allows_suggestions],['Which zoo?','location',true]);
    assert.deepEqual(await prisma.$transaction(tx=>applyConfirmedPollDecision(tx,event.id)),[]);
    assert.equal(await prisma.polls.count({where:{event_id:event.id}}),2);
  } finally {
    for(const [index,key] of ['OPENAI_BASE_URL','OPENAI_API_KEY'].entries()) {
      if(saved[index]===undefined) delete process.env[key]; else process.env[key]=saved[index];
    }
    const ids=(await prisma.polls.findMany({where:{events:{groupId:group.id}},select:{id:true}})).map(p=>p.id);
    await prisma.votes.deleteMany({where:{poll_id:{in:ids}}}); await prisma.options.deleteMany({where:{poll_id:{in:ids}}});
    await prisma.polls.deleteMany({where:{id:{in:ids}}}); await prisma.group.delete({where:{id:group.id}});
    await prisma.user.deleteMany({where:{id:{in:users.map(u=>u.id)}}}); await prisma.$disconnect();
  }
});

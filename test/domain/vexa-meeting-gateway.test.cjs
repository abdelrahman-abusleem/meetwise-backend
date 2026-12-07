const test = require('node:test');
const assert = require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {VexaMeetingGateway,vexaNativeMeetingId}=require('../../libs/meetings/src/infrastructure/capture/vexa-meeting-gateway.ts');
const config={
  baseUrl:'https://vexa.example.invalid',
  botToken:'bot-fixture-only',transcriptToken:'transcript-fixture-only',
  botName:'MeetWise transcription test',timeoutMs:1000,
  maxResponseBytes:65536,maxSegments:4,maxTranscriptTextBytes:4096,
};
const input=()=>({
  meetingId:randomUUID(),botSessionId:randomUUID(),attempt:1,
  idempotencyKey:randomUUID(),joinUrl:'https://meet.google.com/abc-defg-hij',
});
const row=(status='requested')=>({id:321,platform:'google_meet',native_meeting_id:'abc-defg-hij',status});
const response=(body,status=200)=>new Response(JSON.stringify(body),{status});
const grant=()=>({consumeStart:async()=>true,authorizeRead:async()=>true});

test('Vexa spawn consumes a one-shot claim and preserves record identity; waiting is not admission',async()=>{
  let consumed=false,calls=0;
  const gateway=new VexaMeetingGateway(config,{
    async consumeStart(identity){
      assert.equal(identity.nativeMeetingId,'abc-defg-hij');
      if(consumed)return false;
      consumed=true;return true;
    },
    async authorizeRead(){return true},
  },async(url,init)=>{
    calls++;
    assert.equal(init.redirect,'error');
    assert.equal(url,config.baseUrl+'/bots');
    assert.equal(init.headers['x-api-key'],config.botToken);
    assert.deepEqual(JSON.parse(init.body),{
      platform:'google_meet',native_meeting_id:'abc-defg-hij',bot_name:config.botName,
      task:'transcribe',transcribe_enabled:true,recording_enabled:false,voice_agent_enabled:false,
    });
    return response(row('awaiting_admission'),201);
  });
  const job=input();
  const result=await gateway.start(job);
  assert.deepEqual(result,{
    kind:'ACCEPTED',observation:'WAITING_FOR_HOST',
    session:{meetingId:job.meetingId,botSessionId:job.botSessionId,attempt:1,nativeMeetingId:'abc-defg-hij',providerMeetingId:321},
  });
  assert.deepEqual(await gateway.start(job),{kind:'REFUSED'});
  assert.equal(calls,1);
  for(const bad of ['https://meet.google.com.evil.invalid/abc-defg-hij','https://meet.google.com/abc-defg-hij?x=1','http://meet.google.com/abc-defg-hij','https://user@meet.google.com/abc-defg-hij','https://meet.google.com/abc-defg-hij/extra']){
    assert.equal(vexaNativeMeetingId(bad),null);
    assert.deepEqual(await gateway.start({...job,joinUrl:bad}),{kind:'REFUSED'});
  }
  assert.equal(calls,1);
  assert.throws(()=>new VexaMeetingGateway({...config,baseUrl:'http://vexa.example.invalid'},grant()),/gateway-invalid/);
});

test('ambiguous Vexa create never permits a second POST',async()=>{
  for(const transport of [
    async()=>{throw Error('private fixture network error')},
    async()=>response({detail:'already active'},409),
    async()=>response({detail:'unavailable'},503),
    async()=>response({...row(),native_meeting_id:'xxx-yyyy-zzz'},201),
    async()=>response({...row(),status:'completed'},201),
    async()=>response({id:321},201),
    async()=>new Response('x'.repeat(70000),{status:201}),
  ]){
    let calls=0,claimed=false;
    const gateway=new VexaMeetingGateway(config,{
      ...grant(),consumeStart:async()=>{if(claimed)return false;claimed=true;return true;},
    },async(...args)=>{calls++;return transport(...args)});
    const job=input();
    assert.deepEqual(await gateway.start(job),{kind:'UNKNOWN'});
    assert.deepEqual(await gateway.start(job),{kind:'REFUSED'});
    assert.equal(calls,1);
  }
});

test('status and transcript use exact provider ID and scoped credentials; mutable or mismatched data are unavailable',async()=>{
  const job=input();
  const session={meetingId:job.meetingId,botSessionId:job.botSessionId,attempt:1,nativeMeetingId:'abc-defg-hij',providerMeetingId:321};
  let status='active',allowed=true,body,readCalls=0;
  const segment=(segment_id,start,end,text,speaker)=>({segment_id,start,end,text,speaker,language:'ar',completed:true});
  const segments=[segment('s2',2,3,'later',null),segment('s1',0.125,1,'first','Speaker label')];
  body={...row('completed'),segments};
  const gateway=new VexaMeetingGateway(config,{
    ...grant(),authorizeRead:async()=>allowed,
  },async(url,init)=>{
    readCalls++;
    assert.equal(init.method,'GET');
    assert.equal(init.headers['x-api-key'],config.transcriptToken);
    if(url===config.baseUrl+'/meetings/321')return response(row(status));
    assert.equal(url,config.baseUrl+'/transcripts/by-id/321');
    return response(body);
  });
  assert.equal(await gateway.observe(session),'ADMITTED');
  status='awaiting_admission';
  assert.equal(await gateway.observe(session),'WAITING_FOR_HOST');
  status='failed';
  assert.equal(await gateway.observe(session),'FAILED');
  const candidate=await gateway.readCompletedCandidate(session);
  assert.equal(candidate.kind,'CANDIDATE');
  assert.deepEqual(candidate.segments,[
    {providerSegmentId:'s1',startMs:125,endMs:1000,text:'first',speakerLabel:'Speaker label',language:'ar'},
    {providerSegmentId:'s2',startMs:2000,endMs:3000,text:'later',speakerLabel:null,language:'ar'},
  ]);
  for(const invalid of [
    {...body,id:999},{...body,native_meeting_id:'xxx-yyyy-zzz'},{...body,status:'active'},
    {...body,segments:[]},{...body,segments:[{...segments[0],completed:false}]},
    {...body,segments:[segments[0],segments[0]]},{...body,segments:[{...segments[0],end:1}]},
    {...body,segments:[{...segments[0],text:'x'.repeat(4097)}]},
  ]){
    body=invalid;
    assert.deepEqual(await gateway.readCompletedCandidate(session),{kind:'UNAVAILABLE'});
    body={...row('completed'),segments};
  }
  const before=readCalls;
  allowed=false;
  assert.equal(await gateway.observe(session),'UNCERTAIN');
  assert.deepEqual(await gateway.readCompletedCandidate(session),{kind:'UNAVAILABLE'});
  assert.equal(readCalls,before);
});

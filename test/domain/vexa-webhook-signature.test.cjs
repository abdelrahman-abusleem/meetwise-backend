const test=require('node:test');
const assert=require('node:assert/strict');
const {createHmac,randomUUID}=require('node:crypto');
const {VexaWebhookSignatureVerifier}=require('../../libs/meetings/src/infrastructure/capture/vexa-webhook-signature.ts');
const secret=Buffer.alloc(32,89),connectionId=randomUUID(),now=1796600000;
const signature=(body,stamp=String(now),key=secret)=>'sha256='+createHmac('sha256',key).update(stamp+'.','ascii').update(body).digest('hex');
const verifier=()=>new VexaWebhookSignatureVerifier(connectionId,secret,300,4096);
test('Vexa raw-body signature authenticates exact bytes and binds connection and timestamp',()=>{
  const v=verifier();
  const raw=Buffer.from('{ "event_type":"meeting.completed", "data":{"meeting":{"id":321}} }');
  const result=v.verify(raw,signature(raw),String(now),now);
  assert.equal(result.kind,'VERIFIED');
  assert.equal(result.connectionId,connectionId);
  assert.equal(result.signedAtSeconds,now);
  assert.equal(result.eventType,'meeting.completed');
  assert.deepEqual(result.payload,JSON.parse(raw.toString()));
  const modified=Buffer.from(JSON.stringify(JSON.parse(raw.toString())));
  assert.deepEqual(v.verify(modified,signature(raw),String(now),now),{kind:'REJECTED'});
  assert.deepEqual(v.verify(raw,signature(raw,String(now),Buffer.alloc(32,90)),String(now),now),{kind:'REJECTED'});
  assert.deepEqual(v.verify(raw,signature(raw),String(now+1),now),{kind:'REJECTED'});
});
test('Vexa verifier rejects old/future events, legacy auth, oversized or malformed bytes and unknown event kinds',()=>{
  const v=verifier(),raw=Buffer.from('{"event_type":"meeting.started"}');
  for(const stamp of [String(now-301),String(now+301),'0','000'+now,'1.2','1e9','9007199254740992']){
    assert.deepEqual(v.verify(raw,signature(raw,stamp),stamp,now),{kind:'REJECTED'});
  }
  for(const header of ['Bearer fixture','sha256=abc',undefined,[signature(raw)]]){
    assert.deepEqual(v.verify(raw,header,String(now),now),{kind:'REJECTED'});
  }
  for(const body of [Buffer.alloc(4097),Buffer.from('{'),Buffer.from([255]),Buffer.from('[]'),Buffer.from('{"event_type":"not-supported"}')]){
    assert.deepEqual(v.verify(body,signature(body),String(now),now),{kind:'REJECTED'});
  }
  assert.deepEqual(v.verify(raw.toString(),signature(raw),String(now),now),{kind:'REJECTED'});
  assert.throws(()=>new VexaWebhookSignatureVerifier(connectionId,Buffer.alloc(8),300,4096),/verifier-invalid/);
});

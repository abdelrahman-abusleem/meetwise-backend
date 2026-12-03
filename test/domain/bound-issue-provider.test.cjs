const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const {
  BoundIssueProvider,
} = require('../../libs/external-actions/src/infrastructure/bound-issue-provider.ts');

const shared = {
  token: 'synthetic-token',
  correlationKey: Buffer.alloc(32, 71),
  timeoutMs: 1000,
  maxRequestBytes: 65536,
  maxResponseBytes: 65536,
};
const gh = {
  ...shared,
  destination: 'github',
  targetKey: 'fixture/repo',
  apiVersion: '2026-03-10',
  creatorId: '123',
};
const jira = {
  ...shared,
  destination: 'jira',
  site: 'fixture.atlassian.net',
  email: 'fixture@example.invalid',
  targetKey: 'TEST',
  issueTypeId: '10001',
  creatorId: 'fixture-account',
};
const instruction = (cfg) => ({
  executionId: randomUUID(),
  approvedSnapshotId: randomUUID(),
  destination: cfg.destination,
  targetKey: cfg.targetKey,
  operation: 'CREATE',
  approvedPayload: { title: 'Synthetic title', body: 'Synthetic approved text' },
});
const response = (data, status = 200) =>
  new Response(JSON.stringify(data), { status });

test('GitHub creates once on its bound repository and reconciles only authenticated matching evidence', async () => {
  const input = instruction(gh);
  let calls = 0;
  let issue;
  let list;
  const provider = new BoundIssueProvider(gh, async (url, init) => {
    calls++;
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.authorization, 'Bearer ' + gh.token);
    if (init.method === 'POST') {
      assert.equal(url, 'https://api.github.com/repos/fixture/repo/issues');
      const payload = JSON.parse(init.body);
      assert.deepEqual(Object.keys(payload).sort(), ['body','title']);
      assert.match(payload.body, /meetwise-execution:[a-f0-9]{64}$/);
      issue = { number: 42, body: payload.body, user: { id: 123 }, html_url: 'https://github.com/fixture/repo/issues/42' };
      list = [issue];
      return response(issue, 201);
    }
    assert.equal(url, 'https://api.github.com/repos/fixture/repo/issues?state=all&per_page=100&page=1');
    return response(list);
  });
  const ref = { externalId: '42', externalUrl: 'https://github.com/fixture/repo/issues/42' };
  assert.deepEqual(await provider.executeDispatch(input), { k: 'CONFIRMED', ...ref });
  assert.deepEqual(await provider.lookupExternalByCorrelation(input), { k: 'FOUND', ...ref });
  for (const invalid of [[], [{...issue,user:{id:999}}], [issue,issue], [{...issue,pull_request:{}}], [{...issue,html_url:'https://evil.example/42'}], Array(100).fill(issue)]) {
    list = invalid;
    assert.deepEqual(await provider.lookupExternalByCorrelation(input), {k:'UNCERTAIN'});
  }
  const before = calls;
  assert.equal((await provider.executeDispatch({...input,targetKey:'other/repo'})).k,'PERMANENT_DENIED');
  assert.equal((await provider.executeDispatch({...input,approvedPayload:{...input.approvedPayload,assignees:['other']}})).k,'PERMANENT_DENIED');
  assert.equal(calls,before);
});

test('Jira Cloud uses bound issue type, ADF and correlation; empty search never proves no effect', async () => {
  const input = instruction(jira);
  let fields;
  let issues;
  let complete = true;
  const provider = new BoundIssueProvider(jira, async (url, init) => {
    const body = JSON.parse(init.body);
    assert.equal(init.headers.authorization,'Basic '+Buffer.from(jira.email+':'+jira.token).toString('base64'));
    if (url.endsWith('/rest/api/3/issue')) {
      fields = body.fields;
      assert.deepEqual(fields.project,{key:'TEST'});
      assert.deepEqual(fields.issuetype,{id:'10001'});
      assert.equal(fields.description.type,'doc');
      assert.equal(fields.description.version,1);
      issues = [{id:'10002',key:'TEST-42',fields:{...fields,creator:{accountId:jira.creatorId}}}];
      return response({id:'10002',key:'TEST-42'},201);
    }
    assert.equal(url,'https://fixture.atlassian.net/rest/api/3/search/jql');
    assert.equal(body.jql,'project = "TEST" AND labels = "'+fields.labels[0]+'"');
    return response({isLast:complete,issues});
  });
  const ref={externalId:'10002',externalUrl:'https://fixture.atlassian.net/browse/TEST-42'};
  assert.deepEqual(await provider.executeDispatch(input),{k:'CONFIRMED',...ref});
  assert.deepEqual(await provider.lookupExternalByCorrelation(input),{k:'FOUND',...ref});
  complete=false;
  assert.deepEqual(await provider.lookupExternalByCorrelation(input),{k:'UNCERTAIN'});
  complete=true;
  issues=[];
  assert.deepEqual(await provider.lookupExternalByCorrelation(input),{k:'UNCERTAIN'});
  assert.throws(()=>new BoundIssueProvider({...jira,site:'fixture.atlassian.net.evil.example'}),/config-invalid/);
});

test('lost response and ambiguous HTTP errors are never treated as retry permission', async () => {
  const input=instruction(gh);
  for (const transport of [
    async()=>{throw Error('private transport failure')},
    async()=>response({error:'private body'},503),
    async()=>response({error:'private body'},422),
    async()=>response({number:42},201),
    async()=>new Response('x'.repeat(70000),{status:201}),
  ]) {
    let calls=0;
    const provider=new BoundIssueProvider(gh,async(...args)=>{calls++;return transport(...args)});
    assert.deepEqual(await provider.executeDispatch(input),{k:'UNKNOWN_EFFECT'});
    assert.equal(calls,1);
  }
});

test('provider registry cannot cross department, connection, route or target boundaries', () => {
  const {BoundIssueProviderRegistry}=require('../../libs/external-actions/src/infrastructure/bound-issue-provider.ts');
  const binding={routeId:randomUUID(),connectionId:randomUUID(),departmentId:randomUUID(),config:gh};
  const registry=new BoundIssueProviderRegistry([binding],()=>{throw Error('unexpected network')});
  const identity={...binding,destination:'github',targetKey:gh.targetKey};
  assert.ok(registry.select(identity));
  for(const key of ['routeId','connectionId','departmentId','destination','targetKey']){
    assert.equal(registry.select({...identity,[key]:randomUUID()}),null);
  }
  assert.throws(()=>new BoundIssueProviderRegistry([binding,binding]),/config-invalid/);
});

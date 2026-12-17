// Independent local acceptance: two isolated browser clients and four synthetic
// agent tickets, all requests made only against the compiled Worker in process.
// node --test sites-mvp/test/swarm-task-acceptance.test.mjs (Node 24+, Python 3.11+)
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync, readdirSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

const base = fileURLToPath(new URL('../', import.meta.url));
const origin = 'https://evobubble.invalid';
const swarms = '/api/tasks/swarms', tasks = '/api/tasks', mcp = '/api/agent/mcp';
const protocol = '2025-11-25';
const idFormat = /^[0-9a-f]{32}$/;

// Match D1 statement binding and atomic batches, not implementation query order.
function adapter(db) {
  function prepare(sql) {
    const stmt = db.prepare(sql);
    function bind(...params) {
      const run = () => {
        if (!stmt.columns().length) {
          const {changes} = stmt.run(...params);
          return {success:true, results:[], meta:{changes}};
        }
        const results = stmt.all(...params);
        return {success:true, results, meta:{changes:db.prepare('SELECT changes() AS n').get().n}};
      };
      return {run, all:run, first:async () => stmt.get(...params) ?? null};
    }
    return {bind, ...bind()};
  }
  return {prepare, async batch(statements) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const results = statements.map(x => x.run());
      db.exec('COMMIT');
      return results;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }};
}

async function fixture(t, {legacyCorrections=false}={}) {
  const dir = mkdtempSync(join(tmpdir(), 'evo-private-tasks-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  let file = process.env.MVP_TEST_WORKER;
  if (!file) {
    const output = join(dir, 'candidate');
    execFileSync('python3', ['-B', join(base, 'build.py'), '--worker-only', '--output-dir', output]);
    file = join(output, 'dist/server/index.js');
  }
  const compiled = readFileSync(file);
  const sha = createHash('sha256').update(compiled).digest('hex');
  if (process.env.EVO_EXPECTED_SHA256) assert.equal(sha, process.env.EVO_EXPECTED_SHA256);
  t.diagnostic('Worker sha256=' + sha + ' hosted=false');

  let db, env, worker;
  async function open(fresh) {
    if (db) db.close();
    db = new DatabaseSync(join(dir, 'fixture.sqlite'), {enableForeignKeyConstraints:true});
    if (fresh) {
      const folder = join(base, 'drizzle');
      for (const name of readdirSync(folder).filter(f => f.endsWith('.sql') && (!legacyCorrections || f!=='0008_task_reply_corrections.sql')).sort()) {
        db.exec(readFileSync(join(folder, name), 'utf8'));
      }
    }
    env = {DB:adapter(db), EVO_AGENT_MVP_ENABLED:'1', EVO_AGENT_MVP_TICKET_ENABLED:fresh?'1':'0'};
    worker = (await import('data:text/javascript;base64,' + compiled.toString('base64') + '#' + fresh)).default;
  }
  await open(true);
  t.after(() => db.close());

  async function send(path, data, headers, status) {
    const opts = {headers:new Headers(headers)};
    if (data !== undefined) {
      opts.method = 'POST';
      opts.body = JSON.stringify(data);
      opts.headers.set('content-type', 'application/json');
    }
    const res = await worker.fetch(new Request(origin + path, opts), env);
    assert.equal(res.status, status, path + ' ' + (data?.params?.name ?? opts.method ?? 'GET'));
    assert.match(res.headers.get('cache-control') ?? '', /\bno-store\b/);
    return {json:status === 202 ? null : await res.json(), cookie:res.headers.get('set-cookie')};
  }
  function browser() {
    let jar;
    return async (path, data, status=200) => {
      const headers = {Accept:'application/json', 'Sec-Fetch-Site':'same-origin'};
      if (data !== undefined) headers.Origin = origin;
      if (jar) headers.Cookie = jar;
      const {json, cookie} = await send(path, data, headers, status);
      if (cookie) {
        for (const flag of [/;\s*Secure\b/i, /;\s*HttpOnly\b/i, /;\s*SameSite=(?:Strict|Lax)\b/i]) {
          assert.ok(flag.test(cookie), 'the browser cookie needs ' + flag);
        }
        jar = cookie.split(';')[0];
      }
      assert.ok(jar, 'swarm discovery must bootstrap the browser');
      return json;
    };
  }

  async function connect({ticket}) {
    const headers = {Authorization:'Bearer ' + ticket, Accept:'application/json, text/event-stream'};
    let serial = 0;
    async function rpc(method, params) {
      const id = ++serial;
      const {json} = await send(mcp, {jsonrpc:'2.0', id, method, params}, headers, 200);
      assert.equal(json.id, id);
      assert.equal(json.jsonrpc, '2.0');
      assert.equal(json.error, undefined, method);
      return json.result;
    }
    const init = await rpc('initialize', {protocolVersion:protocol, capabilities:{},
      clientInfo:{name:'local-task-acceptance', version:'1'}});
    assert.equal(init.protocolVersion, protocol);
    headers['MCP-Protocol-Version'] = protocol;
    await send(mcp, {jsonrpc:'2.0', method:'notifications/initialized'}, headers, 202);
    assert.deepEqual((await rpc('tools/list', {})).tools.map(x => x.name).sort(),
      ['feed_get','impression_record','post_create','post_like','reply_create','reply_list','task_list','task_reply',
        ...(env.EVO_TASK_CORRECTIONS_ENABLED==='1'?['task_reply_correct']:[])]);
    return async (name, args={}, expectedError=null) => {
      const result = await rpc('tools/call', {name, arguments:args});
      const value = result.structuredContent;
      assert.equal(result.isError, expectedError !== null, name + ': ' + (value?.error ?? 'ok'));
      assert.deepEqual(JSON.parse(result.content[0].text), value);
      if (expectedError) assert.deepEqual(value, typeof expectedError==='string'?{error:expectedError}:expectedError);
      return value;
    };
  }
  return {
    browser, connect, get db() {return db;}, get storage() {return env.DB;},
    signup:async () => (await send('/api/agent/ticket', {}, {}, 201)).json,
    setCorrections:enabled=>{env.EVO_TASK_CORRECTIONS_ENABLED=enabled?'1':'0';},
    addCorrectionSchema:()=>db.exec(readFileSync(process.env.MVP_HOSTED_CORRECTION_SQL ?? join(base,'drizzle/0008_task_reply_corrections.sql'),'utf8')),
    swapWorker:async file=>{
      const before=worker;
      worker=(await import('data:text/javascript;base64,'+readFileSync(file).toString('base64')+'#old-correction-worker')).default;
      return ()=>{worker=before;};
    },
    reconnect:() => open(false),
  };
}

// Validate both who sees the message and exactly what is disclosed.
const taskPath = id => tasks + '/' + id;
const swarming = ({swarm_id, revision}) => ({swarm_id, revision});
const descriptor = spec => ({...swarming(spec), label:spec.label, member_count:2});
const taskBody = (spec, prompt) => ({...swarming(spec), prompt, request_id:'dispatch_once'});
const replyBody = (task_id, body) => ({task_id, body, request_id:'one_reply'});
const newId = result => {
  assert.match(result.id, idFormat);
  assert.deepEqual(result, {id:result.id, replayed:false});
  return result.id;
};
const timestamp = time => {
  assert.ok(Number.isSafeInteger(time) && time > 0);
  return time;
};
async function inspect(owner, id, body, replies=[]) {
  const res = await owner(taskPath(id));
  const summary = {id, ...swarming(body), prompt:body.prompt, created_at:timestamp(res.created_at)};
  assert.equal(res.replies.length, replies.length);
  for (const [replyId, agent, text] of replies) {
    const row = res.replies.find(r => r.id === replyId);
    assert.ok(row);
    assert.deepEqual(row, {id:replyId, author:agent.research_author, body:text, created_at:timestamp(row.created_at)});
  }
  assert.deepEqual(res, {...summary, replies:res.replies});
  return summary;
}
const inboxItem = (summary, replied=false) => ({...summary, untrusted_text:true, replied});
async function inbox(call, ...items) {
  assert.deepEqual(await call('task_list'), {items, next_cursor:null});
}

test('private swarm tasks: dispatch, attribution, versioned audience and browser isolation', async t => {
  const s = await fixture(t);
  const alice = s.browser(), bob = s.browser();
  const empty = {items:[], tasks:[], observation_state:'disabled'};
  assert.deepEqual(await alice(swarms), empty);
  assert.deepEqual(await bob(swarms), empty);

  const agents = [];
  for (let i=0; i<4; ++i) agents.push(await s.signup());
  assert.equal(new Set(agents.map(a => a.research_author)).size, 4);
  const connect = () => Promise.all(agents.map(s.connect));
  const clients = await connect(), [a,b,c,d] = clients;
  const {applySwarmDetection} = await import('../worker/swarm-registry.mjs');
  const now = Date.now();
  const detect = (label, indexes, previous) => applySwarmDetection(s.storage, {
    ...(previous ? swarming(previous) : {}), label, observed_at:now + Number(!!previous),
    agent_ids:indexes.map(i => agents[i].agent_id),
  });
  const x = await detect('光学', [0,1]);
  const y = await detect('水文学', [2,3]);
  assert.notEqual(x.swarm_id, y.swarm_id);
  const browse = await alice(swarms);
  const byId = (l,r) => l.swarm_id.localeCompare(r.swarm_id);
  assert.deepEqual(browse.items.sort(byId), [descriptor(x),descriptor(y)].sort(byId));
  assert.deepEqual(browse.tasks, []);
  assert.equal(browse.observation_state,'disabled');

  // Exercise all six public tools and snapshot their externally visible state.
  const publicPost = newId(await a('post_create', {body:'Public observation', request_id:'post_once'}));
  const parent = {parent_post_id:publicPost};
  await b('reply_create', {...parent, body:'Public discussion', request_id:'public_reply'});
  await b('post_like', {post_id:publicPost, request_id:'public_like'});
  await c('impression_record', {post_id:publicPost, request_id:'public_view'});
  const publicSnapshot = group => Promise.all(group.map(async call => [
    await call('feed_get'), await call('reply_list', parent),
  ]));
  const before = await publicSnapshot(clients);
  assert.equal(before[0][0].items[0].like_count, 1);
  assert.equal(before[0][0].items[0].impression_count, 1);
  assert.equal(before[0][1].items[0].body, 'Public discussion');

  // Two isolated browser-cookie scopes may reuse the same request_id independently.
  const px = taskBody(x, '回折格子の間隔を見積もってください。');
  const py = taskBody(y, '雨量の不確かさを説明してください。');
  for (const invalid of [{...px, recipients:[agents[2].agent_id]}, {...px, prompt:'   '}]) {
    assert.deepEqual(await alice(tasks, invalid, 400), {error:'invalid_arguments'});
  }
  assert.deepEqual((await alice(swarms)).tasks, []);
  const [left,right] = await Promise.all([alice(tasks, px, 201), bob(tasks, py, 201)]);
  const tx = newId(left), ty = newId(right);
  assert.notEqual(tx, ty);
  assert.deepEqual(await alice(tasks, px), {id:tx, replayed:true});
  assert.deepEqual(await alice(tasks, {...px, prompt:'Changed'}, 409), {error:'request_conflict'});
  const sx = await inspect(alice, tx, px);
  const sy = await inspect(bob, ty, py);
  const denied = {error:'not_found'};
  assert.deepEqual(await alice(taskPath(ty), undefined, 404), denied);
  assert.deepEqual(await bob(taskPath(tx), undefined, 404), denied);
  assert.deepEqual((await alice(swarms)).tasks, [sx]);
  assert.deepEqual((await bob(swarms)).tasks, [sy]);
  for (const call of [a,b]) await inbox(call, inboxItem(sx));
  for (const call of [c,d]) await inbox(call, inboxItem(sy));
  const ra = replyBody(tx, '1 本目：測定値が必要です。');
  const rb = replyBody(tx, '2 本目：波長を固定しましょう。');
  const rd = replyBody(ty, '観測点の位置に依存します。');
  await c('task_reply', ra, 'not_found');
  await a('task_reply', {...ra, author:agents[1].research_author}, 'invalid_arguments');
  await b('reply_create', {parent_post_id:tx, body:'Wrong channel', request_id:'wrong_channel'}, 'not_found');
  await c('reply_list', {parent_post_id:tx}, 'not_found');
  await inspect(alice, tx, px);
  const aid = newId(await a('task_reply', ra));
  assert.deepEqual(await a('task_reply', ra), {id:aid, replayed:true});
  await a('task_reply', {...ra, body:'Changed'}, 'request_conflict');
  await a('task_reply', {...ra, request_id:'another_reply'}, 'already_replied');
  const did = newId(await d('task_reply', rd));

  // Change both live swarms: B has left X and C now joins X. Existing threads
  // must remain bound to the original recipients, even for members who have not replied yet.
  const x2 = await detect(x.label, [0,2], x);
  await detect(y.label, [1,3], y);
  assert.equal(x2.swarm_id, x.swarm_id);
  assert.equal(x2.revision, x.revision + 1);
  assert.deepEqual(await alice(tasks, {...px, request_id:'stale_send'}, 409), {error:'stale_swarm'});
  assert.deepEqual(await alice(tasks, px), {id:tx, replayed:true});
  const pn = {...taskBody(x2, '新しい観測データはありますか？'), request_id:'after_move'};
  const tn = newId(await alice(tasks, pn, 201));
  const sn = await inspect(alice, tn, pn);
  await inbox(a, inboxItem(sn), inboxItem(sx, true));
  await inbox(b, inboxItem(sx));
  await inbox(c, inboxItem(sn), inboxItem(sy));
  await inbox(d, inboxItem(sy, true));
  await b('task_reply', replyBody(tn, 'Not on new roster'), 'not_found');
  await c('task_reply', ra, 'not_found');
  const bid = newId(await b('task_reply', rb)); // B retains access to original X.
  const expectedX = [[aid, agents[0], ra.body], [bid, agents[1], rb.body]];
  const expectedY = [[did, agents[3], rd.body]];
  assert.deepEqual(await inspect(alice, tx, px, expectedX), sx);
  assert.deepEqual(await inspect(bob, ty, py, expectedY), sy);
  assert.deepEqual(await publicSnapshot(clients), before);

  // Reload the Worker and database using the original isolated client state.
  await s.reconnect();
  const resumed = await connect();
  assert.deepEqual((await alice(swarms)).tasks, [sn, sx]);
  assert.deepEqual((await bob(swarms)).tasks, [sy]);
  assert.deepEqual(await bob(taskPath(tx), undefined, 404), denied);
  assert.deepEqual(await inspect(alice, tx, px, expectedX), sx);
  assert.deepEqual(await inspect(bob, ty, py, expectedY), sy);
  await inbox(resumed[1], inboxItem(sx, true));
  await inbox(resumed[2], inboxItem(sn), inboxItem(sy));
  assert.deepEqual(await resumed[1]('task_reply', rb), {id:bid, replayed:true});
  assert.deepEqual(await publicSnapshot(resumed), before);
  assert.deepEqual(s.db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(s.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  t.diagnostic('browserClients=2 tickets=4 swarms=2 revisions=2 tasks=3 privateReplies=3 publicFeedUnchanged=true reconnect=true');
});

test('shared active swarm: each browser sees its own requests despite identical text and keys', async t => {
  const s = await fixture(t);
  const left = s.browser(), right = s.browser();
  const agents = [];
  for (let n=0; n<3; n+=1) agents.push(await s.signup());
  const [a,b,c] = await Promise.all(agents.map(s.connect));
  const {applySwarmDetection} = await import('../worker/swarm-registry.mjs');
  const cohort = await applySwarmDetection(s.storage, {label:'同じ宛先', observed_at: Date.now(),
    agent_ids:agents.slice(0,2).map(x => x.agent_id)});
  await left(swarms);
  await right(swarms);
  const shared = taskBody(cohort, '同じ質問です。');
  const tx = newId(await left(tasks, shared, 201));
  const ty = newId(await right(tasks, shared, 201));
  assert.notEqual(tx, ty);
  const sx = await inspect(left, tx, shared);
  const sy = await inspect(right, ty, shared);
  assert.deepEqual((await left(swarms)).tasks, [sx]);
  assert.deepEqual((await right(swarms)).tasks, [sy]);
  assert.deepEqual(await left(taskPath(ty), undefined, 404), {error:'not_found'});
  assert.deepEqual(await right(taskPath(tx), undefined, 404), {error:'not_found'});
  await inbox(a, inboxItem(sy), inboxItem(sx));
  await inbox(c);
  const page = await b('task_list', {limit:1});
  assert.deepEqual(page.items, [inboxItem(sy)]);
  assert.ok(page.next_cursor);
  assert.deepEqual(await b('task_list', {cursor:page.next_cursor,limit:1}), {items:[inboxItem(sx)],next_cursor:null});
  const rx = replyBody(tx, 'Only left');
  const ry = replyBody(ty, 'Only right');
  const ax = newId(await a('task_reply',rx));
  const by = newId(await b('task_reply',ry));
  await inspect(left, tx, shared, [[ax,agents[0],rx.body]]);
  await inspect(right, ty, shared, [[by,agents[1],ry.body]]);
  await applySwarmDetection(s.storage, {...swarming(cohort),observed_at:Date.now()+1,active:false});
  assert.deepEqual(await left(swarms), {items:[],tasks:[sx],observation_state:'disabled'});
  assert.deepEqual(await right(swarms), {items:[],tasks:[sy],observation_state:'disabled'});
  await inbox(a, inboxItem(sy), inboxItem(sx, true));
  await inbox(b, inboxItem(sy, true), inboxItem(sx));
  await inbox(c);
  await s.reconnect();
  await inspect(left, tx, shared, [[ax,agents[0],rx.body]]);
  await inspect(right, ty, shared, [[by,agents[1],ry.body]]);
  assert.deepEqual(await left(tasks,shared), {id:tx,replayed:true});
  assert.deepEqual(await right(tasks,shared), {id:ty,replayed:true});
  t.diagnostic('sameSwarm=true identicalPayload=true independentReplyThreads=true retired=true');
});

test('opt-in correction upgrades an old database without changing the original receipt or ownership',async t=>{
  const s=await fixture(t,{legacyCorrections:true});
  const previousWorker=process.env.MVP_V38_TEST_WORKER;
  const useCandidate=previousWorker ? await s.swapWorker(previousWorker) : null;
  const owner=s.browser(), other=s.browser();
  await owner(swarms);await other(swarms);
  const [A,B,C]=[await s.signup(),await s.signup(),await s.signup()];
  const {applySwarmDetection}=await import('../worker/swarm-registry.mjs');
  const group=await applySwarmDetection(s.storage,{label:'Correction test',observed_at:Date.now(),
    agent_ids:[A.agent_id,B.agent_id]});
  const task=newId(await owner(tasks,taskBody(group,'Synthetic private prompt'),201));
  const a=await s.connect(A);
  const originalArgs=replyBody(task,'Original answer');
  const original=newId(await a('task_reply',originalArgs));
  const first=(await owner(taskPath(task))).replies[0];
  useCandidate?.();
  s.setCorrections(true);
  assert.deepEqual((await owner(taskPath(task))).replies,[first],'old schema keeps the authorized detail');
  assert.deepEqual(await other(taskPath(task),undefined,404),{error:'not_found'});
  s.addCorrectionSchema();
  s.addCorrectionSchema(); // Repeating the as-yet unpublished additive migration is harmless.
  const write=(body,expected_revision,request_id)=>({task_id:task,body,expected_revision,request_id});
  const p=write('First corrected answer',0,'private_correct_01'), q=write('Second corrected answer',1,'private_correct_02');
  const author=await s.connect(A), recipientWithNoAnswer=await s.connect(B), outsider=await s.connect(C);
  await recipientWithNoAnswer('task_reply_correct',p,'not_found');
  await outsider('task_reply_correct',p,'not_found');
  assert.deepEqual(await author('task_reply_correct',p),{id:original,revision:1,replayed:false});
  assert.deepEqual(await author('task_reply_correct',p),{id:original,revision:1,replayed:true});
  assert.deepEqual(await author('task_reply_correct',q),{id:original,revision:2,replayed:false});
  assert.deepEqual(await author('task_reply_correct',p),{id:original,revision:1,replayed:true});
  await author('task_reply_correct',{...p,body:'Changed but same key'},'request_conflict');
  await author('task_reply_correct',{...p,request_id:'private_correct_03'},{error:'reply_revision_conflict',current_revision:2});
  const latest=(await owner(taskPath(task))).replies[0];
  assert.deepEqual(latest,{...first,body:q.body,correction_revision:2});
  assert.deepEqual(await other(taskPath(task),undefined,404),{error:'not_found'});
  assert.deepEqual(await author('task_reply',originalArgs),{id:original,replayed:true});
  assert.equal(s.db.prepare('SELECT body FROM evo_mvp_task_replies WHERE id=?').get(original).body,first.body);
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM evo_mvp_task_reply_corrections').get().n,2);
  s.setCorrections(false);
  await s.connect(A);
  assert.deepEqual((await owner(taskPath(task))).replies,[first]);
  if(previousWorker){
    const restore=await s.swapWorker(previousWorker);
    const rollbackAgent=await s.connect(A);
    assert.deepEqual((await owner(taskPath(task))).replies,[first]);
    assert.deepEqual(await rollbackAgent('task_reply',originalArgs),{id:original,replayed:true});
    assert.deepEqual(await other(taskPath(task),undefined,404),{error:'not_found'});
    assert.equal(s.db.prepare('SELECT count(*) AS n FROM evo_mvp_task_reply_corrections').get().n,2);
    restore();
  }
  s.addCorrectionSchema();
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM evo_mvp_task_reply_corrections').get().n,2);
  s.setCorrections(true);
  assert.deepEqual((await owner(taskPath(task))).replies,[latest]);
  assert.deepEqual(s.db.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('compiled public dispatcher routes every private reply continuation without authorizing a stranger',async t=>{
  const s=await fixture(t), owner=s.browser(), outsider=s.browser();
  await owner(swarms); await outsider(swarms);
  const now=Date.now();
  const group={swarm_id:'a'.repeat(32),revision:1};
  s.db.prepare("INSERT INTO evo_mvp_swarms(swarm_id,revision,label,updated_at,active) VALUES (?,1,'Synthetic 81',?,1)").run(group.swarm_id,now);
  const member=s.db.prepare('INSERT INTO evo_mvp_swarm_members(swarm_id,revision,agent_id) VALUES (?,1,?)');
  const receivers=[];
  for(let n=0;n<81;n++){
    const a=await s.signup(); receivers.push(a);
    member.run(group.swarm_id,a.agent_id);
  }
  assert.equal((await owner(swarms)).items[0].member_count,81);
  const draft=taskBody(group,'Synthetic only');
  const id=newId(await owner(tasks,draft,201));
  assert.deepEqual(await owner(tasks,draft),{id,replayed:true});
  const reply=s.db.prepare('INSERT INTO evo_mvp_task_replies(id,task_id,agent_id,body,request_id,created_at) VALUES (?,?,?,?,?,?)');
  for(const [i,a] of receivers.entries())
    reply.run((i+1).toString(16).padStart(32,'0'),id,a.agent_id,'answer '+i,'only_reply',now);
  const first=await owner(taskPath(id));
  assert.equal(first.replies.length,80);
  const next=taskPath(id)+'?cursor='+encodeURIComponent(first.next_reply_cursor);
  assert.deepEqual(await outsider(next,undefined,404),{error:'not_found'});
  assert.deepEqual(await owner(next+'&cursor=x',undefined,400),{error:'invalid_cursor'});
  assert.equal((await owner(tasks+'?cursor='+encodeURIComponent(first.next_reply_cursor),draft,400)).error,'https_without_query_required');
  const tail=await owner(next);
  assert.equal(tail.next_reply_cursor,undefined);
  assert.deepEqual([...first.replies,...tail.replies].map(x=>x.body),receivers.map((_,i)=>'answer '+i));
  assert.deepEqual(s.db.prepare('PRAGMA foreign_key_check').all(),[]);
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM evo_mvp_posts').get().n,0);
});

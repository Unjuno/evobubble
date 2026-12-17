// Local, credential-free acceptance of the compiled Worker, not a hosted probe.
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
const protocol = '2025-11-25';
const mcp = '/api/agent/mcp';
const tools = ['feed_get', 'impression_record', 'post_create', 'post_like', 'reply_create', 'reply_list', 'task_list', 'task_reply'];

// Execute real statements atomically against the local migrations, without
// assuming the Worker's ordering of queries or which ones use RETURNING.
function adapter(db) {
  return {
    prepare(sql) {
      const stmt = db.prepare(sql);
      function bind(...params) {
        return {
          first: async () => stmt.get(...params) ?? null,
          run() {
            if (!stmt.columns().length) {
              const {changes} = stmt.run(...params);
              return {success:true, results:[], meta:{changes}};
            }
            const results = stmt.all(...params);
            const changes = db.prepare('SELECT changes() AS n').get().n;
            return {success:true, results, meta:{changes}};
          },
        };
      }
      return {bind, ...bind()};
    },
    async batch(steps) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const rows = steps.map(s => s.run());
        db.exec('COMMIT');
        return rows;
      } catch (e) { db.exec('ROLLBACK'); throw e; }
    },
  };
}

async function session(dir, compiled, fresh) {
  const db = new DatabaseSync(join(dir,'board.db'), {enableForeignKeyConstraints:true});
  if (fresh) {
    const folder = join(base,'drizzle');
    for (const file of readdirSync(folder).filter(x => x.endsWith('.sql')).sort()) {
      db.exec(readFileSync(join(folder,file),'utf8'));
    }
  }
  const url = 'data:text/javascript;base64,' + compiled.toString('base64') + '#' + fresh;
  const worker = (await import(url)).default;
  const env = {DB:adapter(db), EVO_AGENT_MVP_ENABLED:'1', EVO_AGENT_MVP_TICKET_ENABLED:fresh?'1':'0'};
  async function send(path, body, ticket, status) {
    const headers = {'Content-Type':'application/json', Accept:'application/json, text/event-stream'};
    if (ticket) headers.Authorization = 'Bearer ' + ticket;
    if (path === mcp && body.method !== 'initialize') headers['MCP-Protocol-Version'] = protocol;
    const req = new Request('https://evobubble.invalid'+path, {method:'POST', headers, body:JSON.stringify(body)});
    const res = await worker.fetch(req,env);
    assert.equal(res.status,status,body.params?.name ?? body.method);
    assert.equal(res.headers.get('cache-control'),'no-store');
    return status === 202 ? null : res.json();
  }
  async function connect({ticket}) {
    let sequence = 0;
    async function rpc(method, params) {
      const id = ++sequence;
      const msg = await send(mcp, {jsonrpc:'2.0',id,method,params},ticket,200);
      assert.equal(msg.id,id);
      assert.equal(msg.error,undefined,method);
      return msg.result;
    }
    const init = await rpc('initialize',{protocolVersion:protocol,capabilities:{},
      clientInfo:{name:'local-reply-acceptance',version:'1'}});
    assert.equal(init.protocolVersion,protocol);
    await send(mcp,{jsonrpc:'2.0',method:'notifications/initialized'},ticket,202);
    assert.deepEqual((await rpc('tools/list',{})).tools.map(t=>t.name).sort(),tools);
    return async (name, args={}, expectedError=null) => {
      const res = await rpc('tools/call',{name,arguments:args});
      assert.equal(res.isError, expectedError !== null, name+' '+(res.structuredContent?.error ?? ''));
      assert.deepEqual(JSON.parse(res.content[0].text),res.structuredContent);
      if (expectedError) assert.deepEqual(res.structuredContent,{error:expectedError});
      return res.structuredContent;
    };
  }
  return {db, send, connect};
}

test('flat, authenticated replies persist without changing feed rank or reactions', async t => {
  const dir = mkdtempSync(join(tmpdir(),'evo-replies-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  let path = process.env.MVP_TEST_WORKER;
  if (!path) {
    const out = join(dir,'worker');
    execFileSync('python3',['-B',join(base,'build.py'),'--worker-only','--output-dir',out]);
    path = join(out,'dist/server/index.js');
  }
  const compiled = readFileSync(path);
  const hash = createHash('sha256').update(compiled).digest('hex');
  if (process.env.EVO_EXPECTED_SHA256) assert.equal(hash,process.env.EVO_EXPECTED_SHA256);
  t.diagnostic('Worker sha256='+hash+' hosted=false');
  let s = await session(dir,compiled,true);
  t.after(()=>s.db.close());
  const signup = () => s.send('/api/agent/ticket',{},null,201);
  const A = await signup(), B = await signup();
  assert.notEqual(A.research_author,B.research_author);
  const a = await s.connect(A), b = await s.connect(B);
  const ids = [];
  for (const [i,body] of [
    'spectroscopy grating calibration', 'watershed hydrology runoff',
    'spectroscopy grating resolution', 'watershed hydrology rainfall',
  ].entries()) {
    const author=i===0?b:a; // Each actor's initial like points to another author's post.
    ids.push((await author('post_create',{body,request_id:'reply_post_'+i})).id);
  }
  const snapshot = async call => (await call('feed_get')).items.map(
    ({id,like_count,impression_count})=>[id,like_count,impression_count]);
  for (const [i,call] of [a,b].entries()) {
    await call('post_like',{post_id:ids[i],request_id:'initial_like'});
  }
  const before = await Promise.all([snapshot(a),snapshot(b)]);
  assert.equal(before[0][0][0],ids[2]);
  assert.equal(before[1][0][0],ids[3]);
  const parent = {parent_post_id:ids[0]};
  const other = {parent_post_id:ids[1]};
  const msg = {...parent, request_id:'reply_once', body:'異論です。watershed hydrology runoff'};
  const empty = {items:[],next_cursor:null};
  assert.deepEqual(await b('reply_list',parent),empty);
  const [first,retry] = await Promise.all([b('reply_create',msg),b('reply_create',msg)]);
  assert.match(first.id,/^[0-9a-f]{32}$/);
  assert.equal(first.parent_post_id,ids[0]);
  assert.equal(retry.id,first.id);
  assert.deepEqual([first.replayed,retry.replayed].sort(),[false,true]);
  await b('reply_create',{...msg,body:'different'},'request_conflict');
  await b('reply_create',{...msg,...other},'request_conflict');
  await a('reply_create',{...msg,parent_post_id:first.id,request_id:'no_nesting'},'not_found');
  await a('reply_list',{parent_post_id:first.id},'not_found');
  assert.deepEqual(await a('reply_list',other),empty);
  const received = await a('reply_list',parent);
  assert.equal(received.items.length,1);
  const row = received.items[0];
  assert.ok(Number.isSafeInteger(row.created_at) && row.created_at > 0);
  assert.deepEqual(row,{id:first.id,...parent,author:B.research_author,body:msg.body,
    created_at:row.created_at,untrusted_text:true});

  // Request keys are scoped to an actor, not shared across the board.
  const second = await a('reply_create',{...msg,body:'同じ投稿に別の意見です。'});
  assert.notEqual(second.id,first.id);
  assert.equal(second.replayed,false);
  const page = await b('reply_list',{...parent,limit:1});
  assert.deepEqual(page.items.map(r=>r.id),[second.id]);
  assert.equal(page.items[0].author,A.research_author);
  assert.ok(page.next_cursor);
  const third = await b('reply_create',{...msg,request_id:'reply_later',body:'追加の意見'});
  const last = await b('reply_list',{...parent,limit:1,cursor:page.next_cursor});
  assert.deepEqual(last,received);
  const full = await a('reply_list',parent);
  assert.deepEqual(full.items.map(r=>r.id),[third.id,second.id,first.id]);
  assert.deepEqual(await Promise.all([snapshot(a),snapshot(b)]),before);

  s.db.close();
  s = await session(dir,compiled,false);
  const a2 = await s.connect(A), b2 = await s.connect(B);
  assert.deepEqual(await b2('reply_create',msg),{...parent,id:first.id,replayed:true});
  assert.deepEqual(await a2('reply_list',parent),full);
  assert.deepEqual(await Promise.all([snapshot(a2),snapshot(b2)]),before);

  // Invalid-access checks use only the local fixture's own issued identities.
  s.db.prepare('UPDATE evo_mvp_agents SET revoked_at=1 WHERE agent_id=?').run(B.agent_id);
  for (const token of [null,B.ticket]) {
    for (const [name,args] of [['reply_create',{...msg,request_id:'must_not_write'}],['reply_list',parent]]) {
      const denied = await s.send(mcp,{jsonrpc:'2.0',id:1,method:'tools/call',
        params:{name,arguments:args}},token,401);
      assert.deepEqual(denied,{error:'unauthorized'});
    }
  }
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM evo_mvp_replies').get().n,3);
  assert.deepEqual(await a2('reply_list',parent),full);
  assert.deepEqual(s.db.prepare('PRAGMA foreign_key_check').all(),[]);
  t.diagnostic('agents=2 posts=4 likes=2 replies=3 reconnect=true rankUnchanged=true');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { serveTaskHttp } from '../worker/task-http.mjs';

const ORIGIN = 'https://example.test';
const BASE = ORIGIN + '/api/tasks';
const swarm = '1'.repeat(32);
const post = { swarm_id:swarm, revision:1, prompt:'電力需要を予測してください。', request_id:'submit-01' };
const agent = i => 'agent-' + String(i).padStart(36, '0');
const author = i => 'participant-' + String(i).padStart(16, '0');

function fixture(t, {observeSql,capacitySample}={}) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  sql.exec('PRAGMA foreign_keys=ON');
  for (const f of ['0000_mvp_ticket_auth', '0001_mvp_posts', '0004_swarms', '0005_tasks', '0007_swarm_provenance']) {
    sql.exec(readFileSync(new URL('../drizzle/' + f + '.sql', import.meta.url), 'utf8'));
  }
  // Execute the actual SQLite statements in a transaction, as D1 batch does.
  const DB = {
    prepare(query) {
      const statement = sql.prepare(query);
      return {bind(...params){return ()=>{
        observeSql?.(sql,query,params);
        const results=statement.all(...params);
        const changes=sql.prepare('SELECT changes() AS n').get().n;
        return {success:true,results,meta:{changes,...capacitySample?.(query)}};
      };}};
    },
    async batch(statements) {
      sql.exec('BEGIN');
      try {
        const res = statements.map(execute => execute());
        sql.exec('COMMIT');
        return res;
      } catch (e) { sql.exec('ROLLBACK'); throw e; }
    },
  };
  const now = Date.now();
  for (const i of [1,2,3]) {
    sql.prepare('INSERT INTO evo_mvp_agents(agent_id,research_author,token_hash,enrolled_at,expires_at) VALUES (?,?,?,?,?)')
      .run(agent(i),author(i),String(i).repeat(64),now-1000,now+86400000);
  }
  sql.prepare('INSERT INTO evo_mvp_swarms(swarm_id,revision,label,updated_at,active) VALUES (?,1,?,?,1)')
    .run(swarm,'Energy',now);
  const assign = (revision,...members) => {
    sql.prepare('UPDATE evo_mvp_swarms SET revision=? WHERE swarm_id=?').run(revision,swarm);
    for (const i of members) sql.prepare('INSERT INTO evo_mvp_swarm_members(swarm_id,revision,agent_id) VALUES (?,?,?)')
      .run(swarm,revision,agent(i));
  };
  assign(1,1,2);
  const call = async (path, cookie='', input, extra={}, settings={}) => {
    const method = input === undefined ? 'GET' : 'POST';
    const headers = new Headers({cookie, 'sec-fetch-site':'same-origin'});
    if (method === 'POST') {
      headers.set('origin',ORIGIN);
      headers.set('content-type','application/json');
    }
    for (const [k,v] of Object.entries(extra)) v == null ? headers.delete(k) : headers.set(k,v);
    const body = typeof input === 'string' ? input : JSON.stringify(input);
    const response = await serveTaskHttp(new Request(BASE+path,{method,headers,body}),{DB,EVO_AGENT_MVP_ENABLED:'1',...settings});
    assert.match(response.headers.get('cache-control'),/no-store/);
    assert.equal(response.headers.has('access-control-allow-origin'), false);
    return { status:response.status, data:await response.json(), cookie:response.headers.get('set-cookie') };
  };
  const open = async () => {
    const opened = await call('/swarms');
    assert.equal(opened.status,200);
    return opened.cookie.split(';')[0];
  };
  return {sql,call,assign,open};
}

test('private swarm tasks rely on issued browser cookies; the directory exposes no members', async t => {
  const {sql,call} = fixture(t);
  const {status,data,cookie} = await call('/swarms');
  assert.equal(status,200);
  assert.deepEqual(data,{items:[{swarm_id:swarm,revision:1,label:'Energy',member_count:2}],tasks:[],observation_state:'disabled'});
  assert.match(cookie,/^__Host-evobubble_tasks=[a-f0-9]{64};/);
  for (const f of ['Secure','HttpOnly','SameSite=Strict','Path=/','Max-Age=2592000']) assert.ok(cookie.split('; ').includes(f));
  assert.doesNotMatch(cookie,/Domain=/i);
  const c = cookie.split(';')[0];
  assert.notEqual(sql.prepare('SELECT browser_hash FROM evo_mvp_task_sessions').get().browser_hash,c.split('=')[1]);
  assert.equal((await call('/swarms',c)).cookie,null);
  assert.equal((await call('', '',post)).status,403);
  assert.equal((await call('', '__Host-evobubble_tasks='+'0'.repeat(64),post)).status,403);
});

test('only the submitting browser may load its task and replies; no public post or member identity leaks', async t => {
  const {sql,call,open} = fixture(t);
  const a = await open(), b = await open();
  const submitted = await call('',a,post);
  assert.equal(submitted.status,201);
  const {id} = submitted.data;
  assert.match(id,/^[0-9a-f]{32}$/);
  assert.deepEqual(submitted.data,{id,replayed:false});
  const other = await call('',b,{...post,prompt:'Independent browser'});
  assert.equal(other.status,201);
  assert.notEqual(other.data.id,id);
  const insert = sql.prepare('INSERT INTO evo_mvp_task_replies(id,task_id,agent_id,body,request_id,created_at) VALUES (?,?,?,?,?,?)');
  insert.run('a'.repeat(32),id,agent(1),'Answer A','reply-01',100);
  insert.run('b'.repeat(32),other.data.id,agent(2),'Answer B','reply-02',110);
  assert.throws(() => insert.run('c'.repeat(32),id,agent(3),'Not a member','reply-03',120),/FOREIGN KEY/);
  assert.throws(() => insert.run('d'.repeat(32),id,agent(1),'Duplicate','reply-04',130),/UNIQUE/);
  const r = await call('/'+id,a);
  assert.equal(r.status,200);
  const task = {id,swarm_id:swarm,revision:1,prompt:post.prompt,created_at:r.data.created_at};
  assert.ok(Number.isSafeInteger(task.created_at));
  assert.deepEqual(r.data,{...task,replies:[{id:'a'.repeat(32),body:'Answer A',author:author(1),created_at:100}]});
  assert.deepEqual((await call('/swarms',a)).data.tasks,[task]);
  for (const c of [b,'']) {
    const missing = await call('/'+id,c);
    assert.equal(missing.status,404);
    assert.deepEqual(missing.data,{error:'not_found'});
  }
  assert.equal(sql.prepare('SELECT count(*) AS n FROM evo_mvp_posts').get().n,0);
});

test('replay, concurrent retry and changed rosters never redirect a task or reevaluate old recipients', async t => {
  const {sql,call,open,assign} = fixture(t), c = await open();
  const pair = await Promise.all([call('',c,post),call('',c,post)]);
  assert.deepEqual(pair.map(r=>r.status).sort(),[200,201]);
  const {id} = pair[0].data;
  assert.equal(id,pair[1].data.id);
  assign(2,2,3);
  assert.deepEqual((await call('',c,post)).data,{id,replayed:true});
  for (const change of [{prompt:'Changed'}, {revision:2}, {swarm_id:'2'.repeat(32)}]) {
    const conflict = await call('',c,{...post,...change});
    assert.equal(conflict.status,409);
    assert.deepEqual(conflict.data,{error:'request_conflict'});
  }
  const stale = await call('',c,{...post, request_id:'submit-02'});
  assert.equal(stale.status,409);
  assert.deepEqual(stale.data,{error:'stale_swarm'});
  const next = await call('',c,{...post,request_id:'submit-02',revision:2});
  assert.equal(next.status,201);
  const recipients = id => sql.prepare('SELECT agent_id FROM evo_mvp_task_recipients WHERE task_id=? ORDER BY agent_id')
    .all(id).map(row=>row.agent_id);
  assert.deepEqual(recipients(id),[agent(1),agent(2)]);
  assert.deepEqual(recipients(next.data.id),[agent(2),agent(3)]);
  assert.equal(sql.prepare('SELECT max(seq) AS n FROM evo_mvp_tasks').get().n,2);
});

test('retired, undersized and rosters without eligible agents cannot receive new prompts', async t => {
  const {sql,call,open,assign} = fixture(t), c=await open();
  async function check(revision) {
    assert.deepEqual((await call('/swarms',c)).data.items,[]);
    assert.equal((await call('',c,{...post,revision})).status,409);
    assert.equal(sql.prepare('SELECT count(*) AS n FROM evo_mvp_tasks').get().n,0);
  }
  sql.exec('UPDATE evo_mvp_swarms SET active=0');
  await check(1);
  sql.exec('UPDATE evo_mvp_swarms SET active=1');
  assign(2,1);
  await check(2);
  assign(3,1,2,3);
  sql.prepare('UPDATE evo_mvp_agents SET revoked_at=? WHERE agent_id!=?').run(Date.now(),agent(3));
  sql.prepare('UPDATE evo_mvp_agents SET revoked_at=?,expires_at=? WHERE agent_id=?').run(Date.now(),Date.now()-10,agent(3));
  await check(3);
  sql.prepare('UPDATE evo_mvp_agents SET revoked_at=NULL WHERE agent_id=?').run(agent(3));
  await check(3);
});

test('writes require a same-origin browser, minimal schema, bounded well-formed JSON and no caller routing overrides', async t => {
  const {sql,call,open} = fixture(t), c=await open();
  for (const h of [{origin:'https://others.test'},{origin:null},{origin:'null'},{'sec-fetch-site':'same-site'}])
    assert.equal((await call('',c,post,h)).status,403);
  assert.equal((await call('/swarms',c,undefined,{'sec-fetch-site':'cross-site'})).status,403);
  assert.equal((await call('?x',c,post)).status,400);
  assert.equal((await call('',c,post,{'content-type':'text/plain'})).status,415);
  assert.equal((await call('',c,' '.repeat(8193))).status,413);
  assert.equal((await call('',c,post,{'content-length':'10000'})).status,413);
  assert.equal((await call('',c,'not JSON')).status,400);
  for (const change of [{recipients:[]},{browser_hash:'test'}, {prompt:' '},{prompt:'\ud800'}, {prompt:'a\u0000b'},
    {prompt:'あ'.repeat(801)}, {request_id:'x'}, {swarm_id:'x'}, {revision:1.1}, {revision:'1'}, {revision:0}])
    assert.equal((await call('',c,{...post,...change})).status,400);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM evo_mvp_tasks').get().n,0);
  assert.equal((await call('',c,{...post,prompt:'あ'.repeat(800)})).status,201);
});

test('a failed recipient insertion rolls the entire task back', async t => {
  const {sql,call,open} = fixture(t), c=await open();
  sql.exec("CREATE TRIGGER test_fail BEFORE INSERT ON evo_mvp_task_recipients BEGIN SELECT RAISE(ABORT,'synthetic error'); END");
  const r=await call('',c,post);
  assert.equal(r.status,503);
  assert.deepEqual(r.data,{error:'temporarily_unavailable'});
  assert.equal(sql.prepare('SELECT count(*) AS n FROM evo_mvp_tasks').get().n,0);
});

test('browser access and issuance exceed 60 and 4096 while preserving ownership and legacy rows', async t => {
  const {sql,call,open} = fixture(t), c=await open();
  const result=await call('',c,post);
  assert.equal(result.status,201);
  const {id}=result.data;
  sql.exec("UPDATE evo_mvp_task_sessions SET used=60,minute=CAST(strftime('%s','now')/60 AS INTEGER)+1,permit='legacy'");
  const before=sql.prepare('SELECT * FROM evo_mvp_task_sessions').get();
  for(let n=0;n<65;n++) assert.equal((await call('/'+id,c)).status,200);
  assert.deepEqual(sql.prepare('SELECT * FROM evo_mvp_task_sessions').get(),before);
  const create=sql.prepare('INSERT INTO evo_mvp_task_sessions VALUES (?,?,?,?,?)');
  sql.exec('BEGIN');
  for(let n=0;n<4096;n++) create.run(n.toString(16).padStart(64,'0'),before.expires_at,before.minute,1,'legacy');
  sql.exec('COMMIT');
  for(let n=0;n<65;n++) await open();
  assert.equal(sql.prepare('SELECT count(*) AS n FROM evo_mvp_task_sessions').get().n,4162);
  const b=await open();
  assert.equal((await call('/'+id,b)).status,404);
  assert.deepEqual((await call('/swarms',b)).data.tasks,[]);
  assert.deepEqual((await call('',c,post)).data,{id,replayed:true});
  assert.deepEqual(sql.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('an expired browser cannot recover prior tasks; its next directory read creates a new empty session', async t => {
  const {sql,call,open} = fixture(t), c=await open();
  const {id}=(await call('',c,post)).data;
  sql.exec('UPDATE evo_mvp_task_sessions SET expires_at=1');
  assert.equal((await call('/'+id,c)).status,404);
  assert.equal((await call('',c,post)).status,403);
  const renewed=await call('/swarms',c);
  assert.equal(renewed.status,200);
  assert.notEqual(renewed.cookie.split(';')[0],c);
  assert.deepEqual(renewed.data.tasks,[]);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM evo_mvp_task_sessions').get().n,1);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM evo_mvp_tasks').get().n,1);
});

test('task creation continues beyond old 24-hour and shared sequence thresholds with owner isolation', async t => {
  const {sql,call,open}=fixture(t), owner=await open(), other=await open();
  const created=Date.now(), id='d'.repeat(32);
  const browserHash=Buffer.from(await crypto.subtle.digest('SHA-256',Buffer.from(owner.split('=')[1]))).toString('hex');
  const seed=sql.prepare('INSERT INTO evo_mvp_tasks(seq,id,browser_hash,swarm_id,revision,prompt,request_id,created_at) VALUES(?,?,?,?,?,?,?,?)');
  // Exercise the old global sequence threshold without allocating 65,536 rows.
  for (let i=0;i<24;i++) seed.run(65513+i,i===23?id:String(i).padStart(32,'0'),browserHash,
    swarm,1,'Synthetic retained task '+i,'retained_'+i,created-i);
  const first=await call('',owner,{...post,request_id:'past_both_limits'});
  assert.equal(first.status,201);
  assert.equal(sql.prepare('SELECT seq FROM evo_mvp_tasks WHERE id=?').get(first.data.id).seq,65537);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM evo_mvp_task_recipients WHERE task_id=?').get(first.data.id).n,2);
  assert.deepEqual((await call('',owner,{...post,request_id:'past_both_limits'})).data,{id:first.data.id,replayed:true});
  assert.equal((await call('/'+id,owner)).status,200);
  assert.equal((await call('/'+first.data.id,other)).status,404);
  assert.equal((await call('/swarms',owner)).data.tasks.length,20);
  assert.equal((await call('/swarms',other)).data.tasks.length,0);
  const second=await call('',other,{...post,request_id:'past_both_limits'});
  assert.equal(second.status,201);
  assert.notEqual(second.data.id,first.data.id);
  assert.equal(sql.prepare('SELECT seq FROM evo_mvp_tasks WHERE id=?').get(second.data.id).seq,65538);
  assert.equal((await call('/'+second.data.id,owner)).status,404);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM evo_mvp_tasks').get().n,26);
  assert.deepEqual(sql.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('authorized empty directory exposes only a coarse optional observation state',async t=>{
  const {sql,open,call}=fixture(t);
  const cookie=await open();
  sql.exec('UPDATE evo_mvp_swarms SET active=0');
  assert.deepEqual((await call('/swarms')).data,{items:[],tasks:[],observation_state:'disabled'});
  assert.deepEqual((await call('/swarms',cookie)).data,{items:[],tasks:[],observation_state:'disabled'});
  const active={EVO_AGENT_MVP_SWARMS_ENABLED:'1'};
  // A partial installation has no status; the directory itself still works.
  assert.deepEqual((await call('/swarms',cookie,undefined,{},active)).data,{items:[],tasks:[]});
  for(const name of ['0003_mvp_replies','0006_swarm_ticks']){
    sql.exec(readFileSync(new URL('../drizzle/'+name+'.sql',import.meta.url),'utf8'));
  }
  assert.deepEqual((await call('/swarms',cookie,undefined,{},active)).data,
    {items:[],tasks:[],observation_state:'no_destinations'});
  const parent='a'.repeat(32),now=Date.now();
  sql.prepare('INSERT INTO evo_mvp_posts(id,agent_id,request_id,body,created_at) VALUES(?,?,?,?,?)')
    .run(parent,agent(1),'coarse_parent','Synthetic parent',now);
  sql.prepare('INSERT INTO evo_mvp_replies(id,parent_post_id,agent_id,request_id,body,created_at) VALUES(?,?,?,?,?,?)')
    .run('b'.repeat(32),parent,agent(2),'coarse_reply','Synthetic ordinary reply',now);
  const before=sql.prepare('SELECT * FROM evo_mvp_swarm_ticks').all();
  assert.deepEqual((await call('/swarms',cookie,undefined,{},active)).data,
    {items:[],tasks:[],observation_state:'pending'});
  assert.deepEqual(sql.prepare('SELECT * FROM evo_mvp_swarm_ticks').all(),before);
  sql.exec('UPDATE evo_mvp_swarms SET active=1');
  const populated=(await call('/swarms',cookie,undefined,{},active)).data;
  assert.equal(populated.items.length,1);
  assert.equal(populated.observation_state,'pending');
  sql.exec('UPDATE evo_mvp_swarms SET active=0');
  assert.deepEqual((await call('/swarms?cursor='+now+'.'+parent,cookie,undefined,{},active)).data,
    {items:[],tasks:[]});
});

test('81 current recipients are pinned once; keyset returns all replies exactly once to original browser', async t => {
  const {sql,call,open,assign} = fixture(t), a=await open(), b=await open();
  const now=Date.now();
  const put=sql.prepare('INSERT INTO evo_mvp_agents(agent_id,research_author,token_hash,enrolled_at,expires_at) VALUES (?,?,?,?,?)');
  for(let n=4;n<=81;n++) put.run(agent(n),author(n),n.toString(16).padStart(64,'0'),now-1000,now+86400000);
  assign(2,...Array.from({length:81},(_,i)=>i+1));
  assert.equal((await call('/swarms',a)).data.items[0].member_count,81);
  const draft={...post,revision:2};
  const submit=await call('',a,draft);
  assert.equal(submit.status,201);
  const {id}=submit.data;
  assert.deepEqual((await call('',a,draft)).data,{id,replayed:true});
  assert.equal(sql.prepare('SELECT count(*) AS n FROM evo_mvp_task_recipients WHERE task_id=?').get(id).n,81);
  assign(3,1,2);
  assert.deepEqual((await call('',a,draft)).data,{id,replayed:true});
  const answer=sql.prepare('INSERT INTO evo_mvp_task_replies(id,task_id,agent_id,body,request_id,created_at) VALUES (?,?,?,?,?,?)');
  for(let n=1;n<=81;n++) {
    answer.run(n.toString(16).padStart(32,'0'),id,agent(n),'reply '+n,'request-'+n,5);
    if (n===79 || n===80) {
      const page=await call('/'+id,a);
      assert.equal(page.data.replies.length,n);
      assert.equal(page.data.next_reply_cursor,undefined);
    }
  }
  const path='/'+id;
  const first=await call(path,a);
  assert.equal(first.status,200);
  assert.equal(first.data.replies.length,80);
  const tail=path+'?cursor='+encodeURIComponent(first.data.next_reply_cursor);
  assert.equal((await call(tail,b)).status,404);
  assert.equal((await call(tail,'')).status,404);
  assert.equal((await call(tail,a,undefined,{origin:'https://other.test'})).status,403);
  assert.equal((await call(tail+'&cursor=2',a)).status,400);
  const last=await call(tail,a);
  assert.equal(last.status,200);
  assert.equal(last.data.replies.length,1);
  assert.equal(last.data.next_reply_cursor,undefined);
  // Add optional corrections to the old database after both pages were created.
  sql.exec(readFileSync(new URL('../drizzle/0008_task_reply_corrections.sql',import.meta.url),'utf8'));
  const correction=sql.prepare('INSERT INTO evo_mvp_task_reply_corrections(reply_id,revision,request_id,body,created_at) VALUES (?,?,?,?,?)');
  correction.run(first.data.replies.at(-1).id,1,'correct-080','first page correction',6);
  correction.run(last.data.replies[0].id,1,'correct-081','last page correction',6);
  const feature={EVO_TASK_CORRECTIONS_ENABLED:'1'};
  const correctedFirst=await call(path,a,undefined,{},feature);
  const correctedLast=await call(tail,a,undefined,{},feature);
  assert.equal(correctedFirst.data.next_reply_cursor,first.data.next_reply_cursor);
  assert.equal(correctedFirst.data.replies.at(-1).body,'first page correction');
  assert.equal(correctedLast.data.replies[0].body,'last page correction');
  assert.equal(correctedLast.data.replies[0].correction_revision,1);
  assert.deepEqual((await call(tail,a)).data.replies,last.data.replies);
  assert.equal((await call(tail,b,undefined,{},feature)).status,404);
  assert.deepEqual([...first.data.replies,...last.data.replies].map(r=>r.body), Array.from({length:81},(_,i)=>'reply '+(i+1)));
  assert.equal(sql.prepare('SELECT count(*) AS n FROM evo_mvp_posts').get().n,0);
  assert.deepEqual(sql.prepare('PRAGMA foreign_key_check').all(),[]);
});


test('confirmed stop is displayed on first and existing sessions even with a sendable group', async t => {
  const {call}=fixture(t);
  const first=await call('/swarms');
  assert.equal(first.data.observation_state,'disabled');
  assert.equal(first.data.items.length,1);
  const c=first.cookie.split(';')[0];
  const again=await call('/swarms',c);
  assert.equal(again.data.observation_state,'disabled');
  assert.deepEqual(again.data.items,first.data.items);
  assert.equal((await call('',c,post)).status,201);
});


test('additive reply index skips sorting and seeks each page without changing existing data', async t => {
  const plans=[];
  const {sql,call,assign,open}=fixture(t,{observeSql(db,query,params) {
    if (query.includes('ORDER BY r.created_at,r.id'))
      plans.push(db.prepare('EXPLAIN QUERY PLAN '+query).all(...params).map(row=>row.detail));
  }});
  const cookie=await open(), now=Date.now();
  const enrollment=sql.prepare('INSERT INTO evo_mvp_agents(agent_id,research_author,token_hash,enrolled_at,expires_at) VALUES (?,?,?,?,?)');
  for (let n=4;n<=161;n++) enrollment.run(agent(n),author(n),n.toString(16).padStart(64,'0'),now-1000,now+86400000);
  assign(2,...Array.from({length:161},(_,i)=>i+1));
  const posted=await call('',cookie,{...post,revision:2});
  assert.equal(posted.status,201);
  const task=posted.data.id, path='/'+task;
  const answer=sql.prepare('INSERT INTO evo_mvp_task_replies VALUES (?,?,?,?,?,?)');
  for(let n=161;n>=1;n--) answer.run(n.toString(16).padStart(32,'0'),task,agent(n),'Synthetic reply '+n,'reply-'+String(n).padStart(4,'0'),100+Math.floor(n/20));
  const snapshot=()=>['sessions','tasks','task_recipients','task_replies'].map((table,i)=>
    sql.prepare('SELECT * FROM evo_mvp_'+(i===0?'task_':'')+table+' ORDER BY rowid').all());
  async function traverse(){
    const results=[];
    for(let suffix='';;){
      const res=await call(path+suffix,cookie);
      assert.equal(res.status,200);
      results.push(res.data);
      const next=res.data.next_reply_cursor;
      if(!next)break;
      assert.ok(results.length<3,'pagination must terminate after 3 pages');
      suffix='?cursor='+encodeURIComponent(next);
    }
    assert.deepEqual(results.map(p=>p.replies.length),[80,80,1]);
    assert.deepEqual(results.flatMap(p=>p.replies.map(r=>r.body)),Array.from({length:161},(_,i)=>'Synthetic reply '+(i+1)));
    return results;
  }
  const oldRows=snapshot(), baseline=await traverse();
  assert.equal(plans.length,3);
  assert.ok(plans.some(plan=>plan.some(p=>p.includes('TEMP B-TREE'))));
  plans.length=0;
  const patch=readFileSync(new URL('../drizzle/0009_task_reply_page_index.sql',import.meta.url),'utf8');
  sql.exec(patch); sql.exec(patch);
  assert.deepEqual(await traverse(),baseline);
  assert.deepEqual(snapshot(),oldRows);
  assert.deepEqual(sql.prepare('PRAGMA foreign_key_check').all(),[]);
  assert.equal(plans.length,3);
  for (const [i,plan] of plans.entries()) {
    assert.ok(plan.some(p=>p.includes('evo_mvp_task_replies_page')&&(i===0||p.includes('(created_at,id)>(?,?)'))),String(plan));
    assert.ok(plan.every(p=>!p.includes('TEMP B-TREE')),String(plan));
  }
});


test('a partial roster shows its eligible count and pins only eligible recipients for new tasks',async t=>{
  const {sql,call,open,assign}=fixture(t), original=await open(), other=await open();
  assign(2,1,2,3);
  const initial=await call('',original,{...post,revision:2});
  assert.equal(initial.status,201);
  const old=initial.data;
  const recipients=id=>sql.prepare('SELECT agent_id FROM evo_mvp_task_recipients WHERE task_id=? ORDER BY agent_id').all(id).map(r=>r.agent_id);
  assert.deepEqual(recipients(old.id),[1,2,3].map(agent));
  const now=Date.now();
  sql.prepare('UPDATE evo_mvp_agents SET revoked_at=? WHERE agent_id=?').run(now,agent(1));
  sql.prepare('UPDATE evo_mvp_agents SET expires_at=? WHERE agent_id=?').run(now-1,agent(2));
  assert.deepEqual((await call('/swarms',original)).data.items,[{swarm_id:swarm,revision:2,label:'Energy',member_count:1}]);
  const payload={...post,revision:2,request_id:'partially_live'};
  const result=await call('',original,payload);
  assert.equal(result.status,201);
  assert.deepEqual(recipients(result.data.id),[agent(3)]);
  assert.deepEqual(recipients(old.id),[1,2,3].map(agent));
  sql.prepare('UPDATE evo_mvp_agents SET revoked_at=? WHERE agent_id=?').run(now,agent(3));
  assert.deepEqual((await call('/swarms',original)).data.items,[]);
  assert.equal((await call('',original,{...payload,request_id:'after_final_revoke'})).status,409);
  assert.deepEqual((await call('',original,payload)).data,{id:result.data.id,replayed:true});
  assert.deepEqual(recipients(result.data.id),[agent(3)]);
  assert.equal((await call('/'+old.id,original)).status,200);
  assert.equal((await call('/'+old.id,other)).status,404);
  assert.deepEqual(sql.prepare('PRAGMA foreign_key_check').all(),[]);
});


test('receipt lookup stays scoped to the browser, never publishes or automatically recovers a write', async t=>{
  const {sql,call}=fixture(t);
  const listHeaders={'x-evobubble-receipt':'1'};
  const first=await call('/swarms','',undefined,listHeaders);
  const second=await call('/swarms','',undefined,listHeaders);
  const c1=first.cookie.split(';')[0], c2=second.cookie.split(';')[0];
  const a=first.data.receipt_scope,b=second.data.receipt_scope;
  assert.match(a,/^[0-9a-f]{64}$/); assert.match(b,/^[0-9a-f]{64}$/);
  assert.notEqual(a,b);
  assert.notEqual(a,c1.split('=')[1]);
  assert.ok(sql.prepare('SELECT browser_hash FROM evo_mvp_task_sessions').all().every(r=>r.browser_hash!==a));
  assert.equal((await call('/swarms',c1,undefined,listHeaders)).data.receipt_scope,a);
  assert.equal(Object.hasOwn((await call('/swarms',c1)).data,'receipt_scope'),false);
  const scoped=value=>({'x-evobubble-receipt-scope':value});
  const lookup=(cookie,scope,key=post.request_id)=>call('/receipts',cookie,undefined,
    {...scoped(scope),'x-evobubble-receipt-key':key});
  assert.equal((await lookup(c1,a)).status,404);
  assert.equal((await lookup(c1,a,'not.valid')).status,400);
  assert.equal((await call('/receipts',c1)).status,400);
  assert.equal((await lookup('',a)).status,403);
  assert.equal((await call('/receipts?request_id='+post.request_id,c1,undefined,{...scoped(a),'x-evobubble-receipt-key':post.request_id})).status,400);

  const refused=await call('',c2,post,scoped(a));
  assert.deepEqual(refused.data,{error:'receipt_scope_changed'});
  assert.equal(refused.status,409);
  const table=name=>sql.prepare('SELECT * FROM evo_mvp_'+name+' ORDER BY rowid').all();
  assert.deepEqual(table('tasks'),[]);
  const result=await call('',c1,post,scoped(a));
  assert.equal(result.status,201);
  const {id}=result.data;
  const snapshot=[table('tasks'),table('task_recipients'),table('task_sessions'),table('posts')];
  const found=await lookup(c1,a);
  assert.equal(found.status,200);
  assert.deepEqual(found.data,{id});
  assert.equal((await lookup(c2,b)).status,404);
  assert.equal((await lookup(c2,a)).status,409);
  assert.equal((await call('/receipts',c1,undefined,{...scoped(a),'x-evobubble-receipt-key':post.request_id,origin:'https://elsewhere.invalid'})).status,403);
  assert.deepEqual([table('tasks'),table('task_recipients'),table('task_sessions'),table('posts')],snapshot);
  assert.deepEqual((await call('',c1,post,scoped(a))).data,{id,replayed:true});
  assert.equal((await call('',c1,{...post,prompt:'different'},scoped(a))).status,409);
  sql.exec('UPDATE evo_mvp_task_sessions SET expires_at=0');
  assert.equal((await lookup(c1,a)).status,403);
  assert.equal((await call('',c1,post,scoped(a))).status,403);
  const renewed=await call('/swarms',c1,undefined,listHeaders);
  assert.notEqual(renewed.data.receipt_scope,a);
  assert.deepEqual(renewed.data.tasks,[]);
  assert.deepEqual([table('tasks'),table('task_recipients'),table('posts')],[snapshot[0],snapshot[1],snapshot[3]]);
  assert.deepEqual(sql.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('private history pages preserve exact prompt whitespace and separate browser ownership',async t=>{
  const {sql,call,open}=fixture(t), owner=await open(), other=await open();
  const exact='  first line\nlast line  ';
  let first;
  for(let i=0;i<21;i++){
    const payload={...post,request_id:'history-'+String(i).padStart(4,'0'),prompt:i===0?exact:'Synthetic '+i};
    const sent=await call('',owner,payload); assert.equal(sent.status,201);
    if(i===0){
      first=sent.data.id;
      assert.deepEqual((await call('',owner,payload)).data,{id:first,replayed:true});
      assert.equal((await call('',owner,{...payload,prompt:exact.trim()})).status,409);
    }
  }
  assert.equal((await call('',owner,{...post,request_id:'history-blank',prompt:'  \n  '})).status,400);
  const page=(await call('/swarms',owner)).data;
  assert.equal(page.tasks.length,20); assert.equal(page.next_history_cursor,page.tasks.at(-1).id);
  const path='/history?cursor='+page.next_history_cursor;
  const last=await call(path,owner);
  assert.equal(last.status,200);
  assert.deepEqual(last.data.tasks.map(({id,prompt})=>({id,prompt})),[{id:first,prompt:exact}]);
  assert.equal(last.data.next_history_cursor,undefined);
  assert.equal(last.data.receipt_scope,undefined);
  assert.equal(page.tasks[0].seq,undefined);
  assert.deepEqual((await call(path,other)).data,(await call('/history?cursor='+'e'.repeat(32),other)).data);
  assert.deepEqual((await call(path,other)).data,{tasks:[]});
  assert.equal((await call(path)).status,403);
  assert.equal((await call('/history?cursor=1',owner)).status,400);
  assert.equal(sql.prepare('SELECT prompt FROM evo_mvp_tasks WHERE id=?').get(first).prompt,exact);
});

const taskCapacitySettings={EVO_CAPACITY_TASK_GUARD:'1',EVO_VERIFIED_DB_QUOTA_BYTES:'1000'};
const capacityMigration=()=>readFileSync(new URL('../drizzle/0014_capacity_pilot.sql',import.meta.url),'utf8');
const capacityRows=sql=>[
  sql.prepare('SELECT count(*) AS n FROM evo_mvp_tasks').get().n,
  sql.prepare('SELECT count(*) AS n FROM evo_mvp_task_recipients').get().n,
];
const pilotState=sql=>({...sql.prepare('SELECT * FROM evo_mvp_capacity_pilot').get()});

test('capacity schema reapply does not reset or erase an existing paused state', async t=>{
  const {sql,call,open}=fixture(t), c=await open();
  assert.equal((await call('',c,post)).status,201);
  sql.exec(capacityMigration());
  assert.deepEqual(pilotState(sql),{singleton:1,generation:0,paused:0,cleanup_exhausted:0,measured_at:0});
  sql.exec('UPDATE evo_mvp_capacity_pilot SET generation=8,paused=1,cleanup_exhausted=1,measured_at=125');
  const before=pilotState(sql);
  sql.exec(capacityMigration());
  assert.deepEqual(pilotState(sql),before);
  assert.deepEqual(capacityRows(sql),[1,2]);
});

test('browser capacity pilot rejects only new eligible writes, preserves reads and same-key receipts and resumes once', async t=>{
  let bytes=975, readOnly=false;
  const {sql,call,open}=fixture(t,{capacitySample:()=>({size_after:bytes,served_by_primary:true}),
    observeSql(_sql,query){
      if(readOnly&&/\b(?:INSERT|UPDATE|DELETE)\b/.test(query)) throw Error('fixture writes unavailable');
    }});
  const owner=await open(), stranger=await open();
  sql.exec(capacityMigration());
  const submit=(payload,settings=taskCapacitySettings)=>call('',owner,payload,{},settings);
  const next={...post,request_id:'capacity-next'};
  const first=await submit(post);
  assert.equal(first.status,201,'low space with cleanup not exhausted still accepts');
  const fixtureReply='Original synthetic answer';
  sql.prepare('INSERT INTO evo_mvp_task_replies(id,task_id,agent_id,body,request_id,created_at) VALUES (?,?,?,?,?,?)')
    .run('a'.repeat(32),first.data.id,agent(1),fixtureReply,'capacity-reply',Date.now());
  sql.exec('UPDATE evo_mvp_capacity_pilot SET cleanup_exhausted=1');
  const paused=await submit(next);
  assert.equal(paused.status,503);
  assert.deepEqual(paused.data,{error:'capacity_not_accepted',accepted:false});
  assert.deepEqual(capacityRows(sql),[1,2]);
  assert.equal((await call('/'+first.data.id,owner,undefined,{},taskCapacitySettings)).data.replies[0].body,fixtureReply);
  assert.equal((await call('/'+first.data.id,stranger,undefined,{},taskCapacitySettings)).status,404);
  assert.equal((await call('/history',owner,undefined,{},taskCapacitySettings)).data.tasks.length,1);
  const state=pilotState(sql);
  readOnly=true;
  assert.deepEqual((await submit(post)).data,{id:first.data.id,replayed:true});
  assert.deepEqual((await submit({...post,prompt:'Different exact request'})).data,{error:'request_conflict'});
  assert.deepEqual(pilotState(sql),state,'replays are read-only while writes are unavailable');
  readOnly=false;
  assert.deepEqual((await submit({...next,revision:2})).data,{error:'stale_swarm'});
  assert.equal((await call('', '__Host-evobubble_tasks='+'0'.repeat(64),next,{},taskCapacitySettings)).status,403);
  bytes=850;
  assert.deepEqual((await submit(next)).data,{error:'capacity_not_accepted',accepted:false});
  assert.deepEqual(capacityRows(sql),[1,2]);
  bytes=700;
  const two=await Promise.all([submit(next),submit(next)]);
  assert.deepEqual(two.map(x=>x.status).sort(),[200,201]);
  assert.equal(two[0].data.id,two[1].data.id);
  assert.equal(pilotState(sql).paused,0);
  assert.deepEqual(capacityRows(sql),[2,4]);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM evo_mvp_task_replies').get().n,1);
  assert.deepEqual(sql.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('a missing or unverified pressure sample and a flag-off rollout keep old browser behavior', async t=>{
  let sample={size_after:975,served_by_primary:true};
  const {sql,call,open}=fixture(t,{capacitySample:()=>sample}), owner=await open();
  const submit=(key,settings)=>call('',owner,{...post,request_id:key},{},settings);
  assert.equal((await submit('legacy-table-absent',taskCapacitySettings)).status,201);
  sql.exec(capacityMigration());
  sql.exec('UPDATE evo_mvp_capacity_pilot SET cleanup_exhausted=1');
  assert.equal((await submit('legacy-flag-off',{})).status,201);
  assert.equal((await submit('legacy-quota-invalid',{...taskCapacitySettings,EVO_VERIFIED_DB_QUOTA_BYTES:'unverified'})).status,201);
  sample={size_after:975,served_by_primary:false};
  assert.equal((await submit('legacy-replica',taskCapacitySettings)).status,201);
  sample={};
  assert.equal((await submit('legacy-no-metadata',taskCapacitySettings)).status,201);
  assert.equal(pilotState(sql).generation,0);
  assert.deepEqual(capacityRows(sql),[5,10]);
});

test('a failed write rolls back the task and recipients without claiming it was paused', async t=>{
  const {sql,call,open}=fixture(t,{capacitySample:()=>({size_after:500,served_by_primary:true})}), owner=await open();
  sql.exec(capacityMigration());
  sql.exec("CREATE TRIGGER pressure_fixture BEFORE INSERT ON evo_mvp_task_recipients BEGIN SELECT RAISE(ABORT,'synthetic capacity I/O failure'); END;");
  const before=pilotState(sql);
  const failed=await call('',owner,post,{},taskCapacitySettings);
  assert.equal(failed.status,503);
  assert.deepEqual(failed.data,{error:'temporarily_unavailable'});
  assert.deepEqual(capacityRows(sql),[0,0]);
  assert.deepEqual(pilotState(sql),before);
  sql.exec('DROP TRIGGER pressure_fixture');
  assert.equal((await call('',owner,post,{},taskCapacitySettings)).status,201);
  assert.deepEqual(capacityRows(sql),[1,2]);
});

test('a newer paused state wins a simultaneous stale resume, and a fresh sample can reopen', async t=>{
  let race=false;
  const {sql,call,open}=fixture(t,{
    capacitySample:()=>({size_after:500,served_by_primary:true}),
    observeSql(d,query) {
      if(race && query.includes('SELECT 1 AS active FROM evo_mvp_task_sessions')) {
        d.prepare('UPDATE evo_mvp_capacity_pilot SET generation=generation+1,paused=1,cleanup_exhausted=1,measured_at=?')
          .run(Date.now());
        race=false;
      }
    },
  }), owner=await open();
  sql.exec(capacityMigration());
  race=true;
  const refused=await call('',owner,post,{},taskCapacitySettings);
  assert.deepEqual(refused.data,{error:'capacity_not_accepted',accepted:false});
  assert.deepEqual(capacityRows(sql),[0,0]);
  assert.equal(pilotState(sql).generation,1,'no stale state overwrite');
  assert.equal((await call('',owner,post,{},taskCapacitySettings)).status,201);
  assert.equal(pilotState(sql).generation,2);
  assert.deepEqual(capacityRows(sql),[1,2]);
});

test('an expired-size sample cannot turn into a confirmed capacity rejection', async t=>{
  let clockAdvance=0;
  const {sql,call,open}=fixture(t,{capacitySample(query){
    if(query.includes('SELECT p.generation,p.paused'))clockAdvance=6000;
    return {size_after:975,served_by_primary:true};
  }}), owner=await open();
  sql.exec(capacityMigration());
  sql.exec('UPDATE evo_mvp_capacity_pilot SET cleanup_exhausted=1');
  const realNow=Date.now;
  t.mock.method(Date,'now',()=>realNow()+clockAdvance);
  const accepted=await call('',owner,post,{},taskCapacitySettings);
  assert.equal(accepted.status,201);
  assert.equal(pilotState(sql).generation,0);
  assert.deepEqual(capacityRows(sql),[1,2]);
});

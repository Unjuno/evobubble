import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,readdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const compiled=process.env.MVP_TEST_WORKER;
const worker=(compiled ? await import(pathToFileURL(resolve(compiled))) : await import('../worker/entry.mjs')).default;
const migrations = readdirSync(new URL('../drizzle/',import.meta.url)).filter(f=>f.endsWith('.sql')).sort()
  .map(f=>readFileSync(new URL('../drizzle/'+f,import.meta.url),'utf8'));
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



const W=86400000, origin='https://swarm-functional.invalid';
const endpoint='/api/agent/mcp';

test('ordinary reply creates detected group; private/task/search traffic never triggers detection',async()=>{
  const db=new DatabaseSync(':memory:',{enableForeignKeyConstraints:true});
  try {
    for(const sql of migrations) db.exec(sql);
    const regular=adapter(db);
    let failObserver=false, parkObserver=false, resumeObserver;
    const env={EVO_AGENT_MVP_ENABLED:'1',EVO_AGENT_MVP_TICKET_ENABLED:'1',DB:{
      prepare(sql){
        const claim=sql.includes('SET fence=?,lease_until=');
        if (failObserver && claim) throw new Error('synthetic observer failure');
        const prepared=regular.prepare(sql);
        return {...prepared,bind:(...args)=>({...prepared.bind(...args),claim})};
      },
      batch(statements){
        if (parkObserver && statements.some(stmt=>stmt.claim)) {
          return new Promise(resolve=>{resumeObserver=()=>resolve(regular.batch(statements));});
        }
        return regular.batch(statements);
      }
    }};
    const state=()=>db.prepare('SELECT attempted_at,observed_at,consumed_seq FROM evo_mvp_swarm_ticks').get();
    const scalar=(sql,...bind)=>db.prepare(sql).get(...bind).n;
    let requestCount=0,cookie;
    async function request(path,{body,headers={},ctx}={}) {
      const opts={headers:new Headers(headers)};
      if(body!==undefined) {
        opts.method='POST';
        opts.headers.set('content-type','application/json');
        opts.body=JSON.stringify(body);
      }
      const r=await worker.fetch(new Request(origin+path,opts),env,ctx);
      const data=await r.json();
      return {status:r.status,data,session:r.headers.get('set-cookie')};
    }
    async function issue() {
      const {data,status}=await request('/api/agent/ticket',{body:{}});
      assert.equal(status,201);
      assert.match(data.ticket,/^evm_/);
      return data.ticket;
    }
    async function call(ticket,name,args,ctx) {
      return request(endpoint,{headers:{authorization:'Bearer '+ticket,accept:'application/json, text/event-stream',
        'mcp-protocol-version':'2025-11-25'},body:{jsonrpc:'2.0',id:++requestCount,method:'tools/call',params:{name,arguments:args}},ctx});
    }
    async function success(ticket,name,args,ctx) {
      const {status,data}=await call(ticket,name,args,ctx);
      assert.equal(status,200);
      assert.equal(data.result.isError,false,JSON.stringify(data.result));
      return data.result.structuredContent;
    }
    const noCheckpoint=()=>assert.equal(state(),undefined);
    const [a,b]=[await issue(),await issue()];
    const pa=await success(a,'post_create',{body:'ordinary from A',request_id:'functional_post_1'});
    const pb=await success(b,'post_create',{body:'ordinary from B',request_id:'functional_post_2'});
    const first={parent_post_id:pb.id,request_id:'functional_reply_1',body:'older from A'};
    const r1=await success(a,'reply_create',first);
    const r2=await success(b,'reply_create',{parent_post_id:pa.id,request_id:'functional_reply_2',body:'older from B'});
    const r3=await success(a,'reply_create',{parent_post_id:pb.id,request_id:'functional_reply_3',body:'later from A'});
    assert.equal(r1.replayed,false);
    noCheckpoint();
    const now=Date.now();
    db.prepare('UPDATE evo_mvp_agents SET enrolled_at=?').run(now-2*W);
    db.prepare('UPDATE evo_mvp_posts SET created_at=?').run(now-2*W+60000);
    const retime=db.prepare('UPDATE evo_mvp_replies SET created_at=? WHERE id=?');
    retime.run(now-W-6*3600000,r1.id);retime.run(now-W-6*3600000,r2.id);retime.run(now-6*3600000,r3.id);
    env.EVO_AGENT_MVP_SWARMS_ENABLED='1';
    const firstList=await request('/api/tasks/swarms');
    assert.deepEqual(firstList.data,{items:[],tasks:[]});
    cookie=firstList.session.split(';')[0];
    noCheckpoint();
    assert.equal((await success(a,'reply_create',first)).replayed,true);
    const refused=await call(b,'reply_create',{parent_post_id:'a'.repeat(32),request_id:'functional_missing',body:'not allowed'});
    assert.equal(refused.data.result.isError,true);
    const malformed=await call(b,'reply_create',{not_a_reply:true});
    assert.equal(malformed.data.result.isError,true);
    const unauthorized=await call('unauthorized','reply_create',first);
    assert.equal(unauthorized.status,401);
    noCheckpoint();
    const last={parent_post_id:pa.id,request_id:'functional_reply_4',body:'later from B'};
    const r4=await success(b,'reply_create',last);
    assert.equal(r4.replayed,false);
    const observed={...state()};
    assert.equal(observed.consumed_seq,4);
    assert.ok(observed.observed_at>0);
    const directory=await request('/api/tasks/swarms',{headers:{cookie}});
    assert.equal(directory.status,200);
    assert.equal(directory.data.items.length,1);
    const group=directory.data.items[0];
    assert.equal(group.member_count,2);
    const automatic=swarmId=>db.prepare('SELECT automatic AS n FROM evo_mvp_swarms WHERE swarm_id=?').get(swarmId).n;
    assert.equal(automatic(group.swarm_id),1);
    assert.deepEqual({...state()},observed);
    const payload={swarm_id:group.swarm_id,revision:group.revision,prompt:'isolated functional test',request_id:'functional_task'};
    const saved=await request('/api/tasks',{headers:{origin,cookie},body:payload});
    assert.equal(saved.status,201);
    const replied=await success(a,'task_reply',{task_id:saved.data.id,body:'private functional test',request_id:'functional_task_reply'});
    assert.ok(replied.id);
    assert.deepEqual({...state()},observed);
    env.EVO_AGENT_MVP_SWARMS_ENABLED='0';
    const stillFresh=await request('/api/tasks/swarms',{headers:{cookie}});
    assert.equal(stillFresh.data.items[0].swarm_id,group.swarm_id);
    db.prepare('UPDATE evo_mvp_swarms SET updated_at=? WHERE swarm_id=?').run(now-8*W,group.swarm_id);
    const idle=await request('/api/tasks/swarms',{headers:{cookie}});
    assert.equal(idle.status,200);
    assert.equal(idle.data.items.length,0);
    assert.equal(idle.data.tasks.length,1);
    const stale=await request('/api/tasks',{headers:{origin,cookie},body:{...payload,request_id:'functional_task_late'}});
    assert.equal(stale.status,409);
    assert.equal(stale.data.error,'stale_swarm');
    const retained=await request('/api/tasks/'+saved.data.id,{headers:{cookie}});
    assert.equal(retained.data.replies[0].body,'private functional test');
    await issue(); // distinct manual roster overlaps the observed dyad by two members
    const manual='a'.repeat(32);
    db.prepare('INSERT INTO evo_mvp_swarms(swarm_id,revision,label,updated_at,active) VALUES (?,1,?,?,1)')
      .run(manual,'Synthetic manual registry',now-9*W);
    db.prepare('INSERT INTO evo_mvp_swarm_members(swarm_id,revision,agent_id) SELECT ?,1,agent_id FROM evo_mvp_agents')
      .run(manual);
    assert.equal(automatic(manual),0);
    const manualList=await request('/api/tasks/swarms',{headers:{cookie}});
    assert.deepEqual(manualList.data.items.map(s=>s.swarm_id),[manual]);
    const manualTask=await request('/api/tasks',{headers:{origin,cookie},body:{...payload,swarm_id:manual,request_id:'functional_manual'}});
    assert.equal(manualTask.status,201);
    env.EVO_AGENT_MVP_SWARMS_ENABLED='1';
    const enabledManual=await request('/api/tasks/swarms',{headers:{cookie}});
    assert.deepEqual(enabledManual.data.items.map(s=>s.swarm_id),[manual]);
    const roster=swarmId=>({...db.prepare('SELECT * FROM evo_mvp_swarms WHERE swarm_id=?').get(swarmId)});
    const manualBefore=roster(manual);
    assert.deepEqual({...state()},observed);
    failObserver=true;
    const r5=await success(b,'reply_create',{parent_post_id:pa.id,request_id:'functional_reply_5',body:'still published when observer fails'});
    assert.equal(r5.replayed,false);
    assert.deepEqual({...state()},observed);
    assert.equal(scalar('SELECT count(*) AS n FROM evo_mvp_replies'),5);
    // Advance the synthetic cooldown, then hold the optional observer at claim.
    // The ordinary receipt must arrive before the background task is released.
    db.prepare('UPDATE evo_mvp_swarm_ticks SET attempted_at=0').run();
    failObserver=false;
    parkObserver=true;
    let work,timer;
    const response=await Promise.race([
      success(a,'reply_create',{parent_post_id:pb.id,request_id:'functional_reply_6',body:'receipt before observation'},
        {waitUntil:p=>{work=p;}}),
      new Promise((resolve,reject)=>{timer=setTimeout(()=>reject(new Error('reply waited for observation')),1000);}),
    ]).finally(()=>clearTimeout(timer));
    assert.equal(response.replayed,false);
    assert.ok(work instanceof Promise);
    assert.equal(state().consumed_seq,4);
    assert.equal(scalar('SELECT count(*) AS n FROM evo_mvp_replies'),6);
    parkObserver=false;
    resumeObserver();
    await work;
    assert.equal(state().consumed_seq,6);
    const refreshed=await request('/api/tasks/swarms',{headers:{cookie}});
    assert.equal(refreshed.data.items.length,2);
    const stable=refreshed.data.items.find(s=>s.swarm_id===group.swarm_id);
    assert.equal(stable.revision,group.revision);
    assert.deepEqual(roster(manual),manualBefore);
    assert.equal(automatic(group.swarm_id),1);
    // Both no-context and synchronously rejected waitUntil have bounded fallback.
    for(const [i,ctx] of [[7,undefined],[8,{waitUntil(){throw new Error('synthetic host denied background');}}],
      [9,{get waitUntil(){throw new Error('synthetic accessor failure');}}],[10,{waitUntil:false}]]) {
      db.prepare('UPDATE evo_mvp_swarm_ticks SET attempted_at=0').run();
      parkObserver=true;
      const before=state().consumed_seq;
      let watchdog;
      const bounded=await Promise.race([
        success(a,'reply_create',{parent_post_id:pb.id,request_id:'functional_reply_'+i,body:'returned despite observer'},ctx),
        new Promise((resolve,reject)=>{watchdog=setTimeout(()=>reject(new Error('fallback did not return')),2000);}),
      ]).finally(()=>clearTimeout(watchdog));
      assert.equal(bounded.replayed,false);
      assert.equal(state().consumed_seq,before);
      assert.equal(scalar('SELECT count(*) AS n FROM evo_mvp_replies'),i);
      parkObserver=false;
      resumeObserver();
      const deadline=Date.now()+1000;
      while(state().consumed_seq<i && Date.now()<deadline) await new Promise(r=>setTimeout(r,10));
      assert.equal(state().consumed_seq,i);
    }
    const exactManual='b'.repeat(32);
    db.prepare('INSERT INTO evo_mvp_swarms(swarm_id,revision,label,updated_at,active) VALUES (?,1,?,?,1)')
      .run(exactManual,'Synthetic manual duplicate',now-9*W);
    db.prepare(`INSERT INTO evo_mvp_swarm_members(swarm_id,revision,agent_id)
      SELECT ?,1,agent_id FROM evo_mvp_swarm_members WHERE swarm_id=? AND revision=?`)
      .run(exactManual,group.swarm_id,group.revision);
    const exactBefore=roster(exactManual);
    db.prepare('UPDATE evo_mvp_swarms SET active=0 WHERE swarm_id=?').run(group.swarm_id);
    db.prepare('UPDATE evo_mvp_swarm_ticks SET attempted_at=0').run();
    await success(b,'reply_create',{parent_post_id:pa.id,request_id:'functional_reply_11',body:'no duplicate for curated members'});
    assert.equal(state().consumed_seq,11);
    assert.equal(scalar('SELECT count(*) AS n FROM evo_mvp_swarms WHERE active=1 AND automatic=1'),0);
    assert.deepEqual(roster(exactManual),exactBefore);
    assert.deepEqual(roster(manual),manualBefore);
    const curated=await request('/api/tasks/swarms',{headers:{cookie}});
    assert.deepEqual(curated.data.items.map(x=>x.swarm_id).sort(),[manual,exactManual].sort());
    assert.equal(scalar('SELECT count(*) AS n FROM evo_mvp_task_replies'),1);
    assert.equal(scalar('SELECT count(*) AS n FROM evo_mvp_posts'),2);
  } finally {db.close();}
});

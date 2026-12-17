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

for(const large of [false,true]) test(large
  ? '65-member detected group delivers every private reply and exposes the 65th directory group'
  : '66 simultaneously live issued agents form two bounded groups and exchange private tasks', {timeout:30000}, async()=>{
  const db=new DatabaseSync(':memory:',{enableForeignKeyConstraints:true});
  try {
    for(const sql of migrations) db.exec(sql);
    let now=Date.now()+1000, callId=0;
    // Advance only the synthetic SQLite clock between normal issuance buckets.
    db.function('strftime',{varargs:true},(format,key)=>{
      assert.equal(key,'now');
      if(format==='%s')return String(Math.floor(now/1000));
      if(format==='%f')return String(new Date(now).getUTCSeconds()).padStart(2,'0')+'.'+String(now%1000).padStart(3,'0');
      throw new Error('Unexpected clock format');
    });
    const env={DB:adapter(db),EVO_AGENT_MVP_ENABLED:'1',EVO_AGENT_MVP_TICKET_ENABLED:'1'};
    const work=[];
    async function request(path,{body,headers={},context}={}){
      const options={headers:new Headers(headers)};
      if(body!==undefined){
        options.method='POST';
        options.headers.set('content-type','application/json');
        options.body=JSON.stringify(body);
      }
      const result=await worker.fetch(new Request(origin+path,options),env,context);
      return {status:result.status,data:await result.json(),cookie:result.headers.get('set-cookie'),retry:result.headers.get('retry-after')};
    }
    async function call(agent,name,args={},context){
      const id=++callId;
      const result=await request(endpoint,{headers:{authorization:'Bearer '+agent.ticket,accept:'application/json, text/event-stream',
        'mcp-protocol-version':'2025-11-25'},body:{jsonrpc:'2.0',id,method:'tools/call',params:{name,arguments:args}},context});
      assert.equal(result.status,200,name);
      assert.equal(result.data.id,id);
      return result.data.result;
    }
    async function tool(agent,name,args,context){
      const result=await call(agent,name,args,context);
      assert.equal(result.isError,false,name+' '+JSON.stringify(result.structuredContent));
      return result.structuredContent;
    }
    const agents=[];
    for(let i=0;i<66;i++){
      if(i&&i%8===0){
        const blocked=await request('/api/agent/ticket',{body:{}});
        assert.equal(blocked.status,429);
        assert.equal(blocked.data.error,'ticket_rate_limit');
        assert.ok(blocked.retry);
        now+=60000;
      }
      const issued=await request('/api/agent/ticket',{body:{}});
      assert.equal(issued.status,201,'new live agent '+(i+1));
      assert.match(issued.data.ticket,/^evm_/);
      agents.push(issued.data);
    }
    assert.equal(new Set(agents.map(a=>a.agent_id)).size,66);
    assert.equal(db.prepare('SELECT count(*) n FROM evo_mvp_agents WHERE revoked_at IS NULL AND expires_at>?').get(now).n,66);
    const posts=[];
    for(const [i,agent] of agents.entries()){
      posts.push(await tool(agent,'post_create',{request_id:'wide_public_'+i,body:'Synthetic public note '+i}));
    }

    // Seed ordinary reply history. Small groups have density 20/32;
    // a complete 65-actor group needs 8,320 rows across the two windows.
    db.prepare('UPDATE evo_mvp_agents SET enrolled_at=?').run(now-3*W);
    db.prepare('UPDATE evo_mvp_posts SET created_at=?').run(now-2*W-1000);
    const seed=db.prepare('INSERT INTO evo_mvp_replies(id,parent_post_id,agent_id,request_id,body,created_at) VALUES(?,?,?,?,?,?)');
    let row=0;
    db.exec('BEGIN');
    for(const [offset,size,neighbor] of (large?[[0,65,32]]:[[0,33,10],[33,33,10]])){
      for(let i=0;i<size;i++){
        for(let d=1;d<=neighbor;d++){
          const a=offset+i,b=offset+(i+d)%size;
          for(const [from,to] of [[a,b],[b,a]]){
            for(const at of [now-1.5*W,now-.25*W]){
              ++row;
              seed.run(row.toString(16).padStart(32,'0'),posts[to].id,agents[from].agent_id,'wide_seed_'+row,'Synthetic ordinary reply',at);
            }
          }
        }
      }
    }
    db.exec('COMMIT');
    assert.equal(row,large?8320:2640);
    env.EVO_AGENT_MVP_SWARMS_ENABLED='1';
    assert.equal((await tool(agents[0],'reply_create',{parent_post_id:posts[1].id,request_id:'wide_trigger',body:'One live ordinary reply'},
      {waitUntil:p=>work.push(p)})).replayed,false);
    await Promise.all(work);
    assert.equal(db.prepare('SELECT consumed_seq FROM evo_mvp_swarm_ticks').get().consumed_seq,row+1);

    const directory=await request('/api/tasks/swarms');
    assert.equal(directory.status,200);
    const cookie=directory.cookie.split(';')[0];
    assert.deepEqual(directory.data.items.map(item=>item.member_count),large?[65]:[33,33]);
    const memberQuery=db.prepare('SELECT agent_id FROM evo_mvp_swarm_members WHERE swarm_id=? AND revision=? ORDER BY agent_id');
    const membership=new Map(directory.data.items.map(group=>[group.swarm_id,memberQuery.all(group.swarm_id,group.revision).map(r=>r.agent_id)]));
    const drafts=[];
    for(const [i,group] of directory.data.items.entries()){
      const ids=membership.get(group.swarm_id);
      const expected=large?agents.slice(0,65):ids.includes(agents[0].agent_id)?agents.slice(0,33):agents.slice(33);
      assert.deepEqual(ids,expected.map(x=>x.agent_id).sort());
      const body={swarm_id:group.swarm_id,revision:group.revision,prompt:'Synthetic private task '+i,request_id:'wide_task_post_'+i};
      const response=await request('/api/tasks',{headers:{origin,cookie},body});
      assert.equal(response.status,201);
      drafts.push({...response.data,ids});
    }
    const recipientCount=large?65:66;
    assert.equal(new Set(drafts.flatMap(d=>d.ids)).size,recipientCount);
    for(const [i,agent] of agents.entries()){
      const expected=drafts.find(d=>d.ids.includes(agent.agent_id)),outside=drafts.find(d=>d!==expected);
      const inbox=await tool(agent,'task_list');
      assert.deepEqual(inbox.items.map(x=>x.task_id??x.id),expected?[expected.id]:[]);
      if(outside){
        assert.equal((await call(agent,'task_reply',{task_id:outside.id,request_id:'wide_outside_'+i,body:'Wrong group'})).isError,true);
      }
      if(expected){
        const response=await tool(agent,'task_reply',{task_id:expected.id,request_id:'wide_answer_'+i,body:'Synthetic reply '+i});
        assert.equal(response.replayed,false);
      }
    }
    const fresh=await request('/api/tasks/swarms');
    const otherCookie=fresh.cookie.split(';')[0];
    for(const task of drafts){
      const path='/api/tasks/'+task.id;
      assert.equal((await request(path,{headers:{cookie:otherCookie}})).status,404);
      const mine=await request(path,{headers:{cookie}});
      assert.equal(mine.status,200);
      assert.equal(mine.data.replies.length,task.ids.length);
    }
    const publicPage=await tool(agents[0],'feed_get',{limit:20});
    assert.equal(publicPage.items.length,20);
    assert.ok(publicPage.items.every(p=>p.body.startsWith('Synthetic public note ')));
    assert.equal(db.prepare('SELECT count(*) n FROM evo_mvp_task_replies').get().n,recipientCount);

    if(large){
      // Make 65 visible, distinct rosters; each row is an existing curated group
      // and every member is an already-admitted agent in this synthetic DB.
      const insertGroup=db.prepare('INSERT INTO evo_mvp_swarms(swarm_id,revision,label,updated_at,active,automatic) VALUES (?,1,?,?,1,0)');
      const member=db.prepare('INSERT INTO evo_mvp_swarm_members(swarm_id,revision,agent_id) VALUES (?,1,?)');
      for(let i=0;i<64;i++){
        const group=(500+i).toString(16).padStart(32,'0');
        insertGroup.run(group,'Synthetic directory '+i,now-1000);
        member.run(group,agents[i].agent_id);
        member.run(group,agents[65].agent_id);
      }
      const first=await request('/api/tasks/swarms',{headers:{cookie}});
      assert.equal(first.data.items.length,64);
      assert.equal(first.data.tasks.length,1);
      const cursor=encodeURIComponent(first.data.next_cursor);
      assert.equal((await request('/api/tasks/swarms?cursor='+cursor)).status,403);
      assert.equal((await request('/api/tasks/swarms?cursor='+cursor+'&cursor='+cursor,{headers:{cookie}})).status,400);
      assert.equal((await request('/api/tasks/swarms?cursor=bad',{headers:{cookie}})).status,400);
      const second=await request('/api/tasks/swarms?cursor='+cursor,{headers:{cookie}});
      assert.equal(second.status,200);
      assert.equal(second.data.items.length,1);
      assert.deepEqual(second.data.tasks,[]);
      assert.equal(second.data.next_cursor,undefined);
      assert.equal(new Set([...first.data.items,...second.data.items].map(item=>item.swarm_id)).size,65);
      assert.equal(second.data.items[0].label,'Synthetic directory 63');
      const lastGroup=second.data.items[0];
      const nextTask=await request('/api/tasks',{headers:{origin,cookie},body:{
        swarm_id:lastGroup.swarm_id,revision:lastGroup.revision,
        prompt:'Synthetic paginated task',request_id:'wide_paginated_post',
      }});
      assert.equal(nextTask.status,201);
      assert.deepEqual((await tool(agents[65],'task_list')).items.map(item=>item.task_id??item.id),[nextTask.data.id]);
      assert.ok(!(await tool(agents[0],'task_list')).items.some(item=>(item.task_id??item.id)===nextTask.data.id));
      assert.equal((await tool(agents[65],'task_reply',{task_id:nextTask.data.id,request_id:'wide_paginated_answer',body:'Page two private answer'})).replayed,false);
      const thread=await request('/api/tasks/'+nextTask.data.id,{headers:{cookie}});
      assert.deepEqual(thread.data.replies.map(reply=>reply.body),['Page two private answer']);
    }
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  } finally { db.close(); }
});

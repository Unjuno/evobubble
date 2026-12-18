import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, constants } from 'node:sqlite';

const day = 86_400_000;
const root = new URL('../drizzle/', import.meta.url);
const origin = 'https://bridge.synthetic.invalid';
const hex = n => n.toString(16).padStart(32,'0');
const workerPath = process.env.MVP_TEST_WORKER;
const needsBuild = workerPath ? {} : {skip:'set MVP_TEST_WORKER to the assembled Worker'};
const registryWrite = stmt => /(?:INSERT\s+(?:OR\s+[A-Z]+\s+)?INTO|UPDATE)\s+evo_mvp_swarms\b/i.test(stmt.text);
let isolate = 0;

async function setup(t, enabled = true, durable = false) {
  const sql = new DatabaseSync(':memory:', {enableForeignKeyConstraints:true});
  t.after(()=>sql.close());
  for (const name of readdirSync(root).filter(p=>p.endsWith('.sql')&&!p.endsWith('_retire_quota_counters.sql')&&
    (durable||!p.includes('_swarm_scan'))&&(durable==='registry'||!p.includes('_swarm_registry_scan'))).sort()) {
    sql.exec(readFileSync(new URL(name,root),'utf8'));
  }
  let now = Date.now() - 6*60*60*1000;
  // A shared deterministic database clock. No production time or caller clock gets overridden.
  sql.function('strftime',{varargs:true},(format,arg)=>{
    assert.equal(arg,'now');
    if (format==='%s') return String(Math.floor(now/1000));
    if (format==='%f') return String(Math.floor(now/1000)%60).padStart(2,'0')+'.'+String(now%1000).padStart(3,'0');
    throw new Error('Unexpected date formatting in fixture');
  });
  sql.function('unixepoch',{varargs:true},(...args) => args.includes('subsec') ? now/1000 : Math.floor(now/1000));
  const fake = (hooks={})=>({
    prepare(text) {
      const statement = sql.prepare(text);
      function bind(...args) {
        const execute = () => {
          const total = () => sql.prepare('SELECT total_changes() AS n').get().n;
          const prev = total();
          const results = statement.all(...args);
          return {success:true,results,meta:{changes:total()-prev}};
        };
        return {text,binds:args.length,bindBytes:Buffer.byteLength(JSON.stringify(args)),run:execute,all:execute,first:(column)=>{
          const first=statement.get(...args)??null;
          return column===undefined ? first : first?.[column]??null;
        }};
      }
      return {bind,...bind()};
    },
    async batch(stmts) {
      await hooks.before?.(stmts);
      sql.exec('BEGIN IMMEDIATE');
      try {
        const results=stmts.map(stmt=>{
          const result=stmt.run();
          hooks.afterStatement?.(stmt);
          return result;
        });
        sql.exec('COMMIT');
        return hooks.transformResults?.(stmts,results)??results;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    },
  });
  const source=readFileSync(workerPath,'utf8');
  async function load(hooks={}, handlerEnabled=enabled, workerSource=source) {
    const uri='data:text/javascript;base64,'+Buffer.from(workerSource+'\n// isolate '+(++isolate)).toString('base64');
    const worker=(await import(uri)).default;
    const env={DB:fake(hooks),EVO_AGENT_MVP_ENABLED:'1',EVO_AGENT_MVP_TICKET_ENABLED:'1',
      EVO_AGENT_MVP_SWARMS_ENABLED:handlerEnabled?'1':'0'};
    const fetch=async(path,data,headers={})=>{
      const h=new Headers(headers);
      if (data!==undefined) h.set('content-type','application/json');
      return worker.fetch(new Request(origin+path,{method:data===undefined?'GET':'POST',
        headers:h,body:data===undefined?undefined:JSON.stringify(data)}),env,hooks.context);
    };
    fetch.scheduled=cron=>worker.scheduled({cron},env,hooks.context);
    return fetch;
  }
  const send=await load();
  async function ticket() {
    const r=await send('/api/agent/ticket',{});
    assert.equal(r.status,201);
    const data=await r.json();
    const base={Authorization:'Bearer '+data.ticket,Accept:'application/json, text/event-stream'};
    const message={jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-11-25',
      capabilities:{},clientInfo:{name:'bridge-regression-local',version:'1'}}};
    const init=await(await send('/api/agent/mcp',message,base)).json();
    assert.equal(init.result.protocolVersion,'2025-11-25');
    const headers={...base,'MCP-Protocol-Version':init.result.protocolVersion};
    const notice=await send('/api/agent/mcp',{jsonrpc:'2.0',method:'notifications/initialized'},headers);
    assert.equal(notice.status,202);
    let id=1;
    return {id:data.agent_id, async call(name,args,target=send) {
      const r=await target('/api/agent/mcp',{jsonrpc:'2.0',id:++id,method:'tools/call',
        params:{name,arguments:args}},headers);
      assert.equal(r.status,200);
      const x=await r.json();
      assert.equal(x.error,undefined);
      assert.equal(x.result.isError,false,JSON.stringify(x.result.structuredContent));
      return x.result.structuredContent;
    }};
  }
  const agents=[await ticket(),await ticket()];
  const posts=[];
  for (let i=0;i<2;i++) {
    posts.push((await agents[i].call('post_create',{body:'fixture '+i,request_id:'bridge_post_'+i})).id);
  }
  sql.prepare('UPDATE evo_mvp_agents SET enrolled_at=?').run(now-3*day);
  sql.prepare('UPDATE evo_mvp_posts SET created_at=?').run(now-3*day);
  let fixtureSeq=0;
  const add=sql.prepare('INSERT INTO evo_mvp_replies(id,parent_post_id,agent_id,request_id,body,created_at) VALUES(?,?,?,?,?,?)');
  function seed(from,to,at) {
    const id=hex(++fixtureSeq);
    add.run(id,posts[to],agents[from].id,id,'synthetic prior reply',at);
  }
  function partialPair() {
    seed(0,1,now-Math.floor(1.5*day));
    seed(1,0,now-Math.floor(1.4*day));
    seed(0,1,now-Math.floor(.5*day));
  }
  const emit=(key,target=send,which=1)=>agents[which].call('reply_create',
    {parent_post_id:posts[1-which],body:'fresh genuine local protocol reply',request_id:key},target);
  const count=()=>sql.prepare('SELECT count(*) AS n FROM evo_mvp_replies').get().n;
  const groups=()=>sql.prepare('SELECT swarm_id,revision,active FROM evo_mvp_swarms ORDER BY swarm_id').all();
  const directory=async()=>{
    const response=await send('/api/tasks/swarms');
    assert.equal(response.status,200);
    return (await response.json()).items;
  };
  return {sql,load,agents,posts,seed,partialPair,emit,count,groups,directory,
    now:()=>now,advance:ms=>{now+=ms}};
}

test('ordinary bridge is off by default and non-reply writes do not create a cluster',needsBuild,async t=>{
  const b=await setup(t,false);
  b.partialPair();
  assert.equal((await b.emit('disabled_new_reply')).replayed,false);
  assert.equal(b.count(),4);
  assert.deepEqual(b.groups(),[]);
  assert.deepEqual(await b.directory(),[]);
});

test('one accepted ordinary reply flips the live directory only when reciprocal windows are complete',needsBuild,async t=>{
  const b=await setup(t);
  b.partialPair();
  assert.deepEqual(await b.directory(),[]);
  // A future ordinary and private task rows are deliberately out of scope for detection.
  b.seed(1,0,b.now()+60_000);
  let unexpectedRead=false;
  b.sql.setAuthorizer((action,table)=>{
    if(action===constants.SQLITE_READ && /^evo_mvp_(task|impression|like)/.test(table)) {
      unexpectedRead=true; return constants.SQLITE_DENY;
    }
    return constants.SQLITE_OK;
  });
  try {
    assert.equal((await b.emit('fresh_completes_pair')).replayed,false);
  } finally { b.sql.setAuthorizer(null); }
  assert.equal(unexpectedRead,false);
  assert.equal(b.count(),5);
  const visible=await b.directory();
  assert.equal(visible.length,1);
  assert.equal(visible[0].member_count,2);
  assert.equal(b.groups()[0].swarm_id,visible[0].swarm_id);
  const members=b.sql.prepare('SELECT agent_id FROM evo_mvp_swarm_members WHERE swarm_id=? AND revision=1 ORDER BY agent_id')
    .all(visible[0].swarm_id).map(x=>x.agent_id);
  assert.deepEqual(members,b.agents.map(a=>a.id).sort());
});

for (const raw of [16_384,16_385]) {
  test('raw observation size '+raw+' either commits a complete empty tick or preserves the old registry',needsBuild,async t=>{
    const b=await setup(t);
    const old='f'.repeat(32);
    b.sql.prepare('INSERT INTO evo_mvp_swarms(swarm_id,revision,label,updated_at,active,automatic) VALUES(?,1,?,?,1,1)').run(old,'Synthetic prior group',b.now()-8*day);
    for(const a of b.agents)b.sql.prepare('INSERT INTO evo_mvp_swarm_members VALUES(?,1,?)').run(old,a.id);
    b.sql.exec('BEGIN');
    for(let i=1;i<raw;i++)b.seed(0,0,b.now()-10);
    b.sql.exec('COMMIT');
    const before=b.groups();
    const warning=t.mock.method(console,'warn',()=>{});
    if(raw===16_385){
      b.seed(0,0,b.now()-10);
      await (await b.load()).scheduled('*/5 * * * *');
      assert.equal(b.sql.prepare('SELECT lease_until AS n FROM evo_mvp_swarm_ticks').get().n,0);
    }else{
      const accepted=await b.emit('bounded_new_reply');
      assert.equal(accepted.replayed,false);
    }
    assert.equal(b.count(),raw);
    assert.equal(b.groups().length,1);
    assert.equal(b.groups()[0].swarm_id,old);
    assert.equal(b.groups()[0].active,1,'expiry affects effective visibility, not historical rows');
    assert.deepEqual(await b.directory(),[]);
    if(raw===16_385){
      assert.deepEqual(b.groups(),before);
      assert.equal(b.sql.prepare('SELECT consumed_seq AS n FROM evo_mvp_swarm_ticks').get().n,0);
      assert.deepEqual(warning.mock.calls.map(x=>x.arguments),[[JSON.stringify({event:'swarm_observation_partial',reason:'capacity_limit',dimension:'events'})]]);
    }else assert.equal(warning.mock.callCount(),0);
  });
}

test('rollback after first registry write preserves the ordinary receipt, replay and pending observation',needsBuild,async t=>{
  const b=await setup(t);
  b.partialPair();
  let forced=false;
  const failing=await b.load({afterStatement(stmt){
    if (!forced && registryWrite(stmt)) {forced=true;throw new Error('synthetic commit interruption');}
  }});
  const original=await b.emit('lost_receipt_retry',failing);
  assert.equal(forced,true,'fixture must actually enter a registry write batch');
  assert.equal(original.replayed,false);
  assert.equal(b.count(),4);
  assert.deepEqual(b.groups(),[]);
  const retry=await b.emit('lost_receipt_retry');
  assert.equal(retry.replayed,true);
  assert.equal(retry.id,original.id);
  assert.equal(b.count(),4);
  assert.deepEqual(b.groups(),[]);
  b.advance(60*60*1000);
  assert.equal((await b.emit('followup_true_reply')).replayed,false);
  assert.equal(b.count(),5);
  assert.equal((await b.directory()).length,1);
});

test('expired isolate cannot overwrite a later atomic registry commit',needsBuild,async t=>{
  const b=await setup(t);
  b.partialPair();
  const paused=Promise.withResolvers(), proceed=Promise.withResolvers();
  let stalled=false;
  const isolateA=await b.load({async before(stmts) {
    if (!stalled && stmts.some(registryWrite)) {
      stalled=true; paused.resolve(); await proceed.promise;
    }
  }});
  const resultA=b.emit('race_first_commit',isolateA);
  try {
    const began=await Promise.race([paused.promise.then(()=>true),resultA.then(()=>false)]);
    assert.equal(began,true,'first isolate must capture a plan before pause');
    assert.deepEqual(b.groups(),[]);
    b.advance(60*60*1000);
    const newer=await b.emit('race_newer_commit');
    assert.equal(newer.replayed,false);
    const after=b.groups();
    assert.equal(after.length,1);
    assert.equal(after[0].active,1);
    proceed.resolve();
    assert.equal((await resultA).replayed,false);
    assert.equal(b.count(),5);
    assert.deepEqual(b.groups(),after,'stale fence cannot append a second group or revise the winning roster');
  } finally { proceed.resolve(); await resultA; }
});

test('an ordinary reply arriving after capture remains pending for the next complete snapshot',needsBuild,async t=>{
  const b=await setup(t);
  b.partialPair();
  const paused=Promise.withResolvers(), proceed=Promise.withResolvers();
  let stalled=false;
  const isolateA=await b.load({async before(stmts) {
    if (!stalled && stmts.some(registryWrite)) {
      stalled=true; paused.resolve(); await proceed.promise;
    }
  }});
  const consumed=()=>b.sql.prepare('SELECT consumed_seq FROM evo_mvp_swarm_ticks WHERE singleton=1').get().consumed_seq;
  const high=()=>b.sql.prepare('SELECT max(seq) AS hi FROM evo_mvp_replies').get().hi;
  const checkpoints=()=>b.sql.prepare('SELECT count(*) AS n FROM evo_mvp_swarm_ticks').get().n;
  assert.equal(checkpoints(),0,'initial capture begins with an empty checkpoint table');
  const resultA=b.emit('capture_before_extra',isolateA);
  try {
    const began=await Promise.race([paused.promise.then(()=>true),resultA.then(()=>false)]);
    assert.equal(began,true);
    assert.equal(consumed(),0);
    assert.equal(high(),4);
    const late=await b.emit('reply_while_leased');
    assert.equal(late.replayed,false);
    assert.equal(checkpoints(),1);
    assert.equal(high(),5);
    assert.equal(consumed(),0,'second isolate must not acquire a live lease');
    proceed.resolve();
    assert.equal((await resultA).replayed,false);
    assert.equal(consumed(),4,'committing a snapshot must not consume a later reply');
    assert.equal(checkpoints(),1);
    assert.equal(high(),5);
    const [original]=b.groups();
    assert.equal(original.active,1);
    b.advance(60*60*1000);
    assert.equal((await b.emit('reply_after_throttle')).replayed,false);
    assert.equal(consumed(),6);
    assert.deepEqual(b.groups(),[original],'same cohort is refreshed without a second identity or revision');
  } finally { proceed.resolve(); await resultA; }
});

test('an observation with a required reciprocal reply beyond the cutoff is not a cohort',needsBuild,async t=>{
  const b=await setup(t);
  b.partialPair();
  b.seed(1,0,b.now()+60_000);
  // A second A→B reply does not fill the missing eligible B→A recent direction.
  assert.equal((await b.emit('still_one_way_at_cutoff',undefined,0)).replayed,false);
  assert.deepEqual(await b.directory(),[]);
  b.advance(60*60*1000);
  assert.equal((await b.emit('reciprocal_now_eligible',undefined,1)).replayed,false);
  assert.equal((await b.directory()).length,1);
});

test('a final qualifying reply during cooldown remains pending until the next accepted reply',needsBuild,async t=>{
  const b=await setup(t);
  b.seed(0,1,b.now()-Math.floor(1.5*day));
  b.seed(1,0,b.now()-Math.floor(1.4*day));
  assert.equal((await b.emit('third_active_reply',undefined,0)).replayed,false);
  const state=()=>b.sql.prepare('SELECT consumed_seq,observed_at FROM evo_mvp_swarm_ticks').get();
  assert.equal(state().consumed_seq,3);
  assert.deepEqual(await b.directory(),[]);
  b.advance(30_000);
  assert.equal((await b.emit('fourth_qualifies_now')).replayed,false);
  assert.equal(state().consumed_seq,3);
  assert.equal(b.count(),4);
  b.advance(900_001);
  assert.deepEqual(await b.directory(),[]);
  assert.equal(state().consumed_seq,3,'time and GET do not close the pending frontier');
  assert.equal((await b.emit('next_ordinary_wake',undefined,0)).replayed,false);
  assert.equal(state().consumed_seq,5);
  assert.equal((await b.directory()).length,1);
});

test('revoking a would-be roster member after capture rejects the whole pending plan',needsBuild,async t=>{
  const b=await setup(t);
  b.partialPair();
  const paused=Promise.withResolvers(), proceed=Promise.withResolvers();
  let stalled=false;
  const isolateA=await b.load({async before(stmts) {
    if (!stalled && stmts.some(registryWrite)) {stalled=true;paused.resolve();await proceed.promise;}
  }});
  const inFlight=b.emit('revocation_after_capture',isolateA);
  try {
    const began=await Promise.race([paused.promise.then(()=>true),inFlight.then(()=>false)]);
    assert.equal(began,true);
    b.sql.prepare('UPDATE evo_mvp_agents SET revoked_at=? WHERE agent_id=?').run(b.now(),b.agents[0].id);
    proceed.resolve();
    assert.equal((await inFlight).replayed,false);
    assert.equal(b.count(),4);
    assert.deepEqual(b.groups(),[]);
    assert.equal(b.sql.prepare('SELECT consumed_seq FROM evo_mvp_swarm_ticks').get().consumed_seq,0);
  } finally {proceed.resolve();await inFlight;}
});

test('schema-only upgrade preserves prior application rows and leaves no checkpoint',()=>{
  const sql = new DatabaseSync(':memory:', {enableForeignKeyConstraints:true});
  try {
    for (const name of readdirSync(root).filter(p=>p.endsWith('.sql')&&p<'0006_swarm_ticks.sql').sort()) {
      sql.exec(readFileSync(new URL(name,root),'utf8'));
    }
    const actor='agent-'+crypto.randomUUID(),other='agent-'+crypto.randomUUID();
    const add=sql.prepare('INSERT INTO evo_mvp_agents VALUES(?,?,?,1,999999,NULL)');
    add.run(actor,'participant-1111111111111111','1'.repeat(64));
    add.run(other,'participant-2222222222222222','2'.repeat(64));
    sql.prepare('INSERT INTO evo_mvp_posts(id,agent_id,request_id,body,created_at) VALUES(?,?,?,?,?)')
      .run('a'.repeat(32),actor,'fixture_old_post','Existing synthetic post',2);
    sql.prepare('INSERT INTO evo_mvp_replies(id,parent_post_id,agent_id,request_id,body,created_at) VALUES(?,?,?,?,?,?)')
      .run('b'.repeat(32),'a'.repeat(32),other,'fixture_old_reply','Existing synthetic reply',3);
    const before = () => ({
      changes:sql.prepare('SELECT total_changes() AS n').get().n,
      data:sql.prepare('SELECT id,parent_post_id,agent_id,created_at FROM evo_mvp_replies').all(),
    });
    const prior=before();
    sql.exec(readFileSync(new URL('0006_swarm_ticks.sql',root),'utf8'));
    assert.deepEqual(sql.prepare('SELECT * FROM evo_mvp_swarm_ticks').all(),[]);
    assert.deepEqual(before(),prior,'migration must change schema only, not application data');
    assert.deepEqual(sql.prepare('PRAGMA foreign_key_check').all(),[]);
  } finally { sql.close(); }
});

test('blank checkpoint remains blank for reads, disabled writes, rejected auth and ordinary replay',needsBuild,async t=>{
  const b=await setup(t);
  const state=()=>b.sql.prepare('SELECT * FROM evo_mvp_swarm_ticks').all();
  assert.deepEqual(state(),[],'fresh schema and unrelated setup posts must not seed a checkpoint');
  const off=await b.load({},false);
  const original=await b.emit('valid_while_flag_off',off);
  assert.equal(original.replayed,false);
  assert.equal(b.count(),1);
  assert.deepEqual(state(),[]);
  const retry=await b.emit('valid_while_flag_off');
  assert.equal(retry.replayed,true);
  assert.equal(retry.id,original.id);
  assert.equal(b.count(),1);
  assert.deepEqual(state(),[]);
  const send=await b.load();
  const noTicket=await send('/api/agent/mcp',{
    jsonrpc:'2.0',id:88,method:'tools/call',params:{name:'reply_create',arguments:{
      request_id:'unauthorized_fixture',parent_post_id:b.posts[0],body:'Synthetic rejected attempt',
    }},
  },{Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25'});
  assert.equal(noTicket.status,401);
  assert.equal(b.count(),1);
  assert.deepEqual(state(),[]);
  assert.deepEqual(await b.directory(),[]);
  assert.deepEqual(state(),[],'UI and directory reads must not initialize the write checkpoint');
});

test('simultaneous first observers race a blank checkpoint, leaving one committed plan',needsBuild,async t=>{
  const b=await setup(t);
  b.partialPair();
  const checkpoint=()=>b.sql.prepare('SELECT singleton,fence,observed_at,consumed_seq FROM evo_mvp_swarm_ticks').all();
  assert.deepEqual(checkpoint(),[]);
  const init=stmt=>/^\s*INSERT\s+(?:OR\s+[A-Z]+\s+)?INTO\s+evo_mvp_swarm_ticks\b/i.test(stmt.text);
  const enteredA=Promise.withResolvers(),enteredB=Promise.withResolvers();
  const gateA=Promise.withResolvers(),gateB=Promise.withResolvers();
  function pauseOnce(entered,gate){
    let blocked=false;
    return {async before(stmts){
      if(!blocked&&stmts.some(init)){blocked=true;entered.resolve();await gate.promise;}
    }};
  }
  const isolateA=await b.load(pauseOnce(enteredA,gateA));
  const isolateB=await b.load(pauseOnce(enteredB,gateB));
  const first=b.emit('first_observer_a',isolateA);
  let second;
  try {
    assert.equal(await Promise.race([enteredA.promise.then(()=>true),first.then(()=>false)]),true);
    second=b.emit('first_observer_b',isolateB,0);
    assert.equal(await Promise.race([enteredB.promise.then(()=>true),second.then(()=>false)]),true);
    assert.deepEqual(checkpoint(),[],'both initializers must reach the same initially empty table');
    assert.equal(b.count(),5,'both receipts were committed before their competing first observer');
    gateA.resolve();
    const receiptA=await first;
    assert.equal(receiptA.replayed,false);
    const won=checkpoint();
    assert.equal(won.length,1);
    assert.equal(won[0].singleton,1);
    assert.equal(won[0].consumed_seq,5);
    assert(won[0].observed_at>0);
    const before=b.groups();
    assert.equal(before.length,1);
    gateB.resolve();
    const receiptB=await second;
    assert.equal(receiptB.replayed,false);
    assert.notEqual(receiptA.id,receiptB.id);
    assert.deepEqual(checkpoint(),won,'losing initializer must never clobber the winner');
    assert.deepEqual(b.groups(),before);
    const visible=await b.directory();
    assert.equal(visible.length,1);
    assert.equal(visible[0].member_count,2);
  } finally { gateA.resolve();gateB.resolve();await Promise.allSettled([first,...(second?[second]:[])]); }
});

test('automatic provenance migration preserves legacy defaults and does not seed or rewrite rows',()=>{
  const sql=new DatabaseSync(':memory:',{enableForeignKeyConstraints:true});
  try{
    const files=readdirSync(root).filter(p=>p.endsWith('.sql')).sort();
    const provenance=files.filter(p=>p.startsWith('0007_'));
    assert.equal(provenance.length,1,'add provenance as a separate immutable upgrade');
    for(const name of files.filter(p=>p<provenance[0])){
      sql.exec(readFileSync(new URL(name,root),'utf8'));
    }
    const id='e'.repeat(32);
    sql.prepare('INSERT INTO evo_mvp_swarms(swarm_id,revision,label,updated_at,active) VALUES(?,1,?,?,1)')
      .run(id,'Existing unmarked group',100);
    const before=sql.prepare('SELECT total_changes() AS n').get().n;
    sql.exec(readFileSync(new URL(provenance[0],root),'utf8'));
    assert.equal(sql.prepare('SELECT total_changes() AS n').get().n,before);
    const row=sql.prepare('SELECT revision,automatic,updated_at,active FROM evo_mvp_swarms WHERE swarm_id=?').get(id);
    assert.deepEqual({...row},{revision:1,automatic:0,updated_at:100,active:1});
    assert.throws(()=>sql.prepare('UPDATE evo_mvp_swarms SET automatic=2 WHERE swarm_id=?').run(id),/constraint/i);
    assert.deepEqual(sql.prepare('SELECT * FROM evo_mvp_swarm_ticks').all(),[]);
  } finally{sql.close();}
});

test('stale automatic swarms cannot be selected when detector is off; older tasks and manual groups remain',needsBuild,async t=>{
  const b=await setup(t,false);
  const stale='a'.repeat(32),recent='b'.repeat(32),manual='c'.repeat(32);
  const insert=b.sql.prepare('INSERT INTO evo_mvp_swarms(swarm_id,revision,label,updated_at,active,automatic) VALUES(?,1,?,?,1,?)');
  insert.run(stale,'Expired automatic',b.now()-7*day,1);
  insert.run(recent,'Still fresh',b.now()-7*day+1,1);
  insert.run(manual,'Older legacy',b.now()-12*day,0);
  const member=b.sql.prepare('INSERT INTO evo_mvp_swarm_members(swarm_id,revision,agent_id) VALUES(?,1,?)');
  for(const id of [stale,recent,manual])for(const a of b.agents)member.run(id,a.id);
  const send=await b.load();
  const open=await send('/api/tasks/swarms');
  assert.equal(open.status,200);
  assert.deepEqual((await open.json()).items.map(x=>x.swarm_id).sort(),[recent,manual].sort());
  const cookie=open.headers.get('set-cookie').split(';')[0];
  const headers={Cookie:cookie,Origin:origin};
  const dispatch=(swarm_id,request_id)=>send('/api/tasks',{
    swarm_id,revision:1,request_id,prompt:'Synthetic task for TTL regression',
  },headers);
  assert.equal((await dispatch(stale,'expired_test_task')).status,409);
  const accepted=await dispatch(recent,'valid_test_task');
  assert.equal(accepted.status,201);
  const {id}=await accepted.json();
  b.advance(1);
  assert.deepEqual((await b.directory()).map(x=>x.swarm_id),[manual]);
  assert.equal((await dispatch(recent,'different_new_task')).status,409);
  const original=await send('/api/tasks/'+id,undefined,headers);
  assert.equal(original.status,200);
  assert.equal((await original.json()).prompt,'Synthetic task for TTL regression');
  assert.equal(b.sql.prepare('SELECT count(*) AS n FROM evo_mvp_task_recipients WHERE task_id=?').get(id).n,2);
  assert.equal(b.sql.prepare('SELECT count(*) AS n FROM evo_mvp_tasks').get().n,1);
  assert.deepEqual(b.sql.prepare('SELECT * FROM evo_mvp_swarm_ticks').all(),[],
    'non-detection traffic does not allocate a tick');
});

test('the automatic observer refreshes an unchanged automatic cohort without a revision bump',needsBuild,async t=>{
  const b=await setup(t);
  b.partialPair();
  assert.equal((await b.emit('mark_auto_provenance')).replayed,false);
  const stored=()=>b.sql.prepare('SELECT swarm_id,revision,updated_at,automatic FROM evo_mvp_swarms').all();
  const [initial]=stored();
  assert(initial,'observer must register a real candidate');
  assert.equal(initial.automatic,1);
  const recipients=()=>b.sql.prepare('SELECT swarm_id,revision,agent_id FROM evo_mvp_swarm_members ORDER BY agent_id').all();
  const original=recipients();
  b.advance(60*60*1000);
  assert.equal((await b.emit('same_roster_refresh')).replayed,false);
  assert.equal(stored().length,1);
  const [refreshed]=stored();
  assert.equal(refreshed.swarm_id,initial.swarm_id);
  assert.equal(refreshed.revision,initial.revision,'an unchanged observed roster is not a new revision');
  assert(refreshed.updated_at>initial.updated_at);
  assert.equal(refreshed.automatic,1);
  assert.deepEqual(recipients(),original,'past roster snapshots are not modified');
});

test('manual rosters survive automatic ticks and suppress only an exact organic duplicate',needsBuild,async t=>{
  const legacy=await setup(t);
  const id='a'.repeat(32);
  legacy.sql.prepare('INSERT INTO evo_mvp_swarms(swarm_id,revision,label,updated_at,active) VALUES(?,1,?,?,1)')
    .run(id,'Manual roster before the detector',legacy.now()-9*day);
  const member=legacy.sql.prepare('INSERT INTO evo_mvp_swarm_members(swarm_id,revision,agent_id) VALUES(?,1,?)');
  for(const a of legacy.agents) member.run(id,a.id);
  const state=()=>({
    rows:legacy.sql.prepare('SELECT * FROM evo_mvp_swarms ORDER BY swarm_id').all(),
    members:legacy.sql.prepare('SELECT * FROM evo_mvp_swarm_members ORDER BY swarm_id,revision,agent_id').all(),
  });
  const original=state();
  for(const fixture of [legacy,await setup(t)]){
    const first=await fixture.emit('manual_compare_first');
    assert.equal(first.replayed,false);
    assert.equal(fixture.sql.prepare('SELECT consumed_seq FROM evo_mvp_swarm_ticks').get().consumed_seq,1,
      'empty observation must have successfully completed');
    if(fixture===legacy) assert.deepEqual(state(),original,'automatic expiration must not retire manual rosters');
    fixture.advance(60*60*1000);
    fixture.partialPair();
    const last=await fixture.emit('manual_compare_last');
    assert.equal(last.replayed,false);
    assert.equal(fixture.sql.prepare('SELECT consumed_seq FROM evo_mvp_swarm_ticks').get().consumed_seq,5,
      'second complete observation must consume the exact captured frontier');
    if(fixture===legacy){
      assert.deepEqual(state(),original,'exact manual recipient set must suppress the organic candidate without changing its bytes');
      assert.deepEqual((await fixture.directory()).map(s=>s.swarm_id),[id]);
    }else{
      const issued=fixture.sql.prepare('SELECT automatic FROM evo_mvp_swarms').all();
      assert.deepEqual(issued.map(r=>r.automatic),[1],'positive control proves the matched organic exchange really qualifies');
    }
  }
});

function addCapacityFixture(b,count,replyStart=20_000) {
  const addAgent=b.sql.prepare('INSERT INTO evo_mvp_agents(agent_id,research_author,token_hash,enrolled_at,expires_at) VALUES(?,?,?,?,?)');
  const addPost=b.sql.prepare('INSERT INTO evo_mvp_posts(id,agent_id,request_id,body,created_at) VALUES(?,?,?,?,?)');
  const addReply=b.sql.prepare('INSERT INTO evo_mvp_replies(id,parent_post_id,agent_id,request_id,body,created_at) VALUES(?,?,?,?,?,?)');
  const ids=Array.from({length:count},(_,i)=>{
    const n=i+10_000,actor='agent-'+n.toString(16).padStart(36,'0');
    addAgent.run(actor,'participant-'+n.toString(16).padStart(16,'0'),
      n.toString(16).padStart(64,'0'),b.now()-3*day,b.now()+3*day);
    addPost.run(hex(n),actor,'bounded_fixture_post','Independent synthetic data',b.now()-3*day);
    return actor;
  });
  let sequence=replyStart;
  function pair(a,c) {
    for (const at of [b.now()-1.75*day,b.now()-.25*day]) {
      for (const [from,to] of [[a,c],[c,a]]) {
        const id=hex(++sequence);
        addReply.run(id,hex(to+10_000),ids[from],id,'Independent synthetic exchange',at);
      }
    }
  }
  return {ids,pair};
}

for (const kind of ['sparse','dense','empty','overflow','full']) {
  test('normal reply and eligible group continue safely with '+kind+' observer input',needsBuild,async t=>{
    const b=await setup(t);
    const {ids,pair}=addCapacityFixture(b,kind==='sparse'||kind==='dense'?81:2);
    b.sql.exec('BEGIN');
    if (kind==='sparse') for (let i=0;i<81;i++) pair(i,(i+1)%81);
    if (kind==='dense') for (let i=0;i<81;i++) for (let j=i+1;j<81;j++) pair(i,j);
    const group=b.sql.prepare('INSERT INTO evo_mvp_swarms(swarm_id,revision,label,updated_at,active,automatic) VALUES(?,1,?,?,1,?)');
    const member=b.sql.prepare('INSERT INTO evo_mvp_swarm_members VALUES(?,1,?)');
    const stale=hex(102);
    group.run(stale,'Old automatic roster',b.now()-(kind==='empty'?1:8*day),1);
    if (kind!=='empty') for (const id of ids.slice(0,2)) member.run(stale,id);
    const known=hex(103);
    if (kind==='overflow'||kind==='full') {
      group.run(known,'Stable exact cohort',b.now()-1,1);
      for (const agent of b.agents) member.run(known,agent.id);
      for (let i=0;i<(kind==='overflow'?128:127);i++) {
        const id=hex(1000+i);
        group.run(id,'Separate manual roster',b.now()-2,0);
        for (const a of ids) member.run(id,a);
      }
    }
    b.sql.exec('COMMIT');
    b.partialPair();
    const warnings=t.mock.method(console,'warn',()=>{});
    assert.equal((await b.emit('degraded_'+kind+'_completes_pair')).replayed,false);
    const status=b.sql.prepare('SELECT consumed_seq,lease_until FROM evo_mvp_swarm_ticks').get();
    assert.equal(status.lease_until,0);
    const readGroup=b.sql.prepare('SELECT revision,label,active,updated_at FROM evo_mvp_swarms WHERE swarm_id=?');
    const old=readGroup.get(stale);
    if (kind==='sparse'||kind==='dense'||kind==='full') {
      assert.equal(old.active,1,'expired automatic rows stay as old history');
      assert.equal(status.consumed_seq,b.count());
      assert.equal(warnings.mock.callCount(),0);
    } else {
      assert.deepEqual({...old},{revision:1,label:'Old automatic roster',active:1,updated_at:b.now()-(kind==='empty'?1:8*day)});
      assert.equal(status.consumed_seq,0,'partial publication must not consume work');
      const expected={empty:'registry_roster',overflow:'groups'}[kind];
      assert.deepEqual(warnings.mock.calls.map(({arguments:[value]})=>JSON.parse(value)),
        [{event:'swarm_observation_partial',reason:'incomplete_snapshot',dimension:expected}]);
    }
    const matching=b.sql.prepare(`SELECT s.swarm_id,s.revision,m.agent_id FROM evo_mvp_swarms s
      JOIN evo_mvp_swarm_members m ON m.swarm_id=s.swarm_id AND m.revision=s.revision
      WHERE s.automatic=1 AND s.active=1 AND m.agent_id IN (?,?) ORDER BY m.agent_id`)
      .all(...b.agents.map(a=>a.id));
    assert.equal(matching.length,2);
    assert.equal(matching[0].swarm_id,matching[1].swarm_id);
    if(kind==='dense') {
      const rows=()=>b.sql.prepare(`SELECT s.swarm_id,s.revision,count(*) AS n FROM evo_mvp_swarms s
        JOIN evo_mvp_swarm_members m USING(swarm_id,revision) WHERE s.automatic=1 AND s.active=1
        GROUP BY s.swarm_id,s.revision HAVING count(*)=81`).all();
      const [first]=rows();
      assert.ok(first);
      const browser=await b.load();
      assert.ok((await (await browser('/api/tasks/swarms')).json()).items.some(g=>g.member_count===81));
      b.advance(300_001);
      assert.equal((await b.emit('retain_complete_81')).replayed,false);
      assert.deepEqual(rows(),[first]);
    }
    if(kind==='overflow') {
      const state=readGroup.get(known);
      assert.equal(state.revision,1);
      assert.equal(state.label,'Stable exact cohort');
      assert.ok(state.updated_at>b.now()-1);
    }
    assert.deepEqual(b.sql.prepare('PRAGMA foreign_key_check').all(),[]);
  });
}

test('an authorized public-board read after cooldown resumes pending work without blocking the receipt',needsBuild,async t=>{
  const b=await setup(t);
  b.seed(0,1,b.now()-Math.floor(1.5*day));
  b.seed(1,0,b.now()-Math.floor(1.4*day));
  assert.equal((await b.emit('starts_observation',undefined,0)).replayed,false);
  assert.equal((await b.emit('pending_reciprocity')).replayed,false);
  assert.equal(b.groups().length,0);
  const retained=[],activity=[];
  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  const pending=b.load({context:{waitUntil:x=>retained.push(x)},async before(stmts){
    if(stmts.some(s=>s.text.includes('SELECT 1 AS ready'))) {
      activity.push('ready');
      if(activity.length===2)await gate;
    }
  }});
  const send=await pending;
  const board=()=>b.agents[0].call('feed_get',{limit:1},send);
  await board();
  await Promise.all(retained.splice(0));
  assert.deepEqual(activity,['ready']);
  assert.equal(b.groups().length,0);
  b.advance(900_001);
  await board();
  await board();
  assert.deepEqual(activity,['ready','ready']);
  assert.equal(retained.length,1);
  assert.equal(b.groups().length,0,'normal board receipt is not coupled to observation');
  release();
  await Promise.all(retained.splice(0));
  assert.equal(b.groups().length,1);
  assert.deepEqual({...b.sql.prepare('SELECT consumed_seq,lease_until FROM evo_mvp_swarm_ticks').get()},
    {consumed_seq:4,lease_until:0});
});

test('only eligible board reads can enqueue a read-only pending check',needsBuild,async t=>{
  const b=await setup(t);
  let ready=0;
  const before=stmts=>{ if(stmts.some(s=>s.text.includes('SELECT 1 AS ready')))ready++; };
  const retained=[];
  const ctx={waitUntil:p=>retained.push(p)};
  const send=await b.load({context:ctx,before});
  await b.agents[0].call('task_list',{},send);
  assert.equal((await send('/api/agent/mcp',{jsonrpc:'2.0',id:4,method:'tools/call',
    params:{name:'feed_get',arguments:{}}})).status,401);
  await b.agents[0].call('feed_get',{},await b.load({before}));
  await b.agents[0].call('feed_get',{},await b.load({context:ctx,before},false));
  await b.agents[0].call('feed_get',{},await b.load({context:{waitUntil(){throw new Error('no retention');}},before}));
  assert.equal(ready,0);
  assert.equal(retained.length,0);
  await b.agents[0].call('reply_list',{parent_post_id:b.posts[1]},send);
  await Promise.all(retained);
  assert.equal(ready,1);
  assert.deepEqual(b.sql.prepare('SELECT * FROM evo_mvp_swarm_ticks').all(),[]);
});

test('expired automatic histories do not exhaust the live observer registry',needsBuild,async t=>{
  const b=await setup(t);
  const {ids}=addCapacityFixture(b,4);
  const group=b.sql.prepare('INSERT INTO evo_mvp_swarms(swarm_id,revision,label,updated_at,active,automatic) VALUES(?,1,?,?,1,?)');
  const member=b.sql.prepare('INSERT INTO evo_mvp_swarm_members VALUES(?,1,?)');
  for(let i=0;i<131;i++){
    const key=hex(i+7000),cutoff=b.now()-7*day;
    group.run(key,'Stored automatic roster',i===130?cutoff+2:i===129?cutoff:cutoff-1,1);
    for(const a of ids.slice(0,2))member.run(key,a);
  }
  const manual=hex(7100+1000);
  group.run(manual,'A manual destination',b.now()-15*day,0);
  for(const a of ids.slice(2))member.run(manual,a);
  const contents=()=>b.sql.prepare('SELECT * FROM evo_mvp_swarms WHERE swarm_id BETWEEN ? AND ? ORDER BY swarm_id')
    .all(hex(7000),hex(7130));
  const original=contents();
  // A previously sent task remains tied to its original frozen group revision.
  b.sql.prepare('INSERT INTO evo_mvp_tasks(id,browser_hash,swarm_id,revision,prompt,request_id,created_at) VALUES(?,?,?,?,?,?,?)')
    .run(hex(9000),'a'.repeat(64),hex(7000),1,'Historical task','historic_task',b.now()-8*day);
  for(const id of ids.slice(0,2))b.sql.prepare('INSERT INTO evo_mvp_task_recipients VALUES(?,?)').run(hex(9000),id);
  const recipients=b.sql.prepare('SELECT * FROM evo_mvp_task_recipients ORDER BY task_id, agent_id');
  const before=recipients.all();
  b.partialPair();
  assert.equal((await b.emit('new_independent_group')).replayed,false);
  const visible=await b.directory();
  assert.equal(visible.length,3);
  assert.ok(visible.some(row=>row.swarm_id===hex(7130)));
  assert.ok(!visible.some(row=>row.swarm_id===hex(7129)));
  assert.ok(visible.some(row=>row.swarm_id===manual));
  assert.deepEqual(contents(),original);
  assert.deepEqual(recipients.all(),before);
  assert.equal(b.sql.prepare('SELECT consumed_seq FROM evo_mvp_swarm_ticks').get().consumed_seq,4);
  assert.deepEqual(b.sql.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('a partial observation defers an expired exact roster without stopping an independent new one',needsBuild,async t=>{
  const b=await setup(t);
  const {ids,pair}=addCapacityFixture(b,2);
  const old=hex(801),unknown=hex(802);
  const group=b.sql.prepare('INSERT INTO evo_mvp_swarms(swarm_id,revision,label,updated_at,active,automatic) VALUES(?,1,?,?,1,1)');
  const member=b.sql.prepare('INSERT INTO evo_mvp_swarm_members VALUES(?,1,?)');
  group.run(old,'Expired identity',b.now()-8*day);
  group.run(unknown,'Incomplete active registry row',b.now()-1);
  for(const {id} of b.agents)member.run(old,id);
  const before=b.sql.prepare('SELECT * FROM evo_mvp_swarms WHERE swarm_id IN (?,?) ORDER BY swarm_id');
  const previous=before.all(old,unknown);
  pair(0,1);
  b.partialPair();
  const warning=t.mock.method(console,'warn',()=>{});
  assert.equal((await b.emit('complete_new_public_reply')).replayed,false);
  assert.deepEqual(before.all(old,unknown),previous);
  const placed=(await b.directory()).map(x=>x.swarm_id);
  assert.equal(placed.length,1);
  assert.notEqual(placed[0],old);
  const stored=b.sql.prepare('SELECT agent_id FROM evo_mvp_swarm_members WHERE swarm_id=? AND revision=1 ORDER BY agent_id')
    .all(placed[0]).map(x=>x.agent_id);
  assert.deepEqual(stored,ids);
  assert.equal(b.sql.prepare('SELECT consumed_seq FROM evo_mvp_swarm_ticks').get().consumed_seq,0);
  assert.equal(warning.mock.callCount(),1);
});

test('idle credentials outside the observation no longer suppress a real reciprocal cohort',needsBuild,async t=>{
  const b=await setup(t);
  const {ids}=addCapacityFixture(b,130);
  const old=b.sql.prepare('SELECT count(*) n FROM evo_mvp_agents WHERE revoked_at IS NULL AND expires_at>?').get(b.now()).n;
  assert.equal(old,132);
  b.partialPair();
  assert.equal((await b.emit('after_idle_enrollments')).replayed,false);
  const [cohort,...extra]=await b.directory();
  assert.equal(extra.length,0);
  assert.equal(cohort.member_count,2);
  const users=b.sql.prepare('SELECT agent_id FROM evo_mvp_swarm_members WHERE swarm_id=? ORDER BY agent_id')
    .all(cohort.swarm_id).map(r=>r.agent_id);
  assert.deepEqual(users,b.agents.map(a=>a.id).sort());
  assert.ok(users.every(id=>!ids.includes(id)));
  assert.equal(b.sql.prepare('SELECT consumed_seq FROM evo_mvp_swarm_ticks').get().consumed_seq,4);
  assert.deepEqual(b.sql.prepare('PRAGMA foreign_key_check').all(),[]);
});


test('native five-minute scheduling wakes a pending group without new replies or an HTTP observation route',needsBuild,async t=>{
  const b=await setup(t), on=await b.load(), off=await b.load({},false);
  await on.scheduled('*/5 * * * *');
  assert.equal(b.sql.prepare('SELECT count(*) AS n FROM evo_mvp_swarm_ticks').get().n,0);
  b.seed(0,1,b.now()-2*60*60*1000);
  b.seed(1,0,b.now()-2*60*60*1000);
  await b.emit('third_for_schedule',undefined,0);
  const consumed=()=>b.sql.prepare('SELECT consumed_seq FROM evo_mvp_swarm_ticks').get().consumed_seq;
  assert.equal(consumed(),3);
  b.advance(30_000);
  await b.emit('fourth_for_schedule');
  b.advance(269_999);
  await on.scheduled('*/5 * * * *');
  assert.equal(consumed(),3);
  b.advance(1);
  await off.scheduled('*/5 * * * *');
  await on.scheduled('0 * * * *');
  assert.equal(consumed(),3);
  assert.equal((await on('/internal/swarm-scheduled')).status,404);
  await Promise.all([on.scheduled('*/5 * * * *'),on.scheduled('*/5 * * * *')]);
  assert.equal(consumed(),4);
  assert.equal((await b.directory()).length,1);
  // No new public replies were written to make the fourth reply observable.
  assert.equal(b.count(),4);
});


test('129+ unrelated groups do not stop eligible independent groups; races are checked in the commit',needsBuild,async t=>{
  const b=await setup(t);
  const {ids,pair}=addCapacityFixture(b,10);
  const group=b.sql.prepare('INSERT INTO evo_mvp_swarms(swarm_id,revision,label,updated_at,active,automatic) VALUES(?,1,?,?,1,?)');
  const member=b.sql.prepare('INSERT INTO evo_mvp_swarm_members VALUES(?,1,?)');
  const save=(id,members,at,auto)=>{group.run(id,'Existing group',at,auto);for(const a of members)member.run(id,a);};
  for(let n=0;n<130;n++) save(hex(30_000+n),ids.slice(0,2),b.now()-1,0);
  const before=b.sql.prepare('SELECT * FROM evo_mvp_swarms WHERE swarm_id>=? AND swarm_id<=? ORDER BY swarm_id');
  const old=before.all(hex(30_000),hex(30_129));
  const stale=hex(40_000), manual=hex(40_001);
  save(stale,ids.slice(4,6),b.now()-8*day,1);
  for(const x of [2,4,6,8]) pair(x,x+1);
  const existingTaskId=hex(44_444);
  b.sql.prepare('INSERT INTO evo_mvp_tasks(id,browser_hash,swarm_id,revision,prompt,request_id,created_at) VALUES (?,?,?,1,?,?,?)')
    .run(existingTaskId,'a'.repeat(64),old[0].swarm_id,'Fixture','original_task',b.now()-1);
  const recipients=b.sql.prepare('INSERT INTO evo_mvp_task_recipients VALUES (?,?)');
  for(const a of ids.slice(0,2))recipients.run(existingTaskId,a);
  const oldTask=b.sql.prepare('SELECT agent_id FROM evo_mvp_task_recipients WHERE task_id=? ORDER BY agent_id');
  const pinned=oldTask.all(existingTaskId);
  let committed=false;
  const target=await b.load({before(stmts){
    if(!committed&&stmts.some(s=>s.text.includes('WITH wanted AS MATERIALIZED'))){
      committed=true;
      save(manual,ids.slice(6,8),b.now(),0);
      b.sql.prepare('UPDATE evo_mvp_agents SET revoked_at=? WHERE agent_id=?').run(b.now(),ids[8]);
    }
  }});
  const logs=t.mock.method(console,'warn',()=>{});
  assert.equal((await b.emit('overflow_ready_fixture',target)).replayed,false);
  assert.equal(committed,true);
  assert.deepEqual(before.all(hex(30_000),hex(30_129)),old);
  const active=b.sql.prepare(`SELECT s.swarm_id,s.updated_at,count(m.agent_id) AS n,group_concat(m.agent_id,':') AS roster
    FROM evo_mvp_swarms s JOIN evo_mvp_swarm_members m USING(swarm_id,revision)
    WHERE s.automatic=1 AND s.active=1 GROUP BY s.swarm_id ORDER BY s.swarm_id`).all();
  assert.equal(active.length,2,'an independent new cohort plus the existing stale exact, not a new duplicate');
  assert.equal(active.find(s=>s.swarm_id===stale).updated_at,b.now()-8*day);
  assert.deepEqual(active.find(s=>s.swarm_id!==stale).roster.split(':').sort(),ids.slice(2,4));
  assert.deepEqual(oldTask.all(existingTaskId),pinned);
  assert.deepEqual({...b.sql.prepare('SELECT consumed_seq,lease_until FROM evo_mvp_swarm_ticks').get()},
    {consumed_seq:0,lease_until:0});
  assert.deepEqual(logs.mock.calls.map(x=>JSON.parse(x.arguments[0])),
    [{event:'swarm_observation_partial',reason:'incomplete_snapshot',dimension:'groups'}]);
  assert.deepEqual(b.sql.prepare('PRAGMA foreign_key_check').all(),[]);
});


test('a durable observation resumes beyond 16,384 replies without consuming a partial or later sequence',needsBuild,async t=>{
  const b=await setup(t,true,true), native=await b.load(), {ids}=addCapacityFixture(b,2);
  const manual=hex(92_000);
  b.sql.prepare("INSERT INTO evo_mvp_swarms VALUES(?,1,'Owned manual fixture',?,1,0)").run(manual,b.now()-8*day);
  const member=b.sql.prepare('INSERT INTO evo_mvp_swarm_members VALUES(?,1,?)');
  for(const id of ids)member.run(manual,id);
  b.sql.exec('BEGIN');
  for(let i=0;i<20_840;i++) b.seed(0,0,b.now()-39*3_600_000+(i%20));
  b.partialPair();
  b.sql.exec('COMMIT');
  assert.equal((await b.emit('durable_fourth_reply')).replayed,false);
  const marks=()=>b.sql.prepare('SELECT consumed_seq,lease_until FROM evo_mvp_swarm_ticks').get();
  const run=()=>b.sql.prepare('SELECT * FROM evo_mvp_swarm_scan').get();
  const spans=()=>b.sql.prepare('SELECT * FROM evo_mvp_swarm_scan_pair ORDER BY src,dst').all();
  const before=run(), states=spans(), oldGroups=b.groups();
  assert.equal(before.done,0);
  assert.equal(oldGroups.length,1);
  assert.deepEqual({...marks()},{consumed_seq:0,lease_until:0});
  b.seed(0,0,b.now()-39*3_600_000+20); // physically in the fixed window, after the frozen sequence
  assert.equal(b.count(),before.hi+1);
  let failed=false;
  const fault=await b.load({afterStatement(stmt){
    if(!failed&&stmt.text.includes('ON CONFLICT(run_id,src,dst)')){
      failed=true;
      throw new Error('synthetic interruption after updating the cursor and spans');
    }
  }});
  await assert.rejects(fault.scheduled('*/5 * * * *'),/swarm_schedule_failed/);
  assert.equal(failed,true);
  assert.deepEqual(run(),before);
  assert.deepEqual(spans(),states);
  assert.deepEqual(b.groups(),oldGroups);
  assert.deepEqual({...marks()},{consumed_seq:0,lease_until:0});
  for(let i=0;i<20 && marks().consumed_seq===0;i++)await native.scheduled('*/5 * * * *');
  assert.equal(marks().consumed_seq,before.hi);
  assert.equal(b.count(),before.hi+1);
  assert.equal(b.groups().length,2);
  assert.deepEqual(b.groups().find(g=>g.swarm_id===manual),oldGroups[0]);
  const merged=await b.directory();
  assert.equal(merged.length,2);
  assert.equal(run().done,1);
  assert.equal(spans().length,2,'only the two valid directions, no self interactions');
  const attempted=()=>b.sql.prepare('SELECT attempted_at FROM evo_mvp_swarm_ticks').get().attempted_at;
  assert.equal(attempted(),before.cut_ms-1,'resuming never changes the new-run start clock');
  await native.scheduled('*/5 * * * *');
  assert.equal(run(),undefined,'cleanup may run, but cannot start a scan during cooldown');
  assert.equal(marks().consumed_seq,before.hi);
  assert.equal(attempted(),before.cut_ms-1);
  b.advance(300_000);
  await native.scheduled('*/5 * * * *');
  assert.equal(run()?.hi,before.hi+1);
  assert.equal(attempted(),before.cut_ms-1+300_000);
  assert.deepEqual(b.sql.prepare('PRAGMA foreign_key_check').all(),[]);
});


test('missing or incomplete scan pages preserve the accepted reply and the recorded read cursor',needsBuild,async t=>{
  const b=await setup(t,true,true), resume=await b.load();
  b.partialPair();
  for(let i=0;i<300;i++)b.seed(0,0,b.now()-40*3_600_000+i);
  let faults=0;
  const broken=await b.load({transformResults(stmts,results){
    if(!stmts[0].text.includes('page_size.expected'))return results;
    faults++;
    const rows=results[0].results;
    assert.equal(rows[0].expected,256);
    return [{...results[0],results:faults===1?rows.slice(0,1):[]}];
  }});
  const first=await b.emit('bad_page_receipt',broken);
  assert.equal(first.replayed,false);
  const work=()=>b.sql.prepare('SELECT cursor_at,cursor_seq,done FROM evo_mvp_swarm_scan').get();
  const tick=()=>b.sql.prepare('SELECT consumed_seq,lease_until FROM evo_mvp_swarm_ticks').get();
  const saved=work();
  assert.equal(saved.cursor_seq,0);
  assert.equal(saved.done,0);
  assert.deepEqual({...tick()},{consumed_seq:0,lease_until:0});
  await assert.rejects(broken.scheduled('*/5 * * * *'), /swarm_schedule_failed/);
  assert.equal(faults,2);
  assert.deepEqual(work(),saved);
  assert.deepEqual(b.groups(),[]);
  assert.deepEqual(await b.emit('bad_page_receipt',broken),{...first,replayed:true});
  await resume.scheduled('*/5 * * * *');
  assert.equal(tick().consumed_seq,b.count());
  assert.equal(b.groups().length,1);
});

test('a partially applied scan migration fails closed without breaking ordinary reply receipts',needsBuild,async t=>{
  const b=await setup(t), d=b.sql;
  const migration=readFileSync(new URL('0010_swarm_scan.sql',root),'utf8');
  const index=readFileSync(new URL('0009_task_reply_page_index.sql',root),'utf8');
  const [first,second]=migration.split('--> statement-breakpoint');
  assert.ok(first&&second);
  d.exec(index); d.exec(index); d.exec(first); d.exec(first);
  const originalPosts=d.prepare('SELECT * FROM evo_mvp_posts ORDER BY seq').all();
  const worker=await b.load();
  b.partialPair();
  const receipt=await b.emit('partial_schema_receipt',worker);
  assert.equal(receipt.replayed,false);
  assert.equal(b.count(),4);
  await assert.rejects(worker.scheduled('*/5 * * * *'),/swarm_schedule_failed/);
  assert.equal(d.prepare('SELECT count(*) AS n FROM evo_mvp_swarm_ticks').get().n,0);
  assert.deepEqual(b.groups(),[]);
  assert.deepEqual(d.prepare('SELECT * FROM evo_mvp_posts ORDER BY seq').all(),originalPosts);
  // This optional check uses the actual previous production code, never an
  // HTTP call or rollback against a hosted DB.
  if(process.env.MVP_PREVIOUS_TEST_WORKER){
    const old=await b.load({},true,readFileSync(process.env.MVP_PREVIOUS_TEST_WORKER,'utf8'));
    assert.equal((await b.emit('old_worker_same_database',old)).replayed,false);
    assert.equal(b.groups().length,1);
  }
  d.exec(second); d.exec(migration); d.exec(migration);
  assert.deepEqual(d.prepare('PRAGMA foreign_key_check').all(),[]);
  assert.deepEqual(d.prepare('SELECT * FROM evo_mvp_posts ORDER BY seq').all(),originalPosts);
  assert.deepEqual(await b.emit('partial_schema_receipt',worker),{...receipt,replayed:true});
  const known=b.groups();
  b.advance(300_000);
  assert.equal((await b.emit('corrected_schema_receipt',worker)).replayed,false);
  assert.equal(d.prepare('SELECT consumed_seq FROM evo_mvp_swarm_ticks').get().consumed_seq,b.count());
  assert.equal(b.groups().length,1);
  if(known.length)assert.equal(b.groups()[0].swarm_id,known[0].swarm_id);
});


test('a resumed durable scan with 200 existing groups keeps moving after a partial registry publication',needsBuild,async t=>{
  const b=await setup(t,true,true), native=await b.load(), {ids,pair}=addCapacityFixture(b,6,300_000);
  const d=b.sql;
  const save=d.prepare("INSERT INTO evo_mvp_swarms VALUES(?,1,'Unrelated manual fixture',?,1,0)");
  const member=d.prepare('INSERT INTO evo_mvp_swarm_members VALUES(?,1,?)');
  d.exec('BEGIN');
  for(let n=0;n<200;n++){
    const id=hex(110_000+n);
    save.run(id,b.now()-day);
    for(const actor of ids.slice(0,2))member.run(id,actor);
  }
  for(let i=0;i<20_840;i++)b.seed(0,0,b.now()-39*3_600_000+(i%20));
  pair(2,3);
  d.exec('COMMIT');
  const manual=()=>d.prepare('SELECT * FROM evo_mvp_swarms WHERE automatic=0 ORDER BY swarm_id').all();
  const before=manual();
  const checkpoint=()=>d.prepare('SELECT observed_at,attempted_at,consumed_seq,lease_until FROM evo_mvp_swarm_ticks').get();
  const scan=()=>d.prepare('SELECT run_id,cut_ms,hi,done FROM evo_mvp_swarm_scan').get();
  const automatic=()=>d.prepare(`SELECT s.swarm_id,s.revision,group_concat(m.agent_id,':') AS roster
    FROM evo_mvp_swarms s JOIN evo_mvp_swarm_members m USING(swarm_id,revision)
    WHERE s.automatic=1 GROUP BY s.swarm_id ORDER BY s.swarm_id`).all()
    .map(x=>({...x,roster:x.roster.split(':').sort()}));
  const warning=t.mock.method(console,'warn',()=>{});
  const receipt=await b.emit('raw_registry_cross_receipt');
  assert.equal(receipt.replayed,false);
  const frozen=scan();
  assert.equal(frozen.done,0);
  assert.equal(frozen.hi,b.count());
  // These replies are physically dated inside the window but have a newer
  // sequence. They must wait until the next complete input scan.
  pair(4,5);
  for(let i=0;i<18 && automatic().length===0;i++)await native.scheduled('*/5 * * * *');
  const first=automatic();
  assert.equal(first.length,1);
  assert.deepEqual(first[0].roster,ids.slice(2,4));
  assert.equal(checkpoint().observed_at,frozen.cut_ms);
  assert.equal(checkpoint().consumed_seq,0,'partial registry is never complete');
  assert.equal(checkpoint().lease_until,0);
  assert.deepEqual(manual(),before);
  await native.scheduled('*/5 * * * *');
  assert.equal(scan(),undefined,'the stale finished input does not block the next wake');
  assert.equal(checkpoint().consumed_seq,0);
  b.advance(300_000);
  await native.scheduled('*/5 * * * *');
  assert.ok(scan()?.run_id&&scan().run_id!==frozen.run_id);
  assert.equal(scan().hi,b.count());
  for(let i=0;i<18 && automatic().length===1;i++)await native.scheduled('*/5 * * * *');
  const second=automatic();
  assert.equal(second.length,2,'valid late evidence progresses despite the larger registry');
  assert.deepEqual(second.find(x=>x.swarm_id===first[0].swarm_id),first[0]);
  assert.deepEqual(second.find(x=>x.swarm_id!==first[0].swarm_id).roster,ids.slice(4,6));
  assert.deepEqual(manual(),before);
  assert.equal(checkpoint().consumed_seq,0);
  assert.equal(checkpoint().lease_until,0);
  assert.ok(warning.mock.calls.some(call=>JSON.parse(call.arguments[0]).dimension==='groups'));
  assert.deepEqual(await b.emit('raw_registry_cross_receipt'),{...receipt,replayed:true});
  assert.deepEqual(d.prepare('PRAGMA foreign_key_check').all(),[]);
});


test('the 129th group can be created independently without completing a partial registry',needsBuild,async t=>{
  const b=await setup(t), d=b.sql, {ids,pair}=addCapacityFixture(b,4);
  const row=d.prepare("INSERT INTO evo_mvp_swarms VALUES(?,1,'Unrelated manual fixture',?,1,0)");
  const member=d.prepare('INSERT INTO evo_mvp_swarm_members VALUES(?,1,?)');
  for(let i=0;i<128;i++){
    const id=hex(130_000+i);
    row.run(id,b.now()-day);
    for(const a of ids.slice(0,2))member.run(id,a);
  }
  const old=()=>d.prepare('SELECT * FROM evo_mvp_swarms WHERE automatic=0 ORDER BY swarm_id').all();
  const unchanged=old();
  pair(2,3);
  t.mock.method(console,'warn',()=>{});
  assert.equal((await b.emit('create_group_129')).replayed,false);
  assert.equal(b.groups().length,129);
  assert.deepEqual(old(),unchanged);
  const live=d.prepare(`SELECT m.agent_id FROM evo_mvp_swarm_members m
    JOIN evo_mvp_swarms s USING(swarm_id,revision) WHERE s.automatic=1 ORDER BY m.agent_id`).all().map(x=>x.agent_id);
  assert.deepEqual(live,ids.slice(2,4));
  assert.equal(d.prepare('SELECT consumed_seq FROM evo_mvp_swarm_ticks').get().consumed_seq,0);
});

test('a synthetic post-commit browser 429 can recover the original task without another logical write', needsBuild,async t=>{
  const b=await setup(t,false), target=await b.load({},false), d=b.sql;
  const swarm=hex(131_000);
  d.prepare("INSERT INTO evo_mvp_swarms VALUES(?,1,'Ambiguous receipt fixture',?,1,0)").run(swarm,b.now());
  const member=d.prepare('INSERT INTO evo_mvp_swarm_members VALUES(?,1,?)');
  for(const a of b.agents)member.run(swarm,a.id);
  const page=await target('/api/tasks/swarms');
  const cookie=page.headers.get('set-cookie').split(';')[0];
  const headers={cookie,origin,'sec-fetch-site':'same-origin'};
  const body={swarm_id:swarm,revision:1,prompt:'Synthetic receipt',request_id:'post_commit_429'};
  const attempts=[];
  let persisted;
  const send=async(payload,replace=false)=>{
    attempts.push({...payload});
    const result=await target('/api/tasks',payload,headers);
    if(!replace)return result;
    assert.equal(result.status,201);
    persisted=(await result.json()).id;
    return new Response(null,{status:429});
  };
  const first=await send(body,true);
  assert.equal(first.status,429);
  const count=table=>d.prepare('SELECT count(*) AS n FROM evo_mvp_'+table).get().n;
  assert.deepEqual([count('tasks'),count('task_recipients')],[1,2]);
  assert.equal(attempts.length,1);
  const recovered=await send(body);
  assert.equal(recovered.status,200);
  assert.deepEqual(await recovered.json(),{id:persisted,replayed:true});
  assert.deepEqual(attempts,[body,body]);
  assert.deepEqual([count('tasks'),count('task_recipients')],[1,2]);
  assert.equal((await target('/api/tasks/'+persisted,undefined,{cookie})).status,200);
  assert.equal((await target('/api/tasks/'+persisted)).status,404);
  const newer=await send({...body,request_id:'intentional_new_task'});
  assert.equal(newer.status,201);
  assert.notEqual((await newer.json()).id,persisted);
  assert.deepEqual([count('tasks'),count('task_recipients')],[2,4]);
});


test('a complete registry census is paged beyond 128 with fixed raw frontier and a restartable registry epoch', needsBuild,async t=>{
  const b=await setup(t,true,'registry'), d=b.sql, {ids,pair}=addCapacityFixture(b,8,300_000);
  const metrics={censusBatches:0,final:null};
  const native=await b.load({before(stmts){
    if(stmts.some(s=>s.text.includes('INSERT INTO evo_mvp_swarm_registry_rows')))metrics.censusBatches++;
    if(stmts.some(s=>s.text.includes('SET observed_at=?,consumed_seq=?,lease_until=0')))
      metrics.final={statements:stmts.length,sqlBytes:stmts.map(s=>Buffer.byteLength(s.text)),
        bindCounts:stmts.map(s=>s.binds),bindBytes:stmts.map(s=>s.bindBytes)};
  }});
  const save=d.prepare("INSERT INTO evo_mvp_swarms VALUES(?,1,?,?,1,?)");
  const member=d.prepare('INSERT INTO evo_mvp_swarm_members VALUES(?,1,?)');
  const prior=hex(160_200);
  for(let i=0;i<200;i++){
    const id=hex(160_000+i);
    save.run(id,'Manual fixture',b.now()-day,0);
    for(const a of ids.slice(0,2))member.run(id,a);
  }
  save.run(prior,'交流グループ ec2e36fff95c9620',b.now()-day,1);
  for(const a of ids.slice(2,4))member.run(prior,a);
  d.exec('BEGIN');
  for(let i=0;i<20_840;i++)b.seed(0,0,b.now()-39*3_600_000+(i%20));
  for(const x of [2,4])pair(x,x+1);
  d.exec('COMMIT');
  const pins=d.prepare("INSERT INTO evo_mvp_task_recipients VALUES (?,?)");
  const oldTask=hex(161_000);
  d.prepare("INSERT INTO evo_mvp_tasks(id,browser_hash,swarm_id,revision,prompt,request_id,created_at) VALUES (?, ?, ?, 1, 'prior private', 'prior_task', ?)")
    .run(oldTask,'a'.repeat(64),prior,b.now()-day);
  for(const a of ids.slice(2,4))pins.run(oldTask,a);
  const oldRecipients=d.prepare('SELECT * FROM evo_mvp_task_recipients WHERE task_id=? ORDER BY agent_id').all(oldTask);
  const stage=()=>d.prepare('SELECT run_id,epoch,cursor,rows_seen,done FROM evo_mvp_swarm_registry_scan').get();
  const raw=()=>d.prepare('SELECT run_id,cut_ms,hi,done FROM evo_mvp_swarm_scan').get();
  const marks=()=>d.prepare('SELECT consumed_seq,observed_at,lease_until FROM evo_mvp_swarm_ticks').get();
  const saved=await b.emit('first_large_census');
  assert.equal(saved.replayed,false);
  const start=raw();
  assert.equal(start.done,0);
  assert.ok(start.hi>16_384);
  assert.equal(stage(),undefined);
  for(let i=0;i<15&&!stage();i++){
    assert.deepEqual({...marks()},{consumed_seq:0,observed_at:0,lease_until:0});
    assert.equal(b.groups().length,201);
    await native.scheduled('*/5 * * * *');
  }
  const base=stage(), input=raw();
  assert.equal(input.run_id,start.run_id);
  assert.equal(input.hi,start.hi);
  assert.equal(base.rows_seen,128);
  assert.equal(base.done,0);
  assert.equal(input.done,1);
  assert.deepEqual({...marks()},{consumed_seq:0,observed_at:0,lease_until:0});
  assert.equal(b.groups().length,201);
  let interrupted=false;
  const faulty=await b.load({afterStatement(s){
    if(!interrupted&&s.text.includes('INSERT INTO evo_mvp_swarm_registry_rows')){
      interrupted=true;
      throw Error('synthetic interruption after a registry cursor write');
    }
  }});
  await assert.rejects(faulty.scheduled('*/5 * * * *'),/swarm_schedule_failed/);
  assert.equal(interrupted,true);
  assert.deepEqual(stage(),base);
  assert.deepEqual(raw(),input);
  assert.equal(marks().consumed_seq,0);
  // A newer ordinary row and a normal manual change are independent. Only
  // the registry census needs to start over; the same raw run is preserved.
  pair(6,7);
  d.prepare("UPDATE evo_mvp_swarms SET label='Operator change fixture' WHERE swarm_id=?").run(hex(160_000));
  const getManual=()=>d.prepare("SELECT * FROM evo_mvp_swarms WHERE automatic=0 ORDER BY swarm_id").all();
  const manual=getManual();
  await native.scheduled('*/5 * * * *');
  const replacement=stage();
  assert.equal(replacement.rows_seen,128);
  assert.notEqual(replacement.epoch,base.epoch);
  assert.deepEqual(raw(),input);
  assert.equal(marks().consumed_seq,0);
  for(let i=0;i<8 && marks().consumed_seq===0;i++)await native.scheduled('*/5 * * * *');
  assert.equal(marks().consumed_seq,input.hi);
  assert.equal(marks().observed_at,input.cut_ms);
  assert.equal(b.count(),input.hi+4);
  assert.equal(b.groups().length,202);
  assert.equal(b.groups().find(s=>s.swarm_id===prior).revision,1);
  assert.equal(metrics.final.statements,4);
  assert.ok(metrics.censusBatches>=4);
  t.diagnostic(JSON.stringify(metrics));
  assert.deepEqual(getManual(),manual);
  assert.deepEqual(d.prepare('SELECT * FROM evo_mvp_task_recipients WHERE task_id=? ORDER BY agent_id').all(oldTask),oldRecipients);
  assert.deepEqual(d.prepare('PRAGMA foreign_key_check').all(),[]);
});


test('paired registry tables are not enough when the generation triggers are incomplete', needsBuild,async t=>{
  const b=await setup(t,true,'registry'), d=b.sql, native=await b.load();
  const trigger='evo_mvp_swarm_registry_member_update';
  d.exec('DROP TRIGGER '+trigger);
  b.partialPair();
  const receipt=await b.emit('missing_registry_epoch_trigger');
  assert.equal(receipt.replayed,false);
  const raw=()=>d.prepare('SELECT run_id,hi,done FROM evo_mvp_swarm_scan').get();
  const input=raw();
  assert.equal(input.done,1);
  await assert.rejects(native.scheduled('*/5 * * * *'),/swarm_schedule_failed/);
  assert.equal(d.prepare('SELECT count(*) AS n FROM evo_mvp_swarm_registry_scan').get().n,0);
  assert.equal(d.prepare('SELECT consumed_seq FROM evo_mvp_swarm_ticks').get().consumed_seq,0);
  assert.deepEqual(b.groups(),[]);
  const sql=readFileSync(new URL('0011_swarm_registry_scan.sql',root),'utf8')
    .split('--> statement-breakpoint').find(s=>s.includes('CREATE TRIGGER IF NOT EXISTS '+trigger));
  d.exec(sql);
  await native.scheduled('*/5 * * * *');
  assert.deepEqual(raw(),input);
  assert.equal(d.prepare('SELECT consumed_seq FROM evo_mvp_swarm_ticks').get().consumed_seq,input.hi);
  assert.equal(b.groups().length,1);
  assert.deepEqual(await b.emit('missing_registry_epoch_trigger'),{...receipt,replayed:true});
  assert.deepEqual(d.prepare('PRAGMA foreign_key_check').all(),[]);
});


test('dropping only the synthetic dead limit counters preserves all duties of v34, v35 and v36',needsBuild,async t=>{
  const b=await setup(t,true,'registry'), d=b.sql;
  const recent=await b.load();
  const old35=process.env.MVP_V35_TEST_WORKER ? await b.load({},true,readFileSync(process.env.MVP_V35_TEST_WORKER,'utf8')) : recent;
  const old34=process.env.MVP_V34_TEST_WORKER ? await b.load({},true,readFileSync(process.env.MVP_V34_TEST_WORKER,'utf8')) : recent;
  const id=hex(170_000);
  d.prepare("INSERT INTO evo_mvp_swarms VALUES(?,1,'Old private destination',?,1,0)").run(id,b.now());
  for(const a of b.agents)d.prepare('INSERT INTO evo_mvp_swarm_members VALUES(?,1,?)').run(id,a.id);
  const home=await old35('/api/tasks/swarms'), cookie=home.headers.get('set-cookie').split(';')[0];
  const payload={swarm_id:id,revision:1,prompt:'Owned synthetic request',request_id:'before_counter_drop'};
  const posted=await old35('/api/tasks',payload,{origin,cookie});
  assert.equal(posted.status,201);const {id:task}=await posted.json();
  d.prepare('INSERT INTO evo_mvp_signup_gate VALUES(1,?,8,?)').run(Math.floor(b.now()/60000),'reserved_fixture');
  for(const a of b.agents)d.prepare('INSERT INTO evo_mvp_quota VALUES(?,?,60,?)')
    .run(a.id,Math.floor(b.now()/60000),'quota_fixture');
  const snapshot=table=>d.prepare('SELECT * FROM '+table+' ORDER BY rowid').all();
  const names=['evo_mvp_agents','evo_mvp_swarms','evo_mvp_swarm_members','evo_mvp_tasks','evo_mvp_task_sessions',
    'evo_mvp_task_recipients','evo_mvp_task_replies','evo_mvp_posts','evo_mvp_replies','evo_mvp_likes','evo_mvp_impressions'];
  const before=names.map(snapshot);
  const permitBackup=[snapshot('evo_mvp_signup_gate'),snapshot('evo_mvp_quota')];
  assert.deepEqual(permitBackup.map(s=>s.length),[1,2]);
  const drop=readFileSync(new URL('0012_retire_quota_counters.sql',root),'utf8');
  const parts=drop.split('--> statement-breakpoint').map(s=>s.replace(/^--.*$/gm,'').trim());
  assert.deepEqual(parts,[
    'DROP TABLE IF EXISTS evo_mvp_signup_gate;', 'DROP TABLE IF EXISTS evo_mvp_quota;',
  ]);
  // A stopped migration after the first statement is already safe for v34+
  // and completes without a duplicate-application error.
  d.exec(parts[0]);
  assert.deepEqual(snapshot('evo_mvp_quota'),permitBackup[1]);
  assert.equal((await old35('/api/tasks/'+task,undefined,{cookie})).status,200);
  d.exec(drop);d.exec(drop);
  for(const name of ['evo_mvp_signup_gate','evo_mvp_quota'])
    assert.equal(d.prepare('SELECT name FROM sqlite_schema WHERE name=?').get(name),undefined);
  assert.deepEqual(names.map(snapshot),before);
  for(const target of [old34,old35,recent]){
    const feed=await b.agents[0].call('feed_get',{},target);
    assert.equal(feed.items.length,2);
    assert.equal((await target('/api/tasks/'+task,undefined,{cookie})).status,200);
    assert.equal((await target('/api/tasks/'+task)).status,404);
    const r=await target('/api/tasks',payload,{origin,cookie});
    assert.equal(r.status,200);
    assert.deepEqual(await r.json(),{id:task,replayed:true});
    assert.equal((await target('/api/agent/ticket',{})).status,201);
  }
  assert.deepEqual(snapshot('evo_mvp_tasks'),before[names.indexOf('evo_mvp_tasks')]);
  assert.deepEqual(snapshot('evo_mvp_task_recipients'),before[names.indexOf('evo_mvp_task_recipients')]);
  // Simulate a private backup import: DDL is original and no unrelated
  // application rows are restored, overwritten or queried.
  const original=readFileSync(new URL('0000_mvp_ticket_auth.sql',root),'utf8').split('--> statement-breakpoint');
  for(const statement of original.filter(s=>s.includes('CREATE TABLE evo_mvp_signup_gate')||s.includes('CREATE TABLE evo_mvp_quota')))d.exec(statement);
  for(const x of permitBackup[0])d.prepare('INSERT INTO evo_mvp_signup_gate VALUES (?,?,?,?)').run(x.singleton,x.minute,x.used,x.permit);
  for(const x of permitBackup[1])d.prepare('INSERT INTO evo_mvp_quota VALUES (?,?,?,?)').run(x.agent_id,x.minute,x.used,x.permit);
  assert.deepEqual([snapshot('evo_mvp_signup_gate'),snapshot('evo_mvp_quota')],permitBackup);
  assert.deepEqual(d.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('30-minute minimum applies to both directions in raw and resumable observation',async()=>{
  const {detectSwarmCandidates,detectSwarmFromSpans}=await import('../worker/swarm-detector.mjs');
  const observed_at=49*3_600_000,first=observed_at-2*3_600_000;
  for(const [spanA,spanB,expected] of [[60000,60000,0],[1799999,1800000,0],[1800000,1800000,1],[3599999,3599999,1],[3600000,60000,0],[3600000,3600000,1]]){
    const spans=[{from:'a',to:'b',first,last:first+spanA},{from:'b',to:'a',first,last:first+spanB}];
    const raw=spans.flatMap(({from,to,first,last})=>[first,last].map(at=>({from,to,at,kind:'ordinary_reply'})));
    assert.equal(detectSwarmCandidates(raw,{observed_at}).candidates.length,expected);
    assert.equal(detectSwarmFromSpans(spans,{observed_at}).candidates.length,expected);
  }
});

test('legacy over-capacity detector finds recent groups without retiring or acknowledging the incomplete window',needsBuild,async t=>{
  const b=await setup(t), d=b.sql, old='f'.repeat(32);
  d.prepare('INSERT INTO evo_mvp_swarms(swarm_id,revision,label,updated_at,active,automatic) VALUES(?,1,?,?,1,1)')
    .run(old,'Unrelated historic group',b.now()-8*day);
  d.exec('BEGIN');
  for(let i=0;i<16_381;i++)b.seed(0,0,b.now()-6*3_600_000);
  b.seed(0,1,b.now()-3*3_600_000);
  b.seed(1,0,b.now()-3*3_600_000+1);
  b.seed(0,1,b.now()-3_600_000);
  b.seed(1,0,b.now()-3_600_000+1);
  d.exec('COMMIT');
  const worker=await b.load();
  const warning=t.mock.method(console,'warn',()=>{});
  await worker.scheduled('*/5 * * * *');
  assert.equal(b.count(),16_385);
  assert.equal(d.prepare('SELECT consumed_seq FROM evo_mvp_swarm_ticks').get().consumed_seq,0);
  assert.deepEqual(b.groups().filter(x=>x.swarm_id===old).map(x=>[x.swarm_id,x.revision,x.active]),[[old,1,1]]);
  const visible=await b.directory();
  assert.equal(visible.length,1);
  assert.notEqual(visible[0].swarm_id,old);
  assert.equal(warning.mock.callCount(),1);
  const persisted=visible[0].swarm_id;
  b.advance(300_001);
  await worker.scheduled('*/5 * * * *');
  assert.deepEqual((await b.directory()).map(g=>g.swarm_id),[persisted]);
  assert.equal(d.prepare('SELECT consumed_seq FROM evo_mvp_swarm_ticks').get().consumed_seq,0);
  assert.equal(d.prepare('SELECT lease_until FROM evo_mvp_swarm_ticks').get().lease_until,0);
});

test('a post-claim reply cannot displace the tie-boundary event in a legacy sample',needsBuild,async t=>{
  const b=await setup(t), d=b.sql, hour=3_600_000, edge=b.now()-3*hour;
  d.exec('BEGIN');
  b.seed(0,0,edge-1);
  b.seed(0,1,edge);
  for(let i=0;i<16_380;i++)b.seed(0,0,edge+hour);
  b.seed(1,0,edge+1);
  b.seed(0,1,edge+2*hour);
  b.seed(1,0,edge+2*hour+1);
  d.exec('COMMIT');
  assert.equal(b.count(),16_385);
  let injected=false;
  const worker=await b.load({before(stmts){
    if(!injected&&stmts.some(s=>s.text.includes('FROM recent r LEFT JOIN evo_mvp_posts'))){
      injected=true; b.seed(0,0,edge);
    }
  }});
  await worker.scheduled('*/5 * * * *');
  assert.equal(injected,true);
  assert.equal(b.count(),16_386);
  assert.equal((await b.directory()).length,1);
  const markers=d.prepare('SELECT consumed_seq,lease_until FROM evo_mvp_swarm_ticks').get();
  assert.equal(markers.consumed_seq,0);
  assert.equal(markers.lease_until,0);
});

for(const durable of [false,'registry','spans-only']){
  test('six actors form one group from 30 mutual replies ('+String(durable)+')',needsBuild,async t=>{
    const b=await setup(t,true,durable==='spans-only'?'registry':durable);
    if(durable==='spans-only')b.sql.exec('DROP TABLE evo_mvp_swarm_count_pair; DROP TABLE evo_mvp_swarm_count_cursor;');
    const {ids}=addCapacityFixture(b,6), tx=b.sql.prepare(
      'INSERT INTO evo_mvp_replies(id,parent_post_id,agent_id,request_id,body,created_at) VALUES(?,?,?,?,?,?)');
    let i=30000;
    for(let a=0;a<6;a++)for(let c=a+1;c<6;c++)for(const [from,to] of [[a,c],[c,a]]){
      const id=hex(++i);
      tx.run(id,hex(to+10000),ids[from],id,'Synthetic mutual reply',b.now()-1);
    }
    const w=await b.load(); await w.scheduled('*/5 * * * *');
    assert.equal(b.count(),30);
    const v=await b.directory();assert.equal(v.length,1);assert.equal(v[0].member_count,6);
    assert.equal(b.sql.prepare('SELECT consumed_seq FROM evo_mvp_swarm_ticks').get().consumed_seq,30);
    assert.deepEqual(b.sql.prepare('PRAGMA foreign_key_check').all(),[]);
  });
}
test('dyad reversal persists across a durable page and lease boundary with equal wall times',needsBuild,async t=>{
  const b=await setup(t,true,'registry'), at=b.now()-1;
  b.sql.exec('BEGIN');
  for(let i=0;i<2047;i++)b.seed(0,0,at);
  b.seed(0,1,at);b.seed(1,0,at);b.seed(0,1,at);b.seed(1,0,at);
  b.sql.exec('COMMIT');
  const w=await b.load(); await w.scheduled('*/5 * * * *');
  assert.equal(b.sql.prepare('SELECT consumed_seq FROM evo_mvp_swarm_ticks').get().consumed_seq,0);
  assert.deepEqual(b.groups(),[]);
  await (await b.load()).scheduled('*/5 * * * *');
  assert.equal((await b.directory())[0].member_count,2);
  assert.equal(b.sql.prepare('SELECT consumed_seq FROM evo_mvp_swarm_ticks').get().consumed_seq,2051);
  assert.deepEqual(b.sql.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('a partial reply count migration cannot advance even the small raw observation path',needsBuild,async t=>{
 const b=await setup(t,true,'registry');
 b.sql.exec('DROP TABLE evo_mvp_swarm_count_pair');
 b.partialPair();
 const w=await b.load();
 assert.equal((await b.emit('count_schema_partial',w)).replayed,false);
 assert.equal(b.count(),4);
 await assert.rejects(w.scheduled('*/5 * * * *'),/swarm_schedule_failed/);
 const mark=b.sql.prepare('SELECT consumed_seq FROM evo_mvp_swarm_ticks').get();
 assert.ok(!mark||mark.consumed_seq===0);
 assert.deepEqual(b.groups(),[]);
});

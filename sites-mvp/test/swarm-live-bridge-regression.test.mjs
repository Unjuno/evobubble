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

async function setup(t, enabled = true) {
  const sql = new DatabaseSync(':memory:', {enableForeignKeyConstraints:true});
  t.after(()=>sql.close());
  for (const name of readdirSync(root).filter(p=>p.endsWith('.sql')).sort()) {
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
        return {text,run:execute,all:execute,first:(column)=>{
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
        return results;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    },
  });
  const source=readFileSync(workerPath,'utf8');
  async function load(hooks={}) {
    const uri='data:text/javascript;base64,'+Buffer.from(source+'\n// isolate '+(++isolate)).toString('base64');
    const worker=(await import(uri)).default;
    const env={DB:fake(hooks),EVO_AGENT_MVP_ENABLED:'1',EVO_AGENT_MVP_TICKET_ENABLED:'1',
      EVO_AGENT_MVP_SWARMS_ENABLED:enabled?'1':'0'};
    return async(path,data,headers={})=>{
      const h=new Headers(headers);
      if (data!==undefined) h.set('content-type','application/json');
      return worker.fetch(new Request(origin+path,{method:data===undefined?'GET':'POST',
        headers:h,body:data===undefined?undefined:JSON.stringify(data)}),env);
    };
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

for (const raw of [4096,4097]) {
  test('raw observation size '+raw+' either commits a complete empty tick or preserves the old registry',needsBuild,async t=>{
    const b=await setup(t);
    const old='f'.repeat(32);
    b.sql.prepare('INSERT INTO evo_mvp_swarms VALUES(?,1,?,?,1)').run(old,'Synthetic prior group',b.now()-8*day);
    for(const a of b.agents)b.sql.prepare('INSERT INTO evo_mvp_swarm_members VALUES(?,1,?)').run(old,a.id);
    b.sql.exec('BEGIN');
    for(let i=1;i<raw;i++)b.seed(0,0,b.now()-10);
    b.sql.exec('COMMIT');
    const accepted=await b.emit('bounded_new_reply');
    assert.equal(accepted.replayed,false);
    assert.equal(b.count(),raw);
    assert.equal(b.groups().length,1);
    assert.equal(b.groups()[0].swarm_id,old);
    assert.equal(b.groups()[0].active,raw===4096?0:1,'incomplete cap refusal must not age out prior state');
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
  const resultA=b.emit('capture_before_extra',isolateA);
  try {
    const began=await Promise.race([paused.promise.then(()=>true),resultA.then(()=>false)]);
    assert.equal(began,true);
    assert.equal(consumed(),0);
    assert.equal(high(),4);
    assert.equal((await b.emit('reply_while_leased')).replayed,false);
    assert.equal(high(),5);
    assert.equal(consumed(),0,'second isolate must not acquire a live lease');
    proceed.resolve();
    assert.equal((await resultA).replayed,false);
    assert.equal(consumed(),4,'committing a snapshot must not consume a later reply');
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

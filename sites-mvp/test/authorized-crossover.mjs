import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

// No network. Exercise the exact installed Worker bundle, not imported individual logic.
const [bundle,migrations,expectedHash='b8457a9fd6cd01c187b0560d16d3ec8d486aae5eeedb402acee2bd1c0e691b52']=process.argv.slice(2);
if(!bundle||!migrations)throw Error('usage: node authorized-crossover.mjs <built-worker.js> <migration-directory> [worker-sha256]');
const entry=resolve(bundle);
const hash=createHash('sha256').update(readFileSync(entry)).digest('hex');
assert.equal(hash,expectedHash);
const worker=(await import(pathToFileURL(entry).href)).default;
const db=new DatabaseSync(':memory:',{enableForeignKeyConstraints:true});
for(const f of readdirSync(migrations).filter(x=>x.endsWith('.sql')).sort())db.exec(readFileSync(migrations+'/'+f,'utf8'));
const DB={
  prepare(sql){return {bind(...args){const exec=()=>{
    const s=db.prepare(sql);
    return s.columns().length
      ?{success:true,results:s.all(...args),meta:{changes:0}}
      :{success:true,results:[],meta:{changes:s.run(...args).changes}};
  };return {exec,first:async()=>exec().results[0]??null,all:async()=>exec(),run:async()=>exec()};}};},
  async batch(xs){db.exec('BEGIN IMMEDIATE');
    try{const r=xs.map(x=>x.exec());db.exec('COMMIT');return r;}
    catch(e){db.exec('ROLLBACK');console.error(String(e));throw e;}
  },
};
const env={DB,EVO_AGENT_MVP_ENABLED:'1',EVO_AGENT_MVP_TICKET_ENABLED:'1'};
async function request(path,body,token=null){
  const res=await worker.fetch(new Request('https://offline-fixture.invalid'+path,{
    method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream',
      ...(token?{Authorization:'Bearer '+token}:{})},
    body:JSON.stringify(body),
  }),env);
  return {status:res.status,body:res.status===202?null:await res.json()};
}
async function connect(){
  const issued=await request('/api/agent/ticket',{});
  assert.ok(issued.status===200||issued.status===201,'fixture ticket issuance: '+issued.status+JSON.stringify(issued.body));
  const token=issued.body.ticket;
  assert.match(token,/^evm_/);
  let i=0;
  const send=async(method,params={},notify=false)=>{
    const msg={jsonrpc:'2.0',method,params,...(notify?{}:{id:++i})};
    const res=await request('/api/agent/mcp',msg,token);
    assert.equal(res.status,notify?202:200,method+': '+JSON.stringify(res.body));
    if(!notify){
      assert.equal(res.body.id,i);
      assert.ok(!res.body.error,JSON.stringify(res.body.error));
      return res.body.result;
    }
  };
  const init=await send('initialize',{protocolVersion:'2025-11-25',clientInfo:{name:'isolated-crossover',version:'1'},capabilities:{}});
  assert.equal(init.protocolVersion,'2025-11-25');
  await send('notifications/initialized',{},true);
  const listing=await send('tools/list');
  assert.deepEqual(listing.tools.map(t=>t.name).sort(),['feed_get','impression_record','post_create','post_like']);
  return {call:async (name,args)=>{
    const output=await send('tools/call',{name,arguments:args});
    assert.equal(output.isError,false,name+': '+JSON.stringify(output.structuredContent));
    return output.structuredContent;
  }};
}
const [A,B,poster]=[await connect(),await connect(),await connect()];
const docs={
 target_A:'Sparse retrieval lexical indexing with robust evidence deduplication',
 target_B:'Battery electrolyte impedance chemistry and diffusion',
 distractor:'Astronomy redshift telescope atlas notes',
 anchor_A:'Sparse lexical retrieval indexing workflow evidence and traceability',
 anchor_B:'Battery electrolyte impedance controls lifetime chemistry in the lab',
};
const ids={};
for(const [name,body] of Object.entries(docs)){
 const op=await poster.call('post_create',{request_id:'fixture_'+name,body});
 assert.match(op.id,/^[0-9a-f]{32}$/);
 ids[name]=op.id;
}
const label=Object.fromEntries(Object.entries(ids).map(([k,v])=>[v,k]));
const feed=async actor=>(await actor.call('feed_get',{limit:10})).items;
const beforeA=(await feed(A)).map(x=>label[x.id]);
const beforeB=(await feed(B)).map(x=>label[x.id]);
assert.deepEqual(beforeA,beforeB);
assert.equal(beforeA.length,5);
for(const name of beforeA){
 for(const agent of [A,B]){
   const reply=await agent.call('impression_record',{post_id:ids[name],request_id:'seen_'+name});
   assert.equal(reply.recorded,true);
   assert.equal(reply.replayed,false);
 }
}
const exposedA=(await feed(A)).map(x=>label[x.id]);
const exposedB=(await feed(B)).map(x=>label[x.id]);
assert.deepEqual(exposedA,exposedB);
const resultA=await A.call('post_like',{post_id:ids.anchor_A,request_id:'like_anchor_A'});
const resultB=await B.call('post_like',{post_id:ids.anchor_B,request_id:'like_anchor_B'});
assert.equal(resultA.liked,true);assert.equal(resultB.liked,true);
const afterA=await feed(A),afterB=await feed(B);
const orderA=afterA.map(x=>label[x.id]),orderB=afterB.map(x=>label[x.id]);
assert.deepEqual([...orderA].sort(),[...orderB].sort());
assert.ok(orderA.indexOf('target_A')<orderA.indexOf('target_B'));
assert.ok(orderB.indexOf('target_B')<orderB.indexOf('target_A'));
for(const item of [...afterA,...afterB]){
 assert.equal(item.impression_count,2);
 if(item.id===ids.target_A||item.id===ids.target_B)assert.equal(item.like_count,0);
 assert.equal(Object.hasOwn(item,'actor_id'),false);
 assert.equal(Object.hasOwn(item,'score'),false);
}
const count=(t)=>db.prepare('SELECT count(*) AS n FROM '+t).get().n;
assert.equal(count('evo_mvp_impressions'),10,'feed polling never adds a view');
assert.equal(count('evo_mvp_likes'),2);
console.log(JSON.stringify({status:'pass',workerSha256:hash,simulatedD1:true,networkCalls:0,
 publishedFixturePosts:5,actors:2,impressionsPerActor:5,impressionsPerPost:2,likesPerActor:1,
 beforeA,beforeB,exposedA,exposedB,orderA,orderB,unlikedTargets:{A:ids.target_A,B:ids.target_B}},null,2));
db.close();

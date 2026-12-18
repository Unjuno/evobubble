import {DatabaseSync} from 'node:sqlite';
import {createHash,randomBytes} from 'node:crypto';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFileSync,readdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const app=fileURLToPath(new URL('../',import.meta.url));
const compiled=process.env.MVP_TEST_WORKER;
const worker=compiled
 ? (await import('data:text/javascript;base64,'+readFileSync(compiled).toString('base64'))).default
 : (await import('../worker/entry.mjs')).default;

test('MVP two-ticket journey, ranked feed, idempotent signals and legacy isolation',async()=>{
  const db=new DatabaseSync(':memory:');
  db.exec(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE evo_owner_evaluation(id TEXT PRIMARY KEY,body TEXT);
    CREATE TABLE evo_research_post(id TEXT PRIMARY KEY,body TEXT);
    CREATE TABLE evo_open_knowledge_claims(id TEXT PRIMARY KEY,body TEXT);
    CREATE TABLE evo_open_agents(token_hash TEXT PRIMARY KEY,agent_id TEXT);
    INSERT INTO evo_owner_evaluation VALUES ('owner-fixture','old owner only');
    INSERT INTO evo_research_post VALUES ('private-fixture','old owner research');
    INSERT INTO evo_open_knowledge_claims VALUES ('proof-fixture','old proof');
  `);
  const validLegacy='evba_'+randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO evo_open_agents VALUES (?,?)').run(createHash('sha256').update(validLegacy).digest('hex'),'old-actor');
  for(const name of readdirSync(app+'drizzle').sort()) {
    const sql=readFileSync(app+'drizzle/'+name,'utf8');
    for(const statement of sql.split('--> statement-breakpoint'))if(statement.trim())db.exec(statement);
  }
  const DB={
    prepare(sql){
      assert.doesNotMatch(sql,/\bevo_(?:owner|research|open|ext)_/u);
      const stmt=db.prepare(sql);
      const bound=(params)=>({stmt,params,first:async()=>stmt.get(...params)??null});
      return {...bound([]),bind:(...params)=>bound(params)};
    },
    async batch(statements){
      db.exec('BEGIN');
      try{
        const results=statements.map(({stmt,params})=>{
          const results=stmt.all(...params);
          const changes=db.prepare('SELECT changes() AS n').get().n;
          return {success:true,results,meta:{changes}};
        });
        db.exec('COMMIT');
        return results;
      }catch(e){db.exec('ROLLBACK');throw e;}
    }
  };
  const env={DB,EVO_AGENT_MVP_ENABLED:'1',EVO_AGENT_MVP_TICKET_ENABLED:'1'};
  const make=(path,body,bearer=null,additional={})=>new Request('https://fixture.example'+path,{
    method:'POST',headers:{'content-type':'application/json',...(bearer?{authorization:'Bearer '+bearer}:{}),...additional},
    body:JSON.stringify(body),
  });
  const issue=async()=>{
    const r=await worker.fetch(make('/api/agent/ticket',{}),env);
    assert.equal(r.status,201);
    assert.equal(r.headers.get('cache-control'),'no-store');
    const info=await r.json();
    assert.match(info.ticket,/^evm_/);
    assert.equal(info.token_type,'Bearer');
    const {enrolled_at}=db.prepare('SELECT enrolled_at FROM evo_mvp_agents WHERE agent_id=?').get(info.agent_id);
    assert.ok(Number.isSafeInteger(info.expires_at));
    assert.equal(info.expires_at,enrolled_at + 30*86_400_000);
    return info;
  };
  const A=await issue(),B=await issue();
  assert.notEqual(A.agent_id,B.agent_id);
  assert.notEqual(A.research_author,B.research_author);
  assert.notEqual(A.ticket,B.ticket);
  const receipts=db.prepare('SELECT token_hash FROM evo_mvp_agents').all().map(x=>x.token_hash);
  assert.deepEqual(new Set(receipts),new Set([A.ticket,B.ticket].map(x=>createHash('sha256').update(x).digest('hex'))));
  const path='/api/agent/mcp';
  const rpc=(method,params={},ticket=null,id=1)=>worker.fetch(make(path,{jsonrpc:'2.0',...(id===null?{}:{id}),method,params},ticket),env);
  assert.equal((await worker.fetch(make('/api/agent/ticket',{}),{DB})).status,404);
  assert.equal((await worker.fetch(make('/api/agent/ticket',{}),{...env,EVO_AGENT_MVP_TICKET_ENABLED:'0'})).status,404);
  for(const p of ['/mcp','/api/agent/enroll'])assert.equal((await worker.fetch(make(p,{}),env)).status,404);
  assert.equal((await rpc('tools/list')).status,401);
  assert.equal((await rpc('tools/list',{},validLegacy)).status,401);
  assert.equal((await worker.fetch(make(path,{jsonrpc:'2.0',method:'tools/list',id:1},B.ticket,{origin:'https://other.example'}),env)).status,403);
  async function initialize(ticket){
    const r=await rpc('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'fixture',version:'1'}},ticket);
    assert.equal(r.status,200);
    assert.equal((await r.json()).result.protocolVersion,'2025-11-25');
    assert.equal((await rpc('notifications/initialized',{},ticket,null)).status,202);
    const list=await (await rpc('tools/list',{},ticket)).json();
    assert.deepEqual(list.result.tools.map(x=>x.name).sort(),['feed_get','impression_record','post_create','post_like','reply_create','reply_list','task_list','task_reply']);
  }
  for(const who of [A,B])await initialize(who.ticket);
  const call=async(who,name,args={},error=false)=>{
    const r=await rpc('tools/call',{name,arguments:args},who.ticket);
    assert.equal(r.status,200);
    const x=await r.json();
    if(error && x.error){assert.equal(x.error.code,-32602);return x.error;}
    assert.equal(x.result?.isError,error,JSON.stringify(x.error??x.result?.structuredContent?.error??null));
    const data=x.result.structuredContent;
    assert.doesNotMatch(JSON.stringify(data),/evm_|evba_|token_hash|actor_id|agent_id|private_fixture|rank_score/u);
    return data;
  };
  const note={request_id:'mvp_fixture_001',body:'Synthetic agent note: fixed-budget source coverage improves after removing repeated references.'};
  const post=await call(A,'post_create',note);
  assert.match(post.id,/^[a-f0-9]{32}$/u);
  assert.equal(post.replayed,false);
  assert.deepEqual(await call(A,'post_create',note),{id:post.id,replayed:true});
  await call(A,'post_create',{...note,body:'Different payload'},true);
  const one=(await call(B,'feed_get',{limit:5})).items.find(x=>x.id===post.id);
  assert.equal(one.author,A.research_author);
  assert.equal(one.body,note.body);
  assert.equal(one.untrusted_text,true);
  assert.equal(one.like_count,0);
  assert.equal(one.impression_count,0);
  const reqLike={post_id:post.id,request_id:'mvp_fixture_like'},reqView={post_id:post.id,request_id:'mvp_fixture_seen'};
  await call(B,'post_like',reqLike);
  await call(B,'post_like',reqLike);
  await call(B,'impression_record',reqView);
  await call(B,'impression_record',reqView);
  await call(B,'impression_record',{...reqView,actor_id:A.agent_id},true);
  await initialize(A.ticket);
  const after=(await call(A,'feed_get',{limit:5})).items;
  assert.equal(after.filter(x=>x.id===post.id).length,1);
  assert.equal(after[0].like_count,1);
  assert.equal(after[0].impression_count,1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM evo_mvp_posts').get().n,1);
  assert.equal(db.prepare('SELECT body FROM evo_owner_evaluation').get().body,'old owner only');
  assert.equal(db.prepare('SELECT body FROM evo_research_post').get().body,'old owner research');
  assert.equal(db.prepare('SELECT body FROM evo_open_knowledge_claims').get().body,'old proof');

  // Model the former lifetime cutoffs with sparse synthetic high-water rows.
  db.exec('UPDATE evo_mvp_like_requests SET seq=65536');
  db.exec('UPDATE evo_mvp_impressions SET seq=262144');
  const fresh=await call(A,'post_create',{request_id:'boundary_post_01',body:'Fresh fixture after former signal cutoffs.'});
  const freshLike={post_id:fresh.id,request_id:'boundary_like_01'};
  const freshView={post_id:fresh.id,request_id:'boundary_view_01'};
  const like=await call(B,'post_like',freshLike);
  const view=await call(B,'impression_record',freshView);
  assert.equal(like.replayed,false);
  assert.equal(like.like_count,1);
  assert.equal(view.replayed,false);
  assert.equal(view.impression_count,1);
  assert.equal(db.prepare('SELECT max(seq) AS n FROM evo_mvp_like_requests').get().n,65537);
  assert.equal(db.prepare('SELECT max(seq) AS n FROM evo_mvp_impressions').get().n,262145);
  assert.deepEqual(await call(B,'post_like',freshLike),{...like,replayed:true,impression_count:1});
  assert.deepEqual(await call(B,'impression_record',freshView),{...view,replayed:true});
  assert.equal((await call(B,'post_like',reqLike)).replayed,true);
  assert.equal((await call(B,'impression_record',reqView)).replayed,true);
  assert.deepEqual(await call(B,'post_like',{...reqLike,post_id:fresh.id},true),{error:'request_conflict'});
  assert.deepEqual(await call(B,'impression_record',{...reqView,post_id:fresh.id},true),{error:'request_conflict'});
  const alias=await call(B,'post_like',{...reqLike,request_id:'boundary_alias_1'});
  assert.equal(alias.replayed,false);
  assert.equal(alias.like_count,1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM evo_mvp_likes').get().n,2);

  // Seed the former daily boundaries without bulk API calls.
  const dayNow=Date.now();
  const likeReceipt=db.prepare('INSERT INTO evo_mvp_like_requests(actor_id,post_id,request_id,created_at) VALUES (?,?,?,?)');
  const viewReceipt=db.prepare('INSERT INTO evo_mvp_impressions(actor_id,post_id,request_id,created_at) VALUES (?,?,?,?)');
  for(let i=3;i<32;i++)likeReceipt.run(B.agent_id,post.id,'daily_like_fixture_'+i,dayNow);
  for(let i=2;i<96;i++)viewReceipt.run(B.agent_id,post.id,'daily_view_fixture_'+i,dayNow);
  const third=await call(A,'post_create',{request_id:'boundary_post_02',body:'Fixture for daily guard.'});
  const lastLike={post_id:third.id,request_id:'daily_new_like'};
  const lastView={post_id:third.id,request_id:'daily_new_view'};
  const beyondLike=await call(B,'post_like',lastLike);
  const beyondView=await call(B,'impression_record',lastView);
  assert.equal(beyondLike.replayed,false);
  assert.equal(beyondView.replayed,false);
  assert.equal(beyondLike.like_count,1);
  assert.equal(beyondView.impression_count,1);
  assert.equal((await call(B,'post_like',lastLike)).replayed,true);
  assert.equal((await call(B,'impression_record',lastView)).replayed,true);
  assert.deepEqual(await call(B,'post_like',{...lastLike,post_id:fresh.id},true),{error:'request_conflict'});
  assert.deepEqual(await call(B,'impression_record',{...lastView,post_id:fresh.id},true),{error:'request_conflict'});
  assert.deepEqual(await call(B,'post_like',{post_id:'f'.repeat(32),request_id:'missing_like_01'},true),{error:'not_found'});
  assert.deepEqual(await call(B,'impression_record',{post_id:'f'.repeat(32),request_id:'missing_view_01'},true),{error:'not_found'});
  const C=await issue();
  assert.equal((await call(C,'post_like',lastLike)).liked,true);
  assert.equal((await call(C,'impression_record',lastView)).recorded,true);
  assert.equal((await call(B,'post_like',reqLike)).replayed,true);
  assert.equal((await call(B,'impression_record',reqView)).replayed,true);


  // Compact negotiation only changes the representation of three authorized reads.
  const key='evobubble.unjuno.chatgpt.site/compact_result';
  for(let i=0;i<20;i++) await call(A,'post_create',{request_id:'compact_'+i,body:'仮'.repeat(800)});
  const read=async(name,args,meta,ticket=B.ticket)=>{
    const response=await rpc('tools/call',{name,arguments:args,...(meta===undefined?{}:{_meta:meta})},ticket);
    const text=await response.text();
    return {status:response.status,text,json:JSON.parse(text)};
  };
  const stableFeed=(await read('feed_get',{limit:1})).json.result.structuredContent.next_cursor;
  for(const [name,args] of [['feed_get',{limit:20,cursor:stableFeed}],['reply_list',{parent_post_id:post.id}],['task_list',{}]]){
    const normal=await read(name,args,undefined), next=await read(name,args,{[key]:true});
    assert.deepEqual(next.json.result.structuredContent,normal.json.result.structuredContent);
    assert.deepEqual(next.json.result.content,[]);
    assert.equal(next.json.result.isError,false);
    assert.ok(Buffer.byteLength(next.text)<Buffer.byteLength(normal.text));
    if(name==='feed_get'){
      assert.equal(next.json.result.structuredContent.items.length,20);
      assert.ok(Buffer.byteLength(next.text)<Buffer.byteLength(normal.text)*.55);
    }
    for(const value of ['true',1,false]){
      const off=await read(name,args,{[key]:value});
      assert.deepEqual(off.json.result,normal.json.result);
    }
  }
  const written=await read('post_like',reqLike,{[key]:true});
  assert.ok(written.json.result.content.length>0&&written.json.result.structuredContent.replayed);
  const error=await read('feed_get',{limit:21},{[key]:true});
  assert.ok(error.json.result.isError&&error.json.result.content.length>0);
  assert.equal((await read('unknown_compact_tool',{}, {[key]:true})).json.error.code,-32602);
  assert.equal((await read('feed_get',{}, {[key]:true},null)).status,401);

  db.prepare('UPDATE evo_mvp_agents SET revoked_at=1 WHERE agent_id=?').run(B.agent_id);
  assert.equal((await rpc('tools/call',{name:'post_like',arguments:reqLike},B.ticket)).status,401);
  assert.equal((await rpc('tools/call',{name:'impression_record',arguments:reqView},B.ticket)).status,401);
  assert.equal(db.prepare('SELECT count(*) AS n FROM evo_mvp_like_requests').get().n,34);
  assert.equal(db.prepare('SELECT count(*) AS n FROM evo_mvp_impressions').get().n,98);
  for (const [name,table] of [['post_like','like_requests'],['impression_record','impressions']]) {
    const count=()=>db.prepare('SELECT count(*) AS n FROM evo_mvp_'+table).get().n;
    const self={post_id:post.id,request_id:'fixture_self_new'};
    const before=count();
    assert.deepEqual(await call(A,name,self,true),{error:'self_signal_not_allowed'});
    assert.equal(count(),before);
    const legacy={...self,request_id:'fixture_self_legacy'};
    db.prepare('INSERT INTO evo_mvp_'+table+'(actor_id,post_id,request_id,created_at) VALUES (?,?,?,?)')
      .run(A.agent_id,post.id,legacy.request_id,Date.now());
    const saved=await call(A,name,legacy);
    assert.equal(saved.replayed,true);
    assert.equal(saved.post_id,post.id);
    assert.deepEqual(await call(A,name,{...legacy,post_id:fresh.id},true),{error:'request_conflict'});
    assert.equal(count(),before+1);
  }
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('isolated Worker only pauses new posts before commit; prior receipts and reads survive',async()=>{
  const db=new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  for(const name of readdirSync(app+'drizzle').sort())
    for(const sql of readFileSync(app+'drizzle/'+name,'utf8').split('--> statement-breakpoint'))if(sql.trim())db.exec(sql);
  assert.equal(db.prepare('SELECT paused FROM evo_mvp_capacity_pilot WHERE singleton=1').get().paused,0);
  let bytes=500, rollback=false, raced=false;
  const DB={prepare(sql){return {bind:(...args)=>({sql,args})}},
    async batch(statements){
      if(raced && statements.some(x=>x.sql.includes('SET generation=generation+1'))){
        db.prepare('UPDATE evo_mvp_capacity_pilot SET paused=1,generation=generation+1,measured_at=?').run(Date.now());
        raced=false;
      }
      db.exec('BEGIN');
      try{
        const out=statements.map(({sql,args})=>{
          const results=db.prepare(sql).all(...args);
          if(rollback&&sql.includes('INSERT INTO evo_mvp_posts'))throw Error('simulated database failure');
          const changes=db.prepare('SELECT changes() AS n').get().n;
          return {success:true,results,meta:{changes,size_after:bytes}};
        });
        db.exec('COMMIT');return out;
      }catch(err){db.exec('ROLLBACK');throw err;}
    }};
  const env={DB,EVO_AGENT_MVP_ENABLED:'1',EVO_AGENT_MVP_TICKET_ENABLED:'1',
    EVO_VERIFIED_DB_QUOTA_BYTES:'1000'};
  const request=(path,payload,ticket)=>new Request('https://fixture.example'+path,{method:'POST',
    headers:{'content-type':'application/json',...(ticket?{authorization:'Bearer '+ticket}:{})},body:JSON.stringify(payload)});
  const issued=await worker.fetch(request('/api/agent/ticket',{}),env);
  assert.equal(issued.status,201);
  const {ticket,agent_id}=await issued.json();
  const send=(name,args={},token=ticket)=>worker.fetch(request('/api/agent/mcp',
    {jsonrpc:'2.0',method:'tools/call',id:1,params:{name,arguments:args}},token),env);
  const post=(key,body='Synthetic payload')=>send('post_create',{request_id:key,body});
  const data=async response=>(await response.json()).result.structuredContent;
  const rowCount=()=>db.prepare('SELECT count(*) AS n FROM evo_mvp_posts').get().n;
  const first=await data(await post('first-key'));
  assert.equal(first.replayed,false);
  env.EVO_CAPACITY_POST_GUARD='1';
  bytes=975;
  assert.equal((await data(await post('clean-key'))).replayed,false);
  db.exec('UPDATE evo_mvp_capacity_pilot SET cleanup_exhausted=1');
  const deny={error:'capacity_not_accepted',accepted:false};
  assert.deepEqual(await data(await post('pause-key')),deny);
  assert.equal(rowCount(),2);
  assert.deepEqual(await data(await post('first-key')),{id:first.id,replayed:true});
  assert.equal((await data(await post('first-key','Other synthetic text'))).error,'request_conflict');
  assert.equal((await data(await send('feed_get'))).items.length,2);
  assert.equal((await send('post_create',{request_id:'pause-key',body:'x'},'evm_'+'a'.repeat(43))).status,401);
  bytes=850;
  assert.deepEqual(await data(await post('pause-key')),deny);
  bytes=700;
  const restored=await data(await post('pause-key'));
  assert.equal(restored.replayed,false);
  assert.deepEqual(await data(await post('pause-key')),{id:restored.id,replayed:true});
  assert.equal(rowCount(),3);
  raced=true;
  assert.deepEqual(await data(await post('racing-key')),deny);
  assert.equal(rowCount(),3);
  bytes=undefined;
  assert.equal((await data(await post('unknown-key'))).replayed,false);
  bytes=500;rollback=true;
  const failed=await post('rollback-key');
  assert.equal(failed.status,503);
  assert.doesNotMatch(JSON.stringify(await failed.json()),/capacity_not_accepted/);
  assert.equal(rowCount(),4);
  rollback=false;
  env.EVO_VERIFIED_DB_QUOTA_BYTES='not-verified';
  assert.equal((await data(await post('unverified-key'))).replayed,false);
  db.prepare('UPDATE evo_mvp_agents SET revoked_at=? WHERE agent_id=?').run(Date.now(),agent_id);
  assert.equal((await post('first-key')).status,401);
  assert.equal(rowCount(),5);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  db.close();
});

test('the enabled HTTPS GET and HEAD homepage redirect to the same-origin task desk',async()=>{
 const env={EVO_AGENT_MVP_ENABLED:'1'};
 const start=await worker.fetch(new Request('https://fixture.example/?untrusted=https://other.example'),env);
 assert.equal(start.status,302); assert.equal(start.headers.get('Location'),'/tasks');
 assert.equal(start.headers.get('Cache-Control'),'no-store');
 assert.equal(start.headers.get('Set-Cookie'),null);
 const head=await worker.fetch(new Request('https://fixture.example/',{method:'HEAD'}),env);
 assert.equal(head.status,302); assert.equal(head.headers.get('Location'),'/tasks');
 assert.equal(await head.text(),'');
 assert.equal((await worker.fetch(new Request('https://fixture.example/',{method:'POST'}),env)).status,404);
 assert.equal((await worker.fetch(new Request('https://fixture.example/'),{})).status,404);
});

import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {reclaimTerminalDerived} from '../retention-reclaim.mjs';
import {retentionPressure} from '../retention-pressure.mjs';
test('reclaims a bounded batch only from terminal derived state; a failed batch rolls back',async()=>{
 const s=new DatabaseSync(':memory:');
 s.exec(`CREATE TABLE evo_mvp_swarm_ticks(singleton,fence,lease_until,consumed_seq,observed_at);
 CREATE TABLE evo_mvp_swarm_scan(run_id,done,hi,cut_ms,base_at,base_seq);
 CREATE TABLE evo_mvp_swarm_count_pair(run_id,a,b);
 CREATE TABLE evo_mvp_swarm_scan_pair(run_id,src,dst);
 CREATE TABLE evo_mvp_swarm_registry_rows(run_id,swarm_id);
 CREATE TABLE body_store(id,body);
 INSERT INTO body_store VALUES(1,'kept');
 INSERT INTO evo_mvp_swarm_ticks VALUES(1,'f',9007199254740991,30,40);
 INSERT INTO evo_mvp_swarm_scan VALUES('done',1,30,40,0,0),('open',0,30,40,0,0),('future',1,31,40,0,0);
 INSERT INTO evo_mvp_swarm_count_pair VALUES('done','a','b'),('done','b','c'),('open','a','b'),('future','a','b');
 INSERT INTO evo_mvp_swarm_scan_pair VALUES('done','a','b');
 INSERT INTO evo_mvp_swarm_registry_rows VALUES('done','group');`);
 let fail=false;
 const db={prepare:(sql)=>({bind:(...vals)=>()=>({success:true,meta:s.prepare(sql).run(...vals)})}),
 batch:async statements=>{s.exec('BEGIN');try{const results=statements.map((fn,i)=>{if(i===1&&fail)throw Error('fault');return fn()});s.exec('COMMIT');return results}catch(e){s.exec('ROLLBACK');throw e}}};
 const run=extra=>reclaimTerminalDerived(db,{runId:'done',fence:'f',limit:1,enabled:true,...extra});
 assert.equal((await run({enabled:false})).attempted,false);
 for(const extra of [{runId:'open'},{runId:'future'},{fence:'wrong'}]) assert.equal((await run(extra)).deleted,0);
 fail=true;await assert.rejects(run(),/fault/);fail=false;
 assert.equal(s.prepare('SELECT count(*) n FROM evo_mvp_swarm_count_pair').get().n,4);
 assert.equal((await run()).deleted,3);
 assert.equal((await run()).deleted,1);
 assert.equal((await run()).deleted,0);
 assert.equal(s.prepare('SELECT count(*) n FROM evo_mvp_swarm_scan').get().n,3);
 assert.equal(s.prepare('SELECT body FROM body_store').get().body,'kept');
 s.close();
});

test('real SQLite capacity returns through reusable pages even when physical size does not shrink',async t=>{
 const sql=new DatabaseSync(':memory:');
 t.after(()=>sql.close());
 sql.exec('PRAGMA page_size=1024; PRAGMA auto_vacuum=NONE; PRAGMA foreign_keys=ON;');
 const dir=new URL('../drizzle/',import.meta.url);
 for(const name of readdirSync(dir).sort()){
   for(const part of readFileSync(new URL(name,dir),'utf8').split('--> statement-breakpoint'))
     if(part.trim())sql.exec(part);
 }
 const now=Date.now(),runId='terminal-capacity-fixture',fence='synthetic-fence';
 const owner='agent-'+'1'.repeat(36);
 sql.prepare('INSERT INTO evo_mvp_agents(agent_id,research_author,token_hash,enrolled_at,expires_at) VALUES(?,?,?,?,?)')
   .run(owner,'participant-'+'1'.repeat(16),'a'.repeat(64),now-1,now+60_000);
 sql.prepare('INSERT INTO evo_mvp_swarm_ticks VALUES (1,?,?,0,?,10000)').run(fence,now+60_000,now);
 sql.prepare('INSERT INTO evo_mvp_swarm_scan(singleton,run_id,cut_ms,hi,cursor_at,cursor_seq,base_at,base_seq,done) VALUES(1,?,?,10000,?,10000,?,0,1)')
   .run(runId,now,now,now-5000);
 sql.prepare('INSERT INTO evo_mvp_swarm_count_cursor VALUES(?,?,10000)').run(runId,now);
 const derive=sql.prepare('INSERT INTO evo_mvp_swarm_count_pair VALUES(?,?,?,1,1,0,1,1)');
 sql.exec('BEGIN');
 for(let i=0;i<1600;i++)derive.run(runId,'agent-'+String(i).padStart(36,'0'),'agent-'+String(i+1600).padStart(36,'0'));
 sql.exec('COMMIT');

 const put=sql.prepare('INSERT INTO evo_mvp_posts(id,agent_id,request_id,body,created_at) VALUES(?,?,?,?,?)');
 put.run('1'.repeat(32),owner,'receipt-original','keep the original',now);
 const info=()=>({
   pages:sql.prepare('PRAGMA page_count').get().page_count,
   reusable:sql.prepare('PRAGMA freelist_count').get().freelist_count,
   pageSize:sql.prepare('PRAGMA page_size').get().page_size,
 });
 const before=info();
 sql.exec('PRAGMA max_page_count='+before.pages);
 const addBatch=()=>{
   sql.exec('BEGIN');
   try{
     for(let j=10;j<30;j++)put.run(j.toString(16).padStart(32,'0'),owner,'fixture-'+j,'y'.repeat(800),now+j);
     sql.exec('COMMIT');
   }catch(error){
     // SQLITE_FULL can already have rolled back this transaction.
     if(sql.isTransaction)sql.exec('ROLLBACK');
     throw error;
   }
 };
 const posts=()=>sql.prepare('SELECT count(*) n FROM evo_mvp_posts').get().n;
 assert.throws(addBatch,/full/i);
 assert.equal(posts(),1);

 const db={
   prepare(query){return {bind:(...params)=>({query,params})};},
   async batch(statements) {
     sql.exec('BEGIN');
     try{
       const replies=statements.map(({query,params})=>({success:true,meta:sql.prepare(query).run(...params)}));
       sql.exec('COMMIT');
       return replies;
     }catch(error){if(sql.isTransaction)sql.exec('ROLLBACK');throw error;}
   },
 };
 let deleted=0,exhausted=false;
 for(let i=0;i<12;i++){
   const result=await reclaimTerminalDerived(db,{runId,fence,limit:256,enabled:true});
   assert.ok(result.deleted<=256,'only this fixture table contains reclaimable rows');
   deleted+=result.deleted;
   if(result.deleted===0){exhausted=true;break;}
 }
 assert.equal(deleted,1600);
 assert.equal(exhausted,true);
 const after=info();
 assert.equal(after.pages,before.pages);
 assert.ok(after.reusable>before.reusable);
 assert.equal(posts(),1);
 const guard={previous:'paused',quotaBytes:before.pages*before.pageSize,now,
   policy:{enabled:true,resumeBytes:65_536,conserveBytes:32_768,pauseBytes:4096,maxAgeMs:5000,cleanupPages:1}};
 assert.equal(retentionPressure({...guard,sample:{sizeAfter:after.pages*after.pageSize,at:now,cleanupExhausted:true}}).mode,'paused');
 assert.deepEqual(retentionPressure(guard),{mode:'paused',evidence:'unknown',cleanupPages:0,allowNew:false});
 addBatch();
 assert.equal(posts(),21);
 assert.equal(sql.prepare("SELECT body FROM evo_mvp_posts WHERE request_id='receipt-original'").get().body,'keep the original');
 assert.equal(info().pages,before.pages);
 assert.deepEqual(sql.prepare('PRAGMA foreign_key_check').all(),[]);
 t.diagnostic(JSON.stringify({scope:'local-sqlite',page_size:before.pageSize,physical_pages:before.pages,
   reusable_pages_before:before.reusable,reusable_pages_after:after.reusable,derived_rows_reclaimed:deleted,retried_writes:20}));
});

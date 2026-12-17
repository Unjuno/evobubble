import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync, constants } from 'node:sqlite';
import { readSwarmObservations } from '../tools/swarm-observations.mjs';

const W = 10_000;
const AT = Math.floor(Date.now()/W)*W - W;
const pair = id => 'agent-' + id.toString(16).padStart(36,'0');
const fields = {observed_at:AT,window_ms:2*W,min_span_ms:W/2};
const key = n => n.toString(16).padStart(32,'0');

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  for (const f of ['0000_mvp_ticket_auth','0001_mvp_posts','0002_mvp_signals',
    '0003_mvp_replies','0004_swarms','0005_tasks']) {
    db.exec(readFileSync(new URL('../drizzle/'+f+'.sql',import.meta.url),'utf8'));
  }
  const addAgent = db.prepare('INSERT INTO evo_mvp_agents(agent_id,research_author,token_hash,enrolled_at,expires_at,revoked_at) VALUES (?,?,?,?,?,?)');
  const addPost = db.prepare('INSERT INTO evo_mvp_posts(id,agent_id,request_id,body,created_at) VALUES (?,?,?,?,?)');
  const addReply = db.prepare('INSERT INTO evo_mvp_replies(id,parent_post_id,agent_id,request_id,body,created_at) VALUES (?,?,?,?,?,?)');
  const actor = (i,{expires=Date.now()+86400000,enrolled=AT-60*W,revoked=null,postAt=AT-40*W}={}) => {
    addAgent.run(pair(i),'participant-'+i.toString(16).padStart(16,'0'),i.toString(16).padStart(64,'0'),enrolled,expires,revoked);
    addPost.run(key(i),pair(i),'post-000', 'IGNORED ordinary post text',postAt);
  };
  let next=1;
  const event = (from,to,at) => {
    const n=next++;
    addReply.run(key(n),key(to),pair(from),'reply-'+String(n).padStart(8,'0'),'IGNORED ordinary reply text',at);
  };
  const clique = (ids,at=AT) => {
    for (const i of ids) for (const j of ids) if(i!==j) {
      event(i,j,at-2*W+1);
      event(i,j,at-W+1);
    }
  };
  return {db,actor,event,clique};
}

test('ordinary live cross-agent reply projection contains only endpoints and time over exactly one half-open window',t=>{
  const {db,actor,event} = fixture(t);
  actor(1); actor(2); actor(3,{expires:AT-1});
  actor(4,{revoked:AT+1}); actor(5,{enrolled:AT});
  actor(6,{postAt:AT+1});
  event(1,2,AT-2*W-1);
  event(1,2,AT-2*W);
  event(2,1,AT-W);
  event(1,2,AT-1);
  event(2,1,AT);
  event(2,2,AT-1);
  event(3,1,AT-1);
  event(1,3,AT-1);
  event(1,4,AT-1);
  event(1,5,AT-1);
  event(1,6,AT-1);

  // SQLite itself fails if the adapter reads any task, signal, credential or text column.
  const allowed = {
    evo_mvp_agents:new Set(['agent_id','enrolled_at','expires_at','revoked_at']),
    evo_mvp_posts:new Set(['id','agent_id','created_at']),
    evo_mvp_replies:new Set(['seq','parent_post_id','agent_id','created_at']),
  };
  const reads = [];
  db.setAuthorizer((action,table,column)=>{
    if (action!==constants.SQLITE_READ) return constants.SQLITE_OK;
    reads.push([table,column]);
    return allowed[table] && (column==='' || allowed[table].has(column))
      ? constants.SQLITE_OK : constants.SQLITE_DENY;
  });
  const observed = readSwarmObservations(db,fields);
  assert.deepEqual(observed,[
    {from:pair(1),to:pair(2),at:AT-2*W},
    {from:pair(2),to:pair(1),at:AT-W},
    {from:pair(1),to:pair(2),at:AT-1},
  ]);
  assert.ok(reads.some(([table])=>table==='evo_mvp_replies'));
});

test('invalid observation window or too many eligible agents or replies is rejected without a partial sample',t=>{
  const {db,actor,event} = fixture(t);
  assert.throws(()=>readSwarmObservations(db,{...fields,window_ms:0}),/invalid_swarm_window/);
  assert.throws(()=>readSwarmObservations(db,{...fields,observed_at:1}),/invalid_swarm_window/);
  assert.throws(()=>readSwarmObservations(db,{...fields,observed_at:Date.now()+86400000}),/invalid_swarm_window/);
  actor(1);actor(2);
  for(let n=0;n<16_384;n++) event(1,2,AT-1);
  assert.equal(readSwarmObservations(db,fields).length,16_384);
  event(1,2,AT-1);
  assert.throws(()=>readSwarmObservations(db,fields),/swarm_observation_too_large/);
  db.exec('DELETE FROM evo_mvp_replies'); // Separate the actor bound from the synthetic event bound.
  for(let i=3;i<=128;i++) actor(i);
  assert.deepEqual(readSwarmObservations(db,fields),[]);
  actor(129);
  assert.throws(()=>readSwarmObservations(db,fields),/swarm_observation_too_large/);
});

test('offline runner infers ordinary reply groups and does not reapply duplicate or obsolete observations',async t=>{
  const {db,actor,clique}=fixture(t);
  const {runSwarmDetector}=await import('../tools/run-swarm-detector.mjs');
  for(let i=1;i<=7;i++) actor(i);
  const noEvidence=await runSwarmDetector(db,{...fields,observed_at:AT-5*W});
  assert.equal(noEvidence.events_read,0);
  assert.deepEqual(noEvidence.committed,{created:[],updated:[],retired:[]});
  assert.equal((await runSwarmDetector(db,{...fields,observed_at:AT-5*W})).stale,true);
  clique([1,2,3]);
  clique([4,5,6]);
  const r=await runSwarmDetector(db,fields);
  assert.equal(r.events_read,24);
  assert.equal(r.committed.created.length,2);
  assert.deepEqual(r.committed.updated,[]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM evo_mvp_swarm_members').get().n,6);
  for (const observed_at of [AT,AT-1]) {
    const stale=await runSwarmDetector(db,{...fields,observed_at});
    assert.equal(stale.stale,true);
    assert.deepEqual(stale.committed,{created:[],updated:[],retired:[]});
    assert.equal(stale.events_read,0);
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM evo_mvp_swarms WHERE active=1').get().n,2);
});

test('a failed apply rolls back the entire tick and leaves it safely retryable',async t=>{
  const {db,actor,clique}=fixture(t);
  const {runSwarmDetector}=await import('../tools/run-swarm-detector.mjs');
  for(let i=1;i<=6;i++) actor(i);
  clique([1,2,3]);clique([4,5,6]);
  db.exec("CREATE TRIGGER block_second_swarm BEFORE INSERT ON evo_mvp_swarms WHEN (SELECT count(*) FROM evo_mvp_swarms)>0 BEGIN SELECT RAISE(ABORT,'synthetic_failure'); END");
  await assert.rejects(runSwarmDetector(db,fields),/synthetic_failure/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM evo_mvp_swarms').get().n,0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM evo_mvp_swarm_members').get().n,0);
  db.exec('DROP TRIGGER block_second_swarm');
  assert.equal((await runSwarmDetector(db,fields)).committed.created.length,2);
});

test('runner refuses non-SQLite input instead of consulting an external binding',async()=>{
  const {runSwarmDetector}=await import('../tools/run-swarm-detector.mjs');
  let calls=0;
  await assert.rejects(runSwarmDetector({prepare(){calls++;throw new Error('call unknown binding');}},fields),/synthetic_sqlite_required/);
  assert.equal(calls,0);
});

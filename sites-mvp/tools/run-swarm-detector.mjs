// Offline operator tool. No credentials, deployment hooks, worker routes, network calls
// or option to load an existing database. Importers must supply their own in-memory DB.
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { detectSwarmCandidates, MVP_SWARM_LIMITS } from '../worker/swarm-detector.mjs';
import { planSwarmContinuity } from '../worker/swarm-continuity.mjs';
import { applySwarmDetection } from '../worker/swarm-registry.mjs';
import { readSwarmObservations,swarmObservationWindow } from './swarm-observations.mjs';

const {groups:GROUPS_MAX,members:MEMBERS_MAX}=MVP_SWARM_LIMITS;
// In-memory watermark also orders empty ticks that never touch a registry row.
const lastObservation = new WeakMap();

function readCurrent(sqlite) {
  const rows=sqlite.prepare(`SELECT swarm_id,revision,label,updated_at,active FROM evo_mvp_swarms
    WHERE active=1 ORDER BY swarm_id LIMIT ?`).all(GROUPS_MAX+1);
  if (rows.length>GROUPS_MAX) throw new RangeError('swarm_registry_too_large');
  const members=sqlite.prepare(`SELECT agent_id FROM evo_mvp_swarm_members WHERE swarm_id=? AND revision=?
    ORDER BY agent_id LIMIT ?`);
  return rows.map(row=>{
    const agent_ids=members.all(row.swarm_id,row.revision,MEMBERS_MAX+1).map(x=>x.agent_id);
    if (agent_ids.length>MEMBERS_MAX) throw new RangeError('swarm_registry_too_large');
    return {...row,agent_ids};
  });
}

// Run the registry's batch statements inside the already-open outer transaction.
// There is deliberately no nested COMMIT: all changed rosters or none persist.
function registryAdapter(sqlite) {
  return {
    prepare(text) {
      const statement=sqlite.prepare(text);
      return {bind:(...params)=>()=>({success:true,results:statement.all(...params)})};
    },
    async batch(operations) { return operations.map(run=>run()); },
  };
}

function emptyPlan(observed_at) {
  return {observed_at,creates:[],updates:[],retirements:[]};
}
function emptyCommitted() { return {created:[],updated:[],retired:[]}; }

export async function runSwarmDetector(sqlite,options) {
  if (!(sqlite instanceof DatabaseSync) || sqlite.location()!==null ||
      sqlite.prepare('PRAGMA database_list').all().some(db=>db.file!==''))
    throw new TypeError('synthetic_sqlite_required');
  if (sqlite.isTransaction) throw new Error('synthetic_sqlite_busy');
  const {observed_at,window_ms}=swarmObservationWindow(options);
  sqlite.exec('BEGIN IMMEDIATE');
  try {
    const {at}=sqlite.prepare('SELECT coalesce(max(updated_at),-1) AS at FROM evo_mvp_swarms').get();
    if (observed_at<=Math.max(at,lastObservation.get(sqlite)??-1)) {
      sqlite.exec('COMMIT');
      return {observed_at,events_read:0,candidates:[],metrics:null,plan:emptyPlan(observed_at),
        committed:emptyCommitted(),stale:true};
    }
    const current=readCurrent(sqlite);
    const events=readSwarmObservations(sqlite,{observed_at,window_ms});
    const {candidates,metrics}=detectSwarmCandidates(events,{observed_at,window_ms,...(options.min_span_ms === undefined ? {} : {min_span_ms:options.min_span_ms})});
    if (metrics.rejected_blocks.roster_capacity) throw new RangeError('swarm_snapshot_incomplete');
    const plan=planSwarmContinuity({observed_at,current,candidates});
    if (current.length+plan.creates.length-plan.retirements.length>GROUPS_MAX)
      throw new RangeError('swarm_registry_too_large');
    const db=registryAdapter(sqlite), committed=emptyCommitted();
    for (const [kind,operations] of [
      ['retired',plan.retirements],['updated',plan.updates],['created',plan.creates],
    ]) {
      for (const observation of operations) {
        committed[kind].push(await applySwarmDetection(db,observation));
      }
    }
    sqlite.exec('COMMIT');
    lastObservation.set(sqlite,observed_at);
    return {observed_at,events_read:events.length,candidates,metrics,plan,committed,stale:false};
  } catch (error) {
    if (sqlite.isTransaction) sqlite.exec('ROLLBACK');
    throw error;
  }
}

async function syntheticExample() {
  const sqlite=new DatabaseSync(':memory:',{enableForeignKeyConstraints:true});
  try {
    for (const f of ['0000_mvp_ticket_auth','0001_mvp_posts','0003_mvp_replies','0004_swarms']) {
      sqlite.exec(readFileSync(new URL('../drizzle/'+f+'.sql',import.meta.url),'utf8'));
    }
    const step_ms=60_000, window_ms=2*step_ms, min_span_ms=step_ms/2;
    const finalAt=Math.floor(Date.now()/step_ms)*step_ms;
    const firstAt=finalAt-step_ms, firstEvent=firstAt-2*step_ms+1, middleEvent=firstAt-step_ms+1;
    const agent=n=>'agent-'+String(n).padStart(36,'0');
    const id=n=>n.toString(16).padStart(32,'0');
    const addAgent=sqlite.prepare(`INSERT INTO evo_mvp_agents
      (agent_id,research_author,token_hash,enrolled_at,expires_at) VALUES (?,?,?,?,?)`);
    const addPost=sqlite.prepare(`INSERT INTO evo_mvp_posts
      (id,agent_id,request_id,body,created_at) VALUES (?,?,?,?,?)`);
    for (let n=1;n<=6;n++) {
      addAgent.run(agent(n),'participant-'+String(n).padStart(16,'0'),String(n).repeat(64),
        firstEvent-window_ms,Date.now()+86_400_000);
      addPost.run(id(n),agent(n),'demo-post','Synthetic ordinary topic',firstEvent-1);
    }
    const addReply=sqlite.prepare(`INSERT INTO evo_mvp_replies
      (id,parent_post_id,agent_id,request_id,body,created_at) VALUES (?,?,?,?,?,?)`);
    let nextReply=1;
    function seedReciprocity(agentNums,at) {
      for (const from of agentNums) for (const to of agentNums) if (from!==to) {
        const n=nextReply++;
        addReply.run(id(n),id(to),agent(from),'demo-reply-'+n,'Synthetic ordinary interaction',at);
      }
    }
    for (const at of [firstEvent,middleEvent]) {
      seedReciprocity([1,2,3],at);
      seedReciprocity([4,5,6],at);
    }
    const first=await runSwarmDetector(sqlite,{observed_at:firstAt,window_ms,min_span_ms});
    seedReciprocity([1,2,3],firstAt+1);
    const second=await runSwarmDetector(sqlite,{observed_at:finalAt,window_ms,min_span_ms});
    if (first.events_read!==24 || first.candidates.length!==2 || first.committed.created.length!==2 ||
        second.events_read!==18 || second.candidates.length!==1 || second.committed.updated.length!==1)
      throw new Error('synthetic_detector_invariant_failed');
    const summarize=r=>({observed_at:r.observed_at,events_read:r.events_read,
      candidates:r.candidates.length,created:r.committed.created.length,
      updated:r.committed.updated.length,retired:r.committed.retired.length});
    console.log(JSON.stringify({mode:'synthetic-sqlite',window_ms,first:summarize(first),second:summarize(second)}));
  } finally { sqlite.close(); }
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  if (process.argv.length!==2) throw new Error('No arguments accepted; the runner uses built-in synthetic data only.');
  await syntheticExample();
}

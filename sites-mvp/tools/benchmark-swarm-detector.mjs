// Compare exactly the same offline public-reply snapshot with two algorithms.
// The built Worker does not import this experiment.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { readSwarmObservations } from './swarm-observations.mjs';
import { runSwarmDetector } from './run-swarm-detector.mjs';
import { detectSwarmCandidates } from '../worker/swarm-detector.mjs';

const WINDOW = 86_400_000, AGENTS = 64, SAMPLES = 48, WARMUP = 8;
const histories = ['sparse','dense'];
const methods = ['reciprocal-components','guarded-blocks','guarded-atomic'];
const self = fileURLToPath(import.meta.url);
const sha = data => createHash('sha256').update(data).digest('hex');
const asset = new URL('../drizzle/',import.meta.url);
const id = i => 'agent-00000000-0000-4000-8000-'+i.toString(16).padStart(12,'0');
const hex = i => i.toString(16).padStart(32,'0');

function synthetic(history, observed_at) {
  const db=new DatabaseSync(':memory:',{enableForeignKeyConstraints:true});
  for (const file of readdirSync(asset).filter(x=>x.endsWith('.sql')).sort()) {
    db.exec(readFileSync(new URL(file,asset),'utf8'));
  }
  const insertAgent=db.prepare(`INSERT INTO evo_mvp_agents
    (agent_id,research_author,token_hash,enrolled_at,expires_at) VALUES (?,?,?,?,?)`);
  const insertPost=db.prepare(`INSERT INTO evo_mvp_posts
    (id,agent_id,request_id,body,created_at) VALUES (?,?,?,?,?)`);
  const insertReply=db.prepare(`INSERT INTO evo_mvp_replies
    (id,parent_post_id,agent_id,request_id,body,created_at) VALUES (?,?,?,?,?,?)`);
  const enrolled=observed_at-3*WINDOW;
  db.exec('BEGIN');
  try {
    for (let i=0;i<AGENTS;i++) {
      insertAgent.run(id(i),'participant-'+i.toString(16).padStart(16,'0'),sha(id(i)),enrolled,observed_at+30*WINDOW);
      insertPost.run(hex(i),id(i),'post_'+i.toString().padStart(4,'0'),'Synthetic post',enrolled+1);
    }
    let serial=0;
    function reply(from,to,window) {
      serial++;
      insertReply.run(hex(serial),hex(to),id(from),'reply_'+serial.toString().padStart(6,'0'),'Synthetic reply',
        observed_at-(window+1)*WINDOW+100+serial);
    }
    function mutual(left,right,window) {
      reply(left,right,window);
      reply(right,left,window);
    }
    const size=history==='sparse'?2:8;
    const expected=Array.from({length:8},(_,g)=>Array.from({length:size},(_,i)=>id(g*size+i)));
    if (history==='sparse') {
      for(let i=0;i<16;i+=2) for (const w of [0,1]) mutual(i,i+1,w);
      for(let i=16;i<64;i+=2) mutual(i,i+1,0); // one-window false positive control
      for(let i=0;i<8;i++) for (const w of [0,1]) reply(i,32+i,w); // one-way control
    } else {
      for(let start=0;start<64;start+=8) for(let u=start;u<start+8;u++) for(let v=u+1;v<start+8;v++) {
        for (const w of [0,1]) for (let n=0;n<4;n++) mutual(u,v,w);
      }
      for(let start=0;start<56;start+=8) for(const w of [0,1]) mutual(start,start+8,w); // coalition-bridge control
      for(let n=0;n<452;n++) reply(n%8,16+n%8,n%2); // add repeated unilateral traffic, still below limit
    }
    assert.equal(serial,history==='sparse'?96:4064);
    db.exec('COMMIT');
    return {db,expected};
  } catch (error) {
    db.exec('ROLLBACK'); db.close(); throw error;
  }
}

const edge = (a,b) => a<b ? a+'|'+b : b+'|'+a;
function reciprocalComponents(events, observed_at) {
  const masks=new Map();
  for (const {from,to,at} of events) {
    // The source query restricts dates and distinct eligible actors.
    const key=edge(from,to), window=at>=observed_at-WINDOW?0:2;
    masks.set(key,(masks.get(key)??0) | (1<<(window+Number(from>to))));
  }
  const adj=new Map();
  for (const [key,mask] of masks) if (mask===15) {
    const [a,b]=key.split('|');
    for (const [x,y] of [[a,b],[b,a]]) {
      if (!adj.has(x)) adj.set(x,[]);
      adj.get(x).push(y);
    }
  }
  const seen=new Set(), groups=[];
  for (const start of adj.keys()) if (!seen.has(start)) {
    const group=[start]; seen.add(start);
    for (let i=0;i<group.length;i++) for(const n of adj.get(group[i])) {
      if (seen.has(n)) continue;
      group.push(n); seen.add(n);
    }
    groups.push(group);
  }
  return groups;
}

function canonical(groups) {
  return groups.map(g=>[...g].sort().join('|')).sort().join('\n');
}
function pairs(groups) {
  const out=new Set();
  for(const group of groups) for(let i=0;i<group.length;i++) for(let j=i+1;j<group.length;j++) {
    out.add(edge(group[i],group[j]));
  }
  return out;
}
function quality(groups, expected) {
  const actual=pairs(groups), truth=pairs(expected);
  let tp=0;
  for(const key of actual) if(truth.has(key)) tp++;
  return {tp,fp:actual.size-tp,fn:truth.size-tp};
}
function quantile(samples, q) {
  return Math.round(samples[Math.ceil(samples.length*q)-1]*1000)/1000;
}

async function runCase(history,method) {
  const observed_at=Date.now()-SAMPLES-WARMUP;
  const {db,expected}=synthetic(history,observed_at);
  let first, rowCount, groupCount, control, durations=[];
  try {
    for(let i=0;i<WARMUP+SAMPLES;i++) {
      const start=performance.now();
      let groups, eventsRead;
      if(method==='guarded-atomic') {
        // Advance the snapshot by 1 ms without changing which rows qualify.
        const tick=await runSwarmDetector(db,{observed_at:observed_at+i,window_ms:2*WINDOW,min_span_ms:WINDOW/2});
        assert.equal(tick.stale,false);
        groups=tick.candidates.map(c=>c.agent_ids);
        eventsRead=tick.events_read;
      } else {
        const events=readSwarmObservations(db,{observed_at,window_ms:2*WINDOW,min_span_ms:WINDOW/2});
        groups=method==='reciprocal-components' ? reciprocalComponents(events,observed_at)
          : (await detectSwarmCandidates(events,{observed_at,window_ms:2*WINDOW,min_span_ms:WINDOW/2})).candidates.map(c=>c.agent_ids);
        eventsRead=events.length;
      }
      const ms=performance.now()-start;
      const signature=canonical(groups);
      if(i===0) {
        first=signature; rowCount=eventsRead; groupCount=groups.length;
        control=quality(groups,expected);
      }
      assert.equal(signature,first,'same snapshot must produce same groups across repetitions');
      assert.equal(eventsRead,rowCount);
      if(i>=WARMUP) durations.push(ms);
    }
  } finally {
    db.close();
  }
  durations.sort((a,b)=>a-b);
  return {history,method,ordinary_rows_returned:rowCount,groups:groupCount,pairs:control,
    partition_sha256:sha(first),repeatable:true,elapsed_ms:{p50:quantile(durations,0.50),p95:quantile(durations,0.95)},
    peak_process_rss_kib:process.resourceUsage().maxRSS};
}

const [child,history,method]=process.argv.slice(2);
if (child==='--case' && process.argv.length===5 && histories.includes(history) && methods.includes(method)) {
  console.log(JSON.stringify(await runCase(history,method)));
} else if (process.argv.length===2) {
  const results=histories.flatMap(h=>methods.map(m=>JSON.parse(execFileSync(process.execPath,
    ['--no-warnings',self,'--case',h,m],{encoding:'utf8',timeout:20_000}))));
  console.log(JSON.stringify({mode:'synthetic-sqlite',node_version:process.version,registered_agents:AGENTS,
    sample_count:SAMPLES,warmups:WARMUP,memory_scope:'whole child process high-water RSS',results}));
} else {
  throw Error('This benchmark only accepts its built-in synthetic cases');
}

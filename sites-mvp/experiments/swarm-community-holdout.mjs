// Reproducible offline experiment, never imported by the Worker.
// Run: node sites-mvp/experiments/swarm-community-holdout.mjs
import assert from 'node:assert/strict';
import {performance} from 'node:perf_hooks';
import {detectSwarmCandidates} from '../worker/swarm-detector.mjs';
import {weightedCommunities} from './swarm-community-baseline.mjs';

const W=86_400_000, END=10*W, CUT=END-W, START=CUT-W;
const opts={observed_at:END,window_ms:W};
const SEED=0xec71b82f, PER_FAMILY=40, ROUNDS=5;
const variables=['dense_separated','weighted_crosslinks','sparse_topical','overlap','mixed_activity','burst_and_one_way'];
const exactGroup=ids=>ids.slice().sort().join(',');
const ordering=(a,b)=>a<b?-1:a>b?1:0;
function generator(seed) {
  let n=seed>>>0;
  return () => {
    let t=(n=(n+0x6d2b79f5)>>>0);
    t=Math.imul(t^(t>>>15),1|t);
    t^=t+Math.imul(t^(t>>>7),61|t);
    return ((t^(t>>>14))>>>0)/4294967296;
  };
}
function shuffle(values,rng) {
  for(let i=values.length-1;i>0;i--) {
    const j=Math.floor(rng()*(i+1));
    [values[i],values[j]]=[values[j],values[i]];
  }
  return values;
}
function fixture(family,seed) {
  const random=generator(seed), int=(min,max)=>min+Math.floor(random()*(max-min+1));
  const actorPack=new Set(), events=[], truth=[], pairs=new Set();
  const actors=n=>Array.from({length:n},()=>{
    const id='agent-00000000-0000-4000-8000-'+actorPack.size.toString(16).padStart(12,'0');
    actorPack.add(id);
    return id;
  });
  function send(from,to,at,kind) {events.push({from,to,at,kind});}
  function mutual(a,b,weight=1,mode='ordinary') {
    for(let i=0;i<weight;i++) {
      const t=START+int(W/8,W/4);
      if(mode==='boundary') {
        send(a,b,CUT-2-i); send(b,a,CUT-1-i);
        send(a,b,CUT+1+i); send(b,a,CUT+2+i);
        continue;
      }
      if(mode!=='recent') {send(a,b,t,mode==='private'?'task_reply':undefined);send(b,a,t+1,mode==='private'?'task_reply':undefined);}
      send(a,b,t+W,mode==='private'?'task_reply':undefined);send(b,a,t+W+1,mode==='private'?'task_reply':undefined);
    }
  }
  function link(a,b,weight) {
    const key=exactGroup([a,b]);
    if(!pairs.has(key)){pairs.add(key);mutual(a,b,weight);}
  }
  function inner(group,edgeProbability,minWeight,maxWeight) {
    for(let i=0;i<group.length;i++) link(group[i],group[(i+1)%group.length],int(minWeight,maxWeight));
    for(let i=0;i<group.length;i++) for(let j=i+1;j<group.length;j++)
      if(random()<edgeProbability) link(group[i],group[j],int(minWeight,maxWeight));
  }
  function cross(a,b,density) {
    for(const i of a) for(const j of b) if(random()<density) link(i,j,1);
  }
  if(family==='cap_stress') {
    for(let g=0;g<8;g++) {
      const group=actors(8); truth.push(group);
      inner(group,1,4,4);
    }
    const allowed=truth.flatMap((g,i)=>truth.slice(i+1).flatMap(h=>g.flatMap(a=>h.map(b=>[a,b]))));
    for(const [a,b] of shuffle(allowed,random).slice(0,128)) link(a,b,1);
    assert.equal(events.length,4096);
  } else if(family==='dense_separated' || family==='weighted_crosslinks' || family==='sparse_topical') {
    for(let g=0,ng=int(2,4);g<ng;g++) {
      const group=actors(family==='sparse_topical'?int(5,9):int(4,8));
      truth.push(group);
      if(family==='sparse_topical') inner(group,0.08,1,3);
      else inner(group,0.78,3,4);
    }
    if(family==='weighted_crosslinks') {
      for(let i=0;i+1<truth.length;i++) cross(truth[i],truth[i+1],0.22);
    }
   } else if(family==='loud_crosslinks') {
    // Supplemental sensitivity case, kept out of the primary holdout scores:
    // the same notion of planted groups need not drive observed edge weights.
    for(let g=0;g<2;g++) {
      const group=actors(int(5,8)); truth.push(group);
      inner(group,0.7,1,2);
    }
    for(const a of truth[0]) for(const b of truth[1])
      if(random()<0.3) link(a,b,4);
  } else if(family==='overlap') {
    const [hub]=actors(1);
    for(let g=0;g<2;g++) {
      const group=[hub,...actors(int(3,6))];
      truth.push(group);
      inner(group,1,2,4);
    }
  } else if(family==='mixed_activity' || family==='burst_and_one_way') {
    const burst=actors(int(4,7)), recent=actors(int(4,7)), hub=actors(int(5,9));
    for(let i=0;i<burst.length;i++) for(let j=i+1;j<burst.length;j++) mutual(burst[i],burst[j],3,'boundary');
    for(let i=0;i<recent.length;i++) for(let j=i+1;j<recent.length;j++) mutual(recent[i],recent[j],2,'recent');
    for(const b of hub.slice(1)) for(let k=0;k<4;k++) {
      send(hub[0],b,START+W/4+k); send(hub[0],b,CUT+W/4+k);
    }
    if(family==='mixed_activity') {
      const long=actors(int(5,8)); truth.push(long); inner(long,0.9,2,3);
      for(const a of long) mutual(a,burst[0],2,'private');
    }
  } else {
    assert.equal(family,'same_graph_two_meanings');
    const [a,b]=actors(2);
    mutual(a,b,3);
    truth.push([a,b]);
  }
  shuffle(events,random);
  assert.ok(actorPack.size<=64 && events.length<=4096);
  return {family,events,truth,agent_count:actorPack.size};
}

const predicted={
  guarded: f=>detectSwarmCandidates(f.events, opts).candidates.map(x=>x.agent_ids),
  weighted: f=>weightedCommunities(f.events, opts)
};
const pool=generator(SEED);
const fixtures=variables.flatMap(family=>Array.from({length:PER_FAMILY},
  ()=>fixture(family,Math.floor(pool()*2**32))));
const capacity=fixture('cap_stress',SEED^0x163aa49f);
const pairedMeaning=fixture('same_graph_two_meanings',SEED^0x9d758dcf);
const sensitivity=Array.from({length:PER_FAMILY},()=>fixture('loud_crosslinks',Math.floor(pool()*2**32)));

function units(groups,kind) {
  const keys=new Set();
  for(const group of groups) {
    const ids=group.slice().sort();
    if(kind==='exact') keys.add(exactGroup(ids));
    else for(let i=0;i<ids.length;i++) for(let j=i+1;j<ids.length;j++) keys.add(ids[i]+','+ids[j]);
  }
  return keys;
}
function counts(guess,truth,kind) {
  const g=units(guess,kind), t=units(truth,kind);
  let tp=0;
  for(const x of g) if(t.has(x)) tp++;
  return {tp,fp:g.size-tp,fn:t.size-tp};
}
const took=call=>{
  const started=performance.now(); call(); return performance.now()-started;
};
const p95=xs=>Number(xs.slice().sort((a,b)=>a-b)[Math.ceil(xs.length*0.95)-1].toFixed(4));
const full=[...fixtures,...sensitivity,capacity];
for(let i=0;i<2;i++) for(const f of full) {
  predicted.guarded(f); predicted.weighted(f);
}
const timing=full.map(()=>({guarded:[],weighted:[]}));
for(let round=0;round<ROUNDS;round++) {
  full.forEach((f,i)=>{
    const names=(i+round)%2===0?['guarded','weighted']:['weighted','guarded'];
    for(const method of names) timing[i][method].push(took(()=>predicted[method](f)));
  });
}
const stressIndex=full.length-1;
for(let i=0;i<30;i++) {
  const order=i%2===0?['guarded','weighted']:['weighted','guarded'];
  for(const method of order) timing[stressIndex][method].push(took(()=>predicted[method](capacity)));
}
const report={
  settings:{seed:SEED,windows:2,window_ms:W,per_family:PER_FAMILY,fixtures:fixtures.length,
    samples_per_fixture:ROUNDS,capacity_timing_samples:ROUNDS+30,p95_unit:'ms',scope:'pure Node detector; excludes database, persistence, UI and hosted network',
    max_fixture_events:Math.max(...fixtures.map(f=>f.events.length)),
    capacity_events:capacity.events.length,capacity_agents:capacity.agent_count,engine:process.version}
};
function scores(indices,impl) {
  const totals={exact:{tp:0,fp:0,fn:0},pairwise:{tp:0,fp:0,fn:0}};
  for (const i of indices) {
    const f=full[i];
    const guess=predicted[impl](f);
    const permuted=predicted[impl]({...f,events:f.events.slice().reverse()});
    assert.deepEqual(guess.map(exactGroup).sort(ordering),permuted.map(exactGroup).sort(ordering));
    for (const kind of Object.keys(totals)) {
      const diff=counts(guess,f.truth,kind);
      for(const k of Object.keys(diff)) totals[kind][k]+=diff[k];
    }
  }
  for(const s of Object.values(totals)) {
    s.precision=s.tp+s.fp===0?null:s.tp/(s.tp+s.fp);
    s.recall=s.tp+s.fn===0?null:s.tp/(s.tp+s.fn);
  }
  return {...totals,p95:p95(indices.flatMap(i=>timing[i][impl]))};
}
for(const target of ['pooled',...variables,'loud_crosslinks','cap_stress']) {
  const i=full.flatMap((f,j)=>target===f.family||(target==='pooled'&&j<fixtures.length)?[j]:[]);
  report[target]={fixtures:i.length,guarded:scores(i,'guarded'),weighted:scores(i,'weighted')};
}
report.same_graph_two_meanings={
  literal_same_rows:true, guarded:predicted.guarded(pairedMeaning).map(exactGroup), weighted:predicted.weighted(pairedMeaning).map(exactGroup),
  interpretations:{shared_topic:[exactGroup(pairedMeaning.truth[0])],opposing_stances:[]}
};
for(const run of Object.values(predicted))
  assert.throws(()=>run({...capacity,events:[...capacity.events,capacity.events[0]]}),
    {name:'RangeError',message:'swarm_observation_too_large'});
console.log(JSON.stringify(report,null,2));

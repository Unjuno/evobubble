// Independent, in-memory acceptance. Nothing is prespecified in the registry:
// the only positive input is ordinary, timestamped replies in synthetic data.
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {DatabaseSync,constants} from 'node:sqlite';
import {test} from 'node:test';

const W=86_400_000;
const T=Date.now()-10*W;
const roles=['a','b','c','d','e','f','g','h','i','j','k','l','m','n','o','p','q'];
const groupA=['a','d','g','j'], groupB=['b','e','h','k'];
const star=['l','c','f','i'];
const burst=['m','n','o','p'];
const newcomer='q';
const coreA=groupA.slice(0,3);
const nextA=[...coreA,newcomer];
const truth=[groupA,groupB], bridge=[groupA[0],groupB[0]];
const hex=(n,size)=>n.toString(16).padStart(size,'0');
const rosterKey=r=>[...r].sort().join('');
const canonical=groups=>groups.map(rosterKey).sort();

function fixture(t,permutation=0) {
  const db=new DatabaseSync(':memory:',{enableForeignKeyConstraints:true});
  t.after(()=>db.close());
  const root=new URL('../drizzle/',import.meta.url);
  for(const filename of readdirSync(root).filter(x=>x.endsWith('.sql')).sort()) {
    db.exec(readFileSync(new URL(filename,root),'utf8'));
  }
  const agent=db.prepare('INSERT INTO evo_mvp_agents VALUES (?,?,?,?,?,NULL)');
  const createPost=db.prepare('INSERT INTO evo_mvp_posts(id,agent_id,request_id,body,created_at) VALUES (?,?,?,?,?)');
  const createReply=db.prepare('INSERT INTO evo_mvp_replies(id,parent_post_id,agent_id,request_id,body,created_at) VALUES (?,?,?,?,?,?)');
  const ids=new Map(), reverse=new Map(), posts=new Map();
  let seq=0;
  for(const [i,role] of roles.entries()){
    const number=permutation ? ((i*7+11)%roles.length)+1 : i+1;
    const id='agent-'+hex(number,36);
    ids.set(role,id);reverse.set(id,role);
    // No group-specific labels or lexical clues. Shuffle both public names
    // and text independently of group membership in the second fixture.
    const author='participant-'+hex(permutation ? ((i*3+7)%roles.length)+1 : roles.length-i,16);
    agent.run(id,author,hex(100+number,64),T-100*W,T+80*W);
    const post_id=hex(++seq,32);
    createPost.run(post_id,id,'public_example'+seq,
      (permutation?[ 'coffee cement', 'optic magnet', 'text ocean' ]:[ 'same observation' ])[i%(permutation?3:1)],T-60*W);
    posts.set(role,post_id);
  }
  function ordinary(from,to,at) {
    const n=++seq;
    createReply.run(hex(n,32),posts.get(to),ids.get(from),'ordinary_'+n,
      [ 'synthetic note', 'synthetic check', 'synthetic restatement' ][(n+permutation)%3],at);
  }
  function reciprocal(group,at) {
    const pairs=[];
    for(const [i,from] of group.entries()) for(const to of group.slice(i+1)) pairs.push([from,to]);
    if(permutation) pairs.reverse();
    for(const [i,pair] of pairs.entries()){
      const [a,b]=permutation?[...pair].reverse():pair;
      ordinary(a,b,at+1000*(2*i));
      ordinary(b,a,at+1000*(2*i+1));
    }
  }
  function noise(at) {
    for(const [i,leaf] of star.slice(1).entries()) {
      for(let j=0;j<20;j++) ordinary(leaf,star[0],at+1000*(20*i+j));
    }
    // The sustained reciprocal bridge is a separate dyad, not a collapse of groups.
    ordinary(groupA[0],groupB[0],at+200_000);
    ordinary(groupB[0],groupA[0],at+210_000);
  }
  function initial() {
    for(const at of [T-1.75*W,T-0.75*W]){
      reciprocal(groupA,at);reciprocal(groupB,at);noise(at);
    }
    reciprocal(burst,T-0.25*W);
  }
  function oldPrivateTasks() {
    // Historical addressed rows and their original recipients stay pinned
    // independently of the visible registry. No swarms are seeded.
    const addTask=db.prepare(`INSERT INTO evo_mvp_tasks(id,browser_hash,swarm_id,revision,prompt,request_id,created_at)
      VALUES (?,?,?,1,?,?,?)`);
    const addTarget=db.prepare('INSERT INTO evo_mvp_task_recipients VALUES (?,?)');
    const written=[];
    for(const at of [T-1.5*W,T-0.5*W]) {
      for(const group of [burst,[...groupA.slice(0,2),...groupB.slice(0,2)]]){
        for(let i=0;i<8;i++){
          const n=++seq, task=hex(n,32);
          addTask.run(task,hex(0x99,64),hex(0x777,32),'Private discussion, not feed evidence.','private_example'+n,at-50_000);
          for(const role of group){
            addTarget.run(task,ids.get(role));
            written.push({task,role,at:at+i*1000});
          }
        }
      }
    }
    return () => {
      const add=db.prepare('INSERT INTO evo_mvp_task_replies VALUES (?,?,?,?,?,?)');
      for(const {task,role,at} of written){
        const n=++seq;
        add.run(hex(n,32),task,ids.get(role),'Repeated private reply, unrelated to public evidence.','private_answer'+n,at);
      }
      return written.length;
    };
  }
  const rows=()=>db.prepare(`SELECT s.swarm_id,s.revision,s.label,s.active,s.updated_at,m.agent_id
    FROM evo_mvp_swarms s JOIN evo_mvp_swarm_members m USING(swarm_id,revision)
    WHERE s.active=1 ORDER BY s.swarm_id,m.agent_id`).all();
  const snapshot=()=>{
    const output=new Map();
    for(const {swarm_id,revision,label,agent_id} of rows()){
      const value=output.get(swarm_id)??{id:swarm_id,revision,label,members:[]};
      value.members.push(reverse.get(agent_id));
      output.set(swarm_id,value);
    }
    return Object.fromEntries([...output.values()].map(g=>[rosterKey(g.members),g]));
  };
  async function run(at) {
    const {runSwarmDetector}=await import('../tools/run-swarm-detector.mjs');
    const privateReads=new Set();
    db.setAuthorizer((action,table)=>{
      if(action===constants.SQLITE_READ && /^evo_mvp_task(?:_|s$)/.test(table??'')) privateReads.add(table);
      return constants.SQLITE_OK;
    });
    try {
      const receipt=await runSwarmDetector(db,{observed_at:at,window_ms:2*W});
      assert.deepEqual([...privateReads],[],'detector must never read addressed task storage');
      return receipt;
    } finally {db.setAuthorizer(null);}
  }
  return {db,run,snapshot,initial,ordinary,reciprocal,noise,oldPrivateTasks,reverse};
}

const memberships=state=>Object.keys(state).sort();
const candidateMemberships=(receipt,fx)=>canonical(receipt.candidates.map(({agent_ids})=>agent_ids.map(id=>fx.reverse.get(id))));
function identity(state,group) {
  const row=state[rosterKey(group)];
  assert.ok(row,'expected active roster '+rosterKey(group));
  assert.match(row.id,/^[0-9a-f]{32}$/);
  assert.ok(Number.isSafeInteger(row.revision) && row.revision>=1);
  return row;
}

function pairs(groups){
  return new Set(groups.flatMap(g=>{
    const s=[...g].sort();
    return s.flatMap((x,i)=>s.slice(i+1).map(y=>x+y));
  }));
}
function pairScores(detected,expected){
  const d=pairs(detected), e=pairs(expected);
  const tp=[...d].filter(p=>e.has(p)).length;
  return {correctPairs:tp,falsePositive:d.size-tp,falseNegative:e.size-tp};
}

test('unsupervised reciprocal communities against two distractors and permuted public labels',async t=>{
  for(const permutation of [0,1]){
    const f=fixture(t,permutation);
    f.initial();
    assert.deepEqual(f.snapshot(),{},'fixture does not seed swarms or labels');
    const receipt=await f.run(T);
    assert.equal(receipt.stale,false);
    const groups=candidateMemberships(receipt,f);
    assert.deepEqual(groups,canonical([...truth,bridge]));
    const out=f.snapshot();
    assert.deepEqual(memberships(out),canonical([...truth,bridge]));
    assert.equal(identity(out,groupA).revision,1);
    assert.equal(identity(out,groupB).revision,1);
    const metric=pairScores(Object.values(out).map(x=>x.members),truth);
    assert.deepEqual(metric,{correctPairs:12,falsePositive:1,falseNegative:0});
    t.diagnostic(JSON.stringify({permutation,events:receipt.events_read,groups:groups.length,...metric,
      popularityStarIncluded:false,briefBurstIncluded:false,bridgeDyadIncluded:true}));
  }
});

test('only private replies change: IDs and revisions are invariant, private-only feed discovers no swarm',async t=>{
  for(const ordinary of [true,false]){
    const f=fixture(t);
    if(ordinary) f.initial();
    const reply=f.oldPrivateTasks();
    const before=await f.run(T);
    const anchor=f.snapshot();
    assert.deepEqual(memberships(anchor),ordinary?canonical([...truth,bridge]):[]);
    assert.equal(reply(),128); // Values changed only in evo_mvp_task_replies.
    const after=await f.run(T+1);
    assert.equal(after.stale,false);
    assert.equal(after.events_read,before.events_read);
    assert.deepEqual(candidateMemberships(after,f),candidateMemberships(before,f));
    assert.deepEqual(f.snapshot(),anchor,'same labels, IDs, revisions and memberships');
    const replay=await f.run(T+1);
    assert.equal(replay.stale,true);
    assert.deepEqual(f.snapshot(),anchor);
    assert.deepEqual(f.db.prepare('PRAGMA foreign_key_check').all(),[]);
    t.diagnostic(JSON.stringify({ordinary,privateReplies:128,events:after.events_read,
      activeSwarms:memberships(anchor).length,registryIdentityUnchanged:true}));
  }
});

test('roster recovery: retained core now, expanded roster only after sustained evidence',async t=>{
  const f=fixture(t);
  f.initial();
  await f.run(T);
  const start=f.snapshot();
  const a=identity(start,groupA), b=identity(start,groupB);
  for(const at of [T+0.25*W,T+1.25*W]){
    f.reciprocal(nextA,at);
    f.reciprocal(groupB,at);
    f.noise(at);
  }
  // A valid fully supported candidate uses only evidence preceding its
  // observation. The second future window must not influence the first read.
  await f.run(T+W);
  const first=f.snapshot();
  assert.deepEqual(memberships(first),canonical([coreA,groupB,bridge]));
  assert.equal(identity(first,coreA).id,a.id);
  assert.equal(identity(first,coreA).revision,a.revision+1);
  assert.equal(identity(first,groupB).id,b.id);
  assert.equal(identity(first,groupB).revision,b.revision);
  await f.run(T+2*W);
  const recovered=f.snapshot();
  assert.deepEqual(memberships(recovered),canonical([nextA,groupB,bridge]));
  assert.equal(identity(recovered,nextA).id,a.id);
  assert.equal(identity(recovered,nextA).revision,a.revision+2);
  assert.equal(identity(recovered,groupB).id,b.id);
  assert.equal(identity(recovered,groupB).revision,b.revision);
  const evidence=pairScores(Object.values(recovered).map(x=>x.members),[nextA,groupB]);
  assert.deepEqual(evidence,{correctPairs:12,falsePositive:1,falseNegative:0});
  t.diagnostic(JSON.stringify({observationRoundsToRecovery:2,originalIdRetained:true,
    changedRevision:identity(recovered,nextA).revision,quietRevision:identity(recovered,groupB).revision,...evidence}));
});

test('a burst shorter than 30 minutes inside the observation must not produce a swarm',async t=>{
  for(const [span,accepted] of [[180_000,false],[1_800_000-1,false],[1_800_000,true]]){
    const f=fixture(t);
    const start=T-W-90_000;
    f.reciprocal(coreA,start);
    f.reciprocal(coreA,start+span);
    const receipt=await f.run(T);
    assert.equal(receipt.events_read,12,'the negative is not caused by missing evidence');
    assert.deepEqual(candidateMemberships(receipt,f),accepted?canonical([coreA]):[]);
    assert.deepEqual(memberships(f.snapshot()),accepted?canonical([coreA]):[]);
  }
  t.diagnostic('all reciprocal events are in the single window; each direction independently needs 30 minutes');
});

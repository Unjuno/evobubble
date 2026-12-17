import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { planSwarmContinuity } from '../worker/swarm-continuity.mjs';
import { applySwarmDetection } from '../worker/swarm-registry.mjs';

const DAY = 86_400_000;
const ids = Array.from({length:82}, (_,i) => 'agent-' + i.toString(16).padStart(36, '0'));
const [a,b,c,d,e,f,g] = ids;
const key = n => n.toString(16).padStart(32, '0');
const candidate = (agent_ids, label = '画像と音') => ({label,agent_ids});
const row = (i,agent_ids,extra={}) => ({
  swarm_id:key(i), revision:1, label:'画像と音', updated_at:10, active:1, agent_ids, ...extra,
});
const empty = observed_at => ({observed_at,creates:[],updates:[],retirements:[]});
const run = (current,candidates,observed_at=20) => planSwarmContinuity({current,candidates,observed_at});

test('65 and 128 valid candidates have deterministic continuity without a fixed planner limit', () => {
  const rosters = Array.from({length:128}, (_,i) => [ids[i%16],ids[16+Math.floor(i/16)]]);
  for (const count of [65,128]) {
    const selected = rosters.slice(0,count);
    const candidates = selected.map(agent_ids => candidate(agent_ids));
    const prior = selected.slice(0,count-1).map((agent_ids,i) => row(i+1,agent_ids,{revision:3}));
    const plan = run(prior,candidates);
    assert.deepEqual(plan,run(prior.toReversed(),candidates.toReversed()));
    assert.equal(plan.updates.length,count-1);
    for (const {swarm_id,revision,agent_ids} of plan.updates) {
      assert.deepEqual(agent_ids,selected[parseInt(swarm_id,16)-1]);
      assert.equal(revision,3);
    }
    assert.deepEqual(plan.creates,[{...candidate(selected.at(-1)),observed_at:20}]);
    assert.deepEqual(plan.retirements,[]);
    assert.throws(() => run(prior,[...candidates,candidates[0]]),/invalid_swarm_snapshot/);
  }
});

test('the first complete observation publishes only real candidates, independent of supplied order', () => {
  assert.deepEqual(run([],[]),empty(20));
  assert.deepEqual(run([], [candidate([d,c]),candidate([b,a])]),{
    ...empty(20), creates:[{...candidate([a,b]),observed_at:20},{...candidate([c,d]),observed_at:20}],
  });
});
test('same or earlier observation never adds, refreshes or retires groups, even after retirement', () => {
  const live = row(1,[a,b],{updated_at:20});
  const retired = row(2,[],{revision:3,active:0,updated_at:25});
  for (const at of [0,19,20,24,25]) {
    assert.deepEqual(run([live,retired],[candidate([c,d])],at),empty(at));
  }
});
test('Jaccard boundary is inclusive and at least two shared members are needed', () => {
  const previous = row(1, [a,b,c], {revision:4});
  let next = run([previous], [candidate([d,b,a], '信号処理')]);
  assert.deepEqual(next.updates,[{
    ...candidate([a,b,d],'信号処理'),swarm_id:key(1),revision:4,observed_at:20,
  }]);
  assert.deepEqual(next.creates,[]);
  next = run([row(2,[a,b,c,d])], [candidate([a,b,e,f])]);
  assert.deepEqual(next.updates,[]);
  assert.deepEqual(next.creates,[{...candidate([a,b,e,f]),observed_at:20}]);
});
test('split and merge preserve exactly one qualifying ID; equal evidence is deterministic', () => {
  const prior = row(3,[d,c,b,a],{revision:3});
  const small = candidate([d,c],'深層学習');
  const large = candidate([b,a],'機械学習');
  const split = run([prior],[small,large]);
  assert.deepEqual(split,run([prior],[large,small]));
  assert.deepEqual(split.updates,[{...candidate([a,b],'機械学習'),swarm_id:key(3),revision:3,observed_at:20}]);
  assert.deepEqual(split.creates,[{...candidate([c,d],'深層学習'),observed_at:20}]);
  assert.deepEqual(split.retirements,[]);
  const old=[row(6,[a,b],{revision:4}),row(5,[c,d],{revision:9}),row(4,[e,f])];
  const merged = run(old,[candidate([d,b,c,a])]);
  assert.deepEqual(merged,run(old.toReversed(),[candidate([c,a,d,b])]));
  assert.deepEqual(merged.updates,[{...candidate([a,b,c,d]),swarm_id:key(5),revision:9,observed_at:20}]);
  assert.deepEqual(merged.retirements,[{swarm_id:key(6),revision:4,observed_at:20,active:false}]);
  assert.deepEqual(merged.creates,[]);
});
test('stronger identity wins before any lower-score competing continuation', () => {
  const current = [row(9,[a,b,c,d]),row(4,[c,d])];
  const next = run(current,[candidate([a,b]),candidate([a,b,c,d])]);
  assert.deepEqual(next.updates,[{
    ...candidate([a,b,c,d]),swarm_id:key(9),revision:1,observed_at:20,
  }]);
  assert.deepEqual(next.creates,[{...candidate([a,b]),observed_at:20}]);
  assert.deepEqual(next.retirements,[{swarm_id:key(4),revision:1,observed_at:20,active:false}]);
});
test('absence alone expires at seven days; observed cohorts refresh rather than churn', () => {
  const cohort = row(1, [a,b]);
  assert.deepEqual(run([cohort],[],10+7*DAY-1),empty(10+7*DAY-1));
  assert.deepEqual(run([cohort],[],10+7*DAY).retirements,[
    {swarm_id:key(1),revision:1,observed_at:10+7*DAY,active:false},
  ]);
  assert.deepEqual(run([cohort],[candidate([b,a])],10+7*DAY),{
    ...empty(10+7*DAY), updates:[{...candidate([a,b]),swarm_id:key(1),revision:1,observed_at:10+7*DAY}],
  });
});
test('overlapping communities remain distinct and candidate labels do not determine continuity', () => {
  const old = [row(1,[a,b,c],{label:'共通の名前'}),row(2,[c,d,e],{label:'共通の名前'})];
  const candidates = [candidate([f,d,c],'新ラベルB'),candidate([g,a,b],'新ラベルA')];
  const next = run(old,candidates);
  assert.deepEqual(next.updates.map(x=>[x.swarm_id,x.label]),[[key(1),'新ラベルA'],[key(2),'新ラベルB']]);
  assert.deepEqual(next.creates,[]);
  assert.deepEqual(next.retirements,[]);
});
test('malformed observations throw instead of retiring current groups', () => {
  for (const malformed of [
    () => run([row(1,[a,b])],[candidate([a,a])]),
    () => run([row(1,[a,b])],[candidate([a])]),
    () => run([row(1,[a,b])],[candidate([a,b]),candidate([b,a],'duplicate')]),
    () => run([row(1,[a,b])],[candidate([a,b],'\u0000')]),
    () => run([row(1,[a,b]),row(1,[c,d])],[]),
    () => run([row(1,[a,b],{revision:0})],[]),
    () => run([row(1,[a,b],{swarm_id:null})],[]),
    () => run([row(1,[a,b],{active:2})],[]),
    () => run([row(1,[a,b],{updated_at:NaN})],[]),
    () => run([row(1,[a,b])],[], -1),
  ]) assert.throws(malformed,/invalid_swarm_snapshot/);
});
test('real registry preserves historical recipients when continuity retires a merge loser', async t => {
  const sql = new DatabaseSync(':memory:', {enableForeignKeyConstraints:true});
  t.after(()=>sql.close());
  for (const name of ['0000_mvp_ticket_auth.sql','0004_swarms.sql','0005_tasks.sql']) {
    sql.exec(readFileSync(new URL('../drizzle/'+name, import.meta.url),'utf8'));
  }
  const add=sql.prepare('INSERT INTO evo_mvp_agents VALUES(?,?,?,0,?,NULL)');
  [a,b,c,d].forEach((id,i)=>add.run(id,'participant-'+i.toString(16).padStart(16,'0'),
    i.toString(16).padStart(64,'0'),Number.MAX_SAFE_INTEGER));
  const db={
    prepare(text) {const s=sql.prepare(text);return {bind(...args){return () => ({success:true,results:s.all(...args)})}};},
    async batch(stmts) {
      sql.exec('BEGIN');
      try {const out=stmts.map(f=>f());sql.exec('COMMIT');return out;}
      catch(e){sql.exec('ROLLBACK');throw e;}
    },
  };
  const groups=[];
  for(const agent_ids of [[a,b],[c,d]]) {
    const created=await applySwarmDetection(db,{...candidate(agent_ids),observed_at:10});
    groups.push({...created,agent_ids});
    // Stand-in for two already-dispatched threads: each stored its immutable roster.
    sql.prepare('INSERT INTO evo_mvp_tasks(id,browser_hash,swarm_id,revision,prompt,request_id,created_at) VALUES(?,?,?,?,?,?,?)')
      .run(created.swarm_id,'a'.repeat(64),created.swarm_id,created.revision,'Historical topic',created.swarm_id,11);
    sql.prepare(`INSERT INTO evo_mvp_task_recipients(task_id,agent_id)
      SELECT ?,agent_id FROM evo_mvp_swarm_members WHERE swarm_id=? AND revision=?`)
      .run(created.swarm_id,created.swarm_id,created.revision);
  }
  const historical=()=>sql.prepare('SELECT task_id,agent_id FROM evo_mvp_task_recipients ORDER BY task_id,agent_id').all();
  const before=historical();
  const merged=run(groups,[candidate([a,b,c,d],'全体とノイズ')],20);
  const updated=await applySwarmDetection(db,merged.updates[0]);
  const retired=await applySwarmDetection(db,merged.retirements[0]);
  assert.notEqual(updated.swarm_id,retired.swarm_id);
  assert.deepEqual([updated.revision,retired.revision],[2,2]);
  assert.deepEqual(historical(),before);
  assert.deepEqual(sql.prepare('PRAGMA foreign_key_check').all(),[]);
});


test('an 81-member roster change continues the same group with full inputs',()=>{
  const initial=ids.slice(0,81), next=ids.slice(1);
  const plan=run([row(1,initial,{revision:7})],[candidate([...next].reverse())]);
  assert.deepEqual(plan.creates,[]);
  assert.deepEqual(plan.retirements,[]);
  assert.equal(plan.updates[0].swarm_id,key(1));
  assert.equal(plan.updates[0].revision,7);
  assert.deepEqual(plan.updates[0].agent_ids,next);
});

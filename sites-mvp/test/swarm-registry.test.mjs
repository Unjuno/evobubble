import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { applySwarmDetection } from '../worker/swarm-registry.mjs';

const migrations = ['0000_mvp_ticket_auth.sql', '0004_swarms.sql'].map(name =>
  readFileSync(new URL('../drizzle/' + name, import.meta.url), 'utf8'));

function setup(t, size = 4) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  sql.exec('PRAGMA foreign_keys=ON');
  for (const migration of migrations) sql.exec(migration);
  const add = sql.prepare('INSERT INTO evo_mvp_agents VALUES (?,?,?,1,?,NULL)');
  const agents = Array.from({length: size}, (_, i) => {
    const id = 'agent-' + crypto.randomUUID();
    add.run(id, 'participant-' + i.toString(16).padStart(16,'0'),
      i.toString(16).padStart(64,'0'), Number.MAX_SAFE_INTEGER);
    return id;
  });
  const db = {
    prepare(text) {
      const statement = sql.prepare(text);
      return {bind(...args) {
        assert.ok(args.length <= 100,'fixed SQL binding budget');
        return () => ({success:true, results:statement.all(...args).map(row => ({...row}))});
      }};
    },
    async batch(statements) {
      sql.exec('BEGIN');
      try {
        const out = statements.map(run => run());
        sql.exec('COMMIT');
        return out;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    }
  };
  const roster = ({swarm_id,revision}) => sql.prepare(
    'SELECT agent_id FROM evo_mvp_swarm_members WHERE swarm_id=? AND revision=? ORDER BY agent_id'
  ).all(swarm_id,revision).map(row => row.agent_id);
  return {sql, db, agents, roster};
}
const ref = ({swarm_id, revision}) => ({swarm_id, revision});
const detection = (agent_ids, observed_at, label = '多言語モデル') => ({agent_ids, observed_at, label});

test('enrollment alone creates no groups; only detector observations publish groups', async t => {
  const {sql,db,agents,roster} = setup(t);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM evo_mvp_swarms').get().n, 0);
  const first = await applySwarmDetection(db, detection(agents,10));
  assert.match(first.swarm_id, /^[0-9a-f]{32}$/);
  assert.deepEqual(first, {swarm_id:first.swarm_id, revision:1, label:'多言語モデル', updated_at:10, active:1});
  assert.deepEqual(roster(first), [...agents].sort());
  const second = await applySwarmDetection(db, detection(agents.slice(1),11));
  assert.notEqual(first.swarm_id,second.swarm_id);
  assert.deepEqual(roster(first), [...agents].sort());
});

test('replaceable detectors refresh without churn, replace roster, then retire; history stays pinned', async t => {
  const {db,agents:[a,b,c],roster} = setup(t);
  const detectA = () => detection([a,b], 10);
  const detectB = previous => ({...ref(previous),...detection([b,a], 20)});
  const first = await applySwarmDetection(db, detectA());
  const same = await applySwarmDetection(db, detectB(first));
  assert.deepEqual(same, {...first,updated_at:20});
  const changed = await applySwarmDetection(db, {...ref(same), ...detection([a,c],30)});
  assert.deepEqual(changed, {...first,revision:2,updated_at:30});
  assert.deepEqual(roster(changed),[a,c].sort());
  const renamed = await applySwarmDetection(db, {...ref(changed), ...detection([a,c],40,'言語と画像')});
  assert.deepEqual(renamed, {...changed,revision:3,label:'言語と画像',updated_at:40});
  const retired = await applySwarmDetection(db,{...ref(renamed), observed_at:50, active:false});
  assert.deepEqual(retired,{...renamed,revision:4,active:0,updated_at:50});
  assert.deepEqual(roster(retired),[]);
  assert.deepEqual(roster(first),[a,b].sort());
  assert.deepEqual(roster(changed),[a,c].sort());
  await assert.rejects(applySwarmDetection(db,{...ref(retired),...detection([a,c],60)}));
});

test('late, stale and simultaneous conflicting observations cannot mix two rosters', async t => {
  const {db,agents:[a,b,c,d],roster} = setup(t);
  const first = await applySwarmDetection(db,detection([a,b],10));
  const publish = (agent_ids, time) => applySwarmDetection(db,{...ref(first), ...detection(agent_ids,time)});
  await assert.rejects(publish([a,c],9));
  await assert.rejects(publish([a,b],10));
  const outcomes = await Promise.allSettled([publish([a,c],11),publish([c,d],11)]);
  assert.equal(outcomes.filter(x => x.status === 'fulfilled').length,1);
  const win = outcomes.findIndex(x => x.status === 'fulfilled');
  assert.deepEqual(roster(outcomes[win].value), (win === 0 ? [a,c] : [c,d]).sort());
  await assert.rejects(publish([b,d],12));
  await assert.rejects(applySwarmDetection(db,{...ref(first),observed_at:13,active:false}));
  assert.deepEqual(roster(first),[a,b].sort());
});

test('only distinct, live, enrolled members are accepted; invalid snapshots cannot advance revision', async t => {
  const {sql, db, agents:[a,b,c,d], roster} = setup(t);
  const first = await applySwarmDetection(db, detection([a,b], 10));
  sql.prepare('UPDATE evo_mvp_agents SET revoked_at=2 WHERE agent_id=?').run(c);
  sql.prepare('UPDATE evo_mvp_agents SET expires_at=3 WHERE agent_id=?').run(d);
  for (const members of [[],[a],[a,a],[a,c],[a,d],[a,'agent-'+crypto.randomUUID()]]) {
    await assert.rejects(applySwarmDetection(db, {...ref(first), ...detection(members,11)}));
  }
  for (const patch of [{label:''},{label:' '.repeat(8)},{label:'X'.repeat(81)},{observed_at:-1},
                       {observed_at:null},{revision:1},{swarm_id:first.swarm_id},{active:false}]) {
    await assert.rejects(applySwarmDetection(db, {...detection([a,b],11),...patch}));
  }
  assert.deepEqual(roster(first),[a,b].sort());
  assert.deepEqual(sql.prepare('SELECT revision FROM evo_mvp_swarms').all().map(r=>r.revision),[1]);
});

test('failed member insertion rolls back both new swarm and roster change', async t => {
  const {sql,db,agents:[a,b,c],roster} = setup(t);
  const first = await applySwarmDetection(db,detection([a,b],10));
  sql.exec("CREATE TRIGGER abort_member BEFORE INSERT ON evo_mvp_swarm_members BEGIN SELECT RAISE(ABORT,'fixture'); END");
  await assert.rejects(applySwarmDetection(db, {...ref(first), ...detection([a,c],12)}), /fixture/);
  await assert.rejects(applySwarmDetection(db, detection([b,c],13)), /fixture/);
  assert.deepEqual(sql.prepare('SELECT revision FROM evo_mvp_swarms').all().map(r=>r.revision),[1]);
  assert.deepEqual(roster(first), [a,b].sort());
});

test('a 161-member operator roster fits the binding budget and refreshes without truncation',async t=>{
  const {sql,db,agents,roster}=setup(t,162);
  const old=agents.slice(0,161), next=agents.slice(1);
  const first=await applySwarmDetection(db,detection(old,10));
  assert.deepEqual(roster(first),[...old].sort());
  const same=await applySwarmDetection(db,{...ref(first),...detection([...old].reverse(),11)});
  assert.equal(same.revision,first.revision);
  const changed=await applySwarmDetection(db,{...ref(same),...detection(next,12)});
  assert.equal(changed.revision,same.revision+1);
  assert.deepEqual(roster(changed),[...next].sort());
  assert.deepEqual(roster(first),[...old].sort());
  sql.prepare('UPDATE evo_mvp_agents SET revoked_at=13 WHERE agent_id=?').run(next.at(-1));
  await assert.rejects(applySwarmDetection(db,{...ref(changed),...detection(next,14)}),/stale_or_ineligible_swarm/);
  assert.deepEqual(roster(changed),[...next].sort());
  assert.deepEqual(sql.prepare('PRAGMA foreign_key_check').all(),[]);
});

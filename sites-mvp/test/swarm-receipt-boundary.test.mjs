// Synthetic request/SQLite only. No network, issuance or persistent secrets.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync, readdirSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {resolve, join} from 'node:path';
import test from 'node:test';
import {setTimeout as deadline} from 'node:timers';

const compiled = process.env.MVP_TEST_WORKER;
const worker = (await import(compiled
  ? 'data:text/javascript;base64,' + readFileSync(compiled).toString('base64')
  : '../worker/entry.mjs')).default;
const folder = process.env.MVP_TEST_MIGRATIONS
  ? resolve(process.env.MVP_TEST_MIGRATIONS) : new URL('../drizzle/', import.meta.url);
const migrations = readdirSync(folder).filter(f => f.endsWith('.sql')&&!f.endsWith('_swarm_scan.sql')&&!f.endsWith('_swarm_registry_scan.sql')).sort()
  .map(f => readFileSync(typeof folder === 'string' ? join(folder, f) : new URL(f, folder), 'utf8'));

const cases = [
  ['primary failed', 'primary', 'fail'],
  ['bootstrap insert fails atomically', 'claim', 'insert_rollback'],
  ['bootstrap claim rolls back successful insert', 'claim', 'update_rollback'],
  ['bootstrap batch parked', 'claim', 'park'],
  ['snapshot unsuccessful', 'snapshot', 'fail'],
  ['snapshot truncated', 'snapshot', 'short'],
  ['ineligible refresh', 'claim', 'cooldown'],
  ...['snapshot', 'commit', 'cleanup'].map(stage => [stage+' parked', stage, 'park']),
  ['fallback during cleanup', 'cleanup', 'park', 'absent'],
  ['fallback timer unavailable', 'claim', 'park', 'noTimer'],
  ['throwing accessor during snapshot', 'snapshot', 'park', 'getter'],
];

for (const [label, target, fault, context = 'normal'] of cases) {
  test('ordinary reply boundary: '+label, async t => {
    const warning=t.mock.method(console,'warn',()=>{});
    const db = new DatabaseSync(':memory:', {enableForeignKeyConstraints:true});
    t.after(() => db.close());
    for (const sql of migrations) db.exec(sql);
    const tick = () => db.prepare('SELECT consumed_seq,observed_at,lease_until FROM evo_mvp_swarm_ticks').all();
    const assertNoRegistry = () => {
      for (const table of ['evo_mvp_swarms', 'evo_mvp_swarm_members']) {
        assert.equal(db.prepare('SELECT count(*) AS n FROM '+table).get().n, 0, table);
      }
    };
    assert.deepEqual(tick(), [], 'migration should be schema-only');
    assertNoRegistry();
    const rollback = fault.endsWith('_rollback');
    const bootstrapFailure = target === 'claim' && fault !== 'cooldown';
    if (rollback) {
      const event = fault === 'insert_rollback' ? 'INSERT' : 'UPDATE';
      db.exec('CREATE TEMP TRIGGER fail_bootstrap BEFORE '+event+' ON evo_mvp_swarm_ticks '+
        "BEGIN SELECT RAISE(ABORT,'synthetic bootstrap failure'); END;");
    }
    const now = Date.now(), parent = 'a'.repeat(32);
    const fixture = 'evm_' + Buffer.alloc(32, 7).toString('base64url');
    for (const x of ['a', 'b']) {
      const hash = createHash('sha256').update(x === 'a' ? 'fixture-author' : fixture).digest('hex');
      db.prepare('INSERT INTO evo_mvp_agents(agent_id,research_author,token_hash,enrolled_at,expires_at) VALUES(?,?,?,?,?)')
        .run(x.repeat(42), x.repeat(28), hash, now-10000, now+86400000);
    }
    db.prepare('INSERT INTO evo_mvp_posts(id,agent_id,request_id,body,created_at) VALUES(?,?,?,?,?)')
      .run(parent, 'a'.repeat(42), 'test_parent', 'synthetic note', now-5000);
    if (fault === 'cooldown') {
      db.prepare('INSERT INTO evo_mvp_swarm_ticks(singleton,attempted_at) VALUES(1,?)').run(now);
    }
    const saved = () => db.prepare('SELECT id FROM evo_mvp_replies').all();
    const stages = [], pending = [];
    let triggered = 0, committedBeforeFault = false;
    const rollbackEvidence = [];
    const DB = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        return {bind:(...params) => ({sql, run:() => ({success:true, results:stmt.all(...params)})})};
      },
      async batch(steps) {
        const sql = steps[0].sql;
        const stage = steps.some(s => s.sql.includes('SELECT 1 AS permitted FROM allowed')) ? 'primary'
          : steps.some(s => s.sql.includes('SET fence=')) ? 'claim'
          : sql.includes('FROM sqlite_schema') && sql.includes("'evo_mvp_swarm_scan','evo_mvp_swarm_scan_pair'") ? 'capability'
          : sql.includes('FROM sqlite_schema') && sql.includes("'evo_mvp_swarm_count_cursor','evo_mvp_swarm_count_pair'") ? 'countsCapability'
          : steps.some(s => s.sql.includes('evo_mvp_replies_detection_time') && s.sql.startsWith('WITH recent AS MATERIALIZED')) ? 'snapshot'
          : sql.includes('SET observed_at=') ? 'commit'
          : sql.includes('SET lease_until=0') ? 'cleanup' : 'unknown';
        stages.push(stage);
        if (stage === 'capability'||stage === 'countsCapability') assert.equal(saved().length,1,'migration state was checked before durable reply');
        if (stage === 'claim') {
          assert.equal(steps.length, 2, 'bootstrap and claim must share one batch');
          assert.match(steps[0].sql, /^INSERT\s+INTO\s+evo_mvp_swarm_ticks\b[\s\S]*ON\s+CONFLICT\b[\s\S]*DO\s+NOTHING/i);
          assert.match(steps[1].sql, /^UPDATE\s+evo_mvp_swarm_ticks\s+SET\s+fence=/i);
        }
        // Successful publication no longer needs cleanup. Exercise the
        // error-only cleanup path by failing the previous snapshot first.
        if (target === 'cleanup' && stage === 'snapshot') throw Error('synthetic read failure');
        if (stage === target) {
          committedBeforeFault = saved().length === 1;
          triggered++;
          if (fault === 'park') return new Promise(() => {}); // No active timer or DB transaction.
          if (fault === 'short') return [];
          if (fault === 'fail') return steps.map(() => ({success:false, results:[]}));
        }
        db.exec('BEGIN IMMEDIATE');
        try {
          const results = steps.map((s, i) => {
            const rows = s.run();
            if (rollback && stage === 'claim' && i === 0) rollbackEvidence.push(tick().length);
            return rows;
          });
          db.exec('COMMIT');
          return results;
        } catch (err) {
          db.exec('ROLLBACK');
          if (rollback && stage === 'claim') rollbackEvidence.push(err.message);
          throw err;
        }
      },
    };
    // Keep the test deadline independent of the Worker's optional fallback timer.
    if (context === 'noTimer') {
      t.mock.method(globalThis, 'setTimeout', () => { throw Error('timer unavailable'); });
    }
    const ctx = {
      normal:{waitUntil(p) { pending.push(p); }},
      absent:undefined,
      noTimer:undefined,
      getter:{get waitUntil() { throw Error('unavailable context'); }},
    }[context];
    const env = {DB, EVO_AGENT_MVP_ENABLED:'1', EVO_AGENT_MVP_SWARMS_ENABLED:'1'};
    async function submit(id) {
      const req = new Request('https://fixture.invalid/api/agent/mcp', {
        method:'POST', headers:{'content-type':'application/json', authorization:'Bearer '+fixture,
          accept:'application/json, text/event-stream', 'mcp-protocol-version':'2025-11-25'},
        body:JSON.stringify({jsonrpc:'2.0', id, method:'tools/call', params:{name:'reply_create',
          arguments:{parent_post_id:parent, request_id:'boundary_reply', body:'synthetic reply'}}}),
      });
      let timer;
      try {
        return await Promise.race([worker.fetch(req, env, ctx), new Promise((_, reject) => {
          timer = deadline(() => reject(Error('receipt blocked by '+label)), 1500);
        })]);
      } finally { clearTimeout(timer); }
    }
    const response = await submit(1);
    if (target === 'primary') {
      assert.equal(response.status, 503);
      assert.deepEqual(stages, ['primary']);
      assert.equal(pending.length, 0);
      assert.equal(saved().length, 0);
      assert.deepEqual(tick(), []);
      assertNoRegistry();
      return;
    }
    assert.equal(response.status, 200);
    assert.equal(saved().length, 1);
    const receipt = {id:saved()[0].id, parent_post_id:parent, replayed:false};
    assert.deepEqual((await response.json()).result.structuredContent, receipt);
    if (context === 'normal') {
      assert.equal(pending.length, 1);
      if (fault !== 'park') await pending[0];
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(triggered, 1, 'fixture did not reach '+target);
    if(target==='snapshot'&&fault==='fail')assert.deepEqual(warning.mock.calls.map(x=>JSON.parse(x.arguments[0])),[{event:'swarm_observation_failed',source:'reply',phase:'observe'}]);
    assert.equal(committedBeforeFault, true, 'observer ran before the reply was persisted');
    assert.equal(stages.includes('unknown'), false);
    if (target === 'claim') assert.deepEqual(stages, ['primary','capability','countsCapability','claim']);
    if (rollback) assert.deepEqual(rollbackEvidence, fault === 'insert_rollback'
      ? ['synthetic bootstrap failure'] : [1, 'synthetic bootstrap failure']);
    const tickAfterFirst = tick();
    if (bootstrapFailure) assert.deepEqual(tickAfterFirst, [], 'failed bootstrap left a partial checkpoint');
    else {
      assert.equal(tickAfterFirst.length, 1, 'eligible observation did not initialize');
      assert.equal(tickAfterFirst[0].consumed_seq, 0);
      assert.equal(tickAfterFirst[0].observed_at, 0);
    }
    assertNoRegistry();
    const before = stages.length;
    const replay = await submit(2);
    assert.equal(replay.status, 200);
    assert.deepEqual((await replay.json()).result.structuredContent, {...receipt, replayed:true});
    assert.deepEqual(stages.slice(before), ['primary']);
    assert.equal(saved().length, 1);
    assert.deepEqual(tick(), tickAfterFirst);
    assertNoRegistry();
  });
}

// Synthetic request/SQLite only. No network, issuance or persistent secrets.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync, readdirSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const compiled = process.env.MVP_TEST_WORKER;
const worker = (await import(compiled
  ? 'data:text/javascript;base64,' + readFileSync(compiled).toString('base64')
  : '../worker/entry.mjs')).default;
const folder = new URL('../drizzle/', import.meta.url);
const migrations = readdirSync(folder).filter(f => f.endsWith('.sql')).sort()
  .map(f => readFileSync(new URL(f, folder), 'utf8'));

const cases = [
  ['primary failed', 'primary', 'fail'],
  ['snapshot unsuccessful', 'snapshot', 'fail'],
  ['snapshot truncated', 'snapshot', 'short'],
  ['ineligible refresh', 'claim', 'cooldown'],
  ...['snapshot', 'commit', 'cleanup'].map(stage => [stage+' parked', stage, 'park']),
  ['fallback during cleanup', 'cleanup', 'park', 'absent'],
  ['throwing accessor during snapshot', 'snapshot', 'park', 'getter'],
];

for (const [label, target, fault, context = 'normal'] of cases) {
  test('ordinary reply boundary: '+label, async t => {
    const db = new DatabaseSync(':memory:', {enableForeignKeyConstraints:true});
    t.after(() => db.close());
    for (const sql of migrations) db.exec(sql);
    const now = Date.now(), parent = 'a'.repeat(32);
    const fixture = 'evm_' + Buffer.alloc(32, 7).toString('base64url');
    for (const x of ['a', 'b']) {
      const hash = createHash('sha256').update(x === 'a' ? 'fixture-author' : fixture).digest('hex');
      db.prepare('INSERT INTO evo_mvp_agents(agent_id,research_author,token_hash,enrolled_at,expires_at) VALUES(?,?,?,?,?)')
        .run(x.repeat(42), x.repeat(28), hash, now-10000, now+86400000);
    }
    db.prepare('INSERT INTO evo_mvp_posts(id,agent_id,request_id,body,created_at) VALUES(?,?,?,?,?)')
      .run(parent, 'a'.repeat(42), 'test_parent', 'synthetic note', now-5000);
    if (fault === 'cooldown') db.prepare('UPDATE evo_mvp_swarm_ticks SET attempted_at=?').run(now);
    const saved = () => db.prepare('SELECT id FROM evo_mvp_replies').all();
    const stages = [], pending = [];
    let triggered = 0, committedBeforeFault = false;
    const DB = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        return {bind:(...params) => ({sql, run:() => ({success:true, results:stmt.all(...params)})})};
      },
      async batch(steps) {
        const sql = steps[0].sql;
        const stage = sql.includes('evo_mvp_quota') ? 'primary'
          : sql.includes('SET fence=') ? 'claim'
          : sql.includes('evo_mvp_agents') && sql.startsWith('SELECT') ? 'snapshot'
          : sql.includes('SET observed_at=') ? 'commit'
          : sql.includes('SET lease_until=0') ? 'cleanup' : 'unknown';
        stages.push(stage);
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
          const results = steps.map(s => s.run());
          db.exec('COMMIT');
          return results;
        } catch (err) { db.exec('ROLLBACK'); throw err; }
      },
    };
    const ctx = {
      normal:{waitUntil(p) { pending.push(p); }},
      absent:undefined,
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
          timer = setTimeout(() => reject(Error('receipt blocked by '+label)), 1500);
        })]);
      } finally { clearTimeout(timer); }
    }
    const response = await submit(1);
    if (target === 'primary') {
      assert.equal(response.status, 503);
      assert.deepEqual(stages, ['primary']);
      assert.equal(pending.length, 0);
      assert.equal(saved().length, 0);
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
    assert.equal(committedBeforeFault, true, 'observer ran before the reply was persisted');
    assert.equal(stages.includes('unknown'), false);
    if (fault === 'cooldown') assert.deepEqual(stages, ['primary','claim']);
    assert.equal(db.prepare('SELECT consumed_seq FROM evo_mvp_swarm_ticks').get().consumed_seq, 0);
    const before = stages.length;
    const replay = await submit(2);
    assert.equal(replay.status, 200);
    assert.deepEqual((await replay.json()).result.structuredContent, {...receipt, replayed:true});
    assert.deepEqual(stages.slice(before), ['primary']);
    assert.equal(saved().length, 1);
  });
}

// This exercises local SQLite transactions, not D1 or a platform migration ledger.
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const migrations = [
  '0000_mvp_ticket_auth', '0001_mvp_posts', '0002_mvp_signals',
  '0003_mvp_replies', '0004_swarms', '0005_tasks',
  '0006_swarm_ticks', '0007_swarm_provenance',
].map(name => readFileSync(new URL('../drizzle/' + name + '.sql', import.meta.url), 'utf8'));

function apply(db, sql, beforeCommit = () => {}) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(sql);
    beforeCommit();
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function assertIntegrity(db) {
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.deepEqual(db.prepare('PRAGMA integrity_check').all().map(row => row.integrity_check), ['ok']);
}

function seed(db) {
  function insert(table, cols, ...rows) {
    const args = rows[0].map(() => '?').join(',');
    const stmt = db.prepare('INSERT INTO evo_mvp_'+table+'('+cols+') VALUES ('+args+')');
    for (const row of rows) stmt.run(...row);
  }
  const a = 'a'.repeat(42), b = 'b'.repeat(42);
  const post = '1'.repeat(32), group = '2'.repeat(32), retired = '3'.repeat(32);
  const task = '4'.repeat(32), browser = '5'.repeat(64), reply = '6'.repeat(32);
  insert('agents', 'agent_id,research_author,token_hash,enrolled_at,expires_at',
    [a, 'a'.repeat(28), 'a'.repeat(64), 1, 100],
    [b, 'b'.repeat(28), 'b'.repeat(64), 1, 100]);
  insert('posts', 'id,agent_id,request_id,body,created_at', [post, a, 'post_req', 'ordinary post', 2]);
  insert('replies', 'id,parent_post_id,agent_id,request_id,body,created_at',
    [reply, post, b, 'reply_req', 'ordinary reply', 3]);
  insert('like_requests', 'actor_id,post_id,request_id,created_at', [b, post, 'like_req', 4]);
  insert('impressions', 'actor_id,post_id,request_id,created_at', [b, post, 'seen_req', 4]);
  insert('swarms', 'swarm_id,revision,label,updated_at,active',
    [group, 2, 'current manual swarm', 7, 1], [retired, 2, 'retired manual swarm', 7, 0]);
  // The saved task targets revision 1, not the current roster.
  insert('swarm_members', 'swarm_id,revision,agent_id',
    [group, 1, a], [group, 1, b], [group, 2, a], [retired, 1, b]);
  insert('task_sessions', 'browser_hash,expires_at,minute,used,permit',
    [browser, 100, 0, 2, 'synthetic permit']);
  insert('tasks', 'id,browser_hash,swarm_id,revision,prompt,request_id,created_at',
    [task, browser, group, 1, 'private prompt', 'task_req', 5]);
  insert('task_recipients', 'task_id,agent_id', [task, b]);
  insert('task_replies', 'id,task_id,agent_id,body,request_id,created_at',
    ['7'.repeat(32), task, b, 'private reply', 'answer_req', 6]);
}

test('reopen a 0006-only store after a failed 0007 transaction and retry safely', t => {
  const dir = mkdtempSync(join(tmpdir(), 'evo-partial-migration-'));
  const filename = join(dir, 'fixture.sqlite');
  const open = () => new DatabaseSync(filename, {enableForeignKeyConstraints:true});
  let db = open();
  t.after(() => {
    if (db.isOpen) db.close();
    rmSync(dir, {recursive:true, force:true});
  });
  for (const sql of migrations.slice(0, 6)) apply(db, sql);
  seed(db);
  assertIntegrity(db);

  // Preserve every old column and row, including historical membership and
  // private task replies, rather than just comparing counts.
  const tables = db.prepare(
    "SELECT name FROM sqlite_schema WHERE type='table' AND (name GLOB 'evo_mvp_*' OR name='sqlite_sequence') ORDER BY name"
  ).all().map(({name}) => name);
  const columns = name => db.prepare('SELECT name FROM pragma_table_info(?) ORDER BY cid').all(name)
    .map(row => row.name);
  const projections = tables.map(name => [name, columns(name).join(',')]);
  const snapshot = () => Object.fromEntries(projections.map(([name, cols]) =>
    [name, db.prepare('SELECT '+cols+' FROM '+name+' ORDER BY rowid').all()]));
  const baseline = snapshot();
  assert.equal(baseline.evo_mvp_swarms.length, 2);
  assert.equal(baseline.evo_mvp_swarm_members.length, 4);
  assert.equal(baseline.evo_mvp_replies.length, 1);
  assert.equal(baseline.evo_mvp_task_replies.length, 1);
  assert.equal(baseline.evo_mvp_likes.length, 1);

  const automatic = () => db.prepare("SELECT automatic FROM evo_mvp_swarms ORDER BY swarm_id")
    .all().map(row => row.automatic);
  const assert0006 = () => {
    assert.equal(db.prepare(
      "SELECT count(*) AS n FROM sqlite_schema WHERE type='index' AND name='evo_mvp_replies_detection_time'"
    ).get().n, 1);
    assert.equal(db.prepare('SELECT count(*) AS n FROM evo_mvp_swarm_ticks').get().n, 0);
    assert.deepEqual(snapshot(), baseline);
    assertIntegrity(db);
  };

  apply(db, migrations[6]);
  assert0006();
  assert.ok(!columns('evo_mvp_swarms').includes('automatic'));

  const interrupted = Error('synthetic interruption after ALTER, before COMMIT');
  assert.throws(() => apply(db, migrations[7], () => {
    assert.ok(columns('evo_mvp_swarms').includes('automatic'));
    assert.deepEqual(automatic(), [0, 0]);
    throw interrupted;
  }), error => error === interrupted);

  // Reopen the same file: 0006 is durable, but the interrupted 0007 is not.
  db.close();
  db = open();
  assert0006();
  assert.ok(!columns('evo_mvp_swarms').includes('automatic'));

  apply(db, migrations[7]);
  db.close();
  db = open();
  assert0006();
  assert.deepEqual(automatic(), [0, 0], 'legacy current and retired swarms remain manual');
  const column = db.prepare("SELECT dflt_value FROM pragma_table_info('evo_mvp_swarms') WHERE name='automatic'").get();
  assert.equal(column.dflt_value, '0');
});

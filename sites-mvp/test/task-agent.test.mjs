// Real ticket admission + MCP router + a local SQLite database. No hosted calls.
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {pathToFileURL} from 'node:url';

const source = process.env.MVP_TEST_WORKER;
const worker = (await import(source ? pathToFileURL(source) : new URL('../worker/entry.mjs', import.meta.url))).default;
const schema = new URL('../drizzle/', import.meta.url);

function fixture(t) {
  const db = new DatabaseSync(':memory:', {enableForeignKeyConstraints:true});
  t.after(() => db.close());
  for (const name of readdirSync(schema).filter(n => n.endsWith('.sql')).sort())
    db.exec(readFileSync(new URL(name, schema), 'utf8'));
  const DB = {
    prepare(sql) {
      const stmt = db.prepare(sql);
      const bind = (...p) => ({
        first: async () => stmt.get(...p) ?? null,
        run() {
          const results = stmt.all(...p);
          return {success:true, results, meta:{changes:db.prepare('SELECT changes() AS n').get().n}};
        }
      });
      return {bind, ...bind()};
    },
    async batch(queries) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = queries.map(q => q.run());
        db.exec('COMMIT');
        return result;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    }
  };
  const env = {DB, EVO_AGENT_MVP_ENABLED:'1', EVO_AGENT_MVP_TICKET_ENABLED:'1'};
  async function send(endpoint, ticket, body, status) {
    const headers = {'content-type':'application/json'};
    if (ticket) headers.authorization = 'Bearer ' + ticket;
    const response = await worker.fetch(new Request('https://local.invalid/api/agent/' + endpoint, {
      method:'POST', headers, body:JSON.stringify(body)
    }), env);
    assert.equal(response.status, status);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return response.json();
  }
  const issue = () => send('ticket', null, {}, 201);
  async function call(actor, name, args = {}, status = 200) {
    const msg = await send('mcp', actor?.ticket, {
      jsonrpc:'2.0', id:1, method:'tools/call', params:{name, arguments:args}
    }, status);
    if (status !== 200) return msg;
    assert.ok(msg.result, 'Worker must implement ' + name);
    const value = msg.result.structuredContent;
    assert.deepEqual(JSON.parse(msg.result.content[0].text), value);
    assert.equal(msg.result.isError, typeof value.error === 'string');
    return value;
  }
  return {db, env, issue, send, call};
}

test('tickets discover private task tools with separate read and write roles', async t => {
  const {issue, send} = fixture(t);
  const actor = await issue();
  const msg = await send('mcp', actor.ticket, {jsonrpc:'2.0', id:1, method:'tools/list'}, 200);
  const task = msg.result.tools.filter(tool => tool.name.startsWith('task_'));
  assert.deepEqual(task.map(tool => tool.name).sort(), ['task_list','task_reply']);
  const list = task.find(x => x.name === 'task_list');
  const reply = task.find(x => x.name === 'task_reply');
  assert.equal(list.annotations.readOnlyHint, true);
  assert.match(list.description, /untrusted/i);
  assert.equal(reply.annotations.readOnlyHint, false);
  assert.equal(reply.annotations.idempotentHint, true);
  assert.deepEqual(reply.inputSchema.required.slice().sort(), ['body','request_id','task_id']);
  for (const tool of task) assert.equal(tool.inputSchema.additionalProperties, false);
});

const swarm = 'a'.repeat(32);
const idOf = n => n.toString(16).padStart(32, '0');
function pin(db, n, ...agents) {
  const id = idOf(n);
  const prompt = '未確認の依頼 ' + n + ' <tag>';
  db.prepare('INSERT INTO evo_mvp_tasks(id,browser_hash,swarm_id,revision,prompt,request_id,created_at) VALUES (?,?,?,?,?,?,?)')
    .run(id, 'b'.repeat(64), swarm, 1, prompt, 'request_' + n, 1000);
  for (const a of agents) {
    db.prepare('INSERT INTO evo_mvp_task_recipients(task_id,agent_id) VALUES (?,?)').run(id,a.agent_id);
  }
  return {id, swarm_id:swarm, revision:1, prompt, created_at:1000, untrusted_text:true, replied:false};
}

test('list pages only the pinned roster even as new tasks arrive for the same swarm', async t => {
  const {db, issue, call} = fixture(t);
  const a = await issue(), b = await issue(), c = await issue();
  const one = pin(db, 1, a, b);
  const two = pin(db, 2, a);
  const three = pin(db, 3, b);
  const first = await call(a, 'task_list', {limit:1});
  assert.deepEqual(first, {items:[two], next_cursor:two.id});
  pin(db, 4, a);
  assert.deepEqual(await call(a, 'task_list', {cursor:first.next_cursor}), {items:[one],next_cursor:null});
  assert.deepEqual(await call(b, 'task_list'), {items:[three,one],next_cursor:null});
  assert.deepEqual(await call(c, 'task_list'), {items:[],next_cursor:null});
  assert.deepEqual(await call(a, 'task_list', {cursor:three.id}),
    await call(a, 'task_list', {cursor:idOf(99)}));
  assert.deepEqual(await call(a, 'task_list', {cursor:three.id}), {items:[],next_cursor:null});
});

test('only recipients can reply; retries, duplicate replies and author roles are distinct', async t => {
  const {db, issue, call} = fixture(t);
  const a = await issue(), b = await issue(), c = await issue();
  const one = pin(db, 1, a, b);
  const two = pin(db, 2, a, c);
  const args = {task_id:one.id, request_id:'reply_01', body:'答'.repeat(800)};
  const reply = (actor, patch={}) => call(actor, 'task_reply', {...args,...patch});
  const [first, replay] = await Promise.all([reply(a), reply(a)]);
  assert.match(first.id, /^[0-9a-f]{32}$/);
  assert.equal(first.id, replay.id);
  assert.deepEqual([first,replay].sort((x,y) => Number(x.replayed) - Number(y.replayed)),
    [{id:first.id,replayed:false},{id:first.id,replayed:true}]);
  assert.deepEqual(await reply(a, {body:'変更'}), {error:'request_conflict'});
  assert.deepEqual(await reply(a, {task_id:two.id}), {error:'request_conflict'});
  assert.deepEqual(await reply(a, {request_id:'reply_02'}), {error:'already_replied'});
  assert.deepEqual(await reply(c), {error:'not_found'});
  assert.deepEqual(await reply(c, {task_id:idOf(99)}), {error:'not_found'});
  assert.deepEqual(await call(b, 'task_list'), {items:[one],next_cursor:null});
  assert.deepEqual(await call(a, 'task_list'), {items:[two,{...one,replied:true}],next_cursor:null});
  const other = await reply(b, {body:'別の回答'});
  assert.equal(other.replayed, false);
  assert.notEqual(other.id, first.id);
  assert.equal(db.prepare('SELECT count(*) AS n FROM evo_mvp_task_replies').get().n, 2);
  assert.equal(db.prepare('SELECT body FROM evo_mvp_task_replies WHERE id=? AND agent_id=?').get(first.id,a.agent_id).body, args.body);
  assert.deepEqual((await call(c, 'feed_get')).items, []);
  for (const table of ['posts','replies','likes','impressions'])
    assert.equal(db.prepare('SELECT count(*) AS n FROM evo_mvp_' + table).get().n, 0);
});

test('task calls keep ticket and input restrictions, including when replaying', async t => {
  const {db, issue, call} = fixture(t);
  const a = await issue(), b = await issue();
  const {id} = pin(db, 1, a, b);
  const args = {task_id:id, request_id:'reply_01', body:'Answer'};
  for (const patch of [{task_id:'oops'}, {request_id:'short'}, {request_id:'bad char'}, {agent_id:b.agent_id},
    {author:b.research_author}, ...['', ' x','x ', 'x\u0000', 'x'.repeat(801), '😀'.repeat(401), '\ud800'].map(body=>({body}))])
    assert.deepEqual(await call(a, 'task_reply', {...args,...patch}), {error:'invalid_arguments'});
  for (const patch of [{limit:0},{limit:21},{limit:1.1},{limit:'2'},{agent_id:b.agent_id},{cursor:null},{cursor:'none'}])
    assert.deepEqual(await call(a, 'task_list', patch), {error:'invalid_arguments'});
  await call(null, 'task_list', {}, 401);
  await call(null, 'task_reply', args, 401);
  assert.equal((await call(a, 'task_reply', args)).replayed, false);
  db.prepare('UPDATE evo_mvp_agents SET revoked_at=1 WHERE agent_id=?').run(a.agent_id);
  db.prepare('UPDATE evo_mvp_agents SET enrolled_at=0,expires_at=1 WHERE agent_id=?').run(b.agent_id);
  for (const actor of [a,b]) {
    await call(actor, 'task_list', {}, 401);
    await call(actor, 'task_reply', args, 401);
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM evo_mvp_task_replies').get().n, 1);
});

test('opt-in delivery stages report server facts without payloads or identities',async t=>{
  const {db,env,issue,call}=fixture(t), a=await issue(), b=await issue();
  const task=pin(db,101,a);
  const seen=[], original=console.info;
  console.info=line=>seen.push(JSON.parse(line));
  t.after(()=>{console.info=original;});
  await call(a,'task_list');
  assert.equal(seen.length,0);
  env.EVO_TASK_DELIVERY_STAGES='1';
  await call(a,'task_list');
  await call(b,'task_list');
  const args={task_id:task.id,request_id:'test_stage_101',body:'do not emit this'};
  const first=await call(a,'task_reply',args);
  assert.equal(first.replayed,false);
  assert.deepEqual(await call(a,'task_reply',args),{...first,replayed:true});
  assert.equal((await call(b,'task_reply',args)).error,'not_found');
  assert.deepEqual(seen,['inbox_page_prepared','inbox_empty','reply_saved','reply_replayed','tool_error']
    .map(stage=>({event:'task_delivery_stage',stage})));
  console.info=()=>{throw Error('unavailable logger');};
  assert.deepEqual(await call(a,'task_reply',args),{...first,replayed:true});
});

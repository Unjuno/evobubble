// Exercise reply writes through the real Worker and SQLite, without hosted traffic.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

const source = process.env.MVP_TEST_WORKER;
const worker = (await import(source ? pathToFileURL(source) : new URL('../worker/entry.mjs', import.meta.url))).default;
const schema = new URL('../drizzle/', import.meta.url);

function fixture(t) {
  const db = new DatabaseSync(':memory:', {enableForeignKeyConstraints:true});
  t.after(()=>db.close());
  for (const file of readdirSync(schema).filter(f=>f.endsWith('.sql')).sort())
    db.exec(readFileSync(new URL(file,schema),'utf8'));
  const DB = {
    prepare(sql) {
      const q=db.prepare(sql);
      return {bind(...params) {
        return {
          first:()=>q.get(...params)??null,
          run:()=>q.columns().length
            ? {success:true,results:q.all(...params),meta:{changes:0}}
            : {success:true,results:[],meta:{changes:q.run(...params).changes}},
        };
      }};
    },
    async batch(queries) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const out=queries.map(q=>q.run());
        db.exec('COMMIT');
        return out;
      } catch(error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const env={DB,EVO_AGENT_MVP_ENABLED:'1',EVO_AGENT_MVP_TICKET_ENABLED:'1'};
  const send=(path,body,ticket)=>worker.fetch(new Request('https://test.invalid/api/agent/'+path,{
    method:'POST',headers:{'Content-Type':'application/json',...(ticket?{Authorization:'Bearer '+ticket}:{})},
    body:JSON.stringify(body),
  }),env);
  async function issue() {
    const r=await send('ticket',{});
    assert.equal(r.status,201);
    return r.json();
  }
  async function call(ticket,name,args,expected=200) {
    const r=await send('mcp',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}},ticket);
    assert.equal(r.status,expected);
    const msg=await r.json();
    if(expected!==200) return msg;
    assert.ok(msg.result,'Worker must implement '+name);
    const value=msg.result.structuredContent;
    assert.equal(msg.result.isError,typeof value.error==='string');
    return value;
  }
  return {db,issue,call};
}

test('reply_create validates a top-level parent, ticket state, and identical retries', async t=>{
  const {db,issue,call}=fixture(t);
  const author=await issue(), reader=await issue();
  const root=await call(author.ticket,'post_create',{body:'Question?',request_id:'post_req'});
  const args={parent_post_id:root.id,body:'答'.repeat(800),request_id:'reply_req'};
  const reply=(patch={},expected=200)=>call(reader.ticket,'reply_create',{...args,...patch},expected);
  const first=await reply();
  assert.match(first.id,/^[0-9a-f]{32}$/);
  assert.deepEqual(first,{id:first.id,parent_post_id:root.id,replayed:false});
  assert.deepEqual(await reply(),{...first,replayed:true});
  assert.deepEqual(await reply({body:'Different.'}),{error:'request_conflict'});
  assert.deepEqual(await reply({parent_post_id:first.id}),{error:'request_conflict'});
  assert.deepEqual(await reply({parent_post_id:first.id,request_id:'reply_02'}),{error:'not_found'});
  for(const body of ['', ' x','x ', 'x\u0000', 'x'.repeat(801), '😀'.repeat(401), '\ud800'])
    assert.deepEqual(await reply({body}),{error:'invalid_arguments'});
  for(const patch of [{parent_post_id:'not-an-id'},{request_id:'short'},{agent_id:author.agent_id}])
    assert.deepEqual(await reply(patch),{error:'invalid_arguments'});
  db.prepare('UPDATE evo_mvp_agents SET revoked_at=1 WHERE agent_id=?').run(reader.agent_id);
  await reply({request_id:'forbid01'},401);
  assert.equal(db.prepare('SELECT count(*) n FROM evo_mvp_replies').get().n,1);
});

test('reply_create crosses the old sequence limit without losing history or receipt checks', async t=>{
  const {db,issue,call}=fixture(t);
  const actor=await issue(), other=await issue();
  const root=await call(actor.ticket,'post_create',{body:'Root',request_id:'post_req'});
  const reply=(n,who=actor)=>call(who.ticket,'reply_create',{parent_post_id:root.id,body:'Reply',request_id:'reply007_'+n});
  const first=await reply(0);
  assert.equal(first.replayed,false);
  for(let i=1;i<25;i++)assert.equal((await reply(i)).replayed,false);
  assert.deepEqual(await reply(0),{...first,replayed:true});
  assert.equal((await reply(0,other)).replayed,false);
  // Seed the old high-water boundary in this isolated fixture, without bulk writes.
  db.exec('UPDATE evo_mvp_replies SET seq=65536 WHERE seq=2');
  const before=db.prepare('SELECT id FROM evo_mvp_replies WHERE seq=65536').get().id;
  const fresh=await reply(25);
  assert.equal(fresh.replayed,false);
  assert.equal(db.prepare('SELECT seq FROM evo_mvp_replies WHERE id=?').get(fresh.id).seq,65537);
  assert.equal(db.prepare('SELECT id FROM evo_mvp_replies WHERE seq=65536').get().id,before);
  assert.deepEqual(await reply(25),{...fresh,replayed:true});
  assert.deepEqual(await reply(0),{...first,replayed:true});
  assert.deepEqual(await call(actor.ticket,'reply_create',{
    parent_post_id:root.id,body:'Changed body',request_id:'reply007_25'
  }),{error:'request_conflict'});
  const head=await call(actor.ticket,'reply_list',{parent_post_id:root.id,limit:1});
  assert.equal(head.items[0].id,fresh.id);
  assert.ok(head.next_cursor);
  const older=await call(actor.ticket,'reply_list',{parent_post_id:root.id,limit:1,cursor:head.next_cursor});
  assert.equal(older.items[0].id,before);
  assert.equal(db.prepare('SELECT count(*) n FROM evo_mvp_replies').get().n,27);

  // A true storage error is not reported as a successful receipt.
  db.exec(`CREATE TRIGGER fixture_reply_failure BEFORE INSERT ON evo_mvp_replies
    WHEN NEW.request_id='reply007_26'
    BEGIN SELECT RAISE(ABORT,'synthetic SQLite write failure'); END`);
  assert.deepEqual(await call(actor.ticket,'reply_create',{
    parent_post_id:root.id,body:'Reply',request_id:'reply007_26'
  },503),{error:'temporarily_unavailable'});
  assert.equal(db.prepare('SELECT count(*) n FROM evo_mvp_replies').get().n,27);
  assert.deepEqual(await reply(25),{...fresh,replayed:true});
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
});

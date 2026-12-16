// Real SQLite: the D1 boundary below only adapts bind/all, not query behavior.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { mvpAuth } from '../worker/ticket-auth.mjs';
import { REPLY_LIST_TOOL, prepareReplyList, finishReplyList } from '../worker/reply-read.mjs';

const parent='a'.repeat(32), other='b'.repeat(32), missing='c'.repeat(32);
const author='participant-0000000000000001', actor='agent-'+'1'.repeat(36);
const id=n=>n.toString(16).padStart(32,'0');

function setup(t) {
  const db=new DatabaseSync(':memory:',{enableForeignKeyConstraints:true});
  t.after(()=>db.close());
  for(const name of ['0000_mvp_ticket_auth','0001_mvp_posts','0003_mvp_replies']) {
    db.exec(readFileSync(new URL('../drizzle/'+name+'.sql',import.meta.url),'utf8'));
  }
  const hash='a'.repeat(64), permit='synthetic-request';
  db.prepare('INSERT INTO evo_mvp_agents VALUES (?,?,?,?,?,NULL)').run(actor,author,hash,1,Date.now()+60000);
  db.prepare('INSERT INTO evo_mvp_quota VALUES (?,0,1,?)').run(actor,permit);
  for(const p of [parent,other]) db.prepare('INSERT INTO evo_mvp_posts(id,agent_id,request_id,body,created_at) VALUES (?,?,?,?,1)').run(p,actor,p,'Question?');
  const insert=db.prepare('INSERT INTO evo_mvp_replies(id,parent_post_id,agent_id,request_id,body,created_at) VALUES (?,?,?,?,?,?)');
  const add=(n,p=parent)=>insert.run(id(n),p,actor,'request_'+n,'本文 '+n,42);
  const d1={prepare:sql=>({bind:(...params)=>()=>({success:true,results:db.prepare(sql).all(...params)})})};
  const list=(args,admission=permit)=>{
    const auth={allowedSql:mvpAuth.mvpAllowedCte,bind:[hash,Date.now(),admission]};
    const plan=prepareReplyList(d1,auth,args);
    return finishReplyList(plan,plan.statements.map(statement=>statement()));
  };
  return {db,add,list};
}

test('reply_list reads only existing top-level threads for the admitted caller',t=>{
  const {db,add,list}=setup(t);
  assert.equal(REPLY_LIST_TOOL.name,'reply_list');
  assert.equal(REPLY_LIST_TOOL.annotations.readOnlyHint,true);
  add(1);
  assert.deepEqual(list({parent_post_id:other}),{items:[],next_cursor:null});
  assert.deepEqual(list({parent_post_id:parent}),{items:[{id:id(1),parent_post_id:parent,author,body:'本文 1',created_at:42,untrusted_text:true}],next_cursor:null});
  for(const p of [missing,id(1)]) assert.equal(list({parent_post_id:p}).error,'not_found');
  assert.ok(list({parent_post_id:parent},'non-admitted').error);
  db.exec('UPDATE evo_mvp_agents SET revoked_at=2');
  assert.ok(list({parent_post_id:parent}).error);
  db.exec('UPDATE evo_mvp_agents SET revoked_at=NULL, expires_at=2');
  assert.ok(list({parent_post_id:parent}).error);
});

test('reply_list cursor is parent-bound, tie-safe and unaffected by concurrent appends',t=>{
  const {add,list}=setup(t);
  for(let n=1;n<=25;n++) { add(n); add(n+100,other); }
  const first=list({parent_post_id:parent});
  assert.equal(first.error,undefined);
  assert.equal(first.items.length,10);
  assert.ok(first.next_cursor);
  add(26);
  assert.equal(list({parent_post_id:other,cursor:first.next_cursor}).error,'invalid_cursor');
  const second=list({parent_post_id:parent,limit:20,cursor:first.next_cursor});
  assert.equal(second.next_cursor,null);
  assert.deepEqual([...first.items,...second.items].map(r=>r.id),Array.from({length:25},(_,i)=>id(25-i)));
  assert.equal(list({parent_post_id:parent,limit:1}).items[0].id,id(26));
  const page=list({parent_post_id:other,limit:20});
  assert.equal(page.items.length,20);
  assert.ok(page.next_cursor);
});

test('reply_list rejects invalid pagination and never accepts caller-supplied identity',t=>{
  const {list}=setup(t);
  for(const args of [undefined,null,[],{}, {parent_post_id:null},{parent_post_id:'not-an-id'},
    {parent_post_id:parent,agent_id:actor},...[0,21,1.5,'2',null].map(limit=>({parent_post_id:parent,limit}))]){
    assert.equal(list(args).error,'invalid_arguments');
  }
  for(const cursor of [null,{},'','v1.1','r1.'+parent+'.0','r1.'+parent+'.01','r1.'+parent+'.zzzzzzzzzzz']){
    assert.equal(list({parent_post_id:parent,cursor}).error,'invalid_cursor');
  }
});

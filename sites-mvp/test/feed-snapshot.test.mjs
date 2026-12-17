import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {prepareMvpPostFeed,finishMvpPostFeed} from '../worker/post-feed.mjs';
import {rankFeed} from '../worker/rank.mjs';

function fixture(t){
  const sql=new DatabaseSync(':memory:',{enableForeignKeyConstraints:true});
  t.after(()=>sql.close());
  sql.exec("CREATE TABLE evo_mvp_agents(agent_id TEXT PRIMARY KEY,research_author TEXT NOT NULL);"+
    "INSERT INTO evo_mvp_agents VALUES ('alice','A'),('bob','B'),('cold','C');");
  for(const p of ['0001_mvp_posts','0002_mvp_signals'])
    sql.exec(readFileSync(new URL('../drizzle/'+p+'.sql',import.meta.url),'utf8'));
  const DB={prepare(text){const stmt=sql.prepare(text);return {bind(...args){
    return ()=>({success:true,results:stmt.all(...args)});
  }};}};
  const feed=(agent,args)=>{
    const plan=prepareMvpPostFeed(DB,{allowedSql:"WITH allowed AS (SELECT agent_id FROM evo_mvp_agents WHERE agent_id=?) ",bind:[agent]},'feed_get',args);
    sql.exec('BEGIN');
    try{const value=finishMvpPostFeed(plan,plan.statements.map(f=>f()),rankFeed);sql.exec('COMMIT');return value;}
    catch(e){sql.exec('ROLLBACK');throw e;}
  };
  return {sql,feed};
}

const id=n=>n.toString(16).padStart(32,'0');
const ids=page=>page.items.map(v=>v.id);

test('scan beyond the first 200 with frozen signal and post cuts, without crossing identities',t=>{
  const {sql,feed}=fixture(t), add=sql.prepare('INSERT INTO evo_mvp_posts(id,agent_id,request_id,body,created_at) VALUES (?,?,?,?,?)');
  const now=Date.now()-500;
  for (let i=1;i<=228;i++){
    const polar=[1,92,110,150].includes(i);
    add.run(id(i),'bob','feed-fixture-'+i,polar?'Polar optics spectral lens telescope alignment':'Unrelated weather report '+i,now-(229-i)*60_000);
  }
  const like=sql.prepare('INSERT INTO evo_mvp_likes(actor_id,post_id,created_at) VALUES (?,?,?)');
  const impression=sql.prepare('INSERT INTO evo_mvp_impressions(actor_id,post_id,request_id,created_at) VALUES (?,?,?,?)');
  like.run('alice',id(1),now); // relevant older profile item outside the initial 200 posts
  like.run('bob',id(110),now); // self-signal must not influence Bob’s order
  impression.run('bob',id(150),'self-impression',now);
  assert.deepEqual(ids(feed('cold',{limit:20})),Array.from({length:20},(_,i)=>id(228-i)));
  assert.deepEqual(ids(feed('bob',{limit:20})),ids(feed('cold',{limit:20})));
  const pages=[];
  for(let cursor;;){
    const args={limit:17,...(cursor?{cursor}:{})};
    const data=feed('alice',args);
    assert.ok(!data.error,data.error);
    pages.push({args,data});
    if(!data.next_cursor)break;
    cursor=data.next_cursor;
    assert.ok(pages.length<20,'finite pages');
  }
  assert.ok([id(92),id(110),id(150)].some(x=>ids(pages[0].data).includes(x)),
    'a strongly matching older candidate must rise ahead of unrelated recent items');
  const all=pages.flatMap(x=>ids(x.data));
  assert.equal(all.length,228);
  assert.equal(new Set(all).size,228);
  assert.deepEqual(new Set(all.slice(0,200)),new Set(Array.from({length:200},(_,i)=>id(228-i))));
  assert.deepEqual(new Set(all.slice(200)),new Set(Array.from({length:28},(_,i)=>id(28-i))));
  const interBlock=pages.find(p=>p.args.cursor&&p.args.cursor.split('.')[5]==='0').args.cursor;
  assert.deepEqual(feed('cold',{limit:17,cursor:interBlock}),{error:'invalid_cursor'});
  const resumed=pages[1].args.cursor;
  assert.deepEqual(feed('cold',{limit:17,cursor:resumed}),{error:'invalid_cursor'});
  const changed=resumed.replace(/[a-f0-9]{16}$/,m=>(m[0]==='f'?'a':'f')+m.slice(1));
  assert.deepEqual(feed('alice',{limit:17,cursor:changed}),{error:'invalid_cursor'});
  add.run(id(229),'bob','later-ordinary-post','Unrelated new write',now+1);
  like.run('alice',id(223),now+2);
  impression.run('alice',id(230-2),'after-first-page',now+3);
  for(const {args,data} of pages.slice(1))assert.deepEqual(feed('alice',args),data);
  assert.equal(ids(feed('cold',{limit:1}))[0],id(229));
  assert.equal(feed('alice',{limit:1,cursor:'v1.'+(229).toString(36)}).error,undefined);
  assert.deepEqual(sql.prepare('PRAGMA foreign_key_check').all(),[]);
});

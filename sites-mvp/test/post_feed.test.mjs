import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFile } from "node:fs/promises";
import { MVP_POST_FEED_TOOLS, prepareMvpPostFeed, finishMvpPostFeed } from "../worker/post-feed.mjs";

const db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: true });
db.exec("CREATE TABLE evo_mvp_agents(agent_id TEXT PRIMARY KEY,research_author TEXT NOT NULL);" +
  "INSERT INTO evo_mvp_agents VALUES('a','author-a'),('b','author-b');");
db.exec(await readFile(new URL("../drizzle/0001_mvp_posts.sql", import.meta.url), "utf8"));
db.exec("CREATE TABLE evo_mvp_likes(seq INTEGER PRIMARY KEY AUTOINCREMENT,actor_id TEXT,post_id TEXT,created_at INTEGER NOT NULL DEFAULT 0);" +
  "CREATE TABLE evo_mvp_impressions(seq INTEGER PRIMARY KEY AUTOINCREMENT,actor_id TEXT,post_id TEXT,created_at INTEGER NOT NULL DEFAULT 0);" +
  "CREATE TABLE evo_research_post(old TEXT); INSERT INTO evo_research_post VALUES('old owner secret');");
let statements=0;
const D1={prepare(q){return {bind(...v){return () => {
  statements++;
  assert.doesNotMatch(q,/evo_research_post|evo_owner_|evo_ext_|evo_open_/);
  const x=db.prepare(q);
  return x.columns().length?{success:true,results:x.all(...v),meta:{changes:0}}:
    {success:true,results:[],meta:{changes:x.run(...v).changes}};
};}};}};
const call=(actor,name,args,rank)=>{
  const plan=prepareMvpPostFeed(D1,{allowedSql:"WITH allowed AS (SELECT agent_id FROM evo_mvp_agents WHERE agent_id=?) ",bind:[actor]},name,args);
  db.exec("BEGIN IMMEDIATE");
  try {
    const out=finishMvpPostFeed(plan,plan.statements.map((fn)=>fn()),rank);
    db.exec("COMMIT");
    return out;
  } catch(e){db.exec("ROLLBACK");throw e;}
};
assert.deepEqual(MVP_POST_FEED_TOOLS.map((t)=>t.name),["post_create","feed_get"]);
const x={request_id:"same_key_0001", body:"A specific research post, interpreted only as data."};
const a=call("a","post_create",x), b=call("b","post_create",x);
assert.match(a.id,/^[a-f0-9]{32}$/);
assert.notEqual(a.id,b.id);
assert.deepEqual(call("a","post_create",x),{id:a.id,replayed:true});
assert.equal(call("a","post_create",{...x,body:"changed"}).error,"request_conflict");
assert.equal(call("missing","post_create",x).error,"temporarily_unavailable");
assert.equal(db.prepare("SELECT count(*) AS n FROM evo_mvp_posts").get().n,2);
const rest=Array.from({length:4},(_,i)=>call("a","post_create",{request_id:"valid_key_"+i,body:"Clean post "+i}).id);
db.prepare("INSERT INTO evo_mvp_likes(actor_id,post_id) VALUES('a',?),('b',?)").run(rest.at(-1),b.id);
db.prepare("INSERT INTO evo_mvp_impressions(actor_id,post_id) VALUES('a',?),('b',?),('b',?)").run(rest.at(-1),rest.at(-1),rest.at(-1));
// Keep self receipts in aggregate counts; only the other author trains this reader.
db.prepare("INSERT INTO evo_mvp_likes(actor_id,post_id) VALUES('a',?)").run(b.id);
db.prepare("INSERT INTO evo_mvp_impressions(actor_id,post_id) VALUES('a',?)").run(b.id);
let detected=false;
const selected=({posts,likes,impressions})=>{
  assert.deepEqual(likes,[{post_id:b.id,body:x.body,created_at:0}]);
  assert.deepEqual(impressions,likes);detected=true;
  return [...posts.slice(0,3).reverse(),...posts.slice(3)].map((p)=>({...p,body:"not actual",private_score:1000}));
};
const page=call("a","feed_get",{limit:3},selected);
assert.ok(detected);
assert.deepEqual(page.items.map((p)=>p.id),rest.slice(1));
assert.equal(page.items.at(-1).body,"Clean post 3");
assert.equal(page.items.at(-1).like_count,1);
assert.equal(page.items.at(-1).impression_count,3);
assert.equal(page.items.at(-1).untrusted_text,true);
assert.equal("agent_id" in page.items[0]||"private_score" in page.items[0],false);
assert.match(page.next_cursor,/^v2\./);
call("b","post_create",{request_id:"new_insert",body:"Newer post"});
const next=call("a","feed_get",{limit:3,cursor:page.next_cursor},selected);
assert.equal(call("a","feed_get",{limit:1},()=>[{id:"fake"}]).items[0].body,"Newer post");
assert.equal(call("a","feed_get",{limit:1,cursor:"v1."+db.prepare("SELECT max(seq) AS seq FROM evo_mvp_posts").get().seq.toString(36)}).items[0].id,rest.at(-1));
assert.deepEqual(next.items.map((p)=>p.id),[rest[0],b.id,a.id]);
assert.equal(next.next_cursor,null);
assert.equal(call("a","feed_get",{cursor:"v1.0001"}).error,"invalid_cursor");
assert.equal(call("a","feed_get",{limit:21}).error,"invalid_arguments");
assert.deepEqual(call("missing","feed_get",{}).items,[]);
for(let i=0;i<25;i++)assert.equal(call("a","post_create",{request_id:"no_daily_"+i,body:"New post "+i}).replayed,false);
const total=db.prepare("SELECT count(*) AS n FROM evo_mvp_posts").get().n;
const seed=db.prepare("INSERT INTO evo_mvp_posts(id,agent_id,request_id,body,created_at) VALUES (?,'a',?,'Fixture',0)");
for(let i=total;i<4096;i++) seed.run((i+65536).toString(16).padStart(32,'0'),'capacity_'+i);
const recentPage=call("a","feed_get",{limit:20});
const olderPage=call("a","feed_get",{limit:20,cursor:recentPage.next_cursor});
assert.equal(recentPage.items.length,20);
assert.equal(olderPage.items.length,20);
const past={request_id:"past_capacity",body:"A new post after 4,096"};
const inserted=call("a","post_create",past);
assert.match(inserted.id,/^[a-f0-9]{32}$/);
assert.equal(inserted.replayed,false);
assert.equal(db.prepare("SELECT count(*) AS n FROM evo_mvp_posts").get().n,4097);
assert.deepEqual(call("a","post_create",past),{id:inserted.id,replayed:true});
assert.deepEqual(call("a","post_create",{...past,body:"changed"}),{error:"request_conflict"});
assert.deepEqual(call("a","post_create",x),{id:a.id,replayed:true});
assert.equal(db.prepare("SELECT count(*) AS n FROM evo_mvp_posts").get().n,4097);
assert.equal(call("a","feed_get",{limit:20}).items[0].id,inserted.id);
assert.deepEqual(call("a","feed_get",{limit:20,cursor:recentPage.next_cursor}),olderPage);
assert.equal(db.prepare("SELECT old FROM evo_research_post").get().old,"old owner secret");
console.log(JSON.stringify({statementExecutions:statements,knownPostAndReplay:true,countsAggregate:true,privateHistory:true,
  stableKeysetAfterNewWrite:true,malformedRankerRejected:true,writesBeyondPreviousCapacity:true,legacyRowsUntouched:true}));
db.close();

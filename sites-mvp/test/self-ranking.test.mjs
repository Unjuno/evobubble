import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { prepareMvpPostFeed } from '../worker/post-feed.mjs';
import { rankFeed } from '../worker/rank.mjs';

test('self reactions remain stored but do not train the ranked feed', t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`
    CREATE TABLE evo_mvp_posts(id,body,agent_id);
    CREATE TABLE evo_mvp_likes(seq,post_id,actor_id,created_at);
    CREATE TABLE evo_mvp_impressions(seq,post_id,actor_id,created_at);
    INSERT INTO evo_mvp_posts VALUES ('own','forest birch','A'),('other','ocean tidal','B');
    INSERT INTO evo_mvp_likes VALUES (1,'other','A',1),(2,'own','A',2);
    INSERT INTO evo_mvp_impressions SELECT * FROM evo_mvp_likes;
  `);
  const adapter={ prepare(sql){ return {bind(...args){return {sql,args};}}; }};
  const plan=prepareMvpPostFeed(adapter,{allowedSql:'WITH allowed AS (SELECT ? AS agent_id) ',bind:['A']},'feed_get');
  const page=[
    {id:'old',body:'ocean tidal',created_at:1},
    {id:'new',body:'forest birch',created_at:2},
  ];
  assert.equal(rankFeed({posts:page})[0].id,'new');
  for (const [i,key,table] of [[1,'likes','likes'],[2,'impressions','impressions']]){
    const {sql,args}=plan.statements[i];
    const rows=db.prepare(sql).all(...args);
    assert.deepEqual(rows.map(row=>row.post_id),['other']);
    assert.equal(rankFeed({posts:page,[key]:rows})[0].id,'old');
    assert.equal(db.prepare('SELECT count(*) AS n FROM evo_mvp_'+table+' WHERE post_id=?').get('own').n,1);
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {RANK_LIMITS,rankFeed} from '../worker/rank.mjs';

const bodies={
  60:'Unrelated: astronomy star charts and telescope maintenance',
  59:'Sparse vector retrieval with evidence matching and traceable results',
  58:'Graph spectral eigenvalue matrix diagnostics',
  57:'Retrieval evidence ranking for a sparse corpus',
  56:'Matrix spectral topology with independent eigenvalue checks',
  55:'Planetary observation notes',
  54:'Vector retrieval with sparse embeddings',
  53:'Retrieval evidence deduplication and sparse notes',
  52:'Traceable vector evidence for retrieval',
};
const posts=Object.entries(bodies).map(([id,body])=>Object.freeze({id:Number(id),seq:Number(id),body,created_at:Number(id)*1000,author:'fixture'}));
const evidence=(actor,post_id,body,created_at=100)=>({post_id,actor_id:actor,created_at,body});
const actorA={viewerId:'A',likes:[evidence('A',101,'Sparse vector retrieval with evidence matching')],impressions:[]};
const actorB={viewerId:'B',likes:[evidence('B',102,'Graph spectral eigenvalue matrix diagnostics')],impressions:[]};
const select=(args={})=>rankFeed({posts,limit:8,...args});
const ids=x=>x.map(p=>p.id);

test('two agents get different deterministic rankings from the exact same post set',()=>{
  const a=ids(select(actorA)),b=ids(select(actorB));
  assert.equal(a[0],59);
  assert.equal(b[0],58);
  assert.notDeepEqual(a,b);
  assert.deepEqual(ids(select({...actorA,posts:[...posts].reverse()})),a);
  assert.deepEqual(ids(select({...actorB,posts:[...posts].reverse()})),b);
  for(const value of select(actorA))assert.equal(posts.find(p=>p.id===value.id),value,'no private derived fields on result');
  console.log(JSON.stringify({same_candidates:posts.length,agent_A:a,agent_B:b}));
});

test('cold start is strictly latest-first; unseen off-topic discovery stays bounded',()=>{
  assert.deepEqual(ids(select()).slice(0,4),[60,59,58,57]);
  const a=ids(select(actorA));
  assert.equal(a[3],60,'first discovery is fresh off-topic post, rather than fourth similar post');
  assert.notEqual(a[0],60,'discovery cannot displace the leading personalized result');
  assert.equal(new Set(a).size,a.length);
  assert.deepEqual(ids(select({...actorA,limit:posts.length})).sort((a,b)=>a-b),ids(posts).sort((a,b)=>a-b));
});

test('own weak impressions have bounded effect, never amplify repeats or cross identities',()=>{
  const other=evidence('B',103,'spectral graph eigenvalue matrix');
  assert.deepEqual(ids(select({...actorA,impressions:[other]})),ids(select(actorA)));
  const own={...other,actor_id:'A'};
  const once=ids(select({...actorA,impressions:[own]}));
  assert.equal(once[0],59);
  const repeat=Array.from({length:48},(_,i)=>({...own,created_at:i+1}));
  assert.deepEqual(ids(select({...actorA,impressions:repeat})),once);
  const impressionOnly=ids(select({viewerId:'B',impressions:[other]}));
  assert.ok(impressionOnly[0]===58||impressionOnly[0]===56);
  // Too many weak independent examples of the same term are capped.
  const weakMany=Array.from({length:48},(_,i)=>({...own,post_id:1000+i}));
  assert.equal(ids(select({...actorA,impressions:weakMany}))[0],59);
});

test('Japanese text and full-width normalization support content overlap, not a model',()=>{
  const p=[{id:1,created_at:100,body:'自然言語処理の日本語コーパスを共有'},
    {id:2,created_at:200,body:'遠方天体の観測メモ'}];
  assert.equal(rankFeed({posts:p,likes:[evidence('A',8,'日本語の自然言語処理コーパス')],viewerId:'A'})[0].id,1);
  assert.equal(rankFeed({posts:[{id:1,created_at:100,body:'ＡＢＣ retrieval'},{id:2,created_at:200,body:'astronomy'}],
    likes:[evidence('A',9,'abc retrieval')],viewerId:'A'})[0].id,1);
});

test('ranker respects candidate cap and page; emits no additional, duplicated or mutated row',()=>{
  const many=Array.from({length:RANK_LIMITS.candidates},(_,i)=>Object.freeze({id:i+1,body:'other notes',created_at:i}));
  const chosen=rankFeed({...actorA,posts:many,limit:999});
  assert.equal(chosen.length,RANK_LIMITS.page);
  assert.equal(new Set(ids(chosen)).size,RANK_LIMITS.page);
  assert.ok(chosen.every(p=>many.includes(p)));
  assert.equal(rankFeed({posts:many,limit:0}).length,0);
  assert.equal(rankFeed({posts:[],limit:20}).length,0);
});

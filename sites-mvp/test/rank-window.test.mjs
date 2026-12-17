import assert from 'node:assert/strict';
import test from 'node:test';
import {rankFeed} from '../worker/rank.mjs';
const id=rows=>rows.map(p=>p.id);
test('window mode emits each of the latest 200 once, cold start stays chronological',()=>{
 const posts=Array.from({length:220},(_,i)=>({id:String(i+1),seq:i+1,created_at:i+1,body:'forest birch'}));
 const ids=id(rankFeed({posts,windowMode:true,asOf:220,limit:220}));
 assert.deepEqual(ids,Array.from({length:200},(_,i)=>String(220-i)));
 assert.equal(rankFeed({posts,limit:220}).length,20);
 const args={posts,windowMode:true,asOf:220,limit:220,likes:[{post_id:'signal',body:'forest birch'}]};
 const ranked=id(rankFeed(args));
 assert.equal(new Set(ranked).size,200);
 assert.deepEqual(new Set(ranked),new Set(ids));
 assert.deepEqual(id(rankFeed(args)),ranked);
});
test('decay changes only window ranking and uses the supplied snapshot time',()=>{
 const h=3_600_000,start=10*h,end=start+240*h;
 const posts=[{id:'old',created_at:start,body:'forest birch cedar'},{id:'new',created_at:end,body:'forest'}];
 const likes=[{post_id:'signal',body:'forest birch cedar'}];
 const args={posts,likes,limit:2};
 assert.deepEqual(id(rankFeed({...args,windowMode:true,asOf:start})),['old','new']);
 assert.deepEqual(id(rankFeed({...args,windowMode:true,asOf:end})),['new','old']);
 for(const asOf of [undefined,NaN,-1,'not-a-clock']){
  assert.deepEqual(id(rankFeed({...args,windowMode:true,asOf})),['old','new']);
 }
 assert.deepEqual(id(rankFeed({...args,asOf:end})),['old','new']);
});

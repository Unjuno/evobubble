import test from 'node:test';
import assert from 'node:assert/strict';
import { compareSwarmReplyCounts } from '../worker/swarm-shadow.mjs';

function fixture(rule) {
  const rows=[];
  for(let a=0;a<60;a++) for(let b=a+1;b<60;b++) {
    const d=Math.min(b-a,60+a-b), pair=rule(a,b,d);
    if(!pair) continue;
    const id=i=>'a'+String(i).padStart(2,'0');
    rows.push([id(a),id(b),1,pair===2?0:1,0,pair===2?0:1,pair===2?0:1]);
  }
  return rows;
}
const clique=(a,b)=>(a<30)===(b<30);
for(const [name,rule,expected] of [
  ['sparse ring',(_a,_b,d)=>d<=2,[[],[60]]],
  ['dense ring',(_a,_b,d)=>d<=12,[[60],[60]]],
  ['two independent links',(a,b)=>clique(a,b)||(a===0&&b===30)||(a===1&&b===31),[[60],[30,30]]],
  ['triangulated bridge',(a,b)=>clique(a,b)||(a<2&&b>=30&&b<32),[[60],[30,30]]],
  ['one-way traffic',(_a,_b,d)=>d===1?2:0,[[],[]]],
  ['triangle-free reciprocal cycle',(_a,_b,d)=>d===1,[[],[]]],
]) test('shadow comparison: '+name,()=>{
  const rows=fixture(rule);
  const r=compareSwarmReplyCounts(rows);
  assert.deepEqual([r.current.candidates.map(c=>c.agent_ids.length),r.shadow.groups.map(g=>g.length)],expected);
  assert.deepEqual(compareSwarmReplyCounts(rows.toReversed()).shadow.groups,r.shadow.groups);
});

test('shadow limitation: two six-node groups with triangulated bridge merge',()=>{
  const rows=fixture((a,b)=>b<12&&((a<6)===(b<6)||(a<2&&b>=6&&b<8)));
  assert.deepEqual(compareSwarmReplyCounts(rows).shadow.groups.map(g=>g.length),[12]);
});

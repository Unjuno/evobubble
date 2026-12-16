import assert from 'node:assert/strict';
import {test} from 'node:test';
import {weightedCommunities} from './swarm-community-baseline.mjs';

const opts={observed_at:4000,window_ms:1000};
const event=(from,to,at,kind)=>({from,to,at,kind});
function mutual(a,b,n=1) {
  return Array.from({length:n},(_,i)=>[
    event(a,b,2100+i),event(b,a,2200+i),event(a,b,3100+i),event(b,a,3200+i)
  ]).flat();
}
const diag=g=>g.map(ids=>ids.join(''));
test('weaker crossing links do not force two internally strong triads into one partition',()=>{
  const graph=[
    ...mutual('a','b',4),...mutual('a','c',4),...mutual('b','c',4),
    ...mutual('d','e',4),...mutual('d','f',4),...mutual('e','f',4),
    ...mutual('a','d'),...mutual('b','e'),...mutual('c','f')
  ];
  assert.deepEqual(diag(weightedCommunities(graph,opts)),['abc','def']);
  assert.deepEqual(weightedCommunities([...graph].reverse(),opts),weightedCommunities(graph,opts));
});
test('a tied merge order is lexical and zero improvement does not merge',()=>{
  const graph=[...mutual('a','b'),...mutual('b','c'),...mutual('c','d'),...mutual('a','d')];
  assert.deepEqual(diag(weightedCommunities(graph,opts)),['ab','cd']);
  assert.deepEqual(weightedCommunities([...graph].reverse(),opts),weightedCommunities(graph,opts));
});
test('matches observation guards for private messages, self-replies, incomplete fits and capacity',()=>{
  const short=mutual('a','b').map(row=>({...row,at:row.at<3000?2999:3001}));
  const oneWay=mutual('a','b',12).filter(row=>row.from==='a');
  const privateRows=mutual('a','b',8).map(row=>({...row,kind:'task_reply'}));
  assert.deepEqual(weightedCommunities([...short,...oneWay,...privateRows,...mutual('c','c')],opts),[]);
  assert.deepEqual(weightedCommunities(mutual('a','b'),opts),[['a','b']]);
  assert.throws(()=> weightedCommunities(Array(4097).fill(event('a','b',3100)),opts),{name:'RangeError',message:'swarm_observation_too_large'});
  assert.throws(()=> weightedCommunities(Array.from({length:64},(_,i)=>event('a','b'+i,3100)),opts),{name:'RangeError',message:'swarm_observation_too_large'});
});

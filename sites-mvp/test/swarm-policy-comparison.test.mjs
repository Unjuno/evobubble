import assert from 'node:assert/strict';
import test from 'node:test';
import {detectSwarmCandidates} from '../worker/swarm-detector.mjs';

// Same labeled input corpus used for the historical and revised rule. The
// duplicate labeled scenarios are deliberate counterexamples, not user data.
const H=3_600_000,T=100*H;
const edge=(from,to,t)=>({from,to,at:Math.round(t*H),kind:'ordinary_reply'});
const links=(s,ts=[64,89],directed=false)=>s.split(' ').filter(Boolean).flatMap(([a,b],i)=>
  ts.flatMap(t=>[edge(a,b,t+i*.008),...(directed?[]:[edge(b,a,t+.11+i*.008)])]));
const clique=s=>[...s].flatMap((a,i)=>[...s.slice(i+1)].map(b=>a+b)).join(' ');
const C=(s,t,d)=>links(s.split(' ').map(clique).join(' '),t,d);
const J=(...xs)=>xs.flat();
const cases=[
  ['abc def',C('abc def')],
  ['abc def ghi',J(C('abc def ghi'),links('cd fg'))],
  ['abc def ghi jkl',J(C('abc def ghi jkl'),links('ad be'))],
  ['abc def',J(C('abc def'),links('ad be cf'))],
  ['abc cde fgh',C('abc cde fgh')],
  ['abcde fgh',J(links('ab bc cd de ae'),C('fgh'))],
  ['fgh',J(links('ab bc cd de ae'),C('fgh'))],
  ['abc def',J(C('abc',[64,89],true),C('def'))],
  ['def',J(C('abc',[64,89],true),C('def'))],
  ['abc def',J(C('abc',[72,80]),C('def'))],
  ['def',J(C('abc',[72,80]),C('def'))],
  ['def',J(C('abc',[75.83,76.17]),C('def'))],
  ['abc def',J(C('abc',[82,96]),C('def'))],
  ['def',J(C('abc',[82,96]),C('def'))],
  ['ab def',J(C('ab'),C('def'))],
  ['def',J(C('ab'),C('def'))],
  ['abc def',J(C('abd cef',[62,74]),C('abc def',[83,97]))],
  ['abc def',J(links('ab ac bc',[64,78],true),links('ba ca cb',[80,95],true),C('def'))],
];
const pairs=sets=>new Set(sets.flatMap(x=>clique(x).split(' ').filter(Boolean)));
export function score(detect){
  const counts={correct:0,falseRosters:0,missed:0,falsePairs:0};
  for(const [spec,events] of cases){
    const truth=spec.split(' '), found=detect(events,{observed_at:T}).candidates.map(g=>g.agent_ids.join(''));
    const correct=found.filter(g=>truth.includes(g)).length, actualPairs=pairs(truth);
    counts.correct+=correct;
    counts.falseRosters+=found.length-correct;
    counts.missed+=truth.length-correct;
    counts.falsePairs+=[...pairs(found)].filter(pair=>!actualPairs.has(pair)).length;
  }
  return counts;
}

test('the same 18 synthetic cases document the single-window recovery and false-roster tradeoff',()=>{
  assert.equal(cases.length,18);
  assert.equal(cases.reduce((n,[labels])=>n+labels.split(' ').length,0),34);
  assert.deepEqual(score(detectSwarmCandidates),{correct:27,falseRosters:9,missed:7,falsePairs:46});
});

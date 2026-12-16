import assert from 'node:assert/strict';
import {test} from 'node:test';
import {detectSwarmCandidates} from '../worker/swarm-detector.mjs';

const W = 1000, OBS = 4000, horizon = {observed_at:OBS, window_ms:W};
const edge = (from,to,at,kind) => ({from,to,at,...(kind === undefined ? {} : {kind})});
const persistentPair = (a,b) => [edge(a,b,OBS-2*W),edge(b,a,OBS-W-1),edge(a,b,OBS-W),edge(b,a,OBS-1)];
const stable = pairs => pairs.flatMap(([a,b]) => persistentPair(a,b));
const triangle = (a,b,c) => stable([[a,b],[b,c],[c,a]]);
const members = candidates => candidates.map(c=>c.agent_ids);

test('requires bilateral ordinary replies within each adjacent half-open window', () => {
  const edges = [
    ...triangle('a','b','c'),
    ...stable([['d','e']]),
    // Exact horizon upper bound is excluded; only one direction remains in window 2.
    ...persistentPair('f','g').map(e=>e.from==='g'&&e.at===OBS-1?{...e,at:OBS}:e),
    // Reversing direction between windows without mutual exchange does not qualify.
    edge('h','i',OBS-2*W),edge('i','h',OBS-W),
    ...persistentPair('j','k').filter(e=>e.at>=OBS-W),
    ...persistentPair('l','m').map(e=>({...e,kind:'task_reply'})),
    edge('n','n',OBS-W),edge('p','q',OBS-2*W-1),edge(null,'r',OBS-1),
  ];
  const result = detectSwarmCandidates(edges,horizon);
  assert.deepEqual(members(result.candidates), [['a','b','c'],['d','e']]);
  assert.deepEqual(result.metrics.ignored_events,{malformed:1,window:2,self:1,nonordinary:4});
  assert.equal(result.metrics.qualified_edge_count,4);
  assert.equal(result.metrics.candidate_count,2);
  assert.deepEqual(detectSwarmCandidates([...edges].reverse(),horizon),result);
  assert.ok(result.candidates.every(c => c.label && !c.label.includes(c.agent_ids.join(','))));
});

test('no directed-star group, no reciprocal-leaf inflation, and no merger through a bridge or shared hub', () => {
  const corpus = [
    ...triangle('a','b','c'), ...triangle('c','d','e'),
    ...triangle('f','g','h'),
    ...stable([['a','f'], ['a','i'], ['a','j']]),
    ...stable([['k','l'],['k','m'],['k','n']]),
    ...Array.from('pqr', x=>[edge('o',x,OBS-W),edge('o',x,OBS-2*W)]).flat(),
  ];
  const result = detectSwarmCandidates(corpus,horizon);
  assert.deepEqual(members(result.candidates), [['a','b','c'],['c','d','e'],['f','g','h']]);
  assert.equal(result.metrics.rejected_blocks.bridges,6);
});

test('threshold protects against weakly connected cohorts without rejecting a dense nonclique', () => {
  const ring = nodes => stable([...nodes].map((n,i) => [n,nodes[(i+1)%nodes.length]]));
  const {candidates,metrics}=detectSwarmCandidates([...ring('abcd'), ...ring('klmno')],horizon);
  assert.deepEqual(members(candidates), [['a','b','c','d']]);
  assert.equal(metrics.rejected_blocks.low_density,1);
});

test('duplicate rows cannot substitute for bilateral temporal evidence; labels do not drift', () => {
  const oneWindow = persistentPair('a','b').filter(e => e.at >= OBS-W);
  assert.deepEqual(detectSwarmCandidates([...oneWindow,...oneWindow,...oneWindow],horizon).candidates,[]);
  const old = detectSwarmCandidates(triangle('a','b','c'),horizon).candidates;
  const later = [...triangle('c','b','a'), ...triangle('c','b','a')]
    .map(e => ({...e,at:e.at+W,kind:'ordinary_reply'}));
  assert.deepEqual(detectSwarmCandidates(later,{...horizon,observed_at:OBS+W}).candidates,old);
});

test('input limits fail closed instead of interpreting a partial observation as inactivity', () => {
  for (const input of [null,{},{length:0}])
    assert.throws(() => detectSwarmCandidates(input,horizon),{name:'TypeError',message:'invalid_swarm_observation'});
  for (const invalid of [{observed_at:0,window_ms:1},{observed_at:5,window_ms:0},
      {observed_at:Infinity,window_ms:1000},{observed_at:OBS,window_ms:1.5}])
    assert.throws(() => detectSwarmCandidates([],invalid),{name:'TypeError',message:'invalid_swarm_observation'});
  const event = edge('valid_a','valid_b',OBS-1);
  assert.equal(detectSwarmCandidates(Array(4096).fill(event),horizon).metrics.usable_events,4096);
  assert.throws(() => detectSwarmCandidates(Array(4097).fill(event),horizon),
    {name:'RangeError',message:'swarm_observation_too_large'});
  const fiftyPlus = n=> Array.from({length:n},(_,i)=>edge('central','agent-'+i,OBS-1));
  assert.equal(detectSwarmCandidates(fiftyPlus(63),horizon).metrics.agent_count,64);
  assert.throws(() => detectSwarmCandidates(fiftyPlus(64),horizon),
    {name:'RangeError',message:'swarm_observation_too_large'});
});

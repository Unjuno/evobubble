import assert from 'node:assert/strict';
import {test} from 'node:test';
import {detectSwarmCandidates} from '../worker/swarm-detector.mjs';

const W = 1000, OBS = 4000, horizon = {observed_at:OBS, window_ms:2*W, min_span_ms:W/2};
const edge = (from,to,at,kind) => ({from,to,at,...(kind === undefined ? {} : {kind})});
const persistentPair = (a,b) => [edge(a,b,OBS-2*W),edge(b,a,OBS-W-1),edge(a,b,OBS-W),edge(b,a,OBS-1)];
const stable = pairs => pairs.flatMap(([a,b]) => persistentPair(a,b));
const triangle = (a,b,c) => stable([[a,b],[b,c],[c,a]]);
const members = candidates => candidates.map(c=>c.agent_ids);

test('requires sustained bilateral ordinary replies inside one half-open window', () => {
  const edges = [
    ...triangle('a','b','c'),
    ...stable([['d','e']]),
    // Exact horizon upper bound is excluded; one direction loses its second observation.
    ...persistentPair('f','g').map(e=>e.from==='g'&&e.at===OBS-1?{...e,at:OBS}:e),
    // One event per direction is not sustained reciprocal evidence.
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

test('permits reciprocal bridges as dyads without merging blocks or accepting a directed star', () => {
  const corpus = [
    ...triangle('a','b','c'), ...triangle('c','d','e'),
    ...triangle('f','g','h'),
    ...stable([['a','f'], ['a','i'], ['a','j']]),
    ...stable([['k','l'],['k','m'],['k','n']]),
    ...Array.from('pqr', x=>[edge('o',x,OBS-W),edge('o',x,OBS-2*W)]).flat(),
  ];
  const result = detectSwarmCandidates(corpus,horizon);
  assert.deepEqual(members(result.candidates), [['a','b','c'],['a','f'],['a','i'],['a','j'],['c','d','e'],['f','g','h'],['k','l'],['k','m'],['k','n']]);
  assert.equal(result.metrics.rejected_blocks.bridges,0);
  assert.equal(result.metrics.bridge_candidate_count,6);
});

test('threshold protects against weakly connected cohorts without rejecting a dense nonclique', () => {
  const ring = nodes => stable([...nodes].map((n,i) => [n,nodes[(i+1)%nodes.length]]));
  const {candidates,metrics}=detectSwarmCandidates([...ring('abcd'), ...ring('efghij'), ...ring('klmnopq')],horizon);
  assert.deepEqual(members(candidates), [['a','b','c','d'],['e','f','g','h','i','j']]);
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
  assert.equal(detectSwarmCandidates(Array(16_384).fill(event),horizon).metrics.usable_events,16_384);
  assert.throws(() => detectSwarmCandidates(Array(16_385).fill(event),horizon),
    {name:'RangeError',message:'swarm_observation_too_large'});
  const fiftyPlus = n=> Array.from({length:n},(_,i)=>edge('central','agent-'+i,OBS-1));
  assert.equal(detectSwarmCandidates(fiftyPlus(63),horizon).metrics.agent_count,64);
  assert.equal(detectSwarmCandidates(fiftyPlus(64),horizon).metrics.agent_count,65);
  assert.equal(detectSwarmCandidates(fiftyPlus(127),horizon).metrics.agent_count,128);
  assert.equal(detectSwarmCandidates(fiftyPlus(128),horizon).metrics.agent_count,129);
});

test('a short midpoint-straddling burst cannot mimic persistent reciprocal exchanges', () => {
  const m = OBS-W, short = [
    edge('a','b',m-20),edge('b','a',m-20),
    edge('a','b',m+20),edge('b','a',m+20)
  ];
  const oneLongDirection = [...short,edge('a','b',m-480)];
  const exact = [...oneLongDirection,edge('b','a',m+480)];
  const brief = detectSwarmCandidates(short,horizon);
  assert.deepEqual(brief.candidates,[]);
  assert.equal(brief.metrics.rejected_short_span_pairs,1);
  assert.deepEqual(detectSwarmCandidates(oneLongDirection,horizon).candidates,[]);
  assert.deepEqual(members(detectSwarmCandidates(exact,horizon).candidates),[['a','b']]);
  assert.equal(detectSwarmCandidates(exact,horizon).metrics.rejected_short_span_pairs,0);
});

test('candidate blocks match an exhaustive independent connectivity oracle for all five-actor graphs', () => {
  const ids = [...'abcde'], edges = ids.flatMap((a,i)=>ids.slice(i+1).map(b=>[a,b]));
  function expected(edges) {
    const whole = new Set(edges.map(([a,b]) => a+b));
    const paired = (a,b) => whole.has(a<b ? a+b : b+a);
    function connected(nodes) {
      const queue = [nodes[0]], reached = new Set(queue);
      for (let i=0;i<queue.length;i++) for (const n of nodes) {
        if (reached.has(n) || !paired(n,queue[i])) continue;
        reached.add(n); queue.push(n);
      }
      return reached.size===nodes.length;
    }
    // Enumerate vertex subsets. A valid maximal block stays connected if any
    // one vertex is removed. This does not depend on Tarjan or DFS low-links.
    const subsets = [];
    for (let code=1;code<1<<ids.length;code++) {
      const nodes = ids.filter((_,i)=>!!(code & (1<<i)));
      if (nodes.length<3) continue;
      if (nodes.every((_,i)=>connected(nodes.filter((_,j)=>j!==i)))) subsets.push(nodes);
    }
    const maximal = subsets.filter(s => !subsets.some(next => next.length>s.length && s.every(id=>next.includes(id))));
    const cohorts = maximal.filter(s=>5*edges.filter(e=>e.every(v=>s.includes(v))).length>=s.length*(s.length-1));
    for (const [a,b] of edges) if (!maximal.some(s=>s.includes(a)&&s.includes(b))) cohorts.push([a,b]);
    return cohorts.map(g=>g.join('')).sort();
  }
  for (let code=0;code<1<<edges.length;code++) {
    const graph = edges.filter((_,i)=>!!(code & (1<<i)));
    assert.deepEqual(members(detectSwarmCandidates(stable(graph),horizon).candidates).map(g=>g.join('')),
      expected(graph),'graph index '+code);
  }
});

test('large sparse blocks do not hide a dyad; only qualified oversized blocks are deferred', () => {
  const actors=Array.from({length:81},(_,i)=>'peer'+i.toString().padStart(2,'0'));
  const ring=actors.map((a,i)=>[a,actors[(i+1)%actors.length]]);
  const complete=actors.flatMap((a,i)=>actors.slice(i+1).map(b=>[a,b]));
  const fixture=pairs=>detectSwarmCandidates(stable([...pairs,['separate_a','separate_b']]),horizon);
  for (const [pairs,dense] of [[ring,false],[complete,true]]) {
    const {candidates,metrics}=fixture(pairs);
    assert.deepEqual(members(candidates),[['separate_a','separate_b']]);
    assert.equal(metrics.rejected_blocks.low_density,Number(!dense));
    assert.equal(metrics.rejected_blocks.roster_capacity,Number(dense));
  }
});

test('an iterative walk handles large sparse activity without hiding an independent group',()=>{
  const ids=Array.from({length:2048},(_,i)=>'node_'+i);
  const cycle=ids.map((name,i)=>[name,ids[(i+1)%ids.length]]);
  const x=detectSwarmCandidates(stable([...cycle,['separate_a','separate_b']]),horizon);
  assert.equal(x.metrics.agent_count,2050);
  assert.equal(x.metrics.rejected_blocks.low_density,1);
  assert.deepEqual(members(x.candidates),[['separate_a','separate_b']]);
});


test('default detection uses one 48-hour window and inclusive one-hour spans per direction',()=>{
  const hour=3_600_000, cutoff=2_000_000_000_000, begin=cutoff-48*hour;
  const evidence=(a,b,t,span)=>[edge(a,b,t),edge(b,a,t),edge(a,b,t+span),edge(b,a,t+span)];
  const events=[...evidence('a','b',begin,hour),...evidence('c','d',cutoff-2*hour,hour),
    ...evidence('e','f',cutoff-2*hour,hour-1),...evidence('g','h',begin-1,hour),
    ...evidence('i','j',cutoff-hour,hour)];
  const out=detectSwarmCandidates(events,{observed_at:cutoff});
  assert.deepEqual(members(out.candidates),[['a','b'],['c','d']]);
  assert.equal(out.metrics.ignored_events.window,4);
  assert.equal(out.metrics.rejected_short_span_pairs,3);
});

import { MVP_CAPACITY } from './capacity.mjs';

// Pure, deterministic candidate detection. An interaction is a trusted adapter's
// ordinary reply row, never a prompt or a signal from a private task. Repeat
// exactly this observation cut and input to reproduce the same candidate sets.
export const MVP_SWARM_LIMITS = Object.freeze({events:MVP_CAPACITY.swarmEvents,
  registryPage:MVP_CAPACITY.registryPage,freshMs:MVP_CAPACITY.swarmFreshMs,
  windowMs:MVP_CAPACITY.swarmWindowMs,minSpanMs:MVP_CAPACITY.swarmMinDirectionSpanMs,
  attemptMs:MVP_CAPACITY.swarmAttemptIntervalMs});
const ACTOR = /^[A-Za-z0-9_-]{1,64}$/;
const tooLarge = () => new RangeError('swarm_observation_too_large');
const actorId = id => typeof id === 'string' && ACTOR.test(id);
const lex = (a,b) => a < b ? -1 : a > b ? 1 : 0;

// Cosmetic label only. It is not a permission check or the registry's identity.
// IDs cannot contain the separator. FNV-1a over ASCII keeps it synchronous,
// independent of the runtime, and invariant to observation order or time.
function labelFor(ids) {
  let h = 0xcbf29ce484222325n;
  for (const c of ids.join('\0'))
    h = BigInt.asUintN(64, (h ^ BigInt(c.charCodeAt(0))) * 0x100000001b3n);
  return '交流グループ ' + h.toString(16).padStart(16,'0');
}

// Tarjan's edge stack yields maximal vertex-biconnected blocks, including
// isolated bridges as size-two blocks. A pair of cliques sharing one actor
// remains two groups rather than being merged by that articulation actor.
function graphBlocks(graph) {
  let order=0;
  const entered=new Map(), low=new Map(), edges=[], blocks=[];
  const grow=(frames,actor,parent)=>{
    entered.set(actor,++order);
    low.set(actor,order);
    frames.push({actor,parent,neighbors:graph.get(actor).values()});
  };
  for(const seed of graph.keys()) {
    if(entered.has(seed)) continue;
    const frames=[];
    grow(frames,seed,null);
    while(frames.length) {
      const {actor,parent,neighbors}=frames.at(-1);
      const edge=neighbors.next();
      if(edge.done) {
        frames.pop();
        if(parent===null) continue;
        low.set(parent,Math.min(low.get(parent),low.get(actor)));
        if(low.get(actor)>=entered.get(parent)) {
          const ids=new Set();
          let edgeCount=0,from,to;
          do {
            [from,to]=edges.pop();
            ids.add(from);ids.add(to);edgeCount++;
          } while(from!==parent||to!==actor);
          blocks.push({ids:[...ids].sort(lex),edgeCount});
        }
        continue;
      }
      const other=edge.value;
      if(other===parent) continue;
      if(!entered.has(other)) {
        edges.push([actor,other]);
        grow(frames,other,actor);
      } else if(entered.get(other)<entered.get(actor)) {
        edges.push([actor,other]);
        low.set(actor,Math.min(low.get(actor),entered.get(other)));
      }
    }
  }
  return blocks;
}

export function detectSwarmCandidates(interactions, options) {
  const {observed_at,window_ms=MVP_SWARM_LIMITS.windowMs,min_span_ms=MVP_SWARM_LIMITS.minSpanMs} = options ?? {};
  if (!Array.isArray(interactions) || !Number.isSafeInteger(observed_at) ||
      !Number.isSafeInteger(window_ms) || window_ms < 1 || window_ms > observed_at ||
      !Number.isSafeInteger(min_span_ms) || min_span_ms < 1 || min_span_ms >= window_ms)
    throw new TypeError('invalid_swarm_observation');
  if (interactions.length > MVP_SWARM_LIMITS.events) throw tooLarge();

  const start = observed_at - window_ms;
  const observed = new Set(), pairs = new Map();
  const ignored = {malformed:0,window:0,self:0,nonordinary:0};
  let usable = 0;
  for (const row of interactions) {
    if (!row || typeof row !== 'object' || !actorId(row.from) || !actorId(row.to) ||
        !Number.isSafeInteger(row.at)) { ignored.malformed++; continue; }
    if (row.kind !== undefined && row.kind !== 'ordinary_reply') { ignored.nonordinary++; continue; }
    if (row.at < start || row.at >= observed_at) { ignored.window++; continue; }
    if (row.from === row.to) { ignored.self++; continue; }

    observed.add(row.from); observed.add(row.to);
    usable++;
    const forward = row.from < row.to;
    const a = forward ? row.from : row.to, b = forward ? row.to : row.from;
    const key = a + '\0' + b;
    let pair = pairs.get(key);
    if (!pair) pairs.set(key,pair={a,b,times:[Infinity,Infinity,-Infinity,-Infinity]});
    // In one window, the extrema of each direction make duplicate rows irrelevant.
    const direction = forward ? 0 : 1;
    pair.times[direction] = Math.min(pair.times[direction],row.at);
    pair.times[2+direction] = Math.max(pair.times[2+direction],row.at);
  }

  return finishSwarmGraph(pairs, observed, ignored, usable, interactions.length, min_span_ms);
}

// Complete durable scans use the same graph rule without materializing two
// synthetic reply rows per direction or reapplying the legacy raw frame limit.
export function detectSwarmFromSpans(spans,{observed_at}={}) {
  const window=MVP_SWARM_LIMITS.windowMs, min=MVP_SWARM_LIMITS.minSpanMs;
  if(!Array.isArray(spans)||!Number.isSafeInteger(observed_at)||observed_at<window)
    throw new TypeError('invalid_swarm_snapshot');
  const pairs=new Map(), observed=new Set(), first=observed_at-window;
  for(const {from,to,first:lo,last:hi} of spans){
    if(!actorId(from)||!actorId(to)||from===to||!Number.isSafeInteger(lo)||!Number.isSafeInteger(hi)||
      lo<first||lo>hi||hi>=observed_at)throw new TypeError('invalid_swarm_snapshot');
    observed.add(from);observed.add(to);
    const direction=Number(from>to), [a,b]=direction?[to,from]:[from,to], key=a+'\0'+b;
    let pair=pairs.get(key);
    if(!pair)pairs.set(key,pair={a,b,times:[Infinity,Infinity,-Infinity,-Infinity]});
    if(Number.isFinite(pair.times[direction]))throw new TypeError('invalid_swarm_snapshot');
    pair.times[direction]=lo;pair.times[direction+2]=hi;
  }
  return finishSwarmGraph(pairs,observed,{malformed:0,window:0,self:0,nonordinary:0},spans.length,spans.length,min);
}


export function collectSwarmReplyCounts(interactions) {
  const groups=new Map();
  for(const {from,to} of interactions){
    const dir=Number(from>to), [a,b]=dir?[to,from]:[from,to], key=JSON.stringify([a,b]);
    const row=groups.get(key);
    if(!row) groups.set(key,[a,b,1-dir,dir,dir,dir,0]);
    else{
      row[2+dir]=Math.min(2,row[2+dir]+1);
      row[6]=Math.min(3,row[6]+Number(row[5]!==dir));row[5]=dir;
    }
  }
  return [...groups.values()];
}
export function detectSwarmReplyCounts(rows) {
  const pairs=new Map(), observed=new Set();
  for(const [a,b,ab,ba,first,last,switches] of rows){
    if(!actorId(a)||!actorId(b)||a>=b||
      ![ab,ba].every(n=>Number.isInteger(n)&&n>=0&&n<=2)||ab+ba<1||
      ![first,last].every(n=>n===0||n===1)||
      !Number.isInteger(switches)||switches<0||switches>3)throw new TypeError('invalid_swarm_snapshot');
    const key=a+'\0'+b;
    if(pairs.has(key))throw new TypeError('invalid_swarm_snapshot');
    pairs.set(key,{a,b,counts:[ab,ba],switches});observed.add(a);observed.add(b);
  }
  return finishSwarmGraph(pairs,observed,{malformed:0,window:0,self:0,nonordinary:0},rows.length,rows.length,0,true);
}

function finishSwarmGraph(pairs,observed,ignored,usable,frameLength,min_span_ms,countsMode=false) {
  const graph = new Map();
  function add(a,b) {
    if (!graph.has(a)) graph.set(a,new Set());
    graph.get(a).add(b);
  }
  let qualified = 0, shortSpan = 0;
  const repeated=new Set();
  for (const {a,b,times,counts,switches} of pairs.values()) {
    if(countsMode){
      if(counts.some(n=>n<1))continue;
      if(counts.every(n=>n>=2)&&switches>=3)repeated.add(a+'\0'+b);
      add(a,b);add(b,a);qualified++;continue;
    }
    if (!times.every(Number.isFinite)) continue;
    if (times[2]-times[0] < min_span_ms || times[3]-times[1] < min_span_ms) {
      shortSpan++; continue;
    }
    add(a,b); add(b,a); qualified++;
  }

  const blocks = graphBlocks(graph), rejected = {bridges:0,low_density:0}, candidates = [];
  let bridgeCandidates=0;
  for (const {ids,edgeCount} of blocks) {
    const n = ids.length;
    if(countsMode&&n===2&&!repeated.has(ids.join('\0'))){rejected.bridges++;continue;}
    if (n === 2 && ids.some(id => graph.get(id).size > 1)) bridgeCandidates++;
    // A qualifying bridge may form a dyad without merging the blocks it connects.
    // At least 40% of possible bilateral pairs. Compare integral counts.
    if (n >= 3 && 5*edgeCount < n*(n-1)) { rejected.low_density++; continue; }
    candidates.push({label:labelFor(ids),agent_ids:ids});
  }
  candidates.sort((a,b) => lex(a.agent_ids.join('\0'),b.agent_ids.join('\0')));
  return {candidates, metrics:{
    event_count:frameLength, usable_events:usable, ignored_events:ignored,
    agent_count:observed.size, qualified_edge_count:qualified, rejected_short_span_pairs:shortSpan, block_count:blocks.length,
    rejected_blocks:rejected, bridge_candidate_count:bridgeCandidates, candidate_count:candidates.length
  }};
}

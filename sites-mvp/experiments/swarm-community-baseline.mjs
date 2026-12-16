// Synthetic experiment only; never import into the operator or deployable Worker.
// Weighted Newman-Girvan modularity, deterministic greedy agglomeration at
// resolution 1. See doi:10.1103/PhysRevE.70.066111 and doi:10.1103/PhysRevE.70.056131.
const MAX_EVENTS=4096, MAX_ACTORS=64;
const ID=/^[A-Za-z0-9_-]{1,64}$/;
const actor = id => typeof id==='string' && ID.test(id);
const tooLarge = () => new RangeError('swarm_observation_too_large');
const validObservation = (items,end,w) => Array.isArray(items) && Number.isSafeInteger(end) &&
  Number.isSafeInteger(w) && w>=1 && w<=Math.floor(end/2);

function evidence(items, end, w) {
  if (!validObservation(items,end,w)) throw new TypeError('invalid_swarm_observation');
  if (items.length>MAX_EVENTS) throw tooLarge();
  const start=end-2*w, cut=end-w, observed=new Set(), pairs=new Map();
  for(const row of items) {
    if (!row || typeof row!=='object' || !actor(row.from) || !actor(row.to) ||
        row.from===row.to || !Number.isSafeInteger(row.at) || row.at<start || row.at>=end ||
        (row.kind!==undefined && row.kind!=='ordinary_reply')) continue;
    observed.add(row.from); observed.add(row.to);
    if(observed.size>MAX_ACTORS) throw tooLarge();
    const forward=row.from<row.to, a=forward?row.from:row.to, b=forward?row.to:row.from;
    const key=a+'\0'+b, recent=row.at>=cut, slot=(recent?2:0)+(forward?0:1);
    let p=pairs.get(key);
    if(!p) pairs.set(key,p={a,b,times:[Infinity,Infinity,-Infinity,-Infinity],counts:[0,0,0,0]});
    p.counts[slot]++;
    p.times[slot]=recent?Math.max(p.times[slot],row.at):Math.min(p.times[slot],row.at);
  }
  const links=[];
  for (const {a,b,counts,times} of pairs.values()) {
    const weight=Math.min(...counts), gap=Math.floor(w/2);
    if(weight>0 && times[2]-times[0]>=gap && times[3]-times[1]>=gap)
      links.push({a,b,weight});
  }
  return links;
}

export function weightedCommunities(interactions,{observed_at,window_ms=86_400_000}={}) {
  const links=evidence(interactions,observed_at,window_ms);
  const ids=[...new Set(links.flatMap(({a,b})=>[a,b]))].sort(), n=ids.length;
  const byId=new Map(ids.map((id,i)=>[id,i]));
  const groups=ids.map(id=>[id]), degree=new Int32Array(n), weights=new Int32Array(n*n);
  let total=0;
  for(const {a,b,weight} of links) {
    const i=byId.get(a), j=byId.get(b);
    weights[i*n+j]=weights[j*n+i]=weight;
    degree[i]+=weight; degree[j]+=weight; total+=weight;
  }
  for (;;) {
    let maxGain=0, winner=-1, loser=-1;
    for(let i=0;i<n;i++) if(groups[i]) {
      for(let j=i+1;j<n;j++) if(groups[j] && weights[i*n+j]>0) {
        // Scale delta-Q by 2M^2 to compare exact integer numerators.
        const gain=2*total*weights[i*n+j]-degree[i]*degree[j];
        if(gain>maxGain){ maxGain=gain; winner=i; loser=j; }
      }
    }
    if(winner<0) break;
    groups[winner].push(...groups[loser]); groups[loser]=null;
    degree[winner]+=degree[loser];
    for(let k=0;k<n;k++) if(k!==winner && groups[k])
      weights[winner*n+k]=weights[k*n+winner]=weights[winner*n+k]+weights[loser*n+k];
  }
  return groups.filter(g=>g?.length>1).map(g=>g.sort());
}

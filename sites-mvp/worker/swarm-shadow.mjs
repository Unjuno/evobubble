// Offline-only comparison, not a source of routable groups.
import { detectSwarmReplyCounts } from './swarm-detector.mjs';

export function compareSwarmReplyCounts(rows) {
  const current = detectSwarmReplyCounts(rows);
  const graph = new Map();
  const add = (a,b) => {
    if (!graph.has(a)) graph.set(a,new Set());
    graph.get(a).add(b);
  };
  for (const [a,b,ab,ba] of rows) if (ab && ba) { add(a,b); add(b,a); }
  const supported = new Map([...graph.keys()].map(a=>[a,new Set()]));
  let inspectedNeighbors=0, supportedEdges=0;
  for (const [a,neighbors] of graph) for (const b of neighbors) {
    if (a >= b) continue;
    const other=graph.get(b);
    const [small,large]=neighbors.size<=other.size?[neighbors,other]:[other,neighbors];
    const need=Math.max(1,Math.ceil(small.size/8));
    let common=0;
    for (const c of small) {
      inspectedNeighbors++;
      if (large.has(c) && ++common>=need) break;
    }
    if (common<need) continue;
    supported.get(a).add(b); supported.get(b).add(a); supportedEdges++;
  }
  const visited=new Set(), groups=[];
  for (const start of graph.keys()) {
    if (visited.has(start)) continue;
    const group=[start]; visited.add(start);
    for (let i=0;i<group.length;i++) for (const b of supported.get(group[i])) {
      if (!visited.has(b)) { visited.add(b); group.push(b); }
    }
    if (group.length>=3) groups.push(group.sort());
  }
  groups.sort((a,b)=>a[0]<b[0]?-1:1);
  return {current,shadow:{groups,supportedEdges,inspectedNeighbors}};
}

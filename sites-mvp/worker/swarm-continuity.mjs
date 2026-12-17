import { MVP_CAPACITY } from './capacity.mjs';

// Pure continuity plan for a complete trusted detector snapshot. A plan is not
// a classifier, a transaction, or a public API. Apply inside the operator's
// serialized write and keep its observation watermark even for an empty tick.
const CONTINUITY_TTL = MVP_CAPACITY.swarmFreshMs;
const CONTINUITY_LIMIT = 4096;
const compare = (a,b) => a < b ? -1 : a > b ? 1 : 0;
const ms = n => Number.isSafeInteger(n) && n >= 0;
function invalid() { throw new TypeError('invalid_swarm_snapshot'); }
function members(input, active = true) {
  if (!Array.isArray(input) || input.length > MVP_CAPACITY.swarmMembers || (active && input.length < 2)) invalid();
  const sorted = [...input];
  if (!sorted.every(id => typeof id === 'string' && id.length === 42) ||
      new Set(sorted).size !== sorted.length) invalid();
  return sorted.sort(compare);
}

export function planSwarmContinuity({observed_at,current,candidates}) {
  if (!ms(observed_at) || !Array.isArray(current) || !Array.isArray(candidates) ||
      current.length > CONTINUITY_LIMIT) invalid();
  const ids = new Set();
  let watermark = -1;
  const prior = Array.from(current, row => {
    const {swarm_id,revision,label,updated_at,active,agent_ids} = row ?? {};
    if (typeof swarm_id !== 'string' || !/^[0-9a-f]{32}$/.test(swarm_id) || ids.has(swarm_id) ||
        !Number.isSafeInteger(revision) || revision < 1 || typeof label !== 'string' || !label.trim() ||
        !ms(updated_at) || (active !== 0 && active !== 1)) invalid();
    ids.add(swarm_id);
    watermark = Math.max(watermark,updated_at);
    return {...row, agent_ids:members(agent_ids,active === 1)};
  }).filter(row => row.active === 1).sort((a,b) => compare(a.swarm_id,b.swarm_id));

  const seen = new Set();
  const next = Array.from(candidates, item => {
    const {label,agent_ids} = item ?? {};
    if (typeof label !== 'string' || !label.trim() || [...label].length > 80 ||
        !label.isWellFormed() || /[\u0000-\u001f\u007f]/u.test(label)) invalid();
    const sorted = members(agent_ids);
    const key = JSON.stringify(sorted);
    if (seen.has(key)) invalid();
    seen.add(key);
    return {label:label.trim(),agent_ids:sorted,key};
  }).sort((a,b) => compare(a.key,b.key));

  const plan = {observed_at,creates:[],updates:[],retirements:[]};
  if (observed_at <= watermark) return plan;

  // Compare only candidates that actually share a member with this roster.
  // The observer owns the snapshot's resource limits; don't repeat a cohort
  // count here that can reject a complete otherwise-valid observation.
  const byMember = new Map();
  for (const candidate of next) {
    for (const id of candidate.agent_ids) {
      let matches = byMember.get(id);
      if (!matches) byMember.set(id,matches = []);
      matches.push(candidate);
    }
  }
  const edges=[];
  for (const before of prior) {
    const overlaps = new Map();
    for (const id of before.agent_ids) {
      for (const candidate of byMember.get(id) ?? []) {
        overlaps.set(candidate,(overlaps.get(candidate) ?? 0) + 1);
      }
    }
    for (const [candidate,shared] of overlaps) {
      const union = before.agent_ids.length + candidate.agent_ids.length - shared;
      // At least two shared agents and Jaccard >= 1/2. Compare integer fractions
      // instead of floats, and do not use display labels as identity evidence.
      if (shared >= 2 && 2*shared >= union) edges.push({before,candidate,shared,union});
    }
  }
  edges.sort((a,b) => b.shared*a.union - a.shared*b.union || b.shared-a.shared ||
    compare(a.before.swarm_id,b.before.swarm_id) || compare(a.candidate.key,b.candidate.key));

  const retained = new Set(), claimed = new Set(), superseded = new Set();
  const observation = ({label,agent_ids}) => ({label,agent_ids,observed_at});
  for (const {before,candidate} of edges) {
    superseded.add(before.swarm_id);
    if (retained.has(before.swarm_id) || claimed.has(candidate.key)) continue;
    retained.add(before.swarm_id);
    claimed.add(candidate.key);
    plan.updates.push({...observation(candidate),swarm_id:before.swarm_id,revision:before.revision});
  }
  for (const candidate of next) {
    if (!claimed.has(candidate.key)) plan.creates.push(observation(candidate));
  }
  for (const before of prior) {
    if (!retained.has(before.swarm_id) && (superseded.has(before.swarm_id) ||
        observed_at-before.updated_at >= CONTINUITY_TTL)) {
      plan.retirements.push({swarm_id:before.swarm_id,revision:before.revision,observed_at,active:false});
    }
  }
  return plan;
}

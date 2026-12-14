"""Pure distributed-selection reference; no transport or live policy activation.

Caller must guarantee disjoint, complete shards from one consistent logical
snapshot and a common policy/time. Scores are computed using existing policies.
"""
from dataclasses import dataclass
from heapq import nsmallest
from math import isfinite
from evobubble.policies import Policy

@dataclass(frozen=True)
class ShardSummary:
    shard_id: str
    snapshot: str
    policy: Policy
    eligible: int
    top: tuple[tuple[str,float], ...]

def capacity_bound(policy):
    # All registered policies have capacity bounded by this value.
    return policy.capacity if policy.adaptive_fraction is None else policy.max_capacity

def ordering(item):
    agent,score=item
    return (-score,agent)

def summarize_shard(shard_id,snapshot,candidates,policy):
    if not isinstance(shard_id,str) or not shard_id or not isinstance(snapshot,str) or not snapshot:
        raise ValueError('missing shard or snapshot')
    seen=set();eligible=0
    def scored():
        nonlocal eligible
        for agent,ev in candidates:
            if not isinstance(agent,str) or not agent or agent in seen:
                raise ValueError('duplicate or invalid local identity')
            seen.add(agent)
            score,reason=policy.rank(ev)
            if not isfinite(score):raise ValueError('invalid score')
            if reason=='eligible':
                eligible+=1
                yield agent,score
    top=tuple(nsmallest(capacity_bound(policy),scored(),key=ordering))
    return ShardSummary(shard_id,snapshot,policy,eligible,top)

def merge(summaries,policy,snapshot,expected_shards):
    expected=set(expected_shards)
    got=set();seen=set();eligible=0;entries=[]
    bound=capacity_bound(policy)
    for s in summaries:
        if s.shard_id in got or s.shard_id not in expected or s.snapshot!=snapshot or s.policy!=policy:
            raise ValueError('inconsistent shard summary')
        if type(s.eligible) is not int or s.eligible<0 or len(s.top)!=min(s.eligible,bound):
            raise ValueError('inconsistent eligible count')
        if tuple(sorted(s.top,key=ordering))!=s.top:
            raise ValueError('unsorted summary')
        for agent,score in s.top:
            if agent in seen or not isinstance(agent,str) or not agent or not isfinite(score) or score<policy.floor:
                raise ValueError('invalid or duplicate candidate')
            seen.add(agent);entries.append((agent,score))
        eligible+=s.eligible;got.add(s.shard_id)
    if got!=expected:raise ValueError('incomplete shard set')
    size=min(eligible,policy.capacity_for(eligible))
    if not 0<=size<=bound:raise ValueError('capacity contract')
    return {'eligible':eligible,'members':tuple(a for a,_ in nsmallest(size,entries,key=ordering)),
            'transmitted_candidates':len(entries),'capacity':policy.capacity_for(eligible)}

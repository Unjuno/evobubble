"""Pure, replaceable policy functions; no database or network authority."""
from dataclasses import dataclass, replace
from math import exp, sqrt, ceil
from heapq import nsmallest

@dataclass(frozen=True)
class Evidence:
    successes: float
    total: float
    count: int

@dataclass(frozen=True)
class Policy:
    name: str
    revision: int
    mode: str
    min_count: int = 6
    floor: float = .30
    capacity: int = 6
    half_life_hours: float = 24 * 7
    adaptive_fraction: float | None = None
    max_capacity: int = 24
    def capacity_for(self, eligible: int) -> int:
        if self.adaptive_fraction is None:
            return self.capacity
        # Split/merge research starts with an elastic domain-level group.
        return min(self.max_capacity, max(self.capacity, ceil(eligible * self.adaptive_fraction)))
    # Confidence heuristic for weighted evidence, not an exact CI.
    def rank(self, e: Evidence) -> tuple[float, str]:
        if e.count < self.min_count or e.total < self.min_count / 2:
            return 0., 'insufficient_recent_evidence'
        mean = e.successes / e.total
        if self.mode == 'wilson':
            z = 1.96
            n = e.total
            score = (mean + z*z/(2*n) - z*sqrt(mean*(1-mean)/n + z*z/(4*n*n)))/(1+z*z/n)
        else:
            score = mean
        return score, 'eligible' if score >= self.floor else 'below_threshold'

POLICIES = {
    'mean@1': Policy('mean',1,'mean'),
    'wilson@1': Policy('wilson',1,'wilson'),
    'elastic_wilson@1': Policy('elastic_wilson',1,'wilson', adaptive_fraction=.6),
}
DEFAULT_POLICY = 'wilson@1'

def aggregate(rows, now, policy: Policy) -> Evidence:
    total = successes = 0.
    for correct, at in rows:
        weight = exp(-max(0., now-at)*0.6931471805599453/(policy.half_life_hours*3600))
        total += weight
        successes += weight*correct
    return Evidence(successes,total,len(rows))

# The experimental ranking is deliberately excluded from POLICIES and
# cannot be activated by the live set-policy command.
DUAL_WILSON_SHADOW = 'dual_wilson_shadow@1'
DUAL_SHORT = replace(POLICIES['wilson@1'],half_life_hours=72)
SHADOW_KEYS = (*POLICIES,DUAL_WILSON_SHADOW)

def dual_wilson_shadow(long_candidates,short_candidates):
    """Fixed seven-day eligibility, adaptive ranking only; no state changes.

    This is the independently confirmed *synthetic* candidate. It is not an
    authorized live membership policy or a calibrated confidence interval.
    """
    long=dict(long_candidates);short=dict(short_candidates)
    if long.keys()!=short.keys():
        raise ValueError('inconsistent candidate pools')
    gate=POLICIES['wilson@1']
    ranked=select(long_candidates,gate)
    for row in ranked:
        a=row['agent'];s=short[a];l=long[a]
        eligible=row['reason'] in ('eligible','capacity')
        recent=(s.successes+3)/(s.total+6)
        long_mean=(l.successes+3)/(l.total+6)
        switched=s.total>=6 and abs(recent-long_mean)>=.10
        row['member']=False
        row['reason']='eligible' if eligible else row['reason']
        row['rank_timescale_hours']=72 if switched else 168
        if switched and eligible:
            row['score']=DUAL_SHORT.rank(s)[0]
        row['score_kind']='dual_timescale_wilson_shadow_heuristic'
    ranked.sort(key=lambda x:(-x['score'],x['agent']))
    remaining=gate.capacity
    for row in ranked:
        if row['reason']!='eligible':continue
        if remaining:
            row['member']=True
            remaining-=1
        else:row['reason']='capacity'
    return ranked

# Membership changes do not delete accounts or feedback. Current membership
# does govern access to community-only knowledge.
def rank_row(agent,ev,policy,score,reason):
    return {'agent':agent,'score':score,'score_kind':'weighted_wilson_heuristic' if policy.mode=='wilson' else 'weighted_mean',
            'observed_weighted_accuracy':ev.successes/ev.total if ev.total>0 else None,
            'reason':reason,'evidence_count':ev.count,'effective_weight':ev.total}

def select(candidates, policy):
    ranked = []
    for agent, ev in candidates:
        score, reason = policy.rank(ev)
        ranked.append(rank_row(agent,ev,policy,score,reason))
    ranked.sort(key=lambda x:(-x['score'],x['agent']))
    capacity = policy.capacity_for(sum(row['reason']=='eligible' for row in ranked))
    taken = 0
    for row in ranked:
        row['member'] = row['reason']=='eligible' and taken<capacity
        if row['member']:
            taken += 1
        elif row['reason']=='eligible':
            row['reason']='capacity'
    return ranked

def compact_selection(candidates,policy,own=None,signatures=None):
    """Same top-K total order; no full rank table. Optional legacy replay guard.

    Returns only counts, member IDs and the requesting account's rank row.
    No change to thresholds, scores or tie-breaks.
    """
    eligible=[];row=None;replay=False;max_tol=0.
    for agent,ev in candidates:
        score,reason=policy.rank(ev)
        if agent==own:row=rank_row(agent,ev,policy,score,reason)
        if reason=='eligible':eligible.append((-score,agent))
        if signatures is not None:
            tol=1e-10+1e-12*ev.count
            max_tol=max(max_tol,tol)
            if ev.count>=policy.min_count and abs(ev.total-policy.min_count/2)<=tol*max(1.,ev.total):
                replay=True
            if ev.count>=policy.min_count and ev.total>=policy.min_count/2 and abs(score-policy.floor)<=tol:
                replay=True
    capacity=policy.capacity_for(len(eligible))
    top=nsmallest(capacity,eligible)
    members=tuple(a for _,a in top);member_set=set(members)
    if signatures is not None and top and len(top)<len(eligible):
        boundary=top[-1][0]
        near=[a for score,a in eligible if abs(score-boundary)<=2*max_tol]
        if any(a not in member_set for a in near) and len({signatures[a] for a in near})>1:
            replay=True
    if row is not None:
        row['member']=own in member_set
        if row['reason']=='eligible' and not row['member']:row['reason']='capacity'
    return {'eligible':len(eligible),'capacity':capacity,'members':members,'own':row},replay

# Ranking sees only the bounded, already-authorized and verified candidates.
def recent_feed(rows, limit):
    return list(rows[:limit])

def diverse_feed(rows, limit):
    # Stable round-robin by occurrence number within author. Each row visited
    # once, preserving exactly the order of the old repeated-pass policy.
    counts={};rounds=[]
    for row in rows:
        author=row['agent'];rank=counts.get(author,0);counts[author]=rank+1
        if rank>=limit:continue
        if rank==len(rounds):rounds.append([])
        rounds[rank].append(row)
    result=[]
    for bucket in rounds:
        result.extend(bucket[:limit-len(result)])
        if len(result)==limit:break
    return result

FEED_POLICIES={'recent@1':recent_feed,'diverse_source@1':diverse_feed}
DEFAULT_FEED_POLICY='diverse_source@1'

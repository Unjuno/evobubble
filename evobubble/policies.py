"""Pure, replaceable policy functions; no database or network authority."""
from dataclasses import dataclass
from math import exp, sqrt, ceil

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

# Membership changes do not delete accounts or feedback. Current membership
# does govern access to community-only knowledge.
def select(candidates, policy):
    ranked = []
    for agent, ev in candidates:
        score, reason = policy.rank(ev)
        ranked.append({'agent':agent,'score':score,'score_kind':'weighted_wilson_heuristic' if policy.mode=='wilson' else 'weighted_mean',
                       'observed_weighted_accuracy':ev.successes/ev.total if ev.total>0 else None,
                       'reason':reason,'evidence_count':ev.count,'effective_weight':ev.total})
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

# Ranking sees only the bounded, already-authorized and verified candidates.
def recent_feed(rows, limit):
    return list(rows[:limit])

def diverse_feed(rows, limit):
    # Each pass takes at most one item per author, preserving recency within a pass.
    result=[]; remaining=list(rows)
    while remaining and len(result)<limit:
        seen=set(); rest=[]
        for r in remaining:
            if len(result)>=limit: break
            if r['agent'] in seen: rest.append(r)
            else: seen.add(r['agent']);result.append(r)
        remaining=rest
    return result

FEED_POLICIES={'recent@1':recent_feed,'diverse_source@1':diverse_feed}
DEFAULT_FEED_POLICY='diverse_source@1'

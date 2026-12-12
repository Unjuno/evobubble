"""Bounded exact 0/1 knapsack assessment and verification.

Inputs are inert integer data. No user-supplied execution, network, or model.
Each item is usable at most once; indices in a witness are zero-based.
"""
from itertools import combinations

MAX_ITEMS = 12
MAX_WEIGHT = 25
MAX_VALUE = 100
MAX_CAPACITY = 120


def _int(value,lo,hi):
    if type(value) is not int or not lo<=value<=hi:
        raise ValueError('invalid_integer')
    return value


def problem(weights,values,capacity):
    if not isinstance(weights,(list,tuple)) or not isinstance(values,(list,tuple)):
        raise ValueError('invalid_items')
    if not 2<=len(weights)<=MAX_ITEMS or len(values)!=len(weights):
        raise ValueError('invalid_item_count')
    w=tuple(_int(v,1,MAX_WEIGHT) for v in weights)
    v=tuple(_int(x,1,MAX_VALUE) for x in values)
    return w,v,_int(capacity,1,MAX_CAPACITY)


def optimum_dp(weights,values,capacity):
    w,v,c=problem(weights,values,capacity)
    best=[0]*(c+1)
    for weight,value in zip(w,v):
        # Descending capacities ensure this item is used at most once.
        for b in range(c,weight-1,-1):
            best[b]=max(best[b],best[b-weight]+value)
    return best[c]


def optimum_enumerate(weights,values,capacity):
    """Independent exact oracle, bounded to at most 4096 subsets."""
    w,v,c=problem(weights,values,capacity)
    best=0
    for size in range(1,len(w)+1):
        for subset in combinations(range(len(w)),size):
            if sum(w[i] for i in subset)<=c:
                best=max(best,sum(v[i] for i in subset))
    return best


def witness(weights,values,capacity,chosen):
    w,v,c=problem(weights,values,capacity)
    if not isinstance(chosen,(list,tuple)) or len(chosen)>len(w):
        raise ValueError('invalid_witness')
    indices=tuple(sorted(_int(i,0,len(w)-1) for i in chosen))
    if len(indices)!=len(set(indices)):
        raise ValueError('duplicate_item')
    return indices,sum(w[i] for i in indices),sum(v[i] for i in indices)


def make_problem(rng):
    """rng must implement randrange; caller owns the randomness."""
    n=rng.randrange(8,MAX_ITEMS+1)
    weights=[rng.randrange(1,MAX_WEIGHT+1) for _ in range(n)]
    values=[rng.randrange(1,MAX_VALUE+1) for _ in range(n)]
    capacity=max(1,min(MAX_CAPACITY,sum(weights)//2))
    return {'weights':weights,'values':values,'capacity':capacity}


def question(p):
    w,v,c=problem(p['weights'],p['values'],p['capacity'])
    return ('0/1 knapsack: choose each item at most once. '
            f'Weights={list(w)}, values={list(v)}, capacity={c}. '
            'Return the maximum attainable total value as an integer.')

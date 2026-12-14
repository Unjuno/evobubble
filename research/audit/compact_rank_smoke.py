"""Local pure-function comparison; not a population of connected agents."""
import json
import platform
import random
import statistics
import time
import tracemalloc
from evobubble.policies import Evidence,POLICIES,select,compact_selection
from evobubble.evidence import borderline

def measure():
    result=[]
    for n in (1000,10000,100000):
        rng=random.Random(20261214+n)
        rows=[]
        for i in range(n):
            count=rng.randrange(1,100)
            total=rng.uniform(0,count)
            rows.append((f'a{i:06d}',Evidence(total*rng.random(),total,count)))
        signatures={a:(a,ev) for a,ev in rows}
        own=rows[n//2][0]
        policy=POLICIES['wilson@1']
        def full():
            ranks=select(rows,policy)
            return ({'eligible':sum(x['reason'] in ('eligible','capacity') for x in ranks),
                     'capacity':policy.capacity,
                     'members':tuple(x['agent'] for x in ranks if x['member']),
                     'own':next(x for x in ranks if x['agent']==own)},
                    borderline(rows,ranks,signatures,policy))
        def compact():return compact_selection(rows,policy,own,signatures)
        assert full()==compact()
        times={'full':[],'compact':[]}
        for i in range(3):
            for name,fn in ((('full',full),('compact',compact)) if i%2==0 else (('compact',compact),('full',full))):
                t=time.perf_counter()
                value=fn()
                times[name].append((time.perf_counter()-t)*1000)
                del value
        peak={}
        for name,fn in (('full',full),('compact',compact)):
            tracemalloc.start()
            value=fn()
            peak[name]=tracemalloc.get_traced_memory()[1]
            tracemalloc.stop()
            del value
        result.append({'generated_candidates':n,'policy':'wilson@1','exact_match':True,
            'samples_ms':times,'median_ms':{k:statistics.median(v) for k,v in times.items()},
            'peak_extra_traced_bytes':peak})
    return {'python':platform.python_version(),'cases':result,
            'limits':'One process; preconstructed evidence/signatures excluded from traced memory, not process RSS. No DB, network or raw replay execution; compare the same decision and replay flag.'}
if __name__=='__main__':print(json.dumps(measure(),indent=2))

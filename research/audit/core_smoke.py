"""Bounded local performance smoke: generated records, no model or network.

Not a service-level benchmark. Direct fixture insertion intentionally excludes
data creation cost; the purpose is measuring reads as history grows.
"""
import concurrent.futures
import json
import math
import os
import platform
import statistics
import tempfile
import time
from pathlib import Path
from evobubble.core import Core, DOMAINS
from evobubble.storage import verify_db

ACCOUNT_COUNT=64
HISTORY_PER_DOMAIN=(8,128,512)
REQUEST_PAIRS=32
WORKERS=(1,4)

def measure():
    report={'python':platform.python_version(),'platform':platform.platform(),
            'logical_cpus':os.cpu_count(),'accounts':ACCOUNT_COUNT,
            'request_pairs_per_condition':REQUEST_PAIRS,'conditions':[]}
    now=time.time()
    for size in HISTORY_PER_DOMAIN:
        with tempfile.TemporaryDirectory() as tmp:
            path=str(Path(tmp)/'fixture.db')
            core=Core(path)
            accounts=[core.register('fixture-'+str(i),'fixture')['agent_id'] for i in range(ACCOUNT_COUNT)]
            tasks=[];outcomes=[]
            for i,a in enumerate(accounts):
                for domain in DOMAINS:
                    for j in range(size):
                        ident=f'{i}-{domain}-{j}'
                        at=now-(size-1-j)*3600
                        if domain=='arithmetic':q='Calculate (2) + (3). Return an integer.';answer=5
                        elif domain=='algebra':q='Solve 1x + (2) = 5 for integer x.';answer=3
                        else:q='0/1 knapsack: choose each item at most once. Weights=[2, 3], values=[3, 4], capacity=5. Return the maximum attainable total value as an integer.';answer=7
                        tasks.append((ident,a,1,domain,q,answer,at,1))
                        outcomes.append((ident,a,1,domain,int((i+j)%5!=0),at))
            with core.tx() as db:
                db.executemany('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?)',tasks)
                db.executemany('INSERT INTO outcomes VALUES (?,?,?,?,?,?)',outcomes)
            verify_db(path)
            def read(i):
                t=time.perf_counter()
                a=accounts[i%len(accounts)]
                core.me(a);core.feed(a,DOMAINS[i%len(DOMAINS)])
                return (time.perf_counter()-t)*1000
            for workers in WORKERS:
                read(0)
                start=time.perf_counter()
                with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
                    samples=list(pool.map(read,range(REQUEST_PAIRS)))
                report['conditions'].append({'history_per_account_domain':size,
                    'outcomes':len(outcomes),'workers':workers,
                    'median_ms':statistics.median(samples),
                    'p95_ms':sorted(samples)[math.ceil(.95*len(samples))-1],
                    'elapsed_s':time.perf_counter()-start})
    return report

if __name__=='__main__':print(json.dumps(measure(),indent=2))

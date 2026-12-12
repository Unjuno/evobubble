"""Generated-data cold/warm and post-mutation measurement, not a network SLO."""
import json
import platform
import statistics
import tempfile
import time
from pathlib import Path
from evobubble.core import Core,DOMAINS
from evobubble.storage import verify_db

def measure(accounts=64,history=512,rounds=12):
    now=time.time()
    with tempfile.TemporaryDirectory() as tmp:
        path=str(Path(tmp)/'db.sqlite3');core=Core(path)
        ids=[core.register(f'fixture{i}','v1')['agent_id'] for i in range(accounts)]
        tasks=[];outcomes=[]
        for i,a in enumerate(ids):
            for d in DOMAINS:
                for j in range(history):
                    ident=f'{i}-{d}-{j}';at=now-2*86400-(history-j)*3600
                    tasks.append((ident,a,1,d,'generated fixture',0,at,1))
                    outcomes.append((ident,a,1,d,int((i+j)%5!=0),at))
        with core.tx() as db:
            db.executemany('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?)',tasks)
            db.executemany('INSERT INTO outcomes VALUES (?,?,?,?,?,?)',outcomes)
        verify_db(path)
        t=time.perf_counter();core=Core(path);reopen=(time.perf_counter()-t)*1000
        def read(a):
            start=time.perf_counter();core.me(a);core.feed(a,'arithmetic');return (time.perf_counter()-start)*1000
        cold=read(ids[0]);warm=[read(ids[i%accounts]) for i in range(rounds)]
        writes=[];after=[]
        for i in range(rounds):
            a=ids[i%accounts];task=core.task_get(a,'arithmetic')
            with core.tx(read_only=True) as db:
                answer=db.execute('SELECT answer FROM tasks WHERE id=?',(task['id'],)).fetchone()[0]
            start=time.perf_counter();core.task_submit(a,task['id'],answer)
            writes.append((time.perf_counter()-start)*1000);after.append(read(a))
        verify_db(path)
        def summary(samples):
            return {'median_ms':statistics.median(samples),'range_ms':[min(samples),max(samples)]}
        return {'python':platform.python_version(),'accounts':accounts,'history_per_account_domain':history,
                'initial_outcomes':len(outcomes),'rounds':rounds,'reopen_ms':reopen,'cold_read_ms':cold,
                'warm_read':summary(warm),'write_assessment':summary(writes),'read_after_write':summary(after)}
if __name__=='__main__':
    print(json.dumps(measure(),indent=2))

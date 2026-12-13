"""Cold/restart and update benchmark; local generated records only."""
import argparse
import json
import platform
import statistics
import tempfile
import time
from pathlib import Path
from evobubble.core import Core, DOMAINS
from evobubble.storage import verify_db


def measure(accounts=16,history=4096,restarts=5,writes=12,prepared=False):
    now=time.time()
    with tempfile.TemporaryDirectory() as tmp:
        path=str(Path(tmp)/'fixture.db')
        core=Core(path)
        ids=[core.register(f'fixture-{i}','v1')['agent_id'] for i in range(accounts)]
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
        del tasks,outcomes
        prepare_ms=0.;extra_bytes=0;groups=0
        if prepared:
            core.set_write_pause(True,'benchmark maintenance')
            t=time.perf_counter()
            result=core.prepare_evidence()
            prepare_ms=(time.perf_counter()-t)*1000
            groups=sum(result['prepared_groups'].values())
            core.set_write_pause(False,'benchmark resume')
            with core.tx(read_only=True) as db:
                extra_bytes=db.execute('SELECT COALESCE(SUM(length(payload)+length(checksum)),0) FROM evidence_checkpoints').fetchone()[0]
        t=time.perf_counter();verify_db(path);verify_ms=(time.perf_counter()-t)*1000
        cold=[];reopen=[];total=[]
        def read(c,a):
            c.me(a);c.feed(a,'arithmetic')
        for i in range(restarts):
            t=time.perf_counter();core=Core(path);mid=time.perf_counter()
            read(core,ids[i%accounts]);end=time.perf_counter()
            reopen.append((mid-t)*1000);cold.append((end-mid)*1000);total.append((end-t)*1000)
        submission=[];after=[]
        for i in range(writes):
            a=ids[i%accounts];task=core.task_get(a,'arithmetic')
            with core.tx(read_only=True) as db:
                answer=db.execute('SELECT answer FROM tasks WHERE id=?',(task['id'],)).fetchone()[0]
            t=time.perf_counter();core.task_submit(a,task['id'],answer)
            submission.append((time.perf_counter()-t)*1000)
            t=time.perf_counter();read(core,a);after.append((time.perf_counter()-t)*1000)
        verify_db(path)
        def stats(values):
            return {'median_ms':statistics.median(values),'range_ms':[min(values),max(values)],'samples_ms':values}
        return {'python':platform.python_version(),'accounts':accounts,'domains':3,'outcomes':accounts*3*history,
                'prepared':prepared,'prepared_groups':groups,'prepare_ms':prepare_ms,'verify_ms':verify_ms,
                'payload_checksum_bytes':extra_bytes,
                'reopen':stats(reopen),'cold_read':stats(cold),'reopen_plus_first_read':stats(total),
                'submission':stats(submission),'read_after_submission':stats(after)}

if __name__=='__main__':
    p=argparse.ArgumentParser()
    p.add_argument('--prepared',action='store_true')
    p.add_argument('--accounts',type=int,default=16)
    p.add_argument('--history',type=int,default=4096)
    a=p.parse_args()
    print(json.dumps(measure(a.accounts,a.history,prepared=a.prepared),indent=2))

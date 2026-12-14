"""Bounded local workflow comparison using generated accounts and task data.

No network, paid model, or public endpoint. At most 256 enrolled fixtures and
eight worker threads. Workload is a finite set of normal SDK-core operations.
"""
import argparse
import concurrent.futures
import json
import math
import platform
import re
import statistics
import tempfile
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from evobubble.core import Core,DOMAINS
from evobubble.mcp_stdio import Session
from evobubble.optimization import optimum_enumerate
from evobubble.storage import verify_db

class MeasuredCore(Core):
    def __init__(self,path):
        self.measure_lock=threading.Lock()
        self.transactions=0
        self.writer_transactions=0
        super().__init__(path)
    @contextmanager
    def tx(self,read_only=False):
        with self.measure_lock:
            self.transactions+=1
            self.writer_transactions+=int(not read_only)
        with super().tx(read_only=read_only) as db:yield db

def answer(task):
    q=task['question']
    if task['domain']=='arithmetic':
        a,op,b=re.fullmatch(r'Calculate \((-?\d+)\) ([+*-]) \((-?\d+)\)\. Return an integer\.',q).groups()
        a,b=int(a),int(b)
        return {'+':a+b,'-':a-b,'*':a*b}[op]
    if task['domain']=='algebra':
        k,b,t=map(int,re.fullmatch(r'Solve (\d+)x \+ \((-?\d+)\) = (-?\d+) for integer x\.',q).groups())
        return (t-b)//k
    w,v,c=re.fullmatch(r'0/1 knapsack: choose each item at most once\. Weights=(\[.*?\]), values=(\[.*?\]), capacity=(\d+)\. Return the maximum attainable total value as an integer\.',q).groups()
    return optimum_enumerate(json.loads(w),json.loads(v),int(c))

def measure(n=64,workers=4,mode='batch'):
    if n not in (16,64,256) or workers not in (1,4,8) or mode not in ('batch','single'):
        raise ValueError('bounded fixture configuration only')
    with tempfile.TemporaryDirectory() as tmp:
        core=MeasuredCore(str(Path(tmp)/'fixture.db'))
        core.set_account_limit(n,'generated benchmark')
        accounts=[core.register(f'fixture{i}','v1') for i in range(n)]
        # Historical assessment data are fixed and outside the daily limit.
        now=time.time()-2*86400
        tasks=[];outcomes=[]
        for i,a in enumerate(accounts):
            for domain in DOMAINS:
                for j in range(16):
                    ident=f'{i}-{domain}-{j}';at=now-j*3600
                    tasks.append((ident,a['agent_id'],1,domain,'generated history',0,at,1))
                    outcomes.append((ident,a['agent_id'],1,domain,int((i+j)%5!=0),at))
        with core.tx() as db:
            db.executemany('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?)',tasks)
            db.executemany('INSERT INTO outcomes VALUES (?,?,?,?,?,?)',outcomes)
        for i,a in enumerate(accounts):
            core.submit_fact(a['agent_id'],'+',i,1,i+1)
        core.me(accounts[0]['agent_id'])
        core.transactions=0;core.writer_transactions=0
        def workflow(a):
            session=Session(core,a['agent_id'],a['token']);session.state='ready'
            calls=0;bytes_out=0;bytes_in=0
            def call(name,args):
                nonlocal calls,bytes_out,bytes_in
                calls+=1
                request={'jsonrpc':'2.0','id':calls,'method':'tools/call','params':{'name':name,'arguments':args}}
                response=session.handle(request)
                bytes_in+=len(json.dumps(request,ensure_ascii=False,separators=(',',':')).encode())
                bytes_out+=len(json.dumps(response,ensure_ascii=False,separators=(',',':')).encode())
                result=response['result']
                if result['isError']:raise RuntimeError(name+': '+result['content'][0]['text'])
                return result['structuredContent']
            t=time.perf_counter()
            if mode=='single':
                items=[call('tasks_get',{'domain':d}) for d in DOMAINS]
                complete=[call('tasks_submit',{'task':q['id'],'answer':answer(q)}) for q in items]
                me=call('agent_me',{})
                feed=call('feed_get',{'domain':'arithmetic'})
                feedback=call('feedback_get',{})
                call('agent_me',{})
                call('feed_get',{'domain':'arithmetic'})
                again=call('feedback_get',{'after':feedback['next_after']})
            else:
                items=call('tasks_get_batch',{'domains':list(DOMAINS)})['items']
                complete=call('tasks_complete_batch',{'tasks':[q['id'] for q in items],
                    'answers':[answer(q) for q in items]})['items']
                first=call('agent_sync',{'domain':'arithmetic'})
                me=first['account'];feed=first['feed'];feedback=first['feedback']
                second=call('agent_sync',{'domain':'arithmetic','after':feedback['next_after'],
                    'known_feed_digest':feed['digest']})
                again=second['feedback']
                # Membership can change with other agents' evaluations; digest
                # suppression is allowed only when the fresh feed is unchanged.
                if second['feed']['unchanged'] and second['feed']['items']:
                    raise RuntimeError('invalid conditional response')
            if me['id']!=a['agent_id'] or not all(x['correct'] for x in complete):
                raise RuntimeError('incorrect completion')
            if len(feedback['items'])!=4 or again['items']:
                raise RuntimeError('private feedback count mismatch')
            if [x['evidence_count'] for x in me['communities']]!=[17]*3:
                raise RuntimeError('unexpected evidence count')
            return ((time.perf_counter()-t)*1000,calls,bytes_in,bytes_out)
        start=time.perf_counter()
        with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
            results=list(pool.map(workflow,accounts))
        elapsed=time.perf_counter()-start
        transactions=core.transactions;writer_transactions=core.writer_transactions
        verify_db(core.path)
        with core.tx(read_only=True) as db:
            final=db.execute('SELECT COUNT(*) FROM outcomes').fetchone()[0]
            feedback_count=db.execute('SELECT COUNT(*) FROM feedback').fetchone()[0]
        if final!=n*51 or feedback_count!=n*4:raise RuntimeError('final record counts')
        timings=sorted(r[0] for r in results)
        return {'accounts':n,'workers':workers,'mode':mode,'history':n*48,
                'completed_assessments':3*n,'workflows':n,'calls':sum(r[1] for r in results),
                'request_json_bytes':sum(r[2] for r in results),'response_json_bytes':sum(r[3] for r in results),
                'transactions':transactions,'writer_transactions':writer_transactions,
                'elapsed_s':elapsed,'workflows_per_s':n/elapsed,
                'workflow_median_ms':statistics.median(timings),
                'workflow_p95_ms':timings[math.ceil(.95*n)-1],
                'python':platform.python_version(),'integrity':'PASS'}

if __name__=='__main__':
    p=argparse.ArgumentParser()
    p.add_argument('--accounts',type=int,choices=(16,64,256),default=64)
    p.add_argument('--workers',type=int,choices=(1,4,8),default=4)
    p.add_argument('--mode',choices=('batch','single'),default='batch')
    a=p.parse_args()
    print(json.dumps(measure(a.accounts,a.workers,a.mode),indent=2))

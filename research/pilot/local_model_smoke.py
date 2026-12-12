"""Bounded local real-model integration smoke; not an efficacy experiment.

Operator supplies an already installed llama-server and local GGUF file.
Only loopback endpoints, generated math tasks, fixed calls and strict integers
are used. Model output is never interpreted as a tool command or executable.
"""
import argparse
import asyncio
from collections import Counter
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import tempfile
import threading
import time
import urllib.request

from evobubble.core import Core, DOMAINS
from evobubble.remote import build_http_app

SYSTEM = 'Solve the math question. Return exactly one signed ASCII integer with no explanation. If you cannot answer, return ABSTAIN.'

def file_sha(path):
    with open(path,'rb') as f:
        return hashlib.file_digest(f,'sha256').hexdigest()

def parse_answer(text):
    if not isinstance(text,str):
        return None,'invalid_format'
    value=text.strip()
    if value=='ABSTAIN':
        return None,'declared_abstain'
    if len(value)<=32 and re.fullmatch(r'[+-]?[0-9]+',value):
        number=int(value)
        if -10**9<=number<=10**9:
            return number,'integer'
    return None,'invalid_format'

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*args,**kwargs):
        return None

def local_json(port,path,payload=None,timeout=20):
    # No ambient proxy configuration or redirects.
    if not 1<=port<=65535 or path not in ('/health','/v1/chat/completions'):
        raise ValueError('invalid local endpoint')
    opener=urllib.request.build_opener(urllib.request.ProxyHandler({}),NoRedirect())
    data=None if payload is None else json.dumps(payload).encode()
    req=urllib.request.Request(f'http://127.0.0.1:{port}{path}',data=data,headers={'Content-Type':'application/json'})
    with opener.open(req,timeout=timeout) as r:
        raw=r.read(1024*1024+1)
    if len(raw)>1024*1024:raise ValueError('local response too large')
    return json.loads(raw)

def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1',0))
        return s.getsockname()[1]

@contextmanager
def model_server(runtime,model,threads):
    port=free_port()
    with tempfile.TemporaryFile() as log:
        p=subprocess.Popen([str(runtime),'-m',str(model),'--host','127.0.0.1','--port',str(port),
            '--n-gpu-layers','0','--threads',str(threads),'--threads-batch',str(threads),
            '--ctx-size','1024','--batch-size','128','--parallel','1','--no-webui'],
            stdout=log,stderr=log)
        try:
            deadline=time.monotonic()+20
            while True:
                if p.poll() is not None:raise RuntimeError('local inference runtime exited')
                try:
                    if local_json(port,'/health',timeout=.5).get('status')=='ok':break
                except (OSError,ValueError):
                    pass
                if time.monotonic()>=deadline:raise RuntimeError('local inference runtime not ready')
                time.sleep(.1)
            yield port
        finally:
            if p.poll() is None:
                p.terminate()
                try:p.wait(5)
                except subprocess.TimeoutExpired:
                    p.kill();p.wait(5)

@contextmanager
def mcp_server(core):
    import uvicorn
    sock=socket.socket()
    sock.bind(('127.0.0.1',0))
    port=sock.getsockname()[1]
    server=uvicorn.Server(uvicorn.Config(build_http_app(core),host='127.0.0.1',port=port,
                                         access_log=False,log_level='error',proxy_headers=False))
    thread=threading.Thread(target=server.run,kwargs={'sockets':[sock]},daemon=True)
    thread.start()
    try:
        deadline=time.monotonic()+8
        while not server.started:
            if not thread.is_alive() or time.monotonic()>deadline:raise RuntimeError('MCP server not ready')
            time.sleep(.02)
        yield f'http://127.0.0.1:{port}/mcp'
    finally:
        server.should_exit=True;thread.join(8);sock.close()
        if thread.is_alive():raise RuntimeError('MCP server failed to stop')

def infer(port,question,max_tokens):
    start=time.perf_counter()
    response=local_json(port,'/v1/chat/completions',{
        'model':'local','messages':[{'role':'system','content':SYSTEM},{'role':'user','content':question}],
        'temperature':0,'seed':20261213,'max_tokens':max_tokens,'stream':False})
    elapsed=time.perf_counter()-start
    content=response['choices'][0]['message']['content']
    usage=response['usage']
    counts={k:usage[k] for k in ('prompt_tokens','completion_tokens')}
    if any(type(v) is not int or v<0 for v in counts.values()):raise ValueError('invalid usage counts')
    answer,format_status=parse_answer(content)
    return answer,format_status,counts,elapsed

async def exercise(url,accounts,port,rounds,max_tokens):
    import httpx2
    from mcp import Client
    from mcp.client.streamable_http import streamable_http_client
    all_records=[]
    for account_no,account in enumerate(accounts,1):
        async with httpx2.AsyncClient(headers={'Authorization':'Bearer '+account['token']},
                                      trust_env=False,timeout=15) as http:
            async with Client(streamable_http_client(url,http_client=http),cache=None,read_timeout_seconds=15) as client:
                async def call(name,args=None):
                    r=await client.call_tool(name,args or {})
                    if r.is_error:raise RuntimeError('MCP call failed: '+name)
                    return r.structured_content
                me=await call('agent_me')
                if me['id']!=account['agent_id'] or me['learning_required']:raise RuntimeError('wrong account')
                if (await call('feedback_get'))['items']:raise RuntimeError('unexpected previous feedback')
                local_records={}
                for _ in range(rounds):
                    for domain in DOMAINS:
                        task=await call('tasks_get',{'domain':domain})
                        if 'answer' in task:raise RuntimeError('assessment answer exposed')
                        answer,format_status,usage,elapsed=await asyncio.to_thread(infer,port,task['question'],max_tokens)
                        if answer is None:result=await call('tasks_abstain',{'task':task['id']})
                        else:result=await call('tasks_submit',{'task':task['id'],'answer':answer})
                        record={'account_fixture':account_no,'domain':domain,'status':result['assessment_status'],
                                'format':format_status,'question':task['question'],'submitted_answer':answer,
                                **usage,'inference_seconds':elapsed}
                        local_records[task['id']]=record
                        all_records.append(record)
                items=(await call('feedback_get',{'limit':100}))['items']
                if len(items)!=len(local_records):raise RuntimeError('feedback count mismatch')
                for f in items:
                    body=f['body']
                    if body['task_id'] not in local_records or body['assessment_status']!=local_records[body['task_id']]['status'] or body['learning_required']:
                        raise RuntimeError('feedback mismatch')
                    record=local_records[body['task_id']]
                    if body['submitted_answer']!=record['submitted_answer']:
                        raise RuntimeError('submitted answer mismatch')
                    record['expected_answer']=body['expected_answer']
                    if (record['submitted_answer']==record['expected_answer'])!=(record['status']=='correct'):
                        raise RuntimeError('independent comparison mismatch')
                    ack=await call('feedback_ack',{'id':f['id']})
                    if ack['learning_inferred']:raise RuntimeError('ack is not learning')
                updated=await call('agent_me')
                if any(c['evidence_count']!=rounds for c in updated['communities']):
                    raise RuntimeError('evidence count mismatch')
    return all_records

def run(runtime,model,expected_sha,rounds=2,threads=2,max_tokens=24):
    if type(rounds) is not int or not 1<=rounds<=3 or type(threads) is not int or not 1<=threads<=4 or type(max_tokens) is not int or not 8<=max_tokens<=64:
        raise ValueError('invalid bounded smoke configuration')
    runtime=Path(runtime).resolve();model=Path(model).resolve()
    sha=file_sha(model)
    if sha!=expected_sha:raise ValueError('model digest mismatch')
    runtime_version=subprocess.run([str(runtime),'--version'],capture_output=True,text=True,timeout=5,check=True)
    version=(runtime_version.stdout+runtime_version.stderr).strip()
    with tempfile.TemporaryDirectory() as tmp:
        core=Core(str(Path(tmp)/'fixture.db'))
        accounts=[core.register('model-fixture-'+str(i),'local-model@'+sha[:12]) for i in (1,2)]
        with model_server(runtime,model,threads) as port,mcp_server(core) as url:
            records=asyncio.run(exercise(url,accounts,port,rounds,max_tokens))
    return {'kind':'real_model_integration_smoke','model_sha256':sha,
        'runtime_binary_sha256':file_sha(runtime),'runtime_version':version,
        'threads':threads,'gpu_layers':0,'context':1024,'batch_size':128,'parallel_slots':1,
        'max_output_tokens':max_tokens,'temperature':0,'seed':20261213,'rounds_per_domain_account':rounds,
        'accounts':2,'distinct_model_configurations':1,'records':records,
        'status_counts':dict(Counter(r['status'] for r in records)),
        'prompt_tokens':sum(r['prompt_tokens'] for r in records),
        'completion_tokens':sum(r['completion_tokens'] for r in records),
        'feedback_isolation':'PASS','learning_claim':'NOT_EVALUATED',
        'limits':'One small local quantized model, two fresh account fixtures, no controlled arms or feedback adoption. Generated questions use fresh random instances; retained questions and integer answers allow result checks, not exact rerunning of task generation.'}

def main(argv=None):
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--runtime',required=True);p.add_argument('--model',required=True)
    p.add_argument('--sha256',required=True)
    p.add_argument('--rounds',type=int,default=2);p.add_argument('--threads',type=int,default=2)
    p.add_argument('--max-tokens',type=int,default=24)
    p.add_argument('--output',required=True)
    a=p.parse_args(argv)
    result=run(a.runtime,a.model,a.sha256,a.rounds,a.threads,a.max_tokens)
    with os.fdopen(os.open(a.output,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600),'w',encoding='utf-8') as f:
        json.dump(result,f,indent=2);f.write('\n')
    print(json.dumps({k:v for k,v in result.items() if k!='records'},indent=2))
if __name__=='__main__':main()

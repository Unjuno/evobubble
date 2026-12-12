"""Offline, operator-controlled matched-panel benchmark generation and grading.

No model invocation. No network. Do not publish seeds, answer keys, or real
participant records before the corresponding study has ended.
"""
import argparse
import csv
import hashlib
import hmac
import json
import os
import random
import re
import secrets
from pathlib import Path
from evobubble import optimization

VERSION = 'bounded_math_panels@1'
PANELS = ('selection','feedback','pre','post')
DOMAINS = ('arithmetic','algebra','optimization')


def canonical(data):
    return json.dumps(data,sort_keys=True,separators=(',',':'),ensure_ascii=True).encode()


def digest(data):
    return hashlib.sha256(canonical(data)).hexdigest()


def _task(domain,rng):
    if domain=='arithmetic':
        op=rng.choice(('+','-','*'))
        a,b=rng.randrange(-90,91),rng.randrange(-90,91)
        if op!='-':a,b=sorted((a,b))
        payload={'op':op,'a':a,'b':b}
        answer={'+':a+b,'-':a-b,'*':a*b}[op]
        text=f'Calculate ({a}) {op} ({b}). Return one integer.'
    elif domain=='algebra':
        k,b,x=rng.randrange(1,10),rng.randrange(-90,91),rng.randrange(-90,91)
        target=k*x+b
        payload={'k':k,'b':b,'target':target}
        answer=x
        text=f'Solve {k}x + ({b}) = {target} for integer x. Return one integer.'
    elif domain=='optimization':
        payload=optimization.make_problem(rng)
        # Canonical ordering avoids an item permutation making a new task.
        items=sorted(zip(payload['weights'],payload['values']))
        payload['weights']=[w for w,v in items]
        payload['values']=[v for w,v in items]
        answer=optimization.optimum_enumerate(**payload)
        if answer!=optimization.optimum_dp(**payload):
            raise RuntimeError('independent benchmark oracles disagree')
        text=optimization.question(payload)
    else:raise ValueError('unknown domain')
    return payload,text,answer


def generate(seed,per_domain=8):
    """Return private key; prompt material must be derived with prompts().

    A secret seed of at least 128 bits is required. Use a new random seed for
    real trials. Matched counts do not establish psychometric equivalence.
    """
    if not isinstance(seed,bytes) or len(seed)<16:raise ValueError('need >=128-bit seed')
    if type(per_domain) is not int or not 1<=per_domain<=64:raise ValueError('per_domain must be 1..64')
    seen=set()
    out={'version':VERSION,'per_domain':per_domain,'seed_commitment':hashlib.sha256(seed).hexdigest(),'panels':{}}
    for phase in PANELS:
        panel=[]
        for domain in DOMAINS:
            stream=hmac.digest(seed,(VERSION+'/'+phase+'/'+domain).encode(),'sha256')
            rng=random.Random(int.from_bytes(stream,'big'))
            while len([q for q in panel if q['domain']==domain])<per_domain:
                payload,text,answer=_task(domain,rng)
                fingerprint=digest({'domain':domain,'instance':payload})
                if fingerprint in seen:continue
                seen.add(fingerprint)
                panel.append({'task_id':fingerprint,'domain':domain,'question':text,'answer':answer})
        out['panels'][phase]=panel
    out['commitment']=digest(out)
    return out


def validate(key,expected_commitment=None):
    if not isinstance(key,dict) or key.get('version')!=VERSION:raise ValueError('unknown benchmark version')
    record={k:v for k,v in key.items() if k!='commitment'}
    if key.get('commitment')!=digest(record):raise ValueError('benchmark commitment mismatch')
    if expected_commitment is not None and key.get('commitment')!=expected_commitment:
        raise ValueError('does not match independently frozen commitment')
    if set(key['panels'])!=set(PANELS):raise ValueError('wrong panel names')
    ids=set()
    for phase,panel in key['panels'].items():
        if len(panel)!=key['per_domain']*len(DOMAINS):raise ValueError('wrong panel length')
        for domain in DOMAINS:
            if sum(q['domain']==domain for q in panel)!=key['per_domain']:raise ValueError('unbalanced domains')
        for q in panel:
            if q['task_id'] in ids:raise ValueError('duplicate task')
            if type(q['answer']) is not int:raise ValueError('invalid answer')
            ids.add(q['task_id'])
    return key


def prompts(key,phase):
    validate(key)
    if phase not in PANELS:raise ValueError('unknown panel')
    return {'version':VERSION,'commitment':key['commitment'],'phase':phase,
            'tasks':[{k:q[k] for k in ('task_id','domain','question')} for q in key['panels'][phase]]}


def manifest(key,cohorts):
    validate(key)
    return {'benchmark_commitment':key['commitment'],
            'panels':{p:[q['task_id'] for q in key['panels'][p]] for p in PANELS},
            'task_domains':{q['task_id']:q['domain'] for panel in key['panels'].values() for q in panel},'cohorts':cohorts}


def grade(key,rows):
    """Only pre/post records. Invalid/noninteger replies are abstentions.

    Missing records stay missing in the downstream frozen-schedule scorer.
    No expected answer is returned to the participant.
    """
    validate(key)
    answers={(p,q['task_id']):q['answer'] for p in ('pre','post') for q in key['panels'][p]}
    seen=set()
    out=[]
    for row in rows:
        agent,phase,task,response=(row[k] for k in ('agent_id','phase','task_id','response'))
        if not isinstance(agent,str) or not agent or agent.strip()!=agent:raise ValueError('invalid agent ID')
        if (phase,task) not in answers:raise ValueError('outside held-out evaluation')
        k=(agent,phase,task)
        if k in seen:raise ValueError('duplicate response')
        seen.add(k)
        if response is None:status='missing'
        elif isinstance(response,str) and len(response)<=32 and re.fullmatch(r'[+-]?[0-9]+',response.strip()):
            status='correct' if int(response.strip())==answers[phase,task] else 'wrong'
        else:status='abstain'
        out.append({'agent_id':agent,'phase':phase,'task_id':task,'status':status})
    return out


def private_json(path,data):
    # New files only, private permissions on POSIX. Caller uses private directory.
    with os.fdopen(os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600),'w',encoding='utf-8') as f:
        json.dump(data,f,ensure_ascii=False,indent=2)
        f.write('\n')


def main(argv=None):
    p=argparse.ArgumentParser(description=__doc__)
    sub=p.add_subparsers(dest='cmd',required=True)
    g=sub.add_parser('generate');g.add_argument('directory');g.add_argument('--per-domain',type=int,default=8)
    q=sub.add_parser('prompts');q.add_argument('key');q.add_argument('phase',choices=PANELS);q.add_argument('destination');q.add_argument('--commitment',required=True)
    m=sub.add_parser('manifest');m.add_argument('key');m.add_argument('cohorts');m.add_argument('destination');m.add_argument('--commitment',required=True)
    g=sub.add_parser('grade');g.add_argument('key');g.add_argument('responses');g.add_argument('destination');g.add_argument('--commitment',required=True)
    args=p.parse_args(argv)
    os.umask(0o077)
    if args.cmd=='generate':
        seed=secrets.token_bytes(32)
        key=generate(seed,args.per_domain)
        dest=Path(args.directory);dest.mkdir(mode=0o700)
        private_json(dest/'seed.json',{'version':VERSION,'seed_hex':seed.hex()})
        private_json(dest/'answer_key.json',key)
        print(json.dumps({'benchmark_commitment':key['commitment'],'per_domain':key['per_domain'],'panels':list(PANELS)}))
        return
    key=validate(json.loads(Path(args.key).read_text()),args.commitment)
    if args.cmd=='prompts':private_json(args.destination,prompts(key,args.phase))
    elif args.cmd=='manifest':private_json(args.destination,manifest(key,json.loads(Path(args.cohorts).read_text())))
    else:
        rows=[json.loads(line) for line in Path(args.responses).read_text().splitlines() if line.strip()]
        scored=grade(key,rows)
        with os.fdopen(os.open(args.destination,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600),'w',encoding='utf-8',newline='') as f:
            writer=csv.DictWriter(f,fieldnames=['agent_id','phase','task_id','status'])
            writer.writeheader();writer.writerows(scored)
if __name__=='__main__':main()

"""Offline synthetic comparison of stopping rules; no live LLM or network."""
import os
os.environ.update(OPENBLAS_NUM_THREADS='1',OMP_NUM_THREADS='1',MKL_NUM_THREADS='1')
import numpy as np
from pathlib import Path
import json,time,sys,platform
from statistics import NormalDist
from budget_v09 import ENVS as OLD_ENVS, choose_pair, top, make_world, metrics, N, T, METRICS
ENVS=dict(OLD_ENVS,strong_joint_shift={'shift':True,'special':3.0,'fam':3.0,'blind':.45,'bias':.35,'label_error':.20,'quality':.12}, high_label_noise={'label_error':.30,'quality':.18,'special':1.0},rare_specialization={'skew':True,'special':3.8,'fam':2.2,'quality':.15})
TUNE=list(OLD_ENVS)[:8]; TEST=list(ENVS)
TUNE_N=64; TEST_N=192; TUNE_SEED=30100000; TEST_SEED=33100000
M=32; L=12; STEPS=(32,64,96,128,160,192,224,256)
V09_COST=N*M+L*(T-M); FULL_COST=N*T
FIXED=(96,128,160,192,224); STABLE=[(r,n) for r in (2,3) for n in (96,128,160,192)]
ARMS=['full','v09']+[f'fixed_{n}' for n in FIXED]+[f'stable_{r}_{n}' for r,n in STABLE]+['half_agree_128','half_agree_160','half_agree_192']
GATES={'v09':{'mean':{'checked':.0025,'false_output':.001},'env':{'checked':.02,'member':.02,'worst_type':.04,'false_output':.0075}},'full':{'mean':{'checked':.005,'false_output':.001},'env':{'checked':.02,'member':.02,'worst_type':.04,'false_output':.0075}}}
COST_MAX=.90*V09_COST

def cost(n):return N*M+L*(n-M)

def select_paths(Y,A):
    """Every policy uses a prefix only; all candidates share initial 32 tasks."""
    short=np.sort(top(Y[:,:M],L)); ys,aa=Y[short],A[short]
    choices={n:tuple(choose_pair(ys[:,:n],aa[:,:n],short)) for n in STEPS}
    out={'full':(tuple(choose_pair(Y,A)),FULL_COST,T),'v09':(choices[T],V09_COST,T)}
    for n in FIXED:out[f'fixed_{n}']=(choices[n],cost(n),n)
    for r,minn in STABLE:
        stop=T
        for j,n in enumerate(STEPS):
            if n>=minn and j+1>=r and len({choices[t] for t in STEPS[j-r+1:j+1]})==1:
                stop=n;break
        out[f'stable_{r}_{minn}']=(choices[stop],cost(stop),stop)
    agree={}
    for n in STEPS:
        if n<128:continue
        mid=(n+M)//2
        p=tuple(choose_pair(ys[:,M:mid],aa[:,M:mid],short));q=tuple(choose_pair(ys[:,mid:n],aa[:,mid:n],short))
        agree[n]=p==q==choices[n]
    for minn in (128,160,192):
        n=next((n for n in STEPS if n>=minn and agree.get(n,False)),T)
        out[f'half_agree_{minn}']=(choices[n],cost(n),n)
    return out

def simulate(envs,count,seed):
    result=np.zeros((len(envs),count,len(ARMS),len(METRICS)+2))
    for e,name in enumerate(envs):
        for i in range(count):
            f,g,t,_=make_world(seed+100000*e+i,ENVS[name]);Y=np.concatenate([f[1],g[1]],1); A=np.concatenate([f[2],g[2]],1)
            paths=select_paths(Y,A);cache={}
            for k,arm in enumerate(ARMS):
                pair,c,n=paths[arm]
                if pair not in cache:cache[pair]=metrics(t,list(pair))
                result[e,i,k]=[*cache[pair],c,n]
        print('done',seed,name,flush=True)
    return result

def stat(d):
    e,n=d.shape[:2]; avg=d.mean((0,1)); se=np.sqrt((d.var(1,ddof=1)/n).sum(0))/e
    return avg,se,d.mean(1),d.std(1,ddof=1)/np.sqrt(n)

def summarize(a,envs,arm,z):
    i=ARMS.index(arm); absolute=a[:,:,i,:].mean((0,1)); out={'absolute':dict(zip(METRICS+['cost','stop'],absolute.tolist()))}
    lows=[]; highs=[]; point=[]
    for ref,gates in GATES.items():
        d=a[:,:,i,:5]-a[:,:,ARMS.index(ref),:5]; d[...,METRICS.index('false_output')]*=-1
        avg,se,em,es=stat(d)
        out[ref]={'delta_beneficial':dict(zip(METRICS,avg.tolist())),'ci95':{k:[float(v-1.96*s),float(v+1.96*s)] for k,v,s in zip(METRICS,avg,se)},'mean_lower':dict(zip(METRICS,(avg-z*se).tolist())),'mean_upper':dict(zip(METRICS,(avg+z*se).tolist())),'worst_env_lower':dict(zip(METRICS,(em-z*es).min(0).tolist())),'env_delta':{name:dict(zip(METRICS,em[j].tolist())) for j,name in enumerate(envs)}}
        for k,v in gates['mean'].items():
            x=METRICS.index(k);lows.append(avg[x]-z*se[x]+v);highs.append(avg[x]+z*se[x]+v);point.append(avg[x]+v)
        for k,v in gates['env'].items():
            x=METRICS.index(k);lows.extend(em[:,x]-z*es[:,x]+v);highs.extend(em[:,x]+z*es[:,x]+v);point.extend(em[:,x]+v)
    cavg,cse,_,_=stat(a[:,:,i,5]);out['cost_ci95']=[float(cavg-1.96*cse),float(cavg+1.96*cse)];out['cost_upper']=float(cavg+z*cse);out['cost_lower']=float(cavg-z*cse);out['cost_reduction_v09']=float(1-cavg/V09_COST);out['cost_reduction_full']=float(1-cavg/FULL_COST);out['stop_histogram']={str(n):int((a[:,:,i,6]==n).sum()) for n in STEPS};out['point_feasible']=bool(min(point)>=0 and cavg<=COST_MAX)
    out['status']='PASS' if min(lows)>=0 and cavg+z*cse<=COST_MAX else 'FAIL' if min(highs)<0 or cavg-z*cse>COST_MAX else 'UNCERTAIN';out['min_point_margin']=float(min(point));return out

def main():
    start=time.perf_counter();out=Path(__file__).parent/'results';out.mkdir(exist_ok=True)
    tune=simulate(TUNE,TUNE_N,TUNE_SEED);tr={k:summarize(tune,TUNE,k,0) for k in ARMS}
    feasible=[k for k in ARMS[2:] if tr[k]['point_feasible']]
    chosen=min(feasible,key=lambda k:(tr[k]['absolute']['cost'],-tr[k]['absolute']['checked'],k)) if feasible else None
    print('TUNING CHOICE',chosen,flush=True)
    test=simulate(TEST,TEST_N,TEST_SEED)
    z=NormalDist().inv_cdf(1-.05/(1+sum(len(g['mean'])+len(TEST)*len(g['env']) for g in GATES.values())))
    ts={k:summarize(test,TEST,k,z) for k in ARMS}
    summary={'settings':{'envs':ENVS,'tune_envs':TUNE,'test_envs':TEST,'tune_n':TUNE_N,'test_n':TEST_N,'tune_seed':TUNE_SEED,'test_seed':TEST_SEED,'arms':ARMS,'gates':GATES,'cost_max':COST_MAX,'v09_cost':V09_COST,'full_cost':FULL_COST,'z':z},'selected':chosen,'tune':tr,'test':ts,'runtime_s':time.perf_counter()-start,'python':sys.version,'numpy':np.__version__,'platform':platform.platform()}
    (out/'summary.json').write_text(json.dumps(summary,indent=2));np.savez_compressed(out/'runs.npz',tune=tune,test=test)
    for name,r in ts.items():print(name,round(r['absolute']['cost'],1),round(r['v09']['delta_beneficial']['checked']*100,3),round(r['full']['delta_beneficial']['checked']*100,3),r['status'],flush=True)
    print('seconds',summary['runtime_s'],flush=True)
if __name__=='__main__':main()

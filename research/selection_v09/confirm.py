"""Independent comparison of fixed evaluation budgets after the sequential study.
The three candidates are fixed before drawing this new panel. Family-wise one-sided
normal bounds account for all three candidates and all declared comparisons.
"""
from sequential import (GATES,TEST,ENVS,METRICS,N,T,FULL_COST,choose_pair,top,make_world,metrics,stat)
import json,time
from pathlib import Path
from statistics import NormalDist
import numpy as np
CONFIG={'v09':(32,12),'conservative':(64,12),'wide_screen':(32,24)}
ARMS2=['full',*CONFIG]
SEED=37100000; REPS=384
MARGINS=GATES['full']; MIN_SAVING=.4

def groups(Y,A):
    result={'full':choose_pair(Y,A)}
    for key,(m,l) in CONFIG.items():
        ix=np.sort(top(Y[:,:m],l));result[key]=choose_pair(Y[ix],A[ix],ix)
    return result

def main():
    start=time.perf_counter();a=np.zeros((len(TEST),REPS,len(ARMS2),len(METRICS)))
    for j,name in enumerate(TEST):
        for i in range(REPS):
            f,g,t,_=make_world(SEED+100000*j+i,ENVS[name]);Y=np.concatenate([f[1],g[1]],1);A=np.concatenate([f[2],g[2]],1)
            for k,(arm,pair) in enumerate(groups(Y,A).items()):a[j,i,k]=metrics(t,pair)
        print('done',name,flush=True)
    z=NormalDist().inv_cdf(1-.05/(len(CONFIG)*(len(MARGINS['mean'])+len(TEST)*len(MARGINS['env']))))
    results={}
    for k,(arm,(m,l)) in enumerate(CONFIG.items(),1):
        d=a[:,:,k]-a[:,:,0];d[...,METRICS.index('false_output')]*=-1
        avg,se,em,es=stat(d);lo=[];hi=[]
        for name,v in MARGINS['mean'].items():
            q=METRICS.index(name);lo.append(avg[q]-z*se[q]+v);hi.append(avg[q]+z*se[q]+v)
        for name,v in MARGINS['env'].items():
            q=METRICS.index(name);lo.extend(em[:,q]-z*es[:,q]+v);hi.extend(em[:,q]+z*es[:,q]+v)
        cost=N*m+l*(T-m);saving=1-cost/FULL_COST
        status='PASS' if min(lo)>=0 and saving>=MIN_SAVING else 'FAIL' if min(hi)<0 or saving<MIN_SAVING else 'UNCERTAIN'
        results[arm]={'cost':cost,'saving':saving,'absolute':dict(zip(METRICS,a[:,:,k].mean((0,1)).tolist())),'delta_beneficial':dict(zip(METRICS,avg.tolist())),'mean_lower':dict(zip(METRICS,(avg-z*se).tolist())),'mean_upper':dict(zip(METRICS,(avg+z*se).tolist())),'worst_env_lower':dict(zip(METRICS,(em-z*es).min(0).tolist())),'status':status,'worst_environment':TEST[int(em[:,2].argmin())]}
        print(arm,status,results[arm],flush=True)
    feasible=[k for k in CONFIG if results[k]['status']=='PASS'];chosen=min(feasible,key=lambda k:results[k]['cost']) if feasible else None
    out={'settings':{'envs':TEST,'parameters':ENVS,'configs':CONFIG,'seed':SEED,'reps':REPS,'margins':MARGINS,'min_saving':MIN_SAVING,'z':z},'full_absolute':dict(zip(METRICS,a[:,:,0].mean((0,1)).tolist())),'results':results,'selected':chosen,'runtime_s':time.perf_counter()-start}
    path=Path(__file__).parent/'results';(path/'confirmation.json').write_text(json.dumps(out,indent=2));np.savez_compressed(path/'confirmation_runs.npz',runs=a)
    print('selected',chosen,'seconds',out['runtime_s'],flush=True)
if __name__=='__main__':main()

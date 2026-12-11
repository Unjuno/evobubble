"""Synthetic functional-diversity selection; no real LLM or deployment."""
import os
os.environ.setdefault('OPENBLAS_NUM_THREADS','1')
os.environ.setdefault('OMP_NUM_THREADS','1')
import numpy as np
import csv,json,platform,sys,time
from pathlib import Path
from statistics import NormalDist
N,K,D,F=48,6,8,4
FIT,GUARD,TEST=128,128,512
# Fixed budget per agent: same panels for every policy; K answers per group test.
ENVS={
 'mixed':{},
 'specialists':{'special':2.0,'fam':1.6},
 'homogeneous':{'special':.1,'fam':.25,'quality':.8},
 'correlated':{'fam':2.8,'global_noise':1.3},
 'hard_tasks':{'difficulty':1.0},
 'noisy_labels':{'label_error':.18},
 'imperfect_verifier':{'false_accept':.25,'true_accept':.85,'blind':.12},
 'skewed_tasks':{'skew':True},
 'task_shift':{'shift':True,'special':2.0},
 'systematic_label_bias':{'bias':.35,'special':1.6},
 'shared_verifier_blindness':{'blind':.4,'false_accept':.15,'true_accept':.90,'fam':2.0},
 'compound_shift':{'shift':True,'bias':.25,'blind':.3,'label_error':.1,'fam':2.4,'special':2.0},
}
TUNE_ENVS=list(ENVS)[:8]; TEST_ENVS=list(ENVS)
ALPHAS=[0.,.25,.5,.75,.9]
POLICIES=['random','rank_fit','rank_all']+[f'mix_{a:g}' for a in ALPHAS]+[f'guard_{a:g}' for a in ALPHAS]
METRICS=['member','oracle','checked','worst_type','false_output']
# Acceptance criterion fixed before running: positive checked gain and noninferiority vs rank_all.
MARGINS={'member':.02,'checked':.01,'worst_type':.03}
def sigmoid(z): return 1/(1+np.exp(-z))
def select_greedy(Y,alpha,k=K):
    """Monotone submodular empirical objective; ties broken by index."""
    score=Y.mean(axis=1); chosen=[]; covered=np.zeros(Y.shape[1],bool)
    for _ in range(k):
        gain=(1-alpha)*(Y & ~covered).mean(axis=1)+alpha*score/k
        gain[chosen]=-np.inf
        i=int(np.argmax(gain));chosen.append(i);covered|=Y[i]
    return np.array(chosen)
def top(Y,k=K): return np.argsort(-Y.mean(axis=1),kind='stable')[:k]
def obj(Y,S,alpha,k=K):
    if len(S)==0:return 0.
    return (1-alpha)*Y[S].any(axis=0).mean()+alpha*Y[S].mean(axis=1).sum()/k
def make_world(seed,e):
    r=np.random.default_rng(seed)
    fam=np.tile(np.arange(F),N//F);r.shuffle(fam)
    pref=r.integers(D,size=N)
    quality=r.normal(.55,e.get('quality',.48),N)
    special=e.get('special',1.45)
    prof=quality[:,None]+special*((np.arange(D)[None,:]%F)==fam[:,None])+.65*(np.arange(D)[None,:]==pref[:,None])+r.normal(0,.25,(N,D))
    biased=r.random(N)<e.get('bias',0)
    base=np.ones(D)/D
    if e.get('skew'):base=np.array([.36,.22,.12,.08,.07,.06,.05,.04])
    def panel(m,testing=False):
        weights=base
        if e.get('shift'):
            weights=np.array([.30,.26,.18,.10,.06,.04,.03,.03]) if not testing else np.array([.03,.03,.04,.06,.10,.18,.26,.30])
        d=r.choice(D,size=m,p=weights)
        difficulty=r.normal(e.get('difficulty',.7),.9,m)
        global_z=r.normal(0,e.get('global_noise',.65),m)
        family_z=r.normal(0,e.get('fam',1.35),(F,m))
        p=sigmoid(prof[:,d]-difficulty[None,:]+global_z[None,:]+family_z[fam])
        truth=r.random((N,m))<p
        labels=truth ^ (r.random((N,m))<e.get('label_error',0))
        labels |= biased[:,None] & (r.random((N,m))<.65)
        blind=r.random(m)<e.get('blind',.03)
        acceptance=np.where(truth,e.get('true_accept',.95),np.where(blind,.9,e.get('false_accept',.05)))
        accepted=r.random((N,m))<acceptance
        return truth,labels,accepted,d
    return panel(FIT),panel(GUARD),panel(TEST,True),r.permutation(N)[:K]
def task_metrics(Y,A,S):
    a=A[S]; y=Y[S]; denom=a.sum(axis=0); correct=(a & y).sum(axis=0)
    # Select one uniformly random accepted answer, abstain if none. Exact conditional expectation.
    checked=np.divide(correct,denom,out=np.zeros(len(denom),float),where=denom>0)
    wrong=np.where(denom>0,1-checked,0)
    return y.mean(axis=0),y.any(axis=0).astype(float),checked,wrong
def metrics(panel,S):
    truth,_,accept,d=panel
    member,oracle,checked,wrong=task_metrics(truth,accept,S)
    by=[checked[d==j].mean() for j in range(D) if np.any(d==j)]
    return (member.mean(),oracle.mean(),checked.mean(),min(by),wrong.mean())
def guard_accept(panel,baseline,candidate):
    _,observed,accept,_=panel
    old=task_metrics(observed,accept,baseline);new=task_metrics(observed,accept,candidate)
    # Heuristic guard, not an anytime-valid certificate. No test panel consulted.
    return bool((new[0]-old[0]).mean()>=-.015 and (new[2]-old[2]).mean()>=.005)
def run(seed,e):
    fit,guard,test,random=make_world(seed,e)
    rank=top(fit[1]);full=top(np.concatenate([fit[1],guard[1]],axis=1))
    groups={'random':random,'rank_fit':rank,'rank_all':full};decisions={}
    for a in ALPHAS:
        candidate=select_greedy(fit[1],a)
        groups[f'mix_{a:g}']=candidate
        ok=guard_accept(guard,rank,candidate)
        groups[f'guard_{a:g}']=candidate if ok else full
        decisions[f'guard_{a:g}']=ok
    return {name:(metrics(test,S),float(decisions.get(name,False))) for name,S in groups.items()}
def simulate(names,nseeds,base):
    arr=np.empty((len(names),nseeds,len(POLICIES),len(METRICS)+1))
    for j,name in enumerate(names):
        for i in range(nseeds):
            out=run(base+100000*j+i,ENVS[name])
            for k,pol in enumerate(POLICIES):arr[j,i,k]=[*out[pol][0],out[pol][1]]
    return arr
def summarize(arr,envs,selected):
    baseline=POLICIES.index('rank_all'); contrasts=arr[:,:,:,:5]-arr[:,:,baseline:baseline+1,:5]
    n=arr.shape[1]; E=len(envs)
    z=NormalDist().inv_cdf(1-.05/(E*len(MARGINS)))
    result={}
    for j,p in enumerate(POLICIES):
        d=contrasts[:,:,j,:]
        avg=d.mean(axis=(0,1));se=np.sqrt((d.var(axis=1,ddof=1)/n).sum(axis=0))/E
        envmean=d.mean(axis=1);ese=d.std(axis=1,ddof=1)/np.sqrt(n)
        low=envmean-z*ese;high=envmean+z*ese
        ix=[METRICS.index(k) for k in MARGINS];mar=np.array(list(MARGINS.values()))
        lower=low[:,ix];upper=high[:,ix]
        checks=(lower>=-mar).all() and avg[2]-1.96*se[2]>0
        fails=(upper<-mar).any() or avg[2]+1.96*se[2]<=0
        result[p]={'absolute':dict(zip(METRICS,arr[:,:,j,:5].mean(axis=(0,1)).tolist())),
          'delta':dict(zip(METRICS,avg.tolist())), 'ci95':{k:[float(v-1.96*s),float(v+1.96*s)] for k,v,s in zip(METRICS,avg,se)},
          'min_simultaneous_lower':dict(zip(MARGINS,lower.min(axis=0).tolist())),
          'env':{name:{k:float(v) for k,v in zip(METRICS,envmean[i])} for i,name in enumerate(envs)},
          'guard_rate':float(arr[:,:,j,5].mean()),'decision':'PASS' if checks else 'FAIL' if fails else 'UNCERTAIN'}
    return {'selected':selected,'nseeds_per_environment':n,'environments':envs,'z_one_sided':z,'margins':MARGINS,'policies':result}
def choose(arr):
    d=arr[:,:,:,:5]-arr[:,:,POLICIES.index('rank_all'):POLICIES.index('rank_all')+1,:5]
    means=d.mean(axis=1);candidates=[]
    for j,p in enumerate(POLICIES):
        if not p.startswith(('mix_','guard_')):continue
        gaps=[float(means[:,j,METRICS.index(k)].min()+v) for k,v in MARGINS.items()]
        gain=float(means[:,j,2].mean());candidates.append((p,min(gaps)>=0 and gain>0,gain,min(gaps)))
    feasible=[x for x in candidates if x[1]]
    selected=max(feasible,key=lambda x:x[2])[0] if feasible else max(candidates,key=lambda x:(x[3],x[2]))[0]
    return selected,candidates
def write_csv(path,arr,envs,base):
    with path.open('w',newline='') as f:
        w=csv.writer(f);w.writerow(['environment','seed','policy',*METRICS,'guard_accepted'])
        for j,name in enumerate(envs):
            for i in range(arr.shape[1]):
                for k,p in enumerate(POLICIES):w.writerow([name,base+100000*j+i,p,*arr[j,i,k]])
def main():
    start=time.perf_counter();out=Path(__file__).resolve().parent/'results';out.mkdir(exist_ok=True)
    tune=simulate(TUNE_ENVS,96,8100000)
    selected,candidates=choose(tune)
    print('TUNING SELECTED',selected,'feasible',any(x[1] for x in candidates),flush=True)
    test=simulate(TEST_ENVS,256,9100000)
    result={'config':{'agents':N,'seats':K,'task_types':D,'fit':FIT,'guard':GUARD,'test':TEST,'tune_seed':8100000,'test_seed':9100000,'environments':ENVS,'policies':POLICIES},'tune_candidates':candidates,'tune':summarize(tune,TUNE_ENVS,selected),'test':summarize(test,TEST_ENVS,selected),'runtime_seconds':time.perf_counter()-start,'python':sys.version,'numpy':np.__version__,'platform':platform.platform()}
    (out/'summary.json').write_text(json.dumps(result,indent=2),encoding='utf-8')
    write_csv(out/'tune.csv',tune,TUNE_ENVS,8100000);write_csv(out/'test.csv',test,TEST_ENVS,9100000)
    for p,x in result['test']['policies'].items():print(p,{k:round(v*100,3) for k,v in x['delta'].items()},x['decision'],'guard',round(x['guard_rate'],3),flush=True)
    print('Seconds',result['runtime_seconds'],flush=True)
if __name__=='__main__':main()

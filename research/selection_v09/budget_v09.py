"""Synthetic, fixed-budget comparison. No real LLM or online actions."""
import os
os.environ.update(OPENBLAS_NUM_THREADS='1',OMP_NUM_THREADS='1',MKL_NUM_THREADS='1')
import numpy as np
import csv,json,sys,platform,time
from pathlib import Path
from statistics import NormalDist
from world_v08 import make_world,metrics,top,task_metrics,ENVS as BASE_ENVS,N,FIT,GUARD,TEST,METRICS
T=FIT+GUARD; K=2
ENVS=dict(BASE_ENVS, sharp_specialists={'special':3.2,'fam':2.5,'quality':.25}, near_ties={'quality':.07,'special':.15,'fam':.6})
TUNE_ENVS=list(BASE_ENVS)[:8];TEST_ENVS=list(ENVS)
CONFIGS=[(16,12),(32,12),(64,12),(32,24),(64,24)]
MODES=['uniform_rank','uniform_pair','rank_screen_rank','rank_screen_pair','partner_screen_pair','partner_screen_fresh']
ARMS=[('full_rank',T,N),('full_pair',T,N)]+[(p,m,l) for m,l in CONFIGS for p in MODES]
MAX_FRACTION=.60; MEAN_MARGINS={'checked':.005,'false_output':.001}; ENV_MARGINS={'checked':.02,'member':.02,'worst_type':.04,'false_output':.0075}
MATCHED_GAIN=.0025
TUNE_N=64; TEST_N=192; TUNE_SEED=22100000; TEST_SEED=24100000

def cost(m,l):return N*m+l*(T-m)
def label(arm):p,m,l=arm;return p if p.startswith('full_') else f'{p}_{m}_{l}'
def pair_stats(Y,A):
    """Exact empirical means for pairs, uniform choice among accepted answers."""
    q=Y.shape[1];a=A.astype(float);g=(Y&A).astype(float)
    u=a.mean(axis=1);c=g.mean(axis=1);p=Y.mean(axis=1);cross=g@a.T/q
    C=c[:,None]+c[None,:]-.5*(cross+cross.T)
    W=u[:,None]+u[None,:]-a@a.T/q-C
    return C,W,(p[:,None]+p[None,:])/2

def choose_pair(Y,A,indices=None):
    n=Y.shape[0];ids=np.arange(n) if indices is None else np.array(indices)
    base=top(Y,K);C,W,M=pair_stats(Y,A);J=C-W+.5*M
    score=np.where((M>=M[base[0],base[1]]-.02-1e-12)&np.triu(np.ones((n,n),bool),1),J,-np.inf)
    i,j=np.unravel_index(np.argmax(score),score.shape)
    selected=[i,j] if J[i,j]>J[base[0],base[1]]+.005+1e-12 else base
    return np.sort(ids[selected])

def screen(Y,A,l,mode):
    rank=top(Y,Y.shape[0]);
    if mode=='rank':return np.sort(rank[:l])
    anchors=rank[:l//2];C,W,M=pair_stats(Y,A);utility=C-W+.5*M
    partner=utility[anchors].max(axis=0);partner[anchors]=-np.inf
    other=np.argsort(-partner,kind='stable')[:l-len(anchors)]
    return np.sort(np.r_[anchors,other])

def groups(f,g):
    Y=np.concatenate([f[1],g[1]],axis=1);A=np.concatenate([f[2],g[2]],axis=1)
    out={'full_rank':np.sort(top(Y,K)),'full_pair':choose_pair(Y,A)}
    for m,l in CONFIGS:
        b=cost(m,l);assert b%N==0;u=b//N
        rank=screen(Y[:,:m],A[:,:m],l,'rank');partner=screen(Y[:,:m],A[:,:m],l,'partner')
        pairs=[np.sort(top(Y[:,:u],K)),choose_pair(Y[:,:u],A[:,:u]),np.sort(rank[top(Y[rank],K)]),choose_pair(Y[rank],A[rank],rank),choose_pair(Y[partner],A[partner],partner),choose_pair(Y[partner,m:],A[partner,m:],partner)]
        for p,s in zip(MODES,pairs):out[label((p,m,l))]=s
    return out

def simulate(envs,n,base):
    arr=np.empty((len(envs),n,len(ARMS),len(METRICS)+1),float)
    for e,name in enumerate(envs):
        for i in range(n):
            f,g,t,_=make_world(base+100000*e+i,ENVS[name]);gs=groups(f,g);full=gs['full_pair'];memo={}
            for k,arm in enumerate(ARMS):
                s=gs[label(arm)];key=tuple(s)
                if key not in memo:memo[key]=metrics(t,s)
                arr[e,i,k]=[*memo[key],len(set(s)&set(full))/2]
        print('finished',base,name,n,flush=True)
    return arr

def delta(arr,k,b):
    d=(arr[:,:,k,:5]-arr[:,:,b,:5]).copy();d[...,METRICS.index('false_output')]*=-1
    return d

def stat(d):
    e,n,_=d.shape;avg=d.mean(axis=(0,1));se=np.sqrt((d.var(axis=1,ddof=1)/n).sum(axis=0))/e
    em=d.mean(axis=1);es=d.std(axis=1,ddof=1)/np.sqrt(n)
    return avg,se,em,es

def select(tune):
    candidates=[]
    for k,arm in enumerate(ARMS[2:],2):
        p,m,l=arm
        if not p.startswith(('rank_screen','partner_screen')) or cost(m,l)/(N*T)>MAX_FRACTION:continue
        avg,se,em,es=stat(delta(tune,k,1))
        gaps=[avg[METRICS.index(a)]+v for a,v in MEAN_MARGINS.items()]+[em[:,METRICS.index(a)].min()+v for a,v in ENV_MARGINS.items()]
        candidates.append({'arm':label(arm),'index':k,'cost':cost(m,l),'min_gap':float(min(gaps)),'feasible':bool(min(gaps)>=0),'checked':float(avg[2])})
    feasible=[x for x in candidates if x['feasible']]
    best=min(feasible,key=lambda x:(x['cost'],-x['checked'],x['arm'])) if feasible else max(candidates,key=lambda x:(x['min_gap'],x['checked'],-x['cost']))
    return best,candidates

def report(arr,envs,selected):
    z=NormalDist().inv_cdf(1-.05/(len(envs)*len(ENV_MARGINS)+len(MEAN_MARGINS)))
    out={}
    for k,arm in enumerate(ARMS):
        p,m,l=arm;b=cost(m,l);avg,se,em,es=stat(delta(arr,k,1));checklo=[];checkhi=[];mins={}
        for name,v in ENV_MARGINS.items():
            ix=METRICS.index(name);lo=em[:,ix]-z*es[:,ix];hi=em[:,ix]+z*es[:,ix];mins[name]=float(lo.min());checklo.extend(lo+v);checkhi.extend(hi+v)
        for name,v in MEAN_MARGINS.items():
            ix=METRICS.index(name);checklo.append(avg[ix]-z*se[ix]+v);checkhi.append(avg[ix]+z*se[ix]+v)
        status='FAIL' if b/(N*T)>MAX_FRACTION or min(checkhi)<0 else 'PASS' if min(checklo)>=0 else 'UNCERTAIN'
        d={'cost':b,'fraction':b/(N*T),'absolute':dict(zip(METRICS,arr[:,:,k,:5].mean(axis=(0,1)).tolist())), 'full_pair_delta_beneficial':dict(zip(METRICS,avg.tolist())), 'ci95':{key:[float(a-1.96*s),float(a+1.96*s)] for key,a,s in zip(METRICS,avg,se)},'worst_simultaneous_lower':mins,'env_delta_beneficial':{name:dict(zip(METRICS,em[j].tolist())) for j,name in enumerate(envs)},'mean_simultaneous_lower':dict(zip(METRICS,(avg-z*se).tolist())),'mean_simultaneous_upper':dict(zip(METRICS,(avg+z*se).tolist())),'status_vs_full':status,'team_overlap':float(arr[:,:,k,5].mean())}
        if not p.startswith('full_'):
            ix=ARMS.index(('uniform_pair',m,l));a,s,_,_=stat(delta(arr,k,ix));d['matched_uniform_delta_beneficial']=dict(zip(METRICS,a.tolist()));d['matched_uniform_ci95']={key:[float(x-1.96*y),float(x+1.96*y)] for key,x,y in zip(METRICS,a,s)}
        out[label(arm)]=d
    return {'selected':selected,'z_one_sided':z,'arms':out}

def write_csv(path,arr,envs,base):
    with open(path,'w',newline='') as f:
        w=csv.writer(f);w.writerow(['environment','seed','arm','evaluation_responses',*METRICS,'overlap_full_pair'])
        for e,name in enumerate(envs):
            for i in range(arr.shape[1]):
                for k,arm in enumerate(ARMS):w.writerow([name,base+e*100000+i,label(arm),cost(arm[1],arm[2]),*arr[e,i,k]])

def main():
    start=time.perf_counter();out=Path(__file__).parent/'results';out.mkdir(exist_ok=True)
    tune=simulate(TUNE_ENVS,TUNE_N,TUNE_SEED);selected,candidates=select(tune);print('SELECTED',selected,flush=True)
    test=simulate(TEST_ENVS,TEST_N,TEST_SEED)
    r={'settings':{'configs':CONFIGS,'arms':ARMS,'n':N,'k':K,'t':T,'test_tasks':TEST,'tune_n':TUNE_N,'test_n':TEST_N,'tune_seed':TUNE_SEED,'test_seed':TEST_SEED,'environments':ENVS,'tune_envs':TUNE_ENVS,'test_envs':TEST_ENVS,'max_cost_fraction':MAX_FRACTION,'mean_margins':MEAN_MARGINS,'environment_margins':ENV_MARGINS,'matched_gain':MATCHED_GAIN},'selected':selected,'candidates':candidates,'tune':report(tune,TUNE_ENVS,selected['arm']),'test':report(test,TEST_ENVS,selected['arm']),'runtime_s':time.perf_counter()-start,'python':sys.version,'numpy':np.__version__,'platform':platform.platform()}
    (out/'summary.json').write_text(json.dumps(r,indent=2));write_csv(out/'tune.csv',tune,TUNE_ENVS,TUNE_SEED);write_csv(out/'test.csv',test,TEST_ENVS,TEST_SEED)
    for name,d in r['test']['arms'].items():print(name,d['cost'],round(d['absolute']['checked']*100,4),round(d['full_pair_delta_beneficial']['checked']*100,4),d['status_vs_full'],flush=True)
    print('seconds',r['runtime_s'],flush=True)
if __name__=='__main__':main()

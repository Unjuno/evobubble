"""Switching-aware ranking: paired synthetic comparison, no production activation."""
import json
import os
os.environ.update(OPENBLAS_NUM_THREADS='1',OMP_NUM_THREADS='1',MKL_NUM_THREADS='1')
from pathlib import Path
from statistics import NormalDist
import numpy as np
from compare import sigmoid,wilson,bayes

N=48; K=6; DAYS=72; BURN=24
BONUSES=(0.,.003,.006,.01,.015,.02,.03,.05)
ARMS=('wilson7','dual_wilson')+tuple(f'sticky_{v:g}' for v in BONUSES[1:])
TRAIN=('balanced','unequal','inverse_effort','reversal','noisy','slow_drift','near_ties','sparse')
TEST=TRAIN+('shared_bias','recurrent_shift','combined','correlated','late_reversal','rapid_shift','skew_effort','missing_burst','effort_shift','hard_shift','stable_sparse','recovery')
TRAIN_N=128; TEST_N=384
TRAIN_SEED=8102026; TEST_SEED=8202026
METRICS=('utility','recall','coverage','turnover')
MARGINS={'mean_loss':.001,'env_utility_loss':.005,'env_recall_loss':.03,'turnover_reduction':.15,'gain_over_wilson':.0025}

def run_worlds(env,n,seed,strategies=None):
    strategies=tuple(('fixed',v,0.) for v in BONUSES[1:]) if strategies is None else strategies
    arms=2+len(strategies)
    r=np.random.default_rng(seed)
    base=r.normal(.65,.95,(n,N))
    if env=='near_ties':base=r.normal(.85,.16,(n,N))
    effort=r.integers(1,13,(n,N))
    if env=='balanced':effort[:]=4
    if env in ('inverse_effort','combined','skew_effort'):effort=np.clip(np.rint(13-12*sigmoid(base)),1,12).astype(int)
    if env in ('sparse','stable_sparse','sparse_flip'):effort=np.where(r.random((n,N))<.65,1,8)
    if env=='skew_effort':effort=np.where(r.random((n,N))<.8,np.minimum(effort,2),12)
    bias=(r.random((n,N))<.25)*.30 if env in ('shared_bias','combined') else np.zeros((n,N))
    drift=r.normal(0,1,(n,N))
    count=np.zeros((n,N));s7=np.zeros_like(count);w7=np.zeros_like(count);s3=np.zeros_like(count);w3=np.zeros_like(count)
    last=np.zeros((arms,n,N),bool)
    results=np.zeros((arms,n,len(METRICS)))
    recall_num=np.zeros((arms,n));recall_den=np.zeros(n)
    for day in range(DAYS):
        ability=base.copy()
        if env in ('reversal','combined') and day>=36:ability=-base+.6
        if env=='slow_drift':ability=base+drift*(day/DAYS)*1.8
        if env=='recurrent_shift':ability=base if (day//12)%2==0 else -base+.6
        if env=='late_reversal' and day>=64:ability=-base+.6
        if env=='rapid_shift':ability=base if (day//6)%2==0 else -base+.6
        if env=='hard_shift' and 36<=day<60:ability=-base-1.2
        if env=='recovery' and 28<=day<48:ability=-base+.6
        if env=='staggered_reversal':ability=np.where(day>=28+np.arange(N)[None,:]%20,-base+.6,base)
        if env=='sparse_flip' and day>=36:ability=-base+.6
        if env=='asymmetric_shift' and day>=36:ability=np.where(np.arange(N)[None,:]%3==0,-base+.6,base)
        if env=='alternating_effort' and day>=36:ability=-base+.6
        p=sigmoid(ability)
        err=.18 if env in ('noisy','stable_noisy') else .10 if env=='combined' else .025
        prob=np.clip(p*(1-err)+(1-p)*err+bias*(1-p),0,1)
        if env=='correlated':
            common=r.normal(0,.85,(n,1))
            observed=sigmoid(ability+common)
            prob=np.clip(observed*(1-err)+(1-observed)*err,0,1)
        current_effort=13-effort if (env=='effort_shift' and day>=36) or (env=='alternating_effort' and (day//12)%2) else effort
        low=current_effort<=np.median(current_effort,axis=1,keepdims=True)
        trials=r.binomial(current_effort,.8)
        if env=='missing_burst' and 30<=day<48:trials=np.where(low,0,trials)
        correct=r.binomial(trials,prob)
        count+=trials
        s7=s7*2**(-1/7)+correct;w7=w7*2**(-1/7)+trials
        s3=s3*2**(-1/3)+correct;w3=w3*2**(-1/3)+trials
        long=wilson(s7,w7);short=wilson(s3,w3)
        gate=(count>=6)&(w7>=3)&(long>=.30)
        dual=np.where((w3>=6)&(np.abs(bayes(s3,w3,6)-bayes(s7,w7,6))>=.10),short,long)
        diff=bayes(s3,w3,6)-bayes(s7,w7,6)
        candidates=[]
        for i,(mode,bonus,threshold) in enumerate(strategies):
            if mode=='fixed':factor=1.
            elif mode=='global':
                # Smoothly remove the stability preference as broad changes grow.
                change=np.quantile(np.abs(diff),.75,axis=1,keepdims=True)
                factor=np.clip(1-change/threshold,0,1)
            elif mode=='local':
                factor=np.clip(1-np.maximum(0.,-diff)/threshold,0,1)
            elif mode=='both':
                change=np.quantile(np.abs(diff),.75,axis=1,keepdims=True)
                factor=np.clip(1-change/threshold,0,1)*np.clip(1-np.maximum(0.,-diff)/threshold,0,1)
            else:raise ValueError(mode)
            candidates.append(dual+bonus*factor*last[i+2])
        rank=np.stack([long,dual]+candidates)
        idx=np.argsort(-np.where(gate[None],rank,-np.inf),axis=2,kind='stable')[:,:,:K]
        members=np.zeros_like(last)
        np.put_along_axis(members,idx,np.take_along_axis(gate[None],idx,axis=2),axis=2)
        oracle_idx=np.argsort(-np.where(gate,p,-np.inf),axis=1,kind='stable')[:,:K]
        oracle=np.zeros((n,N),bool)
        np.put_along_axis(oracle,oracle_idx,np.take_along_axis(gate,oracle_idx,axis=1),axis=1)
        if day>=BURN:
            results[:,:,0]+=(members*p[None]).sum(2)/K
            results[:,:,2]+=members.sum(2)/K
            results[:,:,3]+=(members^last).sum(2)/(2*K)
            relevant=oracle&low
            recall_num+=(members&relevant[None]).sum(2)
            recall_den+=relevant.sum(1)
        last=members
    results/=DAYS-BURN
    results[:,:,1]=np.divide(recall_num,recall_den[None],out=np.ones_like(recall_num),where=recall_den[None]>0)
    return results

def study(envs,n,seed,strategies=None):
    return np.stack([run_worlds(env,n,seed+100003*i,strategies) for i,env in enumerate(envs)])

def limits(d,z):
    e,n=d.shape
    avg=float(d.mean());se=float(np.sqrt(d.var(1,ddof=1).sum()/n)/e)
    em=d.mean(1);es=d.std(1,ddof=1)/np.sqrt(n)
    return avg,avg-z*se,avg+z*se,em,em-z*es,em+z*es

def report(x,envs,arms=ARMS):
    # Family includes overall utility noninferiority, overall turnover
    # reduction, gain over original Wilson, and two per-environment bounds.
    z=NormalDist().inv_cdf(1-.05/(3+2*len(envs)))
    out={}
    base=x[:,1];old=x[:,0]
    for i,key in enumerate(arms):
        a=x[:,i];d=a-base
        # Reduction criterion: candidate turnover <= 85% of paired base.
        reduction=limits(.85*base[:,:,3]-a[:,:,3],z)
        mean=limits(d[:,:,0],z);gain=limits(a[:,:,0]-old[:,:,0],z)
        recall=limits(d[:,:,1],z)
        points=[mean[0]+MARGINS['mean_loss'],reduction[0],gain[0]-MARGINS['gain_over_wilson'],
                float((mean[3]+MARGINS['env_utility_loss']).min()),float((recall[3]+MARGINS['env_recall_loss']).min())]
        lower=[mean[1]+MARGINS['mean_loss'],reduction[1],gain[1]-MARGINS['gain_over_wilson'],
                float((mean[4]+MARGINS['env_utility_loss']).min()),float((recall[4]+MARGINS['env_recall_loss']).min())]
        upper=[mean[2]+MARGINS['mean_loss'],reduction[2],gain[2]-MARGINS['gain_over_wilson'],
                float((mean[5]+MARGINS['env_utility_loss']).min()),float((recall[5]+MARGINS['env_recall_loss']).min())]
        saving=1-float(a[:,:,3].mean()/base[:,:,3].mean())
        out[key]={'absolute':dict(zip(METRICS,a.mean((0,1)).tolist())),
            'delta_vs_dual':dict(zip(METRICS,d.mean((0,1)).tolist())),
            'gain_vs_wilson':list(gain[:3]),'mean_utility_delta_bounds':list(mean[:3]),
            'turnover_relative_reduction':saving,'turnover_margin_bounds':list(reduction[:3]),
            'worst_env_utility_lower':float(mean[4].min()),'worst_env_recall_lower':float(recall[4].min()),
            'environment_utility':{name:dict(delta=float(mean[3][j]),lower=float(mean[4][j]),upper=float(mean[5][j])) for j,name in enumerate(envs)},
            'environment_recall':{name:dict(delta=float(recall[3][j]),lower=float(recall[4][j]),upper=float(recall[5][j])) for j,name in enumerate(envs)},
            'point_feasible':min(points)>=0,'decision':'PASS' if min(lower)>=0 else 'FAIL' if min(upper)<0 else 'UNCERTAIN'}
    return out

def main():
    train=report(study(TRAIN,TRAIN_N,TRAIN_SEED),TRAIN)
    feasible=[k for k in ARMS[2:] if train[k]['point_feasible']]
    chosen=max(feasible,key=lambda k:train[k]['turnover_relative_reduction']) if feasible else None
    test=report(study(TEST,TEST_N,TEST_SEED),TEST)
    result={'settings':{'agents':N,'seats':K,'days':DAYS,'scored_days':DAYS-BURN,'arms':ARMS,'bonuses':BONUSES,
             'train_envs':TRAIN,'test_envs':TEST,'train_worlds_per_env':TRAIN_N,'test_worlds_per_env':TEST_N,
             'train_seed':TRAIN_SEED,'test_seed':TEST_SEED,'margins':MARGINS,'numpy':np.__version__},
            'selected':chosen,'decision':test[chosen]['decision'] if chosen else 'NO_CANDIDATE',
            'train':train,'test':test,
            'limits':'Conditional synthetic study, fixed common gate, no actual cost or learning effect. Only train-selected candidate has confirmatory interpretation; other arms exploratory.'}
    Path(__file__).with_name('stability_results.json').write_text(json.dumps(result,separators=(',',':'))+'\n')
    print('Selected',chosen,'decision',result['decision'])
    for k,x in test.items():print(k,'gain vs Wilson pp',round(x['gain_vs_wilson'][0]*100,3),
         'delta vs dual pp',round(x['delta_vs_dual']['utility']*100,3),'turnover saved %',round(100*x['turnover_relative_reduction'],2),
         'worst utility lower pp',round(100*x['worst_env_utility_lower'],3),'worst recall lower pp',round(100*x['worst_env_recall_lower'],3),x['decision'])
if __name__=='__main__':main()

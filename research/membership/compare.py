"""Paired synthetic selection study, no actual model learning or live policy changes."""
import json
import os
os.environ.update(OPENBLAS_NUM_THREADS='1',OMP_NUM_THREADS='1',MKL_NUM_THREADS='1')
from pathlib import Path
from statistics import NormalDist
import numpy as np

N=48; K=6; DAYS=48; BURN=24
TUNE_N=96; TEST_N=256
TUNE_SEED=7102026; TEST_SEED=7202026
ARMS=('wilson7','mean7','wilson_low7','bayes7_6','bayes7_18',
      'wilson3','bayes3_6','bayes14_6','dual_bayes','dual_wilson')
TRAIN=('balanced','unequal','inverse_effort','reversal','noisy','slow_drift')
TEST=TRAIN+('near_ties','sparse','shared_bias','recurrent_shift','combined','correlated')
MARGINS={'utility':.005,'low_effort_recall':.03}
MIN_GAIN=.0025
# A group-level, fixed-seat utility; vacant seats contribute no success.
METRICS=('utility','low_effort_recall','oracle_gap','coverage','turnover')

def sigmoid(x):return 1/(1+np.exp(-x))

def wilson(success,total,z=1.96):
    n=np.maximum(total,1e-20)
    m=np.clip(success/n,0,1)
    return (m+z*z/(2*n)-z*np.sqrt(m*(1-m)/n+z*z/(4*n*n)))/(1+z*z/n)

def bayes(s,w,strength):
    return (s+.5*strength)/(w+strength)

def scores(s,w):
    mean=np.divide(s[7],w[7],out=np.zeros_like(s[7]),where=w[7]>0)
    b7=bayes(s[7],w[7],6);b3=bayes(s[3],w[3],6)
    adapt=(w[3]>=6)&(np.abs(b3-b7)>=.10)
    return np.stack([wilson(s[7],w[7]),mean,wilson(s[7],w[7],.84),b7,
        bayes(s[7],w[7],18),wilson(s[3],w[3]),b3,bayes(s[14],w[14],6),
        np.where(adapt,b3,b7),np.where(adapt,wilson(s[3],w[3]),wilson(s[7],w[7]))],axis=0)

def run_worlds(env,n,seed):
    # Independent simulated societies, all policies see exactly the same
    # observation histories and eligibility gate; no policy affects ability.
    r=np.random.default_rng(seed)
    base=r.normal(.65,.95,(n,N))
    if env=='near_ties':base=r.normal(.85,.16,(n,N))
    effort=r.integers(1,13,(n,N))
    if env=='balanced':effort[:]=4
    if env in ('inverse_effort','combined','skew_effort'):effort=np.clip(np.rint(13-12*sigmoid(base)),1,12).astype(int)
    if env=='sparse':effort=np.where(r.random((n,N))<.65,1,8)
    if env=='skew_effort':effort=np.where(r.random((n,N))<.8,np.minimum(effort,2),12)
    low=effort<=np.median(effort,axis=1,keepdims=True)
    bias=(r.random((n,N))<.25)*.30 if env in ('shared_bias','combined') else np.zeros((n,N))
    s={h:np.zeros((n,N)) for h in (3,7,14)}
    w={h:np.zeros((n,N)) for h in (3,7,14)}
    count=np.zeros((n,N))
    metrics=np.zeros((len(ARMS),n,len(METRICS)))
    recall_num=np.zeros((len(ARMS),n));recall_den=np.zeros(n)
    last=np.zeros((len(ARMS),n,N),bool)
    drift=r.normal(0,1,(n,N))
    for day in range(DAYS):
        ability=base.copy()
        if env in ('reversal','combined') and day>=24:ability=-base+.6
        if env=='slow_drift':ability=base+drift*(day/48)*1.8
        if env=='recurrent_shift':ability=base if (day//12)%2==0 else -base+.6
        if env=='late_reversal' and day>=40:ability=-base+.6
        if env=='rapid_shift':ability=base if (day//6)%2==0 else -base+.6
        p=sigmoid(ability)
        err=.18 if env=='noisy' else .10 if env=='combined' else .025
        prob=np.clip(p*(1-err)+(1-p)*err+bias*(1-p),0,1)
        # Demand heterogeneity; actual counts are bounded and can be zero.
        trials=r.binomial(effort,.80)
        if env=='missing_burst' and 24<=day<36:trials=np.where(low,0,trials)
        if env=='correlated':
            common=r.normal(0,.85,(n,1))
            prob=np.clip(sigmoid(ability+common)*(1-err)+(1-sigmoid(ability+common))*err,0,1)
        correct=r.binomial(trials,prob)
        count+=trials
        for h in s:
            s[h]=s[h]*2**(-1/h)+correct
            w[h]=w[h]*2**(-1/h)+trials
        gate=(count>=6)&(w[7]>=3)&(wilson(s[7],w[7])>=.30)
        rank=scores(s,w)
        rank=np.where(gate[None],rank,-np.inf)
        idx=np.argsort(-rank,axis=2,kind='stable')[:,:,:K]
        members=np.zeros((len(ARMS),n,N),bool)
        np.put_along_axis(members,idx,np.take_along_axis(gate[None],idx,axis=2),axis=2)
        # Oracle knows current latent p, restricted to the same eligible pool.
        oracle_idx=np.argsort(-np.where(gate,p,-np.inf),axis=1,kind='stable')[:,:K]
        oracle=np.zeros((n,N),bool)
        np.put_along_axis(oracle,oracle_idx,np.take_along_axis(gate,oracle_idx,axis=1),axis=1)
        if day>=BURN:
            utility=(members*p[None]).sum(2)/K
            metrics[:,:,0]+=utility
            metrics[:,:,2]+=(oracle*p).sum(1)[None]/K-utility
            metrics[:,:,3]+=members.sum(2)/K
            metrics[:,:,4]+=(members^last).sum(2)/(2*K)
            relevant=oracle&low
            recall_num+=(members&relevant[None]).sum(2)
            recall_den+=relevant.sum(1)
        last=members
    metrics/=DAYS-BURN
    # If a world has no eligible low-effort oracle member, no recall loss.
    metrics[:,:,1]=np.divide(recall_num,recall_den[None],out=np.ones_like(recall_num),where=recall_den[None]>0)
    return metrics

def study(envs,n,seed):
    return np.stack([run_worlds(env,n,seed+100003*i) for i,env in enumerate(envs)])

def stats(d):
    n=d.shape[1];e=d.shape[0]
    avg=float(d.mean())
    se=float(np.sqrt(d.var(1,ddof=1).sum()/n)/e)
    return avg,se,d.mean(1),d.std(1,ddof=1)/np.sqrt(n)

def report(x,envs):
    z=NormalDist().inv_cdf(1-.05/(1+len(envs)*len(MARGINS)))
    out={}
    for i,key in enumerate(ARMS):
        a=x[:,i];delta=a-x[:,0]
        result={'absolute':dict(zip(METRICS,a.mean((0,1)).tolist())),
                'delta':dict(zip(METRICS,delta.mean((0,1)).tolist())),
                'environments':{},'z_one_sided':z}
        lowers=[];uppers=[];points=[]
        for metric,margin in MARGINS.items():
            j=METRICS.index(metric);avg,se,em,es=stats(delta[:,:,j])
            for k,name in enumerate(envs):
                result['environments'].setdefault(name,{})[metric]={'delta':float(em[k]),'lower':float(em[k]-z*es[k]),'upper':float(em[k]+z*es[k])}
            lowers.extend(em-z*es+margin);uppers.extend(em+z*es+margin);points.extend(em+margin)
        avg,se,_,_=stats(delta[:,:,0])
        result['mean_utility_bounds']=[avg-z*se,avg+z*se]
        result['point_feasible']=bool(min(points)>=0)
        result['decision']='PASS' if avg-z*se>=MIN_GAIN and min(lowers)>=0 else 'FAIL' if avg+z*se<MIN_GAIN or min(uppers)<0 else 'UNCERTAIN'
        out[key]=result
    return out

def main():
    train=report(study(TRAIN,TUNE_N,TUNE_SEED),TRAIN)
    feasible=[k for k in ARMS[1:] if train[k]['point_feasible']]
    selected=max(feasible,key=lambda k:train[k]['delta']['utility']) if feasible else None
    test=report(study(TEST,TEST_N,TEST_SEED),TEST)
    result={'model':'fixed-seat selection only; common admission gate; no learning',
            'settings':{'agents':N,'seats':K,'days':DAYS,'scored_days':DAYS-BURN,'train_envs':TRAIN,'test_envs':TEST,
                'train_worlds_per_env':TUNE_N,'test_worlds_per_env':TEST_N,'train_seed':TUNE_SEED,'test_seed':TEST_SEED,
                'margins':MARGINS,'min_gain':MIN_GAIN,'numpy':np.__version__},
            'selected_on_training':selected,'decision':test[selected]['decision'] if selected else 'NO_CANDIDATE',
            'train':train,'test':test,
            'limits':'Synthetic assumptions, equal generated observations not equal actual compute. Normal approximation and family-wise bounds for preselected candidate only; other test arms exploratory. No actual membership policy promotion.'}
    path=Path(__file__).with_name('results.json');path.write_text(json.dumps(result,indent=2)+'\n')
    print('Selected:',selected,'test:',result['decision'])
    for k,a in test.items():
        print(k,'delta pp',round(100*a['delta']['utility'],4),'low recall pp',round(100*a['delta']['low_effort_recall'],4),'worst utility pp',round(100*min(v['utility']['delta'] for v in a['environments'].values()),4),a['decision'])
if __name__=='__main__':main()

"""Paired synthetic comparison of selection policies (not a learning experiment).
All policies see identical observations, fixed 64*40*32*2 per environment.
No claims about the optimum of open-ended social learning.
"""
import json, random, statistics, platform, sys
from pathlib import Path
from evobubble.policies import POLICIES, Evidence, select

KEYS=('mean@1','wilson@1','elastic_wilson@1')
ENVS=('mixed','reversal','many_high_performers')
SEEDS=range(64000,64064)
N=32; T=40; OBS=2; DECAY=2**(-1/7)

def one(seed,env):
    r=random.Random(seed); abilities=[r.uniform(.25,.95) for _ in range(N)]
    if env=='many_high_performers':abilities=[r.uniform(.75,.98) for _ in range(N)]
    evidence=[Evidence(0.,0.,0) for _ in range(N)]; series={k:[] for k in KEYS}
    for t in range(T):
        if env=='reversal' and t==20:abilities=[1-x for x in abilities]
        for i,p in enumerate(abilities):
            ev=evidence[i]; evidence[i]=Evidence(ev.successes*DECAY+sum(r.random()<p for _ in range(OBS)),ev.total*DECAY+OBS,ev.count+OBS)
        for key in KEYS:
            ranks=select([(str(i),evidence[i]) for i in range(N)],POLICIES[key]); chosen=[int(x['agent']) for x in ranks if x['member']]
            if t>=T-10:
                eligible=sum(x['reason'] in ('eligible','capacity') for x in ranks)
                series[key].append({'member_quality':statistics.mean(abilities[i] for i in chosen) if chosen else 0.,'members':len(chosen),'eligible_coverage':len(chosen)/max(eligible,1)})
    return {k:{m:statistics.mean(x[m] for x in v) for m in v[0]} for k,v in series.items()}

def main():
    rows=[]
    for env in ENVS:
        for seed in SEEDS:
            for key,row in one(seed,env).items():rows.append({'env':env,'seed':seed,'policy':key,**row})
    summary={env:{key:{m:statistics.mean(x[m] for x in rows if x['env']==env and x['policy']==key) for m in ('member_quality','members','eligible_coverage')} for key in KEYS} for env in ENVS}
    path=Path(__file__).with_name('elastic_results.json');path.write_text(json.dumps({'assumptions':{'agents':N,'rounds':T,'observations_per_agent_round':OBS,'seeds_per_environment':len(SEEDS),'paired_policy_runs':len(rows),'time_half_life_rounds':7,'last_rounds':10,'learning':False,'python':sys.version,'platform':platform.platform()},'summary':summary,'runs':rows},indent=2)+'\n')
    print(json.dumps(summary,indent=2))
if __name__=='__main__':main()

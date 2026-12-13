"""New, independent confirmation of the sole exploratory passing candidate."""
import json
from pathlib import Path
from compare import TEST, study, report

# Fixed before the new simulation is generated. Additional stress environments
# intentionally include regime changes on timescales other than three days.
ENVS=TEST+('late_reversal','rapid_shift','skew_effort','missing_burst')
N=384
SEED=7302026
CANDIDATE='dual_wilson'

def main():
    source=json.loads(Path(__file__).with_name('results.json').read_text())
    assert source['test'][CANDIDATE]['decision']=='PASS'
    assert [k for k,v in source['test'].items() if v['decision']=='PASS']==[CANDIDATE]
    r=report(study(ENVS,N,SEED),ENVS)
    x=r[CANDIDATE]
    output={'candidate':CANDIDATE,'selected_from':'sole exploratory passing candidate, not the original training selection',
            'settings':{'environments':ENVS,'worlds_per_environment':N,'seed':SEED},
            'decision':x['decision'],'baseline':r['wilson7']['absolute'],'result':x,
            'limits':'Independent synthetic confirmation, not a real agent trial. Other arms were calculated but not used to select a new candidate.'}
    Path(__file__).with_name('confirmation.json').write_text(json.dumps(output,indent=2)+'\n')
    print(CANDIDATE,output['decision'],'mean gain pp',100*x['delta']['utility'],'bounds pp',[100*v for v in x['mean_utility_bounds']])
    for e,v in x['environments'].items():
        print(e,*(f'{k}: delta={100*a["delta"]:.3f}, lower={100*a["lower"]:.3f}' for k,a in v.items()))
if __name__=='__main__':main()

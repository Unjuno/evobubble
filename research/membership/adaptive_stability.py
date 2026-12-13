"""Second, separately evaluated stability candidate family."""
import json
from pathlib import Path
from stability import TEST,study,report,MARGINS

TRAIN=TEST
CONFIRM=TEST+('staggered_reversal','sparse_flip','asymmetric_shift','alternating_effort','stable_noisy')
CONFIGS=(
 ('global',.012,.06),('global',.02,.06),('global',.03,.08),('global',.04,.05),
 ('local',.008,.04),('local',.012,.04),('local',.02,.04),('local',.03,.025),
 ('both',.02,.08),('both',.03,.08),('both',.04,.06),('both',.06,.05))
ARMS=('wilson7','dual_wilson')+tuple(f'{m}_{b:g}_{t:g}' for m,b,t in CONFIGS)
N_TRAIN=128; N_TEST=384; SEED_TRAIN=8302026; SEED_TEST=8402026

def main():
    train=report(study(TRAIN,N_TRAIN,SEED_TRAIN,CONFIGS),TRAIN,ARMS)
    eligible=[k for k in ARMS[2:] if train[k]['point_feasible']]
    selected=max(eligible,key=lambda k:train[k]['turnover_relative_reduction']) if eligible else None
    test=report(study(CONFIRM,N_TEST,SEED_TEST,CONFIGS),CONFIRM,ARMS)
    result={'settings':{'train_envs':TRAIN,'test_envs':CONFIRM,'train_worlds_per_env':N_TRAIN,'test_worlds_per_env':N_TEST,
                        'train_seed':SEED_TRAIN,'test_seed':SEED_TEST,'arms':ARMS,'configs':CONFIGS,'margins':MARGINS},
            'selected':selected,'decision':test[selected]['decision'] if selected else 'NO_CANDIDATE',
            'train':train,'test':test,
            'limits':'New candidate family and fresh seeds after fixed-bonus failure. Conditional synthetic results; not real-world confirmation. Other test arms exploratory.'}
    Path(__file__).with_name('adaptive_stability_results.json').write_text(json.dumps(result,separators=(',',':'))+'\n')
    print('Selected',selected,'decision',result['decision'])
    for k,x in test.items():print(k,'gain',round(x['gain_vs_wilson'][0]*100,3),'delta',round(x['delta_vs_dual']['utility']*100,3),
        'turnover saved',round(x['turnover_relative_reduction']*100,2),'worst lower',round(x['worst_env_utility_lower']*100,3),x['decision'])
if __name__=='__main__':main()

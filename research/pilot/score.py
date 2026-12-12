"""Descriptive cohort-level scoring of a frozen pilot, offline only.

No model calls, inferred correctness, automatic efficacy verdict or policy change.
Missing scheduled responses contribute no confirmed success but are not relabeled
as observed errors. Cohorts, not tasks or agents within a cohort, are the units.
"""
import argparse
import json
import csv
from pathlib import Path
from statistics import mean, variance
from math import sqrt

ARMS = ('A','B','C','D')
PHASES = ('pre','post')
STATUSES = ('correct','wrong','abstain','missing')

def unique_strings(values, label):
    if not isinstance(values,list) or not values or not all(isinstance(v,str) and v.strip()==v and v for v in values):
        raise ValueError(label+' must be a nonempty list of IDs')
    if len(set(values))!=len(values):raise ValueError(label+' contains duplicates')
    return tuple(values)

def validate_manifest(manifest):
    if not isinstance(manifest,dict):raise ValueError('invalid manifest')
    panels=manifest['panels']
    if set(panels)!=set(('selection','feedback','pre','post')):
        raise ValueError('four distinct panels required')
    panels={p:unique_strings(ids,p) for p,ids in panels.items()}
    all_tasks=[q for panel in panels.values() for q in panel]
    if len(set(all_tasks))!=len(all_tasks):raise ValueError('panel IDs overlap')
    enrollment={}
    cohorts={}
    for cohort in manifest['cohorts']:
        cid=cohort['cohort_id'];arm=cohort['arm']
        if not isinstance(cid,str) or not cid or cid in cohorts or arm not in ARMS:
            raise ValueError('invalid or duplicate cohort')
        members=unique_strings(cohort['agent_ids'],'agent_ids')
        if any(a in enrollment for a in members):raise ValueError('agent assigned to multiple cohorts')
        cohorts[cid]={'arm':arm,'members':members}
        enrollment.update({a:cid for a in members})
    if set(c['arm'] for c in cohorts.values())!=set(ARMS):
        raise ValueError('all four factorial arms required')
    return panels,cohorts,enrollment

def score(manifest, rows):
    panels,cohorts,enrollment=validate_manifest(manifest)
    domain_map=manifest.get('task_domains')
    domains=()
    if domain_map is not None:
        if not isinstance(domain_map,dict) or set(domain_map)!={q for panel in panels.values() for q in panel} or any(not isinstance(d,str) or not d for d in domain_map.values()):
            raise ValueError('incomplete or invalid task-domain mapping')
        domains=tuple(sorted({domain_map[q] for p in PHASES for q in panels[p]}))
        if any(not any(domain_map[q]==d for q in panels[p]) for p in PHASES for d in domains):
            raise ValueError('each measured domain must occur in both phases')
    observations={}
    for r in rows:
        a,phase,q,status=(r[k] for k in ('agent_id','phase','task_id','status'))
        if a not in enrollment or phase not in PHASES or q not in panels[phase] or status not in STATUSES:
            raise ValueError('observation outside frozen schedule or invalid status')
        key=(a,phase,q)
        if key in observations:raise ValueError('duplicate observation')
        observations[key]=status
    outcomes={}
    for cid,c in cohorts.items():
        outcome={'arm':c['arm'],'agents':len(c['members'])}
        for phase in PHASES:
            counts={s:0 for s in STATUSES}
            absent=0
            for a in c['members']:
                for q in panels[phase]:
                    key=(a,phase,q)
                    absent+=int(key not in observations)
                    counts[observations.get(key,'missing')]+=1
            total=sum(counts.values())
            observed=total-counts['missing']
            outcome[phase]={'scheduled':total,'counts':counts,'absent_records':absent,
                'scheduled_success':counts['correct']/total,
                'missing_sensitivity_bounds':[counts['correct']/total,(counts['correct']+counts['missing'])/total],
                'observed_success':counts['correct']/observed if observed else None,
                'wrong_rate':counts['wrong']/total,'missing_rate':counts['missing']/total}
        outcome['change']=outcome['post']['scheduled_success']-outcome['pre']['scheduled_success']
        pre=outcome['pre']['missing_sensitivity_bounds'];post=outcome['post']['missing_sensitivity_bounds']
        outcome['change_missing_sensitivity_bounds']=[post[0]-pre[1],post[1]-pre[0]]
        outcomes[cid]=outcome
    changes={a:[o['change'] for o in outcomes.values() if o['arm']==a] for a in ARMS}
    arm_results={a:{'independent_cohorts':len(changes[a]),'mean_change':mean(changes[a]),
        'change_missing_sensitivity_bounds':[mean(o['change_missing_sensitivity_bounds'][k] for o in outcomes.values() if o['arm']==a) for k in (0,1)],
        'mean_pre_missing_rate':mean(o['pre']['missing_rate'] for o in outcomes.values() if o['arm']==a),
        'mean_post_missing_rate':mean(o['post']['missing_rate'] for o in outcomes.values() if o['arm']==a),
        'mean_post_wrong_rate':mean(o['post']['wrong_rate'] for o in outcomes.values() if o['arm']==a)} for a in ARMS}
    def contrast(weights):
        estimate=sum(w*mean(changes[a]) for a,w in weights.items())
        se=sqrt(sum(w*w*variance(changes[a])/len(changes[a]) for a,w in weights.items())) if all(len(changes[a])>=2 for a in weights) else None
        # Worst-case completion of unknown binary outcomes, without assuming
        # that missingness is random. The sign chooses the extremal arm bound.
        lower=sum(w*arm_results[a]['change_missing_sensitivity_bounds'][0 if w>=0 else 1] for a,w in weights.items())
        upper=sum(w*arm_results[a]['change_missing_sensitivity_bounds'][1 if w>=0 else 0] for a,w in weights.items())
        return {'estimate':estimate,'descriptive_se':se,'missing_sensitivity_bounds':[lower,upper]}
    result={'unit':'cohort','outcome':'confirmed success per scheduled evaluation',
        'cohorts':outcomes,'arms':arm_results,'contrasts':{
        'feedback_given_selection_D_minus_B':contrast({'D':1,'B':-1}),
        'feedback_without_selection_C_minus_A':contrast({'C':1,'A':-1}),
        'selection_without_feedback_B_minus_A':contrast({'B':1,'A':-1}),
        'factorial_interaction':contrast({'D':1,'B':-1,'C':-1,'A':1})},
        'decision':'NOT_EVALUATED',
        'limits':['No confirmatory test or budget matching is performed.',
                  'Panel-ID disjointness does not establish semantic independence.',
                  'Absent records are reported as missing, not observed wrong responses.',
                  'Missing-sensitivity bounds describe worst-case completion, not sampling confidence intervals or causal effects.',
                  'The operator must establish randomization, cohort independence, grading and data provenance.']}
    # Reuse exactly the same estimand and missingness handling in each domain.
    if domains:
        result['by_domain']={}
        for domain in domains:
            filtered={p:[q for q in panels[p] if domain_map[q]==domain] for p in PHASES}
            child={'cohorts':manifest['cohorts'],'panels':{
                'selection':list(panels['selection']),'feedback':list(panels['feedback']),**filtered}}
            rows=[{'agent_id':a,'phase':p,'task_id':q,'status':v}
                  for (a,p,q),v in observations.items() if domain_map[q]==domain]
            sub=score(child,rows)
            result['by_domain'][domain]={'arms':sub['arms'],'contrasts':sub['contrasts']}
    return result

def main(argv=None):
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('manifest');p.add_argument('observations')
    args=p.parse_args(argv)
    with open(args.observations,newline='',encoding='utf-8') as f:
        result=score(json.loads(Path(args.manifest).read_text(encoding='utf-8')),csv.DictReader(f))
    print(json.dumps(result,indent=2,allow_nan=False))
if __name__=='__main__':main()

import copy
import unittest
from score import score

class PilotScoreTests(unittest.TestCase):
    def setUp(self):
        self.m={'panels':{'selection':['s'],'feedback':['f'],'pre':['p1','p2'],'post':['q1','q2']},
            'cohorts':[{'cohort_id':'c'+a,'arm':a,'agent_ids':['a'+a]} for a in 'ABCD']}
        self.rows=[{'agent_id':'a'+a,'phase':phase,'task_id':q,'status':'correct'}
            for a in 'ABCD' for phase,qs in [('pre',['p1','p2']),('post',['q1','q2'])] for q in qs]

    def test_missing_original_agents_retained(self):
        r=score(self.m,[x for x in self.rows if not (x['agent_id']=='aD' and x['phase']=='post')])
        self.assertEqual(r['cohorts']['cD']['post']['counts']['missing'],2)
        self.assertEqual(r['cohorts']['cD']['post']['counts']['wrong'],0)
        self.assertEqual(r['cohorts']['cD']['post']['absent_records'],2)
        self.assertIsNone(r['cohorts']['cD']['post']['observed_success'])
        self.assertEqual(r['contrasts']['feedback_given_selection_D_minus_B']['estimate'],-1)
        self.assertEqual(r['decision'],'NOT_EVALUATED')

    def test_factorial_contrasts(self):
        rows=[dict(x) for x in self.rows]
        for r in rows:
            if r['agent_id']=='aD' and r['phase']=='pre':r['status']='wrong'
        result=score(self.m,rows)
        self.assertEqual(result['contrasts']['feedback_given_selection_D_minus_B']['estimate'],1)
        self.assertEqual(result['contrasts']['factorial_interaction']['estimate'],1)
        self.assertIsNone(result['contrasts']['factorial_interaction']['descriptive_se'])

    def test_duplicate_observation_rejected(self):
        with self.assertRaisesRegex(ValueError,'duplicate observation'):
            score(self.m,self.rows+[self.rows[0]])

    def test_overlap_and_crossover_rejected(self):
        m=copy.deepcopy(self.m);m['panels']['feedback']=['q1']
        with self.assertRaisesRegex(ValueError,'overlap'):score(m,self.rows)
        m=copy.deepcopy(self.m);m['cohorts'][1]['agent_ids']=['aA']
        with self.assertRaisesRegex(ValueError,'multiple cohorts'):score(m,self.rows)

    def test_outside_schedule_rejected(self):
        row=dict(self.rows[0],task_id='s')
        with self.assertRaisesRegex(ValueError,'outside frozen schedule'):score(self.m,[row])

    def test_cohort_weighting_not_question_pseudoreplication(self):
        m=copy.deepcopy(self.m)
        m['cohorts'].append({'cohort_id':'cD2','arm':'D','agent_ids':['x','y']})
        m['cohorts'].append({'cohort_id':'cB2','arm':'B','agent_ids':['z']})
        rows=self.rows+[{'agent_id':a,'phase':'post','task_id':q,'status':'correct'} for a in ('x','y') for q in ('q1','q2')]
        r=score(m,rows)
        self.assertEqual(r['arms']['D']['independent_cohorts'],2)
        self.assertEqual(r['arms']['D']['mean_change'],.5)
        self.assertAlmostEqual(r['contrasts']['feedback_given_selection_D_minus_B']['descriptive_se'],.5)
    def test_pre_missing_can_explain_apparent_improvement(self):
        rows=[r for r in self.rows if not(r['agent_id']=='aD' and r['phase']=='pre')]
        r=score(self.m,rows)
        d=r['contrasts']['feedback_given_selection_D_minus_B']
        self.assertEqual(d['estimate'],1)
        self.assertEqual(d['missing_sensitivity_bounds'],[0,1])
        self.assertEqual(r['arms']['D']['mean_pre_missing_rate'],1)

    def test_missing_bounds_exact_when_complete(self):
        r=score(self.m,self.rows)
        for c in r['contrasts'].values():
            self.assertEqual(c['missing_sensitivity_bounds'],[c['estimate'],c['estimate']])

    def test_negative_arm_sign_uses_correct_bound(self):
        rows=[r for r in self.rows if not(r['agent_id']=='aB' and r['phase']=='pre')]
        d=score(self.m,rows)['contrasts']['feedback_given_selection_D_minus_B']
        self.assertEqual(d['estimate'],-1)
        self.assertEqual(d['missing_sensitivity_bounds'],[-1,0])

if __name__=='__main__':unittest.main()

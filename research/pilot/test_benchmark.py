import copy
import json
import unittest
import tempfile
from pathlib import Path
from benchmark import generate,prompts,manifest,grade,validate,private_json,digest,DOMAINS,PANELS
from score import score

class BenchmarkTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.key=generate(b'fixture-seed-not-secret-20261212',4)

    def test_reproducible_balanced_disjoint_panels(self):
        self.assertEqual(self.key,generate(b'fixture-seed-not-secret-20261212',4))
        ids=[]
        for p in PANELS:
            panel=self.key['panels'][p]
            self.assertEqual(len(panel),12)
            for d in DOMAINS:self.assertEqual(sum(q['domain']==d for q in panel),4)
            ids.extend(q['task_id'] for q in panel)
        self.assertEqual(len(ids),len(set(ids)))
        self.assertNotEqual(self.key['commitment'],generate(b'different-fixture-seed-20261212',4)['commitment'])

    def test_prompt_has_no_private_material(self):
        p=prompts(self.key,'pre')
        self.assertEqual(set(p),{'version','commitment','phase','tasks'})
        self.assertTrue(all(set(q)=={'task_id','domain','question'} for q in p['tasks']))
        self.assertNotIn('seed_commitment',p)

    def test_tamper_detection(self):
        modified=copy.deepcopy(self.key)
        modified['panels']['pre'][0]['answer']+=1
        with self.assertRaisesRegex(ValueError,'commitment mismatch'):validate(modified)

    def test_grading_and_no_answer_leak(self):
        q=self.key['panels']['pre'][0]
        def row(a,response):return {'agent_id':a,'phase':'pre','task_id':q['task_id'],'response':response}
        got=grade(self.key,[row('a',str(q['answer'])),row('b',str(q['answer']+1)),row('c','not integer'),row('d',None)])
        self.assertEqual([x['status'] for x in got],['correct','wrong','abstain','missing'])
        self.assertTrue(all(set(x)=={'agent_id','phase','task_id','status'} for x in got))
        with self.assertRaises(ValueError):grade(self.key,[row('a','1'),row('a','1')])
        with self.assertRaises(ValueError):grade(self.key,[row('a','1')|{'phase':'feedback'}])

    def test_end_to_end_scoring_fixture(self):
        cohorts=[{'cohort_id':'c'+a,'arm':a,'agent_ids':[a]} for a in 'ABCD']
        m=manifest(self.key,cohorts)
        rows=[{'agent_id':a,'phase':p,'task_id':q['task_id'],'response':str(q['answer'])}
              for a in 'ABCD' for p in ('pre','post') for q in self.key['panels'][p]]
        result=score(m,grade(self.key,rows))
        self.assertEqual(result['contrasts']['feedback_given_selection_D_minus_B']['estimate'],0)
        self.assertEqual(result['decision'],'NOT_EVALUATED')
        self.assertEqual(set(result['by_domain']),set(DOMAINS))
        for d in DOMAINS:self.assertEqual(result['by_domain'][d]['contrasts']['feedback_given_selection_D_minus_B']['estimate'],0)

    def test_private_new_files_only(self):
        with tempfile.TemporaryDirectory() as d:
            p=Path(d)/'key.json';private_json(p,self.key)
            self.assertEqual(p.stat().st_mode&0o777,0o600)
            with self.assertRaises(FileExistsError):private_json(p,self.key)
            self.assertEqual(json.loads(p.read_text()),self.key)

    def test_invalid_seed_or_size(self):
        for seed,n in [(b'short',8),(b'long-enough-fixture-seed',0),(b'long-enough-fixture-seed',True),(b'long-enough-fixture-seed',65)]:
            with self.assertRaises(ValueError):generate(seed,n)

    def test_rehashed_key_does_not_match_frozen_commitment(self):
        modified=copy.deepcopy(self.key)
        modified['panels']['pre'][0]['answer']+=1
        modified['commitment']=digest({k:v for k,v in modified.items() if k!='commitment'})
        with self.assertRaisesRegex(ValueError,'independently frozen'):
            validate(modified,self.key['commitment'])

    def test_domain_mapping_must_cover_schedule(self):
        m=manifest(self.key,[{'cohort_id':'c'+a,'arm':a,'agent_ids':[a]} for a in 'ABCD'])
        m['task_domains'].pop(next(iter(m['task_domains'])))
        with self.assertRaisesRegex(ValueError,'task-domain mapping'):score(m,[])

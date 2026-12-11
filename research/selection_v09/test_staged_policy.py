import unittest
import numpy as np
from budget_v09 import choose_pair, top
from staged_policy import screen,select

class StagedPolicyTests(unittest.TestCase):
    def setUp(self):
        r=np.random.default_rng(20261212)
        self.ids=tuple(f"a{i:02d}" for i in range(48))
        self.tasks=tuple(f"q{i:03d}" for i in range(256))
        self.y=r.random((48,256))<r.uniform(.3,.9,(48,1))
        self.a=r.random((48,256))<np.where(self.y,.95,.1)
        self.plan=screen(self.ids,self.tasks[:32],self.y[:,:32])
        self.ix=[self.ids.index(x) for x in self.plan.finalist_ids]

    def test_reference_equivalence(self):
        result=select(self.plan,self.plan.finalist_ids,self.tasks,self.y[self.ix],self.a[self.ix])
        ix=np.sort(top(self.y[:,:32],12))
        pair=choose_pair(self.y[ix],self.a[ix],ix)
        self.assertEqual(result["team"],[self.ids[i] for i in pair])
        self.assertEqual(result["evaluation_responses"],4224)
        self.assertFalse(result["production_applied"])

    def test_complete_binary_evidence(self):
        y=self.y[self.ix].astype(int);y[0,0]=-1
        with self.assertRaises(ValueError):
            select(self.plan,self.plan.finalist_ids,self.tasks,y,self.a[self.ix])
        with self.assertRaises(ValueError):
            screen(self.ids,self.tasks[:32],self.y[:,:31])

    def test_frozen_identity_and_tasks(self):
        with self.assertRaises(ValueError):
            select(self.plan,self.plan.finalist_ids[::-1],self.tasks,self.y[self.ix],self.a[self.ix])
        with self.assertRaises(ValueError):
            select(self.plan,self.plan.finalist_ids,self.tasks[:255]+(self.tasks[0],),self.y[self.ix],self.a[self.ix])

    def test_reference_many_seeds(self):
        for seed in range(128):
            r=np.random.default_rng(seed)
            y=r.random((48,256))<r.uniform(.2,.9,(48,1))
            a=r.random((48,256))<np.where(y,.9,.2)
            p=screen(self.ids,self.tasks[:32],y[:,:32])
            ix=np.sort(top(y[:,:32],12))
            result=select(p,p.finalist_ids,self.tasks,y[ix],a[ix])
            self.assertEqual(result["team"],[self.ids[i] for i in choose_pair(y[ix],a[ix],ix)])

    def test_screening_evidence_is_immutable(self):
        y=self.y[self.ix].copy();y[0,0]=not y[0,0]
        with self.assertRaises(ValueError):
            select(self.plan,self.plan.finalist_ids,self.tasks,y,self.a[self.ix])

    def test_small_pilot_not_mislabeled(self):
        p=screen(self.ids[:4],self.tasks[:32],self.y[:4,:32],finalist_count=2,total_questions=64)
        ix=[self.ids.index(x) for x in p.finalist_ids]
        r=select(p,p.finalist_ids,self.tasks[:64],self.y[ix,:64],self.a[ix,:64])
        self.assertEqual(r["policy_id"],"rank_screen_pair_experimental@1")
        self.assertEqual(r["evaluation_responses"],192)

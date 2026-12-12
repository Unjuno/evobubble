import unittest
import numpy as np
from sequential import N,T,M,L,ARMS,STEPS,cost,select_paths,top
from confirm import groups

class SequentialTests(unittest.TestCase):
    def setUp(self):
        self.rng=np.random.default_rng(17)
        self.Y=self.rng.random((N,T))<.6
        self.A=self.rng.random((N,T))<np.where(self.Y,.95,.1)
    def test_cost(self):
        self.assertEqual(cost(192),3456)
        self.assertEqual(cost(256),4224)
        self.assertAlmostEqual(1-cost(256)/(N*T),.65625)
    def test_all_arms_and_limits(self):
        result=select_paths(self.Y,self.A)
        self.assertEqual(set(result),set(ARMS))
        shortlist=set(top(self.Y[:,:M],L))
        for key,(pair,c,n) in result.items():
            self.assertEqual(len(set(pair)),2)
            if key=='full':self.assertEqual(c,N*T);continue
            self.assertTrue(set(pair)<=shortlist)
            self.assertEqual(c,cost(n));self.assertIn(n,STEPS)
    def test_no_unobserved_suffix_dependence(self):
        for key,(pair,c,n) in select_paths(self.Y,self.A).items():
            if key=='full' or n==T:continue
            y=self.Y.copy();a=self.A.copy();y[:,n:]=~y[:,n:];a[:,n:]=~a[:,n:]
            self.assertEqual(select_paths(y,a)[key],(pair,c,n),key)
    def test_no_screened_out_data_dependence(self):
        keep=set(top(self.Y[:,:M],L));drop=[i for i in range(N) if i not in keep]
        y=self.Y.copy();a=self.A.copy();y[drop,M:]=~y[drop,M:];a[drop,M:]=~a[drop,M:]
        old,new=select_paths(self.Y,self.A),select_paths(y,a)
        for key in ARMS:
            if key!='full':self.assertEqual(old[key],new[key])
    def test_v09_confirmation_equivalence(self):
        pair,c,n=select_paths(self.Y,self.A)['v09']
        self.assertEqual(tuple(groups(self.Y,self.A)['v09']),pair)
    def test_stability_rule(self):
        y=np.zeros((N,T),bool);y[:2]=True;a=y.copy()
        result=select_paths(y,a)
        self.assertEqual(result['stable_2_96'],((0,1),cost(96),96))
        self.assertEqual(result['half_agree_128'],((0,1),cost(128),128))
if __name__=='__main__':unittest.main()

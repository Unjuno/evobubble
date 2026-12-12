"""Cross-check vectorized empirical pair utility with direct case averaging."""
import itertools
import unittest
import numpy as np
from budget_v09 import pair_stats
from world_v08 import task_metrics

class PairAuditTests(unittest.TestCase):
    def test_all_binary_pair_cases(self):
        for bits in itertools.product((False,True),repeat=4):
            y=np.array(bits[:2],dtype=bool).reshape(2,1)
            a=np.array(bits[2:],dtype=bool).reshape(2,1)
            c,w,m=pair_stats(y,a)
            active=[i for i in range(2) if a[i,0]]
            correct=sum(y[i,0] for i in active)/len(active) if active else 0
            wrong=1-correct if active else 0
            self.assertAlmostEqual(c[0,1],correct)
            self.assertAlmostEqual(w[0,1],wrong)
            self.assertAlmostEqual(m[0,1],y.mean())

    def test_vectorized_matches_reference_for_random_panels(self):
        rng=np.random.default_rng(20261212)
        for _ in range(256):
            y=rng.random((8,31))<.6
            a=rng.random((8,31))<.7
            c,w,m=pair_stats(y,a)
            for i,j in itertools.combinations(range(8),2):
                member,_,checked,wrong=task_metrics(y,a,[i,j])
                self.assertAlmostEqual(c[i,j],checked.mean(),places=12)
                self.assertAlmostEqual(w[i,j],wrong.mean(),places=12)
                self.assertAlmostEqual(m[i,j],member.mean(),places=12)

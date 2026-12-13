import unittest
import numpy as np
from compare import ARMS,K,run_worlds,scores,wilson
from evobubble.policies import Evidence,dual_wilson_shadow

class ModelAgreementTests(unittest.TestCase):
    def test_service_ranking_matches_study(self):
        rng=np.random.default_rng(7412026)
        for _ in range(256):
            n=48
            count=rng.integers(0,120,n)
            w7=rng.random(n)*count
            w3=rng.random(n)*w7
            s7=rng.random(n)*w7
            s3=rng.random(n)*w3
            sums={3:s3,7:s7,14:s7}
            weights={3:w3,7:w7,14:w7}
            score=scores(sums,weights)[ARMS.index('dual_wilson')]
            gate=(count>=6)&(w7>=3)&(wilson(s7,w7)>=.30)
            ids=[f'{i:02d}' for i in range(n)]
            expected={ids[i] for i in np.argsort(-np.where(gate,score,-np.inf),kind='stable')[:K] if gate[i]}
            got=dual_wilson_shadow(
                [(a,Evidence(float(s7[i]),float(w7[i]),int(count[i]))) for i,a in enumerate(ids)],
                [(a,Evidence(float(s3[i]),float(w3[i]),int(count[i]))) for i,a in enumerate(ids)])
            self.assertEqual(expected,{r['agent'] for r in got if r['member']})

    def test_common_gate_and_replay(self):
        a=run_worlds('combined',8,20261213)
        np.testing.assert_array_equal(a,run_worlds('combined',8,20261213))
        np.testing.assert_array_equal(a[:,:,3],np.broadcast_to(a[:1,:,3],a[:,:,3].shape))
        self.assertTrue(np.all(np.isfinite(a)))
        self.assertTrue(np.all(a[:,:,2]>=-1e-12))

import unittest
from itertools import combinations
import numpy as np
from stability import BONUSES,run_worlds,report,ARMS
from adaptive_stability import CONFIGS,ARMS as ADAPTIVE_ARMS

class StabilityTests(unittest.TestCase):
    def test_fixed_replay_and_common_gate(self):
        a=run_worlds('reversal',8,20261213)
        np.testing.assert_array_equal(a,run_worlds('reversal',8,20261213))
        np.testing.assert_array_equal(a,run_worlds('reversal',8,20261213,
            tuple(('fixed',v,0.) for v in BONUSES[1:])))
        np.testing.assert_array_equal(a[:,:,2],np.broadcast_to(a[:1,:,2],a[:,:,2].shape))
        self.assertTrue(np.all(np.isfinite(a)))
        self.assertTrue(np.all((a>=0)&(a<=1)))

    def test_adaptive_common_gate_and_baseline(self):
        a=run_worlds('hard_shift',8,20261213)
        b=run_worlds('hard_shift',8,20261213,CONFIGS)
        np.testing.assert_array_equal(a[:2],b[:2])
        np.testing.assert_array_equal(b[:,:,2],np.broadcast_to(b[:1,:,2],b[:,:,2].shape))
        self.assertEqual(len(b),len(ADAPTIVE_ARMS))
        self.assertEqual(set(report(b[None],('hard_shift',),ADAPTIVE_ARMS)),set(ADAPTIVE_ARMS))
        self.assertEqual(set(report(a[None],('hard_shift',))),set(ARMS))

    def test_one_step_linear_switching_objective_exact(self):
        rng=np.random.default_rng(123)
        for _ in range(128):
            scores=rng.random(8)
            previous=set(rng.choice(8,3,replace=False).tolist())
            penalty=rng.random(8)*.1
            adjusted=scores+penalty*np.array([i in previous for i in range(8)])
            chosen=tuple(np.argsort(-adjusted,kind='stable')[:3])
            def utility(group):
                return sum(scores[i] for i in group)-sum(penalty[i] for i in previous if i not in group)
            self.assertAlmostEqual(utility(chosen),max(map(utility,combinations(range(8),3))))

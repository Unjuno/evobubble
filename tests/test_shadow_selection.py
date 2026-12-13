"""Experimental selection must not alter live eligibility or account state."""
import random
import tempfile
import time
import unittest
from pathlib import Path
from evobubble.core import Core,AppError
from evobubble.policies import (Evidence,POLICIES,select,dual_wilson_shadow,
                                DUAL_WILSON_SHADOW,SHADOW_KEYS)
from evobubble.mcp_stdio import catalog
from test_core import solve

class ShadowSelectionTests(unittest.TestCase):
    def test_same_gate_and_capacity_for_random_evidence(self):
        rng=random.Random(20261213)
        for _ in range(250):
            a=[];b=[]
            for i in range(48):
                count=rng.randrange(0,90)
                w=rng.random()*count;w3=rng.random()*w
                s=rng.random()*w;s3=rng.random()*w3
                a.append((str(i),Evidence(s,w,count)))
                b.append((str(i),Evidence(s3,w3,count)))
            base=select(a,POLICIES['wilson@1'])
            cand=dual_wilson_shadow(a,b)
            self.assertEqual({r['agent'] for r in base if r['reason'] in ('eligible','capacity')},
                             {r['agent'] for r in cand if r['reason'] in ('eligible','capacity')})
            self.assertEqual(sum(r['member'] for r in base),sum(r['member'] for r in cand))
            self.assertEqual(cand,dual_wilson_shadow(list(reversed(a)),list(reversed(b))))

    def test_switch_requires_enough_recent_evidence(self):
        a=[('a',Evidence(40,50,60)),('b',Evidence(40,50,60)),('c',Evidence(40,50,60))]
        b=[('a',Evidence(1,15,60)),('b',Evidence(4,5,60)),('c',Evidence(24,30,60))]
        r={x['agent']:x for x in dual_wilson_shadow(a,b)}
        self.assertEqual(r['a']['rank_timescale_hours'],72)
        self.assertEqual(r['b']['rank_timescale_hours'],168)
        self.assertEqual(r['c']['rank_timescale_hours'],168)

    def test_mismatched_pool_rejected(self):
        with self.assertRaises(ValueError):
            dual_wilson_shadow([('a',Evidence(1,1,1))],[])

    def test_operator_shadow_cannot_be_live_policy(self):
        with tempfile.TemporaryDirectory() as d:
            c=Core(str(Path(d)/'test.db'))
            a=c.register('a','v1')['agent_id']
            for _ in range(8):
                t=c.task_get(a,'arithmetic')
                c.task_submit(a,t['id'],solve(t))
            with c.tx(read_only=True) as db:
                before=db.execute("SELECT policy FROM policies WHERE domain='arithmetic'").fetchone()[0]
                history=db.execute('SELECT COUNT(*) FROM audit').fetchone()[0]
            r=c.shadow_policy('arithmetic',DUAL_WILSON_SHADOW)
            self.assertTrue(r['shadow_only'])
            self.assertFalse(r['applied'])
            self.assertEqual(r['active_members'],r['candidate_members'])
            self.assertIn(DUAL_WILSON_SHADOW,SHADOW_KEYS)
            self.assertNotIn(DUAL_WILSON_SHADOW,POLICIES)
            self.assertNotIn('shadow_policy',catalog(c,a))
            with self.assertRaisesRegex(AppError,'unknown_policy'):
                c.set_policy('arithmetic',DUAL_WILSON_SHADOW)
            with c.tx(read_only=True) as db:
                self.assertEqual(db.execute("SELECT policy FROM policies WHERE domain='arithmetic'").fetchone()[0],before)
                self.assertEqual(db.execute('SELECT COUNT(*) FROM audit').fetchone()[0],history)
            self.assertEqual(c.me(a)['communities'][0]['policy'],'wilson@1')

    def test_actual_drift_fixture(self):
        # New observations are deliberately generated as fixtures rather than
        # real model responses. Old evidence is retained.
        with tempfile.TemporaryDirectory() as d:
            c=Core(str(Path(d)/'test.db'));now=time.time()
            ids=[c.register(str(i),'v1')['agent_id'] for i in range(8)]
            tasks=[];outcomes=[]
            for i,a in enumerate(ids):
                for day in range(15):
                    for j in range(6):
                        ident=f'{i}-{day}-{j}'
                        at=now-(14-day)*86400
                        ok=int((day<11 and i<4) or (day>=11 and i>=4))
                        tasks.append((ident,a,1,'arithmetic','fixture',0,at,1))
                        outcomes.append((ident,a,1,'arithmetic',ok,at))
            with c.tx() as db:
                db.executemany('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?)',tasks)
                db.executemany('INSERT INTO outcomes VALUES (?,?,?,?,?,?)',outcomes)
            result=c.shadow_policy('arithmetic',DUAL_WILSON_SHADOW)
            self.assertGreater(result['short_timescale_candidates'],0)
            self.assertFalse(result['applied'])

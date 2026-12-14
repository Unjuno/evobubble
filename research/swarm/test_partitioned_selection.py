import random
import unittest
from dataclasses import replace
from partitioned_selection import summarize_shard,merge
from evobubble.policies import Evidence,POLICIES,select

class PartitionedSelectionTests(unittest.TestCase):
    def test_exact_membership_for_all_registered_policies(self):
        rng=random.Random(20261214)
        for _ in range(256):
            n=rng.randrange(1,257);shard_count=rng.randrange(1,17)
            groups=[[] for _ in range(shard_count)]
            rows=[]
            for i in range(n):
                total=rng.randrange(0,32)
                ev=Evidence(rng.randrange(total+1),total,total)
                row=(f'a{i:05d}',ev);rows.append(row)
                groups[rng.randrange(shard_count)].append(row)
            for p in POLICIES.values():
                expected=select(rows,p)
                parts=[summarize_shard(str(i),'fixture',g,p) for i,g in enumerate(groups)]
                result=merge(list(reversed(parts)),p,'fixture',[str(i) for i in range(shard_count)])
                self.assertEqual(result['members'],tuple(r['agent'] for r in expected if r['member']))
                self.assertEqual(result['eligible'],sum(r['reason'] in ('eligible','capacity') for r in expected))

    def test_exact_ties_and_empty_shard(self):
        p=POLICIES['wilson@1']
        rows=[(f'a{i:02d}',Evidence(10,10,10)) for i in range(32)]
        s=[summarize_shard('a','t',rows[::2],p),
           summarize_shard('b','t',rows[1::2],p),summarize_shard('c','t',[],p)]
        self.assertEqual(merge(s,p,'t',('a','b','c'))['members'],tuple(a for a,_ in rows[:6]))

    def test_incomplete_and_mismatched_snapshots_rejected(self):
        p=POLICIES['wilson@1'];s=summarize_shard('a','t',[],p)
        for parts in ([s], [s,s], [s,replace(s,shard_id='b',snapshot='other')]):
            with self.assertRaises(ValueError):merge(parts,p,'t',('a','b'))
        with self.assertRaises(ValueError):
            summarize_shard('a','t',[('a',Evidence(1,1,1)),('a',Evidence(1,1,1))],p)

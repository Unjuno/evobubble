import random
import tempfile
import time
import unittest
from pathlib import Path
from evobubble.core import Core,DOMAINS
from evobubble.evidence import borderline
from evobubble.policies import Evidence,POLICIES,select,compact_selection

class CompactSelectionTests(unittest.TestCase):
    def test_equivalent_rows_and_replay_guards(self):
        rng=random.Random(20261214)
        for _ in range(512):
            rows=[]
            for i in range(rng.randrange(0,257)):
                n=rng.randrange(0,65);total=rng.uniform(0,n)
                success=total*rng.random()
                if i%9==0:total=float(n);success=float(n//2)
                rows.append((f'a{i:03d}',Evidence(success,total,n)))
            signatures={a:(a,ev) for a,ev in rows}
            own=rng.choice(rows)[0] if rows else 'absent'
            for p in POLICIES.values():
                ranked=select(rows,p)
                got,guard=compact_selection(rows,p,own,signatures)
                self.assertEqual(got['members'],tuple(r['agent'] for r in ranked if r['member']))
                self.assertEqual(got['own'],next((r for r in ranked if r['agent']==own),None))
                eligible=sum(r['reason'] in ('eligible','capacity') for r in ranked)
                self.assertEqual(got['eligible'],eligible)
                self.assertEqual(got['capacity'],p.capacity_for(eligible))
                self.assertEqual(guard,borderline(rows,ranked,signatures,p))
    def test_boundary_ties_and_floors(self):
        rows=[(str(i),Evidence(6,6,6)) for i in range(50)]+[('floor',Evidence(1,3,6))]
        for p in POLICIES.values():
            for signatures in ({a:b'same' for a,_ in rows},{a:a for a,_ in rows}):
                r=select(rows,p);s,g=compact_selection(rows,p,'3',signatures)
                self.assertEqual(g,borderline(rows,r,signatures,p))
                self.assertEqual(s['members'],tuple(x['agent'] for x in r if x['member']))
    def test_real_transaction_snapshot_matches_full_ranking(self):
        with tempfile.TemporaryDirectory() as d:
            c=Core(str(Path(d)/'fixture.db'));now=time.time()
            ids=[c.register(str(i),'fixture')['agent_id'] for i in range(16)]
            tasks=[];outcomes=[]
            for i,a in enumerate(ids):
                for domain in DOMAINS:
                    for j in range(32):
                        ident=f'{i}-{domain}-{j}';at=now-j*120
                        tasks.append((ident,a,1,domain,'fixture',0,at,1))
                        outcomes.append((ident,a,1,domain,int((i+j)%5!=0),at))
            with c.tx() as db:
                db.executemany('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?)',tasks)
                db.executemany('INSERT INTO outcomes VALUES (?,?,?,?,?,?)',outcomes)
            from unittest.mock import patch
            for p in POLICIES:
                for domain in DOMAINS:c.set_policy(domain,p)
                with patch('evobubble.core.time.time',return_value=now),c.tx(read_only=True) as db:
                    for domain in DOMAINS:
                        key,full=c.membership(db,domain)
                        for a in ids:
                            got_key,summary=c.membership_summary(db,domain,a)
                            self.assertEqual(got_key,key)
                            self.assertEqual(summary['own'],next(r for r in full if r['agent']==a))
                            self.assertEqual(summary['members'],tuple(r['agent'] for r in full if r['member']))

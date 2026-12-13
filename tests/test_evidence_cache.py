"""Regression against raw evidence, including SQLite transaction lifetimes."""
import math
import random
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch
from evobubble import evidence
from evobubble.core import Core, AppError
from evobubble.policies import Evidence, POLICIES, aggregate, select
from evobubble.storage import backup_db, verify_db
from test_core import solve

class EvidenceMathTests(unittest.TestCase):
    def test_factored_evidence_matches_reference(self):
        rng=random.Random(20261213)
        for size in (1,6,48,512,4096):
            rows=[(rng.randrange(2),rng.uniform(0,10**7)) for _ in range(size)]
            for p in POLICIES.values():
                summary=evidence.summarize(rows,p)
                for delta in (0.,1.,10**5,10**7,10**9):
                    now=summary.anchor+delta
                    expected=aggregate(rows,now,p);got=summary.at(now,p)
                    self.assertEqual(got.count,expected.count)
                    self.assertTrue(math.isclose(got.total,expected.total,rel_tol=1e-10,abs_tol=1e-13))
                    self.assertTrue(math.isclose(got.successes,expected.successes,rel_tol=1e-10,abs_tol=1e-13))
                self.assertIsNone(summary.at(summary.anchor-1,p))

    def test_near_capacity_boundary_replay_guard(self):
        p=replace(POLICIES['mean@1'],capacity=1)
        rows=[('a',Evidence(8,10,10)),('b',Evidence(8+1e-11,10,10))]
        self.assertTrue(evidence.borderline(rows,select(rows,p),{'a':b'a','b':b'b'},p))
        exact=[('a',Evidence(8,10,10)),('b',Evidence(8,10,10))]
        self.assertFalse(evidence.borderline(exact,select(exact,p),{'a':b'x','b':b'x'},p))
        threshold=[('a',Evidence(3,10,10))]
        self.assertTrue(evidence.borderline(threshold,select(threshold,p),{'a':b'a'},p))

class EvidenceCacheTests(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory();self.addCleanup(tmp.cleanup)
        self.path=str(Path(tmp.name)/'fixture.db')
        self.core=Core(self.path)
        self.a=self.core.register('A','v1')
        self.b=self.core.register('B','v1')
        self.ai=self.a['agent_id'];self.bi=self.b['agent_id']

    def add(self,c,a,correct=1):
        t=c.task_get(a,'arithmetic')
        c.task_submit(a,t['id'],solve(t)+(not correct))
        return t

    def compare(self,c,now=None):
        now=time.time() if now is None else now
        with c.tx(read_only=True) as db:
            for domain in ('arithmetic','algebra','optimization'):
                for p in POLICIES.values():
                    ref=select(c.candidates(db,domain,p,now),p)
                    got=c.ranked_candidates(db,domain,p,now)
                    a={r['agent']:r for r in ref};b={r['agent']:r for r in got}
                    self.assertEqual(set(a),set(b))
                    for key in a:
                        for field in ('member','reason','evidence_count','score_kind'):
                            self.assertEqual(a[key][field],b[key][field],(domain,p.name,key,field))
                        for field in ('effective_weight','score','observed_weighted_accuracy'):
                            x,y=a[key][field],b[key][field]
                            if x is None:self.assertIsNone(y)
                            else:self.assertTrue(math.isclose(x,y,rel_tol=1e-10,abs_tol=1e-11),(field,x,y))

    def test_warm_cache_and_per_group_invalidation(self):
        for a in (self.ai,self.bi):
            for i in range(8):self.add(self.core,a,i%3!=0)
        with self.core.tx(read_only=True) as db:
            p=POLICIES['wilson@1']; now=time.time()
            with patch('evobubble.evidence._rows',wraps=evidence._rows) as scan:
                self.core.ranked_candidates(db,'arithmetic',p,now)
                self.assertEqual(scan.call_count,2)
                self.core.ranked_candidates(db,'arithmetic',p,now+5)
                self.assertEqual(scan.call_count,2)
        another=Core(self.path)
        self.add(another,self.ai,1)
        with self.core.tx(read_only=True) as db,patch('evobubble.evidence._rows',wraps=evidence._rows) as scan,patch('evobubble.evidence._tail',wraps=evidence._tail) as tail:
            self.core.ranked_candidates(db,'arithmetic',p,time.time())
            self.assertEqual(scan.call_count,0)
            self.assertEqual(tail.call_count,1)
        self.compare(self.core)
        self.compare(another)

    def test_rolled_back_revision_never_published(self):
        c=self.core
        for _ in range(8):self.add(c,self.ai,1)
        self.compare(c)
        t=c.task_get(self.ai,'arithmetic')
        before=set(c._evidence_cache.entries)
        with self.assertRaises(RuntimeError):
            with c.tx() as db:
                db.execute('UPDATE tasks SET submitted=1 WHERE id=?',(t['id'],))
                db.execute('INSERT INTO outcomes VALUES (?,?,?,?,?,?)',(t['id'],self.ai,1,'arithmetic',1,time.time()))
                c.ranked_candidates(db,'arithmetic',POLICIES['wilson@1'],time.time())
                raise RuntimeError('test rollback')
        self.assertEqual(set(c._evidence_cache.entries),before)
        c.task_submit(self.ai,t['id'],solve(t)+1)
        self.compare(c)
        self.assertLess(c.me(self.ai)['communities'][0]['observed_weighted_accuracy'],1)

    def test_old_snapshot_and_new_revision_remain_separate(self):
        c=self.core
        for _ in range(8):self.add(c,self.ai,1)
        other=Core(self.path);p=POLICIES['wilson@1'];now=time.time()
        with c.tx(read_only=True) as db:
            before=c.ranked_candidates(db,'arithmetic',p,now)
            self.add(other,self.ai,0)
            self.assertEqual(c.ranked_candidates(db,'arithmetic',p,now),before)
        self.compare(c)
        self.assertEqual(c.me(self.ai)['communities'][0]['evidence_count'],9)

    def test_update_delete_and_future_timestamp(self):
        c=self.core
        t=self.add(c,self.ai,1)
        for _ in range(7):self.add(c,self.ai,1)
        self.compare(c)
        other=Core(self.path)
        with other.tx() as db:
            db.execute('UPDATE outcomes SET correct=0,created=? WHERE task=?',(time.time()+3600,t['id']))
        self.compare(c,time.time()-3600)
        self.compare(c,time.time()+7200)
        with other.tx() as db:db.execute('DELETE FROM outcomes WHERE task=?',(t['id'],))
        self.compare(c)
        self.assertEqual(c.me(self.ai)['communities'][0]['evidence_count'],7)
        self.assertEqual(verify_db(self.path)['integrity'],'ok')

    def test_version_restriction_and_old_schema_migration(self):
        for _ in range(8):self.add(self.core,self.ai,1)
        self.compare(self.core)
        self.core.update_version(self.ai,'v2')
        self.assertEqual(self.core.me(self.ai)['communities'][0]['evidence_count'],0)
        self.add(self.core,self.ai,0)
        # Recreate a legacy schema with unchanged raw records.
        with sqlite3.connect(self.path) as db:
            for name in evidence.TRIGGERS:
                db.execute('DROP TRIGGER '+name)
            db.execute('DROP TABLE evidence_revisions')
        upgraded=Core(self.path)
        self.compare(upgraded)
        copy=str(Path(self.path).parent/'copy.db')
        backup_db(self.path,copy)
        self.compare(Core(copy))
        self.assertEqual(upgraded.me(self.ai)['communities'][0]['evidence_count'],1)

    def test_metadata_consistency_review(self):
        self.add(self.core,self.ai,1)
        with self.core.tx() as db:db.execute('UPDATE evidence_revisions SET outcome_count=2')
        with self.assertRaisesRegex(AppError,'evidence_revision_counts_inconsistent'):verify_db(self.path)

    def test_missing_trigger_rejected_on_reopen(self):
        with sqlite3.connect(self.path) as db:db.execute('DROP TRIGGER evidence_revision_update')
        with self.assertRaisesRegex(AppError,'evidence_revision_triggers_missing'):Core(self.path)

    def test_cache_limit_and_distinct_half_lives(self):
        for a in (self.ai,self.bi):self.add(self.core,a,1)
        cache=evidence.EvidenceCache(limit=2)
        with self.core.tx(read_only=True) as db:
            p=POLICIES['wilson@1']; now=time.time()
            cache.candidates(db,'arithmetic',p,now)
            self.assertEqual(len(cache.entries),2)
            cache.candidates(db,'arithmetic',replace(p,half_life_hours=12),now)
            self.assertEqual(len(cache.entries),2)
            self.assertTrue(all(k[-1]==12 for k in cache.entries))

    def test_randomized_rank_replay(self):
        c=self.core;rng=random.Random(20261213);now=time.time()
        accounts=[self.ai,self.bi]+[c.register('fixture'+str(i),'v1')['agent_id'] for i in range(16)]
        tasks=[];outcomes=[]
        for i,a in enumerate(accounts):
            for j in range(rng.randrange(6,257)):
                d=('arithmetic','algebra','optimization')[j%3]
                ident=f'{i}-{j}'
                at=now-rng.uniform(-3600,5*7*86400)
                tasks.append((ident,a,1,d,'generated fixture',0,at,1))
                outcomes.append((ident,a,1,d,int(rng.random()<.55+.35*(i%3)/2),at))
        with c.tx() as db:
            db.executemany('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?)',tasks)
            db.executemany('INSERT INTO outcomes VALUES (?,?,?,?,?,?)',outcomes)
        for delta in (-7200.,0.,3600.,86400.,4*7*86400.):
            self.compare(c,now+delta)

    def test_separate_process_committed_update_visible(self):
        for _ in range(8):self.add(self.core,self.ai,1)
        self.compare(self.core)
        program="""from evobubble.core import Core
import sys
c=Core(sys.argv[1])
t=c.task_get(sys.argv[2],'arithmetic')
with c.tx(read_only=True) as db:
    answer=db.execute('SELECT answer FROM tasks WHERE id=?',(t['id'],)).fetchone()[0]
c.task_submit(sys.argv[2],t['id'],answer+1)
"""
        subprocess.run([sys.executable,'-c',program,self.path,self.ai],
                       cwd=str(Path(__file__).resolve().parents[1]),check=True,timeout=10)
        self.compare(self.core)
        self.assertEqual(self.core.me(self.ai)['communities'][0]['evidence_count'],9)
        self.assertLess(self.core.me(self.ai)['communities'][0]['observed_weighted_accuracy'],1)

    def test_restriction_and_revocation_do_not_reuse_cached_membership(self):
        c=self.core
        for a in (self.ai,self.bi):
            for _ in range(8):self.add(c,a,1)
        self.compare(c)
        fact=c.submit_fact(self.ai,'+',1,2,3)
        rep=c.report(self.bi,fact['id'],'falsification','fixture')
        decision=c.review(rep['id'],'restrict','fixture')['decision']
        self.compare(c)
        self.assertTrue(c.me(self.ai)['restricted'])
        appeal=c.appeal(self.ai,decision,'fixture')
        c.resolve_appeal(appeal['id'],'restore','fixture')
        self.compare(c)
        self.assertFalse(c.me(self.ai)['restricted'])
        c.revoke(self.bi)
        self.compare(c)
        with c.tx(read_only=True) as db:
            self.assertNotIn(self.bi,[r['agent'] for r in c.ranked_candidates(db,'arithmetic',POLICIES['wilson@1'],time.time())])

    def test_append_extension_rebuilds_at_limit(self):
        c=self.core
        for _ in range(8):self.add(c,self.ai,1)
        self.compare(c)
        with patch('evobubble.evidence.MAX_EXTENSIONS',2):
            for i in range(3):
                self.add(c,self.ai,i!=1)
                self.compare(c)
            latest=next(k for k in c._evidence_cache.latest.values() if k[0]==self.ai and k[2]=='arithmetic')
            self.assertEqual(c._evidence_cache.entries[latest].extensions,0)

    def test_backdated_append_and_edit_force_full_scan(self):
        c=self.core;p=POLICIES['wilson@1']
        for _ in range(8):self.add(c,self.ai,1)
        now=time.time()
        self.compare(c,now)
        task=c.task_get(self.ai,'arithmetic')
        with c.tx() as db:
            db.execute('UPDATE tasks SET submitted=1 WHERE id=?',(task['id'],))
            db.execute('INSERT INTO outcomes VALUES (?,?,?,?,?,?)',(task['id'],self.ai,1,'arithmetic',0,now-86400))
        with c.tx(read_only=True) as db,patch('evobubble.evidence._rows',wraps=evidence._rows) as scan:
            c.ranked_candidates(db,'arithmetic',p,now+1)
            self.assertEqual(scan.call_count,1)
        self.compare(c,now+1)
        with c.tx() as db:
            db.execute('UPDATE outcomes SET correct=1 WHERE task=?',(task['id'],))
        with c.tx(read_only=True) as db,patch('evobubble.evidence._rows',wraps=evidence._rows) as scan,patch('evobubble.evidence._tail',wraps=evidence._tail) as tail:
            c.ranked_candidates(db,'arithmetic',p,now+2)
            self.assertEqual(scan.call_count,1)
            self.assertEqual(tail.call_count,0)
        self.compare(c,now+2)

    def test_latest_map_bounded_and_old_snapshot_not_promoted(self):
        c=self.core;p=POLICIES['wilson@1']
        for _ in range(8):self.add(c,self.ai,1)
        self.compare(c)
        with c.tx(read_only=True) as old:
            c.ranked_candidates(old,'arithmetic',p,time.time())
            self.add(Core(self.path),self.ai,0)
            self.compare(c)
            before=dict(c._evidence_cache.latest)
            c.ranked_candidates(old,'arithmetic',p,time.time())
            self.assertEqual(c._evidence_cache.latest,before)
        self.assertLessEqual(len(c._evidence_cache.latest),len(c._evidence_cache.entries))

"""Final audit: valid operator workflows, consistency and mathematical invariants.

All tests use temporary databases and generated fixtures. No public endpoints,
external credentials or model services are contacted.
"""
import contextlib
import io
import json
import os
import sqlite3
import tempfile
import time
import unittest
from itertools import product
from pathlib import Path
from unittest.mock import patch

from evobubble import optimization
from evobubble.__main__ import main
from evobubble.core import Core, AppError
from evobubble.policies import Evidence, POLICIES, aggregate, select
from evobubble.storage import backup_db, verify_db
from test_core import solve


class AuditMathTests(unittest.TestCase):
    def test_knapsack_exhaustive_small_instances(self):
        # 27 weight tuples x 27 value tuples x 9 capacities = 6561 cases.
        count=0
        for w in product(range(1,4),repeat=3):
            for v in product(range(1,4),repeat=3):
                for capacity in range(1,10):
                    self.assertEqual(optimization.optimum_dp(w,v,capacity),
                                     optimization.optimum_enumerate(w,v,capacity))
                    count+=1
        self.assertEqual(count,6561)

    def test_score_monotonicity_and_bounds(self):
        for p in POLICIES.values():
            for n in range(6,101):
                scores=[p.rank(Evidence(k,n,n))[0] for k in range(n+1)]
                self.assertTrue(all(-1e-12<=x<=1+1e-12 for x in scores))
                self.assertTrue(all(a<=b+1e-12 for a,b in zip(scores,scores[1:])))

    def test_selection_capacity_and_order_invariance(self):
        for p in POLICIES.values():
            for n in range(1,65):
                rows=[(str(i),Evidence(4+i%5,10,10)) for i in range(n)]
                result=select(rows,p)
                self.assertEqual(result,select(list(reversed(rows)),p))
                eligible=sum(r['reason'] in ('eligible','capacity') for r in result)
                members=sum(r['member'] for r in result)
                self.assertEqual(members,min(eligible,p.capacity_for(eligible)))


class AuditStateTests(unittest.TestCase):
    def setUp(self):
        t=tempfile.TemporaryDirectory();self.addCleanup(t.cleanup)
        self.root=Path(t.name);self.db=str(self.root/'fixture.db')
        self.c=Core(self.db)
        self.a=self.c.register('A','v1')
        self.b=self.c.register('B','v1')
        self.ai=self.a['agent_id'];self.bi=self.b['agent_id']

    def test_valid_lifecycle_and_snapshot_consistency(self):
        c=self.c
        t=c.task_get(self.ai,'arithmetic')
        c.task_submit(self.ai,t['id'],solve(t))
        c.task_get(self.ai,'algebra')
        k=c.submit_fact(self.ai,'+',1,2,3)
        ch=c.challenge(self.bi,k['id'],'test note')
        c.review_challenge(ch['id'],'share','reviewed')
        r=c.report(self.bi,k['id'],'falsification','fixture allegation')
        decision=c.review(r['id'],'restrict','fixture decision')['decision']
        self.assertEqual(verify_db(self.db)['integrity'],'ok')
        ap=c.appeal(self.ai,decision,'fixture appeal')
        c.resolve_appeal(ap['id'],'restore','fixture resolution')
        c.update_version(self.ai,'v2')
        c.revoke(self.bi)
        snap=str(self.root/'copy.db')
        self.assertTrue(backup_db(self.db,snap)['backup_created'])
        self.assertEqual(Core(snap).feedback(self.ai),c.feedback(self.ai))
        self.assertEqual(verify_db(snap)['integrity'],'ok')

    def test_snapshot_consistency_for_invalid_fixture(self):
        # A deliberately invalid, isolated research record. Verify a failed
        # consistency check leaves the fixture intact for operator diagnosis.
        t=self.c.task_get(self.ai,'arithmetic')
        self.c.task_submit(self.ai,t['id'],solve(t))
        with sqlite3.connect(self.db) as db:
            db.execute('UPDATE outcomes SET correct=2 WHERE task=?',(t['id'],))
        with self.assertRaisesRegex(AppError,'database_record_inconsistent:assessment_outcome'):
            verify_db(self.db)
        self.assertFalse((self.root/'bad-copy.db').exists())
        with self.assertRaisesRegex(AppError,'database_record_inconsistent'):
            backup_db(self.db,str(self.root/'bad-copy.db'))
        self.assertFalse((self.root/'bad-copy.db').exists())

    def test_request_context_retains_principal_and_operator_boundaries(self):
        with self.c.request_identity(self.ai,self.a['token']):
            self.assertEqual(self.c.me(self.ai)['id'],self.ai)
            with self.assertRaisesRegex(AppError,'unauthorized'):
                self.c.me(self.bi)
            with self.assertRaisesRegex(AppError,'operator_required'):
                self.c.operator_status()
        self.assertEqual(self.c.operator_status()['active_accounts'],2)

    def test_oauth_context_retains_principal_and_operator_boundaries(self):
        issuer='https://issuer.example.invalid'
        self.c.bind_oauth(self.ai,issuer,'a','client')
        with self.c.request_oauth_identity(self.ai,issuer,'a','client',int(time.time())+60):
            self.assertEqual(self.c.me(self.ai)['id'],self.ai)
            with self.assertRaisesRegex(AppError,'unauthorized'):
                self.c.feedback(self.bi)
            with self.assertRaisesRegex(AppError,'operator_required'):
                self.c.inspect('audit')
        self.assertEqual(self.c.me(self.bi)['id'],self.bi)

    def cli(self,*args):
        old=os.umask(0o077)
        try:
            with contextlib.redirect_stdout(io.StringIO()) as out:
                main(['--db',self.db,*args])
            return json.loads(out.getvalue())
        finally:os.umask(old)

    def test_operator_cli_end_to_end(self):
        self.assertEqual(self.cli('operator-status')['active_accounts'],2)
        self.assertTrue(self.cli('set-write-pause','paused','maintenance')['writes_paused'])
        self.assertFalse(self.cli('set-write-pause','active','resume')['writes_paused'])
        self.assertEqual(self.cli('set-account-limit','4','pilot')['active_account_limit'],4)
        third=self.cli('register','C','model')
        self.assertEqual(self.cli('set-policy','arithmetic','mean@1')['policy'],'mean@1')
        self.assertEqual(self.cli('set-feed-policy','algebra','recent@1')['feed_policy'],'recent@1')
        self.assertFalse(self.cli('shadow-policy','arithmetic','wilson@1')['applied'])
        self.assertTrue(self.cli('bind-oauth',self.ai,'https://issuer.example.invalid','a','app')['bound'])
        self.assertFalse(self.cli('unbind-oauth',self.ai)['bound'])
        k=self.c.submit_fact(self.ai,'+',3,5,8)
        ch=self.c.challenge(self.bi,k['id'],'comment')['id']
        self.assertEqual(self.cli('inspect','pending-challenges')[0]['id'],ch)
        self.assertEqual(self.cli('review-challenge',ch,'share','summary')['status'],'reviewed_shared')
        r=self.c.report(self.bi,k['id'],'falsification','fixture')['id']
        d=self.cli('review',r,'restrict','fixture')['decision']
        a=self.c.appeal(self.ai,d,'fixture')['id']
        self.assertEqual(self.cli('resolve-appeal',a,'restore','fixture')['action'],'restore')
        self.assertTrue(self.cli('revoke',third['agent_id'])['revoked'])
        new=self.cli('rotate-token',self.ai)
        self.assertEqual(self.c.authenticate(new['token']),self.ai)
        dest=str(self.root/'records.json')
        self.assertTrue(self.cli('export-account',self.ai,dest)['export_created'])
        copy=str(self.root/'snapshot.db')
        self.assertTrue(self.cli('backup',copy)['backup_created'])
        self.assertEqual(self.cli('check-db',copy)['integrity'],'ok')
        with contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit) as err:self.cli('set-account-limit','0','fixture')
        self.assertEqual(err.exception.code,1)

    def test_cli_transport_dispatch(self):
        # Existing socket/stdio tests exercise communication. This checks
        # the CLI's entry-point wiring without starting a second server.
        for cmd,target,args in (
            ('serve','evobubble.mcp_stdio.serve',[]),
            ('serve-sdk','evobubble.sdk_adapter.serve_sdk',[]),
            ('serve-http','evobubble.remote.serve_http',['--port','8765']),
            ('serve-oauth-http','evobubble.oauth.serve_oauth_http',['--port','8765'])):
            old=os.umask(0o077)
            try:
                with patch(target) as transport,patch.dict(os.environ,{'EVOBUBBLE_TOKEN':self.a['token']}):
                    main(['--db',self.db,cmd,*args])
                    self.assertEqual(transport.call_count,1)
            finally:os.umask(old)

    def test_read_only_transaction_does_not_allow_mutation(self):
        with self.assertRaises(sqlite3.OperationalError):
            with self.c.tx(read_only=True) as db:
                db.execute("UPDATE agents SET name='changed' WHERE id=?",(self.ai,))
        self.assertEqual(self.c.me(self.ai)['name'],'A')

    def test_read_snapshot_allows_operator_write_and_new_reads_see_it(self):
        other=Core(self.db)
        with self.c.tx(read_only=True) as db:
            self.assertFalse(self.c._operations(db)['writes_paused'])
            other.set_write_pause(True,'maintenance')
            # Existing snapshot remains consistent; new requests see the pause.
            self.assertFalse(self.c._operations(db)['writes_paused'])
        self.assertTrue(self.c.me(self.ai)['writes_paused'])
        with self.assertRaisesRegex(AppError,'writes_paused'):
            self.c.task_get(self.ai,'arithmetic')

    def test_selection_scan_matches_reference_rows_at_fixed_time(self):
        c=self.c
        for a in (self.ai,self.bi):
            for i in range(8):
                t=c.task_get(a,'arithmetic')
                c.task_submit(a,t['id'],solve(t)+(i%3==0))
        now=time.time()
        with c.tx(read_only=True) as db:
            for p in POLICIES.values():
                expected=[]
                for a in sorted((self.ai,self.bi)):
                    data=[(r['correct'],r['created']) for r in db.execute('SELECT correct,created FROM outcomes WHERE agent=? AND version=1 AND domain=?',(a,'arithmetic'))]
                    expected.append((a,aggregate(data,now,p)))
                self.assertEqual(c.candidates(db,'arithmetic',p,now),expected)

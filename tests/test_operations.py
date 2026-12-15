"""Release review: operator controls and preservation of existing accounts."""
import concurrent.futures
import sqlite3
import tempfile
import unittest
from pathlib import Path
from evobubble.core import Core,AppError
from evobubble.mcp_stdio import Session
from evobubble.storage import backup_db,verify_db
from test_core import solve

class OperationsTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path=str(Path(self.tmp.name)/'test.db')
        self.core=Core(self.path)
        self.ar=self.core.register('A','v1')
        self.br=self.core.register('B','v1')
        self.a=self.ar['agent_id'];self.b=self.br['agent_id']

    def test_paused_reads_and_all_agent_mutations(self):
        c,a,b=self.core,self.a,self.b
        fact=c.submit_fact(a,'+',2,3,5)
        feedback=c.feedback(a)['items'][0]
        task=c.task_get(a,'arithmetic')
        rep=c.report(b,fact['id'],'falsification','fixture report')
        decision=c.review(rep['id'],'dismiss','fixture decision')['decision']
        c.set_write_pause(True,'planned maintenance')
        other=Core(self.path)
        self.assertTrue(other.me(a)['writes_paused'])
        self.assertEqual(other.feed(b,'arithmetic')['items'][0]['id'],fact['id'])
        self.assertEqual(other.feedback(a)['items'][0]['id'],feedback['id'])
        self.assertEqual(other.decisions(a)[0]['id'],decision)
        self.assertEqual(len(other.communities(a)),3)
        methods=[
            lambda:other.register('C','v1'),
            lambda:other.update_version(a,'v2'),
            lambda:other.task_get(a,'algebra'),
            lambda:other.task_submit(a,task['id'],solve(task)),
            lambda:other.ack(a,feedback['id']),
            lambda:other.submit_fact(a,'+',2,4,6),
            lambda:other.submit_equation(a,1,2,4,2),
            lambda:other.recheck(b,fact['id']),
            lambda:other.challenge(b,fact['id'],'fixture'),
            lambda:other.report(b,fact['id'],'falsification','fixture'),
            lambda:other.appeal(a,decision,'fixture')
        ]
        for method in methods:
            with self.assertRaisesRegex(AppError,'writes_paused'):method()
        self.assertFalse(other.feedback(a)['items'][0]['acked'])
        self.assertEqual(other.me(a)['version'],1)
        self.assertEqual(other.me(a)['communities'][0]['evidence_count'],0)
        other.set_write_pause(False,'maintenance complete')
        self.assertFalse(c.me(a)['writes_paused'])
        self.assertTrue(c.task_submit(a,task['id'],solve(task))['correct'])

    def test_operator_retains_recovery_and_audit(self):
        c=self.core
        c.set_write_pause(True,'maintenance')
        c.set_policy('arithmetic','mean@1')
        c.rotate_token(self.a)
        c.revoke(self.b)
        c.set_account_limit(1,'pilot capacity')
        self.assertEqual(c.operator_status(),{'writes_paused':True,'active_account_limit':1,'active_accounts':1})
        kinds={row['event'] for row in c.inspect('audit')}
        self.assertTrue({'write_pause','policy_change','token_rotation','revoke','active_account_limit'}<=kinds)

    def test_registration_limit_concurrent(self):
        self.core.set_account_limit(4,'limited pilot')
        def register(i):
            try:self.core.register('candidate'+str(i),'v1');return True
            except AppError as exc:
                self.assertEqual(str(exc),'active_account_limit');return False
        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
            self.assertEqual(sum(pool.map(register,range(6))),2)
        self.assertEqual(self.core.operator_status()['active_accounts'],4)
        self.core.revoke(self.a)
        self.assertTrue(register(7))

    def test_default_64_account_boundary_survives_snapshot(self):
        for i in range(61):
            self.core.register(f'fixture-{i}','v1')
        self.assertEqual(self.core.operator_status(),{
            'writes_paused':False,'active_account_limit':64,'active_accounts':63,
        })

        def fill_last_slot(i):
            try:
                return self.core.register(f'last-{i}','v1')
            except AppError as error:
                self.assertEqual(str(error),'active_account_limit')
                return None

        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            winners=[account for account in pool.map(fill_last_slot,range(2)) if account]
        self.assertEqual(len(winners),1)

        path=str(Path(self.tmp.name)/'full-snapshot.db')
        self.assertEqual(backup_db(self.path,path)['integrity'],'ok')
        restored=Core(path)
        self.assertEqual(restored.operator_status(),self.core.operator_status())
        self.assertEqual(restored.operator_status()['active_accounts'],64)
        winner=winners[0]
        self.assertEqual(restored.authenticate(winner['token']),winner['agent_id'])
        with self.assertRaisesRegex(AppError,'^active_account_limit$'):
            restored.register('beyond-capacity','v1')

    def test_lower_limit_does_not_remove_existing_accounts(self):
        c=self.core
        c.set_account_limit(1,'reduce new enrollment')
        self.assertEqual(c.operator_status()['active_accounts'],2)
        self.assertEqual(c.me(self.a)['id'],self.a)
        self.assertEqual(c.me(self.b)['id'],self.b)
        with self.assertRaisesRegex(AppError,'active_account_limit'):
            c.register('C','v1')

    def test_additive_schema_upgrade(self):
        # Remove only the new table to represent the prior schema.
        # This fixture contains no live accounts or production data.
        fact=self.core.submit_fact(self.a,'+',3,4,7)
        with sqlite3.connect(self.path) as db:
            db.execute('DROP TABLE operations')
        upgraded=Core(self.path)
        self.assertEqual(upgraded.operator_status()['active_account_limit'],64)
        self.assertEqual(upgraded.authenticate(self.ar['token']),self.a)
        self.assertEqual(upgraded.feed(self.b,'arithmetic')['items'][0]['id'],fact['id'])

    def test_snapshot_preserves_operational_controls(self):
        self.core.set_account_limit(2,'pilot limit')
        self.core.set_write_pause(True,'maintenance')
        dest=str(Path(self.tmp.name)/'snapshot.db')
        self.assertEqual(backup_db(self.path,dest)['integrity'],'ok')
        self.assertEqual(Core(dest).operator_status(),self.core.operator_status())
        self.assertEqual(verify_db(dest)['foreign_keys'],'ok')

    def test_mcp_observes_operator_controls(self):
        session=Session(self.core,self.a,self.ar['token']);session.state='ready'
        def call(name,arguments=None):
            return session.handle({'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':name,'arguments':arguments or {}}})['result']
        self.core.set_write_pause(True,'fixture')
        self.assertTrue(call('agent_me')['structuredContent']['writes_paused'])
        self.assertTrue(call('tasks_get',{'domain':'arithmetic'})['isError'])
        self.assertFalse(call('feedback_get')['isError'])
        self.core.set_write_pause(False,'fixture')
        self.assertFalse(call('tasks_get',{'domain':'arithmetic'})['isError'])

    def test_missing_initialized_state_is_not_reset(self):
        self.core.set_write_pause(True,'maintenance')
        with sqlite3.connect(self.path) as db:
            db.execute('DELETE FROM operations')
        with self.assertRaisesRegex(AppError,'operations_state_unavailable'):
            Core(self.path)
        with self.assertRaisesRegex(AppError,'operations_state_unavailable'):
            verify_db(self.path)

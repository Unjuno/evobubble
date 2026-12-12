import concurrent.futures
import tempfile
import unittest
from pathlib import Path
from evobubble.core import Core,AppError
from evobubble.mcp_stdio import Session
from test_core import solve

class AbstentionTests(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory();self.addCleanup(tmp.cleanup)
        self.core=Core(str(Path(tmp.name)/'test.db'))
        self.a=self.core.register('a','v1');self.b=self.core.register('b','v1')
        self.ai=self.a['agent_id'];self.bi=self.b['agent_id']

    def test_explicit_abstention_progresses_and_counts(self):
        t=self.core.task_get(self.ai,'arithmetic')
        self.assertEqual(self.core.me(self.ai)['communities'][0]['evidence_count'],0)
        self.assertEqual(self.core.task_get(self.ai,'arithmetic'),t)
        r=self.core.task_abstain(self.ai,t['id'])
        self.assertEqual(r['assessment_status'],'abstained')
        self.assertFalse(r['correct'])
        self.assertEqual(r['membership']['evidence_count'],1)
        self.assertEqual(r['membership']['observed_weighted_accuracy'],0)
        f=self.core.feedback(self.ai)['items'][0]['body']
        self.assertIsNone(f['submitted_answer'])
        self.assertEqual(f['assessment_status'],'abstained')
        self.assertFalse(f['learning_required'])
        self.assertEqual(self.core.feedback(self.bi)['items'],[])
        self.assertNotEqual(self.core.task_get(self.ai,'arithmetic')['id'],t['id'])
        with self.assertRaisesRegex(AppError,'already_submitted'):
            self.core.task_submit(self.ai,t['id'],solve(t))
        self.assertFalse(self.core.me(self.ai)['restricted'])

    def test_ownership_version_and_pause(self):
        t=self.core.task_get(self.ai,'algebra')
        with self.assertRaisesRegex(AppError,'not_found_or_stale'):
            self.core.task_abstain(self.bi,t['id'])
        self.core.set_write_pause(True,'fixture')
        with self.assertRaisesRegex(AppError,'writes_paused'):
            self.core.task_abstain(self.ai,t['id'])
        self.core.set_write_pause(False,'fixture')
        self.core.update_version(self.ai,'v2')
        with self.assertRaisesRegex(AppError,'not_found_or_stale'):
            self.core.task_abstain(self.ai,t['id'])
        self.assertEqual(self.core.feedback(self.ai)['items'],[])

    def test_submit_abstain_race_one_result(self):
        t=self.core.task_get(self.ai,'arithmetic')
        def finish(kind):
            try:
                if kind=='answer':return self.core.task_submit(self.ai,t['id'],solve(t))
                return self.core.task_abstain(self.ai,t['id'])
            except AppError as exc:
                self.assertEqual(str(exc),'already_submitted')
                return None
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            results=list(pool.map(finish,['answer','abstain']))
        self.assertEqual(sum(x is not None for x in results),1)
        self.assertEqual(len(self.core.feedback(self.ai)['items']),1)
        self.assertEqual(self.core.me(self.ai)['communities'][0]['evidence_count'],1)

    def test_stdio_abstain(self):
        t=self.core.task_get(self.ai,'arithmetic')
        s=Session(self.core,self.ai,self.a['token']);s.state='ready'
        result=s.handle({'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':'tasks_abstain','arguments':{'task':t['id']}}})['result']
        self.assertFalse(result['isError'])
        self.assertEqual(result['structuredContent']['assessment_status'],'abstained')

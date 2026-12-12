import json
import tempfile
import unittest
from pathlib import Path
from evobubble.core import Core,AppError
from evobubble.storage import export_account_file
from evobubble.mcp_stdio import catalog
from test_core import solve

class AccountExportTests(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory();self.addCleanup(tmp.cleanup);self.root=Path(tmp.name)
        self.core=Core(str(self.root/'data.db'))
        self.a=self.core.register('A','model-a')
        self.b=self.core.register('B','private-model-b')
        self.ai=self.a['agent_id'];self.bi=self.b['agent_id']

    def test_scoped_export_no_credentials_or_other_private_records(self):
        c=self.core
        t=c.task_get(self.ai,'arithmetic');c.task_submit(self.ai,t['id'],solve(t))
        open_task=c.task_get(self.ai,'arithmetic')
        k=c.submit_fact(self.ai,'+',2,3,5)
        c.submit_fact(self.bi,'+',2,4,6)
        c.challenge(self.bi,k['id'],'other-private-comment')
        c.bind_oauth(self.ai,'https://issuer.example.invalid','private-subject','private-client')
        out=self.root/'export.json'
        self.assertTrue(export_account_file(c,self.ai,out)['export_created'])
        self.assertEqual(out.stat().st_mode&0o777,0o600)
        raw=out.read_text();data=json.loads(raw)
        self.assertEqual(data['account']['id'],self.ai)
        self.assertEqual(len(data['knowledge']),1)
        self.assertEqual(len(data['feedback']),2)
        self.assertEqual(data['authored_challenges'],[])
        for private in (self.a['token'],self.b['token'],'token_hash','private-model-b','other-private-comment','private-subject','private-client',self.bi):
            self.assertNotIn(private,raw)
        self.assertIsNone(next(r for r in data['assessments'] if r['id']==open_task['id'])['correct'])
        self.assertTrue(all('answer' not in r for r in data['assessments']))
        self.assertIn('account_export_prepared',{r['event'] for r in c.inspect('audit')})

    def test_revoked_account_export_and_no_overwrite(self):
        self.core.revoke(self.ai)
        p=self.root/'export.json'
        export_account_file(self.core,self.ai,p)
        original=p.read_bytes()
        self.assertTrue(json.loads(original)['account']['revoked'])
        with self.assertRaises(AppError):export_account_file(self.core,self.bi,p)
        self.assertEqual(p.read_bytes(),original)

    def test_unknown_account_leaves_no_file_and_not_agent_tool(self):
        p=self.root/'export.json'
        with self.assertRaisesRegex(AppError,'not_found'):
            export_account_file(self.core,'unknown',p)
        self.assertFalse(p.exists())
        self.assertNotIn('export_account',catalog(self.core,self.ai))

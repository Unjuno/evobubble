import concurrent.futures, importlib.util, json, tempfile, unittest
from pathlib import Path
from evobubble.core import Core, AppError
from evobubble.policies import POLICIES, Evidence, select
from evobubble.mcp_stdio import Session
from test_core import solve

class RC(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.db=str(Path(self.tmp.name)/'rc.sqlite3');self.c=Core(self.db)
        self.a=self.c.register('a','v1');self.b=self.c.register('b','v1');self.ai=self.a['agent_id'];self.bi=self.b['agent_id']
    def tearDown(self):self.tmp.cleanup()
    def qualify(self,a,d='arithmetic'):
        for _ in range(8):
            t=self.c.task_get(a,d);self.c.task_submit(a,t['id'],solve(t))
    def test_elastic_growth_and_contraction(self):
        p=POLICIES['elastic_wilson@1']
        for n,want in ((4,4),(10,6),(20,12),(60,24),(8,6),(0,0)):
            r=select([(str(i),Evidence(12,12,12)) for i in range(n)],p)
            self.assertEqual(sum(x['member'] for x in r),want)
    def test_shadow_does_not_apply(self):
        for i in range(12):self.qualify(self.c.register(str(i),'v1')['agent_id'])
        r=self.c.shadow_policy('arithmetic','elastic_wilson@1');self.assertEqual(r['active_members'],6);self.assertEqual(r['candidate_members'],8);self.assertFalse(r['applied'])
        self.assertEqual(self.c.communities(self.ai)[0]['policy'],'wilson@1')
        self.c.set_policy('arithmetic','elastic_wilson@1');self.assertEqual(self.c.communities(self.ai)[0]['members'],8)
    def test_algebra_verify_and_acl(self):
        k=self.c.submit_equation(self.ai,2,3,13,5);bad=self.c.submit_equation(self.ai,2,3,13,4)
        self.assertEqual(k['status'],'verified');self.assertEqual(bad['status'],'rejected')
        self.assertEqual([x['id'] for x in self.c.feed(self.bi,'algebra')['items']],[k['id']]);self.assertTrue(self.c.recheck(self.bi,k['id'])['correct'])
        with self.assertRaises(AppError):self.c.submit_equation(self.ai,0,3,3,5)
        with self.assertRaises(AppError):self.c.submit_equation(self.ai,2,3,12,5)
        with self.assertRaises(AppError):self.c.submit_equation(self.ai,2,3,13,5,'community')
        self.qualify(self.ai,'algebra');private=self.c.submit_equation(self.ai,2,3,13,5,'community')
        with self.assertRaises(AppError):self.c.recheck(self.bi,private['id'])
    def test_recheck_withdrawal_no_sanction(self):
        k=self.c.submit_fact(self.ai,'+',1,2,3)
        # Test fixture: seed a wrongly verified historical record; not agent-writable.
        with self.c.tx() as db:
            obj=db.execute('SELECT claim FROM knowledge WHERE id=?',(k['id'],)).fetchone();body=json.loads(obj[0]);body['value']=5
            db.execute('UPDATE knowledge SET claim=? WHERE id=?',(json.dumps(body),k['id']))
        r=self.c.recheck(self.bi,k['id']);self.assertFalse(r['correct']);self.assertFalse(r['account_sanction'])
        self.assertEqual(self.c.feed(self.bi,'arithmetic')['items'],[])
        self.assertFalse(self.c.me(self.ai)['restricted']);self.assertEqual(self.c.feedback(self.ai)['items'][-1]['kind'],'knowledge_correction')
    def test_token_rotation_and_live_session(self):
        s=Session(self.c,self.ai,self.a['token']);s.state='ready'
        req={'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':'agent_me'}}
        self.assertFalse(s.handle(req)['result']['isError'])
        new=self.c.rotate_token(self.ai)
        with self.assertRaises(AppError):self.c.authenticate(self.a['token'])
        self.assertEqual(self.c.authenticate(new['token']),self.ai);self.assertTrue(s.handle(req)['result']['isError'])
    def test_quota_and_dedup(self):
        for i in range(96):self.c.submit_fact(self.ai,'+',i,1,i+1)
        self.assertEqual(self.c.submit_fact(self.ai,'+',0,1,1)['status'],'verified')
        with self.assertRaisesRegex(AppError,'daily_action_limit'):self.c.submit_fact(self.ai,'+',100,1,101)
        self.assertEqual(self.c.submit_fact(self.bi,'+',100,1,101)['status'],'verified')
    def test_parallel_submission_exactly_once(self):
        t=self.c.task_get(self.ai,'arithmetic')
        def submit(_):
            try:self.c.task_submit(self.ai,t['id'],solve(t));return True
            except AppError:return False
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:r=list(pool.map(submit,range(8)))
        self.assertEqual(sum(r),1);self.assertEqual(len(self.c.feedback(self.ai)['items']),1)
    def test_db_reopen(self):
        t=self.c.task_get(self.ai,'arithmetic');self.c.task_submit(self.ai,t['id'],solve(t))
        self.assertEqual(Core(self.db).feedback(self.ai)['items'],self.c.feedback(self.ai)['items'])
    @unittest.skipUnless(importlib.util.find_spec('mcp'),'official MCP SDK unavailable')
    def test_sdk_interop(self):
        import asyncio
        from mcp.client import Client
        from evobubble.sdk_adapter import build_sdk_server
        async def run():
            async with Client(build_sdk_server(self.c,self.a['token'])) as client:
                r=await client.call_tool('agent_me',{})
                self.assertFalse(r.is_error)
                self.assertIn(self.ai,str(r))
        asyncio.run(run())
if __name__=='__main__':unittest.main()

import asyncio
import importlib.util
import json
import random
import re
import tempfile
import unittest
from pathlib import Path
from evobubble.core import Core,AppError
from evobubble import optimization
from evobubble.mcp_stdio import Session,catalog

class ExactOptimizationTests(unittest.TestCase):
    def test_independent_oracles_agree(self):
        rng=random.Random(20261212)
        for i in range(256):
            p=optimization.make_problem(rng)
            self.assertEqual(optimization.optimum_dp(**p),optimization.optimum_enumerate(**p),i)

    def test_known_edge_cases(self):
        self.assertEqual(optimization.optimum_dp([2,3,4],[3,4,5],5),7)
        self.assertEqual(optimization.optimum_dp([8,9],[30,40],1),0)
        self.assertEqual(optimization.optimum_dp([2,3],[4,8],120),12)
        self.assertEqual(optimization.optimum_dp([1,2],[7,8],2),8)
        self.assertEqual(optimization.optimum_dp([2,2],[5,5],2),5)

    def test_invalid_data(self):
        for w,v,c in [([True,2],[1,2],2),([1,2],[1],2),([1]*13,[1]*13,2),([0,2],[1,2],2),([1,2],[1,2],121),([1,2],[1,2],True)]:
            with self.assertRaises(ValueError):optimization.optimum_dp(w,v,c)
        for chosen in ([0,0],[-1],[2],[True],['1']):
            with self.assertRaises(ValueError):optimization.witness([1,2],[1,2],2,chosen)

class OptimizationIntegrationTests(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory();self.addCleanup(tmp.cleanup)
        self.core=Core(str(Path(tmp.name)/'test.db'))
        self.a=self.core.register('a','v1')
        self.b=self.core.register('b','v1')
        self.ai=self.a['agent_id'];self.bi=self.b['agent_id']

    def solve(self,task):
        w,v,c=re.fullmatch(r'0/1 knapsack: choose each item at most once\. Weights=(\[.*?\]), values=(\[.*?\]), capacity=(\d+)\. Return the maximum attainable total value as an integer\.',task['question']).groups()
        return optimization.optimum_enumerate(json.loads(w),json.loads(v),int(c))

    def test_domain_membership_independent_and_feedback(self):
        for _ in range(8):
            t=self.core.task_get(self.ai,'optimization')
            self.assertNotIn('answer',t)
            self.assertEqual(self.core.task_get(self.ai,'optimization'),t)
            self.assertTrue(self.core.task_submit(self.ai,t['id'],self.solve(t))['correct'])
        me={x['domain']:x for x in self.core.me(self.ai)['communities']}
        self.assertTrue(me['optimization']['member'])
        self.assertFalse(me['arithmetic']['member'])
        self.assertFalse(me['algebra']['member'])
        self.assertEqual(self.core.feedback(self.ai)['items'][-1]['body']['method'],'bounded_knapsack_dp@1')
        self.assertEqual(self.core.feedback(self.bi)['items'],[])

    def test_valid_suboptimal_infeasible_and_deduplicated_claims(self):
        c=self.core
        best=c.submit_optimization(self.ai,[2,3,4],[3,4,5],5,[1,0])
        self.assertEqual(best['status'],'verified')
        self.assertEqual(c.submit_optimization(self.ai,[2,3,4],[3,4,5],5,[0,1]),best)
        self.assertEqual(c.submit_optimization(self.ai,[2,3,4],[3,4,5],5,[2])['status'],'rejected')
        self.assertEqual(c.submit_optimization(self.ai,[2,3,4],[3,4,5],5,[0,1,2])['status'],'rejected')
        self.assertEqual([k['id'] for k in c.feed(self.bi,'optimization')['items']],[best['id']])
        checked=c.recheck(self.bi,best['id'])
        self.assertTrue(checked['correct'])
        self.assertEqual(checked['method'],'bounded_knapsack_enumeration@1')
        with self.assertRaises(AppError):c.submit_optimization(self.ai,[2,3],[3,4],5,[0,0])
        with self.assertRaises(AppError):c.submit_optimization(self.ai,[2,3],[3,4],5,[0,1],'community')
        self.assertEqual(c.me(self.ai)['communities'][2]['evidence_count'],0)

    def test_recheck_withdraws_inconsistent_fixture_without_sanction(self):
        c=self.core
        k=c.submit_optimization(self.ai,[2,3,4],[3,4,5],5,[0,1])
        # Deliberately inconsistent test fixture; no real stored claims affected.
        with c.tx() as db:
            data=json.loads(db.execute('SELECT claim FROM knowledge WHERE id=?',(k['id'],)).fetchone()[0])
            data['total_value']=99
            db.execute('UPDATE knowledge SET claim=? WHERE id=?',(json.dumps(data),k['id']))
        self.assertFalse(c.recheck(self.bi,k['id'])['correct'])
        self.assertEqual(c.feed(self.bi,'optimization')['items'],[])
        self.assertFalse(c.me(self.ai)['restricted'])
        self.assertEqual(c.feedback(self.ai)['items'][-1]['kind'],'knowledge_correction')

    def test_stdio_schema_and_type_contract(self):
        s=Session(self.core,self.ai,self.a['token']);s.state='ready'
        def call(args):
            return s.handle({'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':'knowledge_optimization_submit','arguments':args}})['result']
        args={'weights':[2,3],'values':[3,4],'capacity':5,'chosen':[0,1]}
        self.assertFalse(call(args)['isError'])
        for change in ({'weights':[True,3]},{'chosen':[0,0]},{'weights':[1]*13},{'chosen':['0']}):
            self.assertTrue(call(args|change)['isError'])
        doc=json.loads((Path(__file__).resolve().parents[1]/'docs'/'MCP_TOOLS.json').read_text())
        self.assertEqual(doc['tools'],[meta for meta,_ in catalog(self.core,self.ai).values()])

    @unittest.skipUnless(importlib.util.find_spec('mcp'),'official MCP SDK unavailable')
    def test_sdk_structured_witness(self):
        from mcp import Client
        from evobubble.sdk_adapter import build_sdk_server
        async def run():
            async with Client(build_sdk_server(self.core,self.a['token'])) as client:
                args={'weights':[2,3],'values':[3,4],'capacity':5,'chosen':[0,1]}
                r=await client.call_tool('knowledge_optimization_submit',args)
                self.assertFalse(r.is_error)
                self.assertEqual(r.structured_content['status'],'verified')
                r=await client.call_tool('tasks_get',{'domain':'optimization'})
                self.assertFalse(r.is_error)
                result=await client.call_tool('tasks_submit',{'task':r.structured_content['id'],'answer':self.solve(r.structured_content)})
                self.assertFalse(result.is_error)
                self.assertTrue(result.structured_content['correct'])
        asyncio.run(run())

    def test_additive_upgrade_preserves_old_membership_and_policy(self):
        self.core.set_policy('arithmetic','mean@1')
        t=self.core.task_get(self.ai,'arithmetic')
        # Fixture for an older database: no optimization policy rows yet.
        with self.core.tx() as c:
            c.execute("DELETE FROM policies WHERE domain='optimization'")
            c.execute("DELETE FROM feed_policies WHERE domain='optimization'")
        reopened=Core(self.core.path)
        self.assertEqual(reopened.authenticate(self.a['token']),self.ai)
        self.assertEqual(reopened.task_get(self.ai,'arithmetic'),t)
        communities={x['domain']:x for x in reopened.communities(self.ai)}
        self.assertEqual(communities['arithmetic']['policy'],'mean@1')
        self.assertEqual(communities['optimization']['policy'],'wilson@1')

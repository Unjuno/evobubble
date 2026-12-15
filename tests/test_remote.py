"""Actual loopback socket integration against the pinned official MCP SDK."""
import asyncio
import importlib.util
import json
import socket
import tempfile
import threading
import time
import unittest
from pathlib import Path
from evobubble.core import Core, AppError
from test_core import solve

class TransactionCredentialTests(unittest.TestCase):
    def test_rotated_credential_cannot_start_new_transaction(self):
        with tempfile.TemporaryDirectory() as d:
            core=Core(str(Path(d)/'test.db'))
            a=core.register('a','v1')
            core.rotate_token(a['agent_id'])
            with core.request_identity(a['agent_id'],a['token']):
                with self.assertRaisesRegex(AppError,'unauthorized'):
                    core.task_get(a['agent_id'],'arithmetic')
            self.assertEqual(core.me(a['agent_id'])['id'],a['agent_id'])

class SocketFixture(unittest.TestCase):
    def setUp(self):
        import uvicorn
        self.tmp=tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.core=Core(str(Path(self.tmp.name)/'remote.db'))
        self.a=self.core.register('a','v1');self.b=self.core.register('b','v1')
        sock=socket.socket()
        sock.bind(('127.0.0.1',0))
        self.port=sock.getsockname()[1]
        self.url=f'http://127.0.0.1:{self.port}/mcp'
        self.server=uvicorn.Server(uvicorn.Config(self.make_app(),host='127.0.0.1',port=self.port,access_log=False,log_level='error',proxy_headers=False))
        self.thread=threading.Thread(target=self.server.run,kwargs={'sockets':[sock]},daemon=True)
        self.thread.start()
        def stop():
            self.server.should_exit=True
            self.thread.join(8)
            sock.close()
            self.assertFalse(self.thread.is_alive())
        self.addCleanup(stop)
        until=time.monotonic()+8
        while not self.server.started and self.thread.is_alive() and time.monotonic()<until:
            time.sleep(.02)
        self.assertTrue(self.server.started)

@unittest.skipUnless(importlib.util.find_spec('mcp'),'official MCP SDK unavailable')
class RemoteTests(SocketFixture):
    def make_app(self):
        from evobubble.remote import build_http_app
        return build_http_app(self.core)

    def test_http_auth(self):
        import httpx2
        request={'jsonrpc':'2.0','id':1,'method':'initialize','params':{'protocolVersion':'2025-11-25','clientInfo':{'name':'test','version':'1'},'capabilities':{}}}
        headers={'Accept':'application/json, text/event-stream','Content-Type':'application/json'}
        with httpx2.Client(trust_env=False,timeout=5) as h:
            for token in (None,'invalid-token'):
                extra={'Authorization':'Bearer '+token} if token else {}
                r=h.post(self.url,json=request,headers=headers|extra)
                self.assertEqual(r.status_code,401)
                self.assertIn('no-store',r.headers['cache-control'])
            auth={'Authorization':'Bearer '+self.a['token']}
            r=h.post(self.url,json=request,headers=headers|auth)
            self.assertEqual(r.status_code,200)
            self.assertEqual(r.headers['cache-control'],'no-store')
            self.assertNotIn('mcp-session-id',r.headers)
            r=h.post(self.url,json=request,headers=headers|auth|{'Origin':'https://example.invalid'})
            self.assertEqual(r.status_code,403)
            r=h.post(self.url,json=request,headers=headers|auth|{'Host':'example.invalid'})
            self.assertIn(r.status_code,(400,403,421))
            r=h.post(self.url,content=b' '*65537,headers=headers|auth)
            self.assertEqual(r.status_code,413)
            r=h.get(self.url.replace('/mcp','/admin'),headers=auth)
            self.assertEqual(r.status_code,404)

    def test_sdk_two_accounts_and_feedback(self):
        import httpx2
        from mcp import Client
        from mcp.client.streamable_http import streamable_http_client
        async def run():
            async with httpx2.AsyncClient(headers={'Authorization':'Bearer '+self.a['token']},trust_env=False,timeout=8) as ha:
                async with httpx2.AsyncClient(headers={'Authorization':'Bearer '+self.b['token']},trust_env=False,timeout=8) as hb:
                    async with Client(streamable_http_client(self.url,http_client=ha),cache=None,read_timeout_seconds=8) as a:
                        async with Client(streamable_http_client(self.url,http_client=hb),cache=None,read_timeout_seconds=8) as b:
                            async def call(c,name,args=None):
                                r=await c.call_tool(name,args or {})
                                self.assertFalse(r.is_error,str(r))
                                return r.structured_content
                            ra,rb=await asyncio.gather(call(a,'agent_me'),call(b,'agent_me'))
                            self.assertEqual(ra['id'],self.a['agent_id'])
                            self.assertEqual(rb['id'],self.b['agent_id'])
                            self.assertFalse(ra['learning_required'])
                            tools=(await a.list_tools()).tools
                            self.assertTrue(all(t.description for t in tools))
                            names={t.name for t in tools}
                            self.assertEqual(len(names),20)
                            self.assertNotIn('register',names)
                            contract=Path(__file__).resolve().parents[1]/'docs'/'MCP_TOOLS.json'
                            expected={t['name']:t['inputSchema'] for t in json.loads(contract.read_text(encoding='utf-8'))['tools']}
                            self.assertEqual({t.name:t.input_schema for t in tools},expected)
                            for _ in range(8):
                                task=await call(a,'tasks_get',{'domain':'arithmetic'})
                                result=await call(a,'tasks_submit',{'task':task['id'],'answer':solve(task)})
                                self.assertTrue(result['correct'])
                            own,other=await asyncio.gather(call(a,'feedback_get'),call(b,'feedback_get'))
                            self.assertEqual(len(own['items']),8)
                            self.assertEqual(other['items'],[])
                            result=await b.call_tool('feedback_ack',{'id':own['items'][0]['id']})
                            self.assertTrue(result.is_error)
                            await call(a,'agent_update_version',{'descriptor':'v2'})
                            self.assertEqual((await call(a,'agent_me'))['version'],2)
                            self.assertEqual(len((await call(a,'feedback_get'))['items']),8)
                            self.assertEqual((await call(b,'agent_me'))['version'],1)
                            fact=await call(a,'knowledge_optimization_submit',{'weights':[2,3,4],'values':[3,4,5],'capacity':5,'chosen':[0,1]})
                            self.assertEqual(fact['status'],'verified')
                            feed=await call(b,'feed_get',{'domain':'optimization'})
                            self.assertEqual(feed['items'][0]['id'],fact['id'])
                            self.assertEqual(feed['items'][0]['claim']['total_value'],7)
                            rechecked=await call(b,'knowledge_recheck',{'id':fact['id']})
                            self.assertTrue(rechecked['correct'])
                            self.assertEqual(rechecked['method'],'bounded_knapsack_enumeration@1')
                            self.assertEqual((await call(a,'agent_me'))['communities'][2]['evidence_count'],0)
                            next_task=await call(a,'tasks_get',{'domain':'optimization'})
                            abstained=await call(a,'tasks_abstain',{'task':next_task['id']})
                            self.assertEqual(abstained['assessment_status'],'abstained')
                            self.assertFalse(abstained['correct'])
                            self.assertEqual((await call(a,'agent_me'))['communities'][2]['evidence_count'],1)
                            self.assertEqual((await call(b,'feedback_get'))['items'],[])
                            for _ in range(5):
                                ra,rb=await asyncio.gather(call(a,'agent_me'),call(b,'agent_me'))
                                self.assertEqual(ra['id'],self.a['agent_id'])
                                self.assertEqual(rb['id'],self.b['agent_id'])
            # Existing HTTP credentials fail immediately after operator rotation.
            new=self.core.rotate_token(self.a['agent_id'])
            async with httpx2.AsyncClient(headers={'Authorization':'Bearer '+self.a['token']},trust_env=False,timeout=5) as h:
                r=await h.post(self.url,json={'jsonrpc':'2.0','id':1,'method':'ping'},headers={'Accept':'application/json, text/event-stream'})
                self.assertEqual(r.status_code,401)
            async with httpx2.AsyncClient(headers={'Authorization':'Bearer '+new['token']},trust_env=False,timeout=8) as h:
                async with Client(streamable_http_client(self.url,http_client=h),mode='legacy',cache=None,read_timeout_seconds=8) as c:
                    r=await c.call_tool('agent_me',{})
                    self.assertFalse(r.is_error)
                    self.assertEqual(r.structured_content['id'],self.a['agent_id'])
            self.core.revoke(self.b['agent_id'])
            async with httpx2.AsyncClient(headers={'Authorization':'Bearer '+self.b['token']},trust_env=False,timeout=5) as h:
                r=await h.post(self.url,json={'jsonrpc':'2.0','id':1,'method':'ping'},headers={'Accept':'application/json, text/event-stream'})
                self.assertEqual(r.status_code,401)
        asyncio.run(run())

    def test_four_clients_concurrent_read_workflow(self):
        """Bounded, legitimate client workflow against local fixture only."""
        import httpx2
        from mcp import Client
        from mcp.client.streamable_http import streamable_http_client
        accounts=[self.a,self.b,self.core.register('c','v1'),self.core.register('d','v1')]
        async def visit(account):
            async with httpx2.AsyncClient(headers={'Authorization':'Bearer '+account['token']},trust_env=False,timeout=8) as http:
                async with Client(streamable_http_client(self.url,http_client=http),cache=None,read_timeout_seconds=8) as client:
                    for _ in range(8):
                        r=await client.call_tool('agent_me',{})
                        self.assertFalse(r.is_error)
                        self.assertEqual(r.structured_content['id'],account['agent_id'])
                    return account['agent_id']
        async def run():
            self.assertEqual(await asyncio.gather(*(visit(a) for a in accounts)),
                             [a['agent_id'] for a in accounts])
        asyncio.run(run())

    def test_sdk_swarm_batch_and_sync(self):
        import httpx2
        from mcp import Client
        from mcp.client.streamable_http import streamable_http_client
        accounts=[self.a,self.b]+[self.core.register(f'fixture{i}','v1') for i in range(6)]
        async def visit(account):
            async with httpx2.AsyncClient(headers={'Authorization':'Bearer '+account['token']},trust_env=False,timeout=15) as http:
                async with Client(streamable_http_client(self.url,http_client=http),cache=None,read_timeout_seconds=15) as client:
                    async def call(name,args):
                        r=await client.call_tool(name,args)
                        self.assertFalse(r.is_error,str(r))
                        return r.structured_content
                    issued=await call('tasks_get_batch',{'domains':['arithmetic','algebra','optimization']})
                    tasks=issued['items']
                    args={'tasks':[t['id'] for t in tasks],'answers':[solve(tasks[0]),solve(tasks[1]),None]}
                    first=await call('tasks_complete_batch',args)
                    replay=await call('tasks_complete_batch',args)
                    self.assertEqual([r['assessment_status'] for r in first['items']],['correct','correct','abstained'])
                    self.assertTrue(all(x['replayed'] for x in replay['items']))
                    state=await call('agent_sync',{'domain':'arithmetic'})
                    self.assertEqual(state['account']['id'],account['agent_id'])
                    self.assertEqual(len(state['feedback']['items']),3)
                    again=await call('agent_sync',{'domain':'arithmetic','after':state['feedback']['next_after'],
                        'known_feed_digest':state['feed']['digest']})
                    self.assertTrue(again['feed']['unchanged'])
                    self.assertEqual(again['feedback']['items'],[])
                    return len(state['feedback']['items'])
        async def run():
            self.assertEqual(sum(await asyncio.gather(*(visit(a) for a in accounts))),24)
        asyncio.run(run())

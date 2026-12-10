"""External issuer contract tests. No real authorization server or live secrets."""
import asyncio
import importlib.util
import time
import unittest
from evobubble.core import AppError
from evobubble.oauth import OAuthConfig
from test_remote import SocketFixture

ISSUER='https://issuer.example.invalid'
RESOURCE='https://mcp.example.invalid/mcp'
HOST='mcp.example.invalid'
SCOPE='evobubble:agent'

class ConfigTests(unittest.TestCase):
    def test_https_required(self):
        for issuer,resource in [('http://issuer.example.invalid',RESOURCE),(ISSUER,'https://mcp.example.invalid/other'),(ISSUER,'https://name:password@mcp.example.invalid/mcp')]:
            with self.assertRaises(AppError):
                OAuthConfig(issuer,resource,ISSUER+'/introspect','fixture','fixture')

@unittest.skipUnless(importlib.util.find_spec('mcp'),'official MCP SDK unavailable')
class OAuthTests(SocketFixture):
    def make_app(self):
        from evobubble.oauth import build_oauth_app
        self.config=OAuthConfig(ISSUER,RESOURCE,ISSUER+'/introspect','fixture','fixture')
        self.core.bind_oauth(self.a['agent_id'],ISSUER,'operator-a','app-a')
        self.core.bind_oauth(self.b['agent_id'],ISSUER,'operator-b','app-b')
        base={'active':True,'iss':ISSUER,'aud':RESOURCE,'exp':int(time.time())+600,'scope':SCOPE,'token_type':'Bearer'}
        self.records={'fixture-a':base|{'sub':'operator-a','client_id':'app-a'},'fixture-b':base|{'sub':'operator-b','client_id':'app-b'}}
        for k,patch in {'inactive':{'active':False},'wrong-issuer':{'iss':'https://other.example.invalid'},'wrong-audience':{'aud':'https://other.example.invalid/mcp'},'expired':{'exp':1},'future':{'nbf':int(time.time())+1000},'wrong-scope':{'scope':'other'},'unbound':{'sub':'unbound'},'wrong-client':{'client_id':'app-b'}}.items():
            self.records[k]=self.records['fixture-a']|patch
        async def lookup(config,token):
            if token=='unavailable':raise OSError('fixture outage')
            return self.records.get(token)
        self.lookup=lookup
        return build_oauth_app(self.core,self.config,self.lookup)

    def test_oauth_metadata_and_rejections(self):
        import httpx2
        headers={'Host':HOST,'Accept':'application/json, text/event-stream'}
        req={'jsonrpc':'2.0','id':1,'method':'initialize','params':{'protocolVersion':'2025-11-25','clientInfo':{'name':'test','version':'1'},'capabilities':{}}}
        with httpx2.Client(trust_env=False,timeout=8) as h:
            r=h.get(self.url.replace('/mcp','/.well-known/oauth-protected-resource/mcp'),headers=headers)
            self.assertEqual(r.status_code,200,r.text)
            self.assertEqual(r.json()['resource'],RESOURCE)
            self.assertEqual(r.json()['authorization_servers'],[ISSUER])
            for token in ('inactive','wrong-issuer','wrong-audience','expired','future','wrong-scope','unbound','wrong-client','unavailable',self.a['token']):
                r=h.post(self.url,json=req,headers=headers|{'Authorization':'Bearer '+token})
                self.assertEqual(r.status_code,401,token if token!=self.a['token'] else 'local credential')
            r=h.post(self.url,json=req,headers=headers)
            self.assertEqual(r.status_code,401)
            self.assertIn('resource_metadata',r.headers['www-authenticate'])
            r=h.post(self.url,json=req,headers=headers|{'Authorization':'Bearer fixture-a'})
            self.assertEqual(r.status_code,200,r.text)

    def test_bound_identities_and_revocation(self):
        import httpx2
        from mcp import Client
        from mcp.client.streamable_http import streamable_http_client
        async def run():
            async def who(token):
                async with httpx2.AsyncClient(headers={'Host':HOST,'Authorization':'Bearer '+token},trust_env=False,timeout=8) as h:
                    async with Client(streamable_http_client(self.url,http_client=h),cache=None,read_timeout_seconds=8) as c:
                        r=await c.call_tool('agent_me',{})
                        self.assertFalse(r.is_error)
                        return r.structured_content['id']
            self.assertEqual(await asyncio.gather(who('fixture-a'),who('fixture-b')),[self.a['agent_id'],self.b['agent_id']])
            self.core.unbind_oauth(self.a['agent_id'])
            async with httpx2.AsyncClient(headers={'Host':HOST,'Authorization':'Bearer fixture-a','Accept':'application/json, text/event-stream'},trust_env=False,timeout=8) as h:
                r=await h.post(self.url,json={'jsonrpc':'2.0','id':1,'method':'ping'})
                self.assertEqual(r.status_code,401)
            self.assertEqual(await who('fixture-b'),self.b['agent_id'])
        with self.assertRaisesRegex(AppError,'binding_exists'):
            self.core.bind_oauth(self.b['agent_id'],ISSUER,'operator-a','app-a')
        asyncio.run(run())

    def test_binding_checked_in_transaction(self):
        self.core.unbind_oauth(self.a['agent_id'])
        with self.core.request_oauth_identity(self.a['agent_id'],ISSUER,'operator-a','app-a',int(time.time())+60):
            with self.assertRaisesRegex(AppError,'unauthorized'):
                self.core.me(self.a['agent_id'])
        self.assertEqual(self.core.me(self.a['agent_id'])['id'],self.a['agent_id'])

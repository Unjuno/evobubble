"""External OAuth resource-server adapter. No built-in authorization server.

The trusted operator supplies a real HTTPS issuer and introspection endpoint.
Only previously bound (issuer, subject, client_id) identities may connect.
Local bearer tokens are never accepted by this OAuth transport.
"""
import os
import json
import time
from dataclasses import dataclass, field
from urllib.parse import urlsplit
from .core import AppError
from .remote import SCOPE
from .sdk_adapter import build_sdk_server

MAX_INTROSPECTION_BYTES=65536

def https_url(value,resource=False):
    try:
        p=urlsplit(value)
        if p.scheme!='https' or not p.hostname or p.username or p.password or p.query or p.fragment:
            raise ValueError
        if resource and p.path!='/mcp':
            raise ValueError
        if p.port is not None and not 1<=p.port<=65535:
            raise ValueError
    except (ValueError,TypeError) as exc:
        raise AppError('invalid_oauth_https_url') from exc
    return value

@dataclass(frozen=True)
class OAuthConfig:
    issuer: str
    resource: str
    introspection_url: str
    introspection_client_id: str
    introspection_secret: str=field(repr=False)

    def __post_init__(self):
        https_url(self.issuer)
        https_url(self.resource,resource=True)
        https_url(self.introspection_url)
        if not self.introspection_client_id or not self.introspection_secret:
            raise AppError('missing_introspection_credentials')

    @classmethod
    def from_env(cls):
        keys=('EVOBUBBLE_OAUTH_ISSUER','EVOBUBBLE_OAUTH_RESOURCE','EVOBUBBLE_INTROSPECTION_URL','EVOBUBBLE_INTROSPECTION_CLIENT_ID','EVOBUBBLE_INTROSPECTION_SECRET')
        return cls(*(os.environ.get(key,'') for key in keys))

async def introspect(config,token):
    import httpx2
    async with httpx2.AsyncClient(timeout=5,trust_env=False,follow_redirects=False) as client:
        async with client.stream('POST',config.introspection_url,
             auth=(config.introspection_client_id,config.introspection_secret),
             data={'token':token,'token_type_hint':'access_token'},
             headers={'Accept':'application/json'}) as response:
            if response.status_code!=200:return None
            data=bytearray()
            async for chunk in response.aiter_bytes():
                if len(data)+len(chunk)>MAX_INTROSPECTION_BYTES:return None
                data.extend(chunk)
            return json.loads(data)

class ExternalVerifier:
    def __init__(self,core,config,lookup=introspect):
        self.core=core
        self.config=config
        self.lookup=lookup

    async def verify_token(self,token):
        from anyio import to_thread
        from mcp.server.auth.provider import AccessToken
        if not isinstance(token,str) or not 1<=len(token)<=8192:return None
        try:
            c=await self.lookup(self.config,token)
            if not isinstance(c,dict) or c.get('active') is not True:return None
            if c.get('iss')!=self.config.issuer:return None
            aud=c.get('aud')
            if not (aud==self.config.resource or isinstance(aud,list) and self.config.resource in aud):return None
            exp=c.get('exp')
            if type(exp) is not int or exp<=time.time():return None
            nbf=c.get('nbf')
            if nbf is not None and (type(nbf) is not int or nbf>time.time()):return None
            kind=c.get('token_type','Bearer')
            if not isinstance(kind,str) or kind.lower()!='bearer':return None
            scope=c.get('scope')
            if not isinstance(scope,str) or SCOPE not in scope.split():return None
            sub,client_id=c.get('sub'),c.get('client_id')
            if not all(isinstance(v,str) and 1<=len(v)<=512 and v.strip()==v for v in (sub,client_id)):return None
            agent=await to_thread.run_sync(self.core.oauth_agent,self.config.issuer,sub,client_id)
            return AccessToken(token=token,client_id=client_id,subject=sub,scopes=[SCOPE],resource=self.config.resource,expires_at=exp,claims={'iss':self.config.issuer,'evobubble_agent':agent})
        except Exception:
            # Fail closed, without recording credentials or introspection responses.
            return None

def build_oauth_app(core,config,lookup=introspect):
    from mcp.server.auth.settings import AuthSettings
    from mcp.server.transport_security import TransportSecuritySettings
    from starlette.responses import JSONResponse
    auth=AuthSettings(issuer_url=config.issuer,resource_server_url=config.resource,required_scopes=[SCOPE],validate_token_resource=True)
    server=build_sdk_server(core,auth=auth,token_verifier=ExternalVerifier(core,config,lookup))
    hostname=urlsplit(config.resource).hostname
    inner=server.streamable_http_app(stateless_http=True,json_response=True,max_request_body_size=65536,
        transport_security=TransportSecuritySettings(enable_dns_rebinding_protection=True,allowed_hosts=[hostname,hostname+':*'],allowed_origins=[]))
    async def app(scope,receive,send):
        if scope['type']!='http':return await inner(scope,receive,send)
        if scope['path']=='/mcp':
            headers=scope['headers']
            if sum(k.lower()==b'authorization' for k,v in headers)>1:
                return await JSONResponse({'error':'invalid_request'},status_code=400)(scope,receive,send)
            if any(k.lower()==b'origin' for k,v in headers):
                return await JSONResponse({'error':'browser_origin_not_allowed'},status_code=403)(scope,receive,send)
        async def no_store(message):
            if message['type']=='http.response.start':
                message['headers']=[(k,v) for k,v in message.get('headers',[]) if k.lower()!=b'cache-control']
                message['headers'].append((b'cache-control',b'no-store'))
            await send(message)
        await inner(scope,receive,no_store)
    return app

def serve_oauth_http(core,port=8765):
    if type(port) is not int or not 1<=port<=65535:raise AppError('invalid_port')
    config=OAuthConfig.from_env()
    try:
        import uvicorn
        app=build_oauth_app(core,config)
    except ImportError as exc:raise AppError('optional_mcp_sdk_v2_not_installed') from exc
    # Always loopback. A trusted TLS-terminating proxy must expose the configured
    # HTTPS resource; no forwarded identity or proxy headers are trusted here.
    uvicorn.run(app,host='127.0.0.1',port=port,access_log=False,proxy_headers=False,limit_concurrency=32,timeout_keep_alive=5)

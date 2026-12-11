"""Private, invite-only Streamable HTTP transport using official MCP SDK 2.3.

Only binds to loopback; no OAuth issuer, public enrollment or TLS termination.
An operator provisions distinct credentials out of band. Never pass tokens as
tool arguments. The public multi-tenant deployment gate remains closed.
"""
from .core import AppError
from .sdk_adapter import build_sdk_server

SCOPE = 'evobubble:agent'

def build_http_app(core):
    from anyio import to_thread
    from mcp.server.auth.provider import AccessToken
    from mcp.server.auth.middleware.bearer_auth import BearerAuthBackend, RequireAuthMiddleware
    from mcp.server.auth.middleware.auth_context import AuthContextMiddleware
    from mcp.server.transport_security import TransportSecuritySettings
    from starlette.middleware.authentication import AuthenticationMiddleware
    from starlette.responses import JSONResponse

    class Verifier:
        async def verify_token(self, token):
            try:
                agent = await to_thread.run_sync(core.authenticate, token)
            except AppError:
                return None
            return AccessToken(token=token, client_id=agent, subject=agent, scopes=[SCOPE])

    server = build_sdk_server(core)
    inner = server.streamable_http_app(
        stateless_http=True, json_response=True, max_request_body_size=65536,
        transport_security=TransportSecuritySettings(
            enable_dns_rebinding_protection=True,
            allowed_hosts=['127.0.0.1','127.0.0.1:*','localhost','localhost:*'],
            allowed_origins=[]),
    )
    required = RequireAuthMiddleware(inner, required_scopes=[SCOPE])

    async def guarded(scope, receive, send):
        if scope['type'] != 'http':
            return await inner(scope, receive, send)
        if scope['path'] != '/mcp':
            return await JSONResponse({'error':'not_found'}, status_code=404)(scope,receive,send)
        auth_headers = [v for k,v in scope['headers'] if k.lower()==b'authorization']
        if len(auth_headers)>1:
            return await JSONResponse({'error':'invalid_request'},status_code=400)(scope,receive,send)
        if any(k.lower()==b'origin' for k,v in scope['headers']):
            return await JSONResponse({'error':'browser_origin_not_allowed'},status_code=403)(scope,receive,send)
        async def no_store(message):
            if message['type']=='http.response.start':
                message['headers']=[(k,v) for k,v in message.get('headers',[]) if k.lower()!=b'cache-control']
                message['headers'].append((b'cache-control',b'no-store'))
            await send(message)
        await required(scope,receive,no_store)

    return AuthenticationMiddleware(AuthContextMiddleware(guarded), backend=BearerAuthBackend(Verifier()))

def serve_http(core, port=8765):
    if type(port) is not int or not 1<=port<=65535:
        raise AppError('invalid_port')
    try:
        import uvicorn
        app=build_http_app(core)
    except ImportError as exc:
        raise AppError('optional_mcp_sdk_v2_not_installed') from exc
    uvicorn.run(app, host='127.0.0.1',port=port,access_log=False,
                proxy_headers=False, limit_concurrency=32, timeout_keep_alive=5)

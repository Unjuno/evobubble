import argparse, json, os, sys
from .core import Core,AppError,DOMAINS
from .policies import POLICIES,FEED_POLICIES,SHADOW_KEYS

def main(argv=None):
    p=argparse.ArgumentParser(description='EvoBubble local research service; trusted operator CLI')
    p.add_argument('--db',default='evobubble.sqlite3')
    p.add_argument('--tool-concurrency',type=int,default=8,help='Admitted tool operations per process (1–32)')
    p.add_argument('--shared-admission-dir',help='Optional existing private local POSIX directory shared by workers')
    sub=p.add_subparsers(dest='cmd',required=True)
    r=sub.add_parser('register');r.add_argument('name');r.add_argument('model')
    h=sub.add_parser('serve-http',help='Private authenticated MCP HTTP on loopback only');h.add_argument('--port',type=int,default=8765)
    h=sub.add_parser('serve-oauth-http',help='MCP resource server with a configured external OAuth issuer');h.add_argument('--port',type=int,default=8765)
    b=sub.add_parser('bind-oauth');b.add_argument('agent');b.add_argument('issuer');b.add_argument('subject');b.add_argument('client_id')
    b=sub.add_parser('unbind-oauth');b.add_argument('agent')
    sub.add_parser('serve-sdk',help='Official SDK stdio adapter (optional dependency)')
    sub.add_parser('serve',help='MCP stdio; reads EVOBUBBLE_TOKEN from environment')
    q=sub.add_parser('set-policy');q.add_argument('domain',choices=DOMAINS);q.add_argument('policy',choices=POLICIES)
    q=sub.add_parser('set-feed-policy');q.add_argument('domain',choices=DOMAINS);q.add_argument('policy',choices=FEED_POLICIES)
    r=sub.add_parser('review');r.add_argument('report');r.add_argument('action',choices=['dismiss','restrict']);r.add_argument('reason')
    r=sub.add_parser('review-challenge');r.add_argument('challenge');r.add_argument('action',choices=['share','dismiss']);r.add_argument('note')
    r=sub.add_parser('resolve-appeal');r.add_argument('appeal');r.add_argument('action',choices=['uphold','restore']);r.add_argument('reason')
    r=sub.add_parser('shadow-policy');r.add_argument('domain',choices=DOMAINS);r.add_argument('policy',choices=SHADOW_KEYS)
    r=sub.add_parser('rotate-token');r.add_argument('agent')
    r=sub.add_parser('revoke');r.add_argument('agent')
    r=sub.add_parser('export-account');r.add_argument('agent');r.add_argument('destination')
    r=sub.add_parser('backup');r.add_argument('destination')
    r=sub.add_parser('check-db');r.add_argument('path')
    sub.add_parser('prepare-evidence',help='Operator-only checkpoint rebuild during write pause')
    sub.add_parser('operator-status')
    r=sub.add_parser('set-write-pause');r.add_argument('state',choices=['paused','active']);r.add_argument('reason')
    r=sub.add_parser('set-account-limit');r.add_argument('limit',type=int);r.add_argument('reason')
    r=sub.add_parser('inspect');r.add_argument('kind',choices=['reports','appeals','challenges','pending-challenges','audit'])
    for name in ('serve','serve-sdk','serve-http','serve-oauth-http'):
        sub.choices[name].add_argument('--research',action='store_true',
            help='Add the three unverified participant research tools to the standard twenty')
    args=p.parse_args(argv); os.umask(0o077)
    try:
        if args.cmd in ('backup','check-db'):
            from .storage import backup_db,verify_db
            result=backup_db(args.db,args.destination) if args.cmd=='backup' else verify_db(args.path)
            print(json.dumps(result,ensure_ascii=False,indent=2));return
        engine=Core
        if getattr(args,'research',False):
            from .research_exchange import ResearchCore
            engine=ResearchCore
        core=engine(args.db,tool_concurrency=args.tool_concurrency,shared_admission_dir=args.shared_admission_dir)
        if args.cmd=='serve':
            from .mcp_stdio import serve
            token=os.environ.get('EVOBUBBLE_TOKEN','');a=core.authenticate(token);serve(core,a,token);return
        if args.cmd=='serve-oauth-http':
            from .oauth import serve_oauth_http
            serve_oauth_http(core,args.port);return
        if args.cmd=='serve-http':
            from .remote import serve_http
            serve_http(core,args.port);return
        if args.cmd=='serve-sdk':
            from .sdk_adapter import serve_sdk
            serve_sdk(core,os.environ.get('EVOBUBBLE_TOKEN',''));return
        if args.cmd=='register':result=core.register(args.name,args.model)
        elif args.cmd=='bind-oauth':result=core.bind_oauth(args.agent,args.issuer,args.subject,args.client_id)
        elif args.cmd=='unbind-oauth':result=core.unbind_oauth(args.agent)
        elif args.cmd=='set-policy':result=core.set_policy(args.domain,args.policy)
        elif args.cmd=='set-feed-policy':result=core.set_feed_policy(args.domain,args.policy)
        elif args.cmd=='review':result=core.review(args.report,args.action,args.reason)
        elif args.cmd=='review-challenge':result=core.review_challenge(args.challenge,args.action,args.note)
        elif args.cmd=='resolve-appeal':result=core.resolve_appeal(args.appeal,args.action,args.reason)
        elif args.cmd=='shadow-policy':result=core.shadow_policy(args.domain,args.policy)
        elif args.cmd=='rotate-token':result=core.rotate_token(args.agent)
        elif args.cmd=='revoke':result=core.revoke(args.agent)
        elif args.cmd=='export-account':
            from .storage import export_account_file
            result=export_account_file(core,args.agent,args.destination)
        elif args.cmd=='prepare-evidence':result=core.prepare_evidence()
        elif args.cmd=='operator-status':result=core.operator_status()
        elif args.cmd=='set-write-pause':result=core.set_write_pause(args.state=='paused',args.reason)
        elif args.cmd=='set-account-limit':result=core.set_account_limit(args.limit,args.reason)
        elif args.cmd=='inspect':result=core.inspect(args.kind)
        print(json.dumps(result,ensure_ascii=False,indent=2))
    except AppError as e:
        print(str(e),file=sys.stderr);sys.exit(1)
if __name__=='__main__':main()

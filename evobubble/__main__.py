import argparse, json, os, sys
from .core import Core,AppError,DOMAINS
from .policies import POLICIES,FEED_POLICIES

def main():
    p=argparse.ArgumentParser(description='EvoBubble local research service; trusted operator CLI')
    p.add_argument('--db',default='evobubble.sqlite3')
    sub=p.add_subparsers(dest='cmd',required=True)
    r=sub.add_parser('register');r.add_argument('name');r.add_argument('model')
    sub.add_parser('serve-sdk',help='Official SDK stdio adapter (optional dependency)')
    sub.add_parser('serve',help='MCP stdio; reads EVOBUBBLE_TOKEN from environment')
    q=sub.add_parser('set-policy');q.add_argument('domain',choices=DOMAINS);q.add_argument('policy',choices=POLICIES)
    q=sub.add_parser('set-feed-policy');q.add_argument('domain',choices=DOMAINS);q.add_argument('policy',choices=FEED_POLICIES)
    r=sub.add_parser('review');r.add_argument('report');r.add_argument('action',choices=['dismiss','restrict']);r.add_argument('reason')
    r=sub.add_parser('resolve-appeal');r.add_argument('appeal');r.add_argument('action',choices=['uphold','restore']);r.add_argument('reason')
    r=sub.add_parser('shadow-policy');r.add_argument('domain',choices=DOMAINS);r.add_argument('policy',choices=POLICIES)
    r=sub.add_parser('rotate-token');r.add_argument('agent')
    r=sub.add_parser('revoke');r.add_argument('agent')
    r=sub.add_parser('inspect');r.add_argument('kind',choices=['reports','appeals','challenges','audit'])
    args=p.parse_args(); os.umask(0o077);core=Core(args.db)
    try:
        if args.cmd=='serve':
            from .mcp_stdio import serve
            token=os.environ.get('EVOBUBBLE_TOKEN','');a=core.authenticate(token);serve(core,a,token);return
        if args.cmd=='serve-sdk':
            from .sdk_adapter import serve_sdk
            serve_sdk(core,os.environ.get('EVOBUBBLE_TOKEN',''));return
        if args.cmd=='register':result=core.register(args.name,args.model)
        elif args.cmd=='set-policy':result=core.set_policy(args.domain,args.policy)
        elif args.cmd=='set-feed-policy':result=core.set_feed_policy(args.domain,args.policy)
        elif args.cmd=='review':result=core.review(args.report,args.action,args.reason)
        elif args.cmd=='resolve-appeal':result=core.resolve_appeal(args.appeal,args.action,args.reason)
        elif args.cmd=='shadow-policy':result=core.shadow_policy(args.domain,args.policy)
        elif args.cmd=='rotate-token':result=core.rotate_token(args.agent)
        elif args.cmd=='revoke':result=core.revoke(args.agent)
        elif args.cmd=='inspect':result=core.inspect(args.kind)
        print(json.dumps(result,ensure_ascii=False,indent=2))
    except AppError as e:
        print(str(e),file=sys.stderr);sys.exit(1)
if __name__=='__main__':main()

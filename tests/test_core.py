import json, os, re, subprocess, sys, tempfile, unittest
from pathlib import Path
from evobubble.core import Core,AppError
from evobubble.policies import Evidence,POLICIES,select,aggregate
from evobubble.mcp_stdio import Session

def solve(t):
    q=t['question']
    if t['domain']=='arithmetic':
        x,op,y=re.fullmatch(r'Calculate \((-?\d+)\) ([+*-]) \((-?\d+)\)\. Return an integer\.',q).groups()
        x,y=int(x),int(y);return {'+':x+y,'-':x-y,'*':x*y}[op]
    k,y,z=map(int,re.fullmatch(r'Solve (\d+)x \+ \((-?\d+)\) = (-?\d+) for integer x\.',q).groups());return (z-y)//k

class Tests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.db=str(Path(self.tmp.name)/'test.sqlite3');self.core=Core(self.db)
        self.ar=self.core.register('A','model-a');self.br=self.core.register('B','model-b');self.a=self.ar['agent_id'];self.b=self.br['agent_id']
    def tearDown(self):self.tmp.cleanup()
    def evaluate(self,a,n=6,correct=True,domain='arithmetic'):
        for _ in range(n):
            t=self.core.task_get(a,domain);self.core.task_submit(a,t['id'],solve(t)+(0 if correct else 1))
    def membership(self,a):return self.core.me(a)['communities'][0]
    def test_auth_and_revocation(self):
        self.assertEqual(self.core.authenticate(self.ar['token']),self.a)
        with self.assertRaises(AppError):self.core.authenticate('invalid')
        self.core.revoke(self.a)
        with self.assertRaises(AppError):self.core.me(self.a)
    def test_isolated_tasks_no_answer_no_duplicate(self):
        t=self.core.task_get(self.a,'arithmetic');self.assertNotIn('answer',t);self.assertEqual(t,self.core.task_get(self.a,'arithmetic'))
        with self.assertRaises(AppError):self.core.task_submit(self.b,t['id'],solve(t))
        self.assertTrue(self.core.task_submit(self.a,t['id'],solve(t))['correct'])
        with self.assertRaises(AppError):self.core.task_submit(self.a,t['id'],solve(t))
    def test_feedback_private_and_optional(self):
        self.evaluate(self.a,1,False);f=self.core.feedback(self.a)['items'][0]
        self.assertFalse(f['body']['learning_required']);self.assertEqual(self.core.feedback(self.b)['items'],[])
        with self.assertRaises(AppError):self.core.ack(self.b,f['id'])
        self.assertFalse(self.core.ack(self.a,f['id'])['learning_inferred']);self.assertTrue(self.core.feedback(self.a)['items'][0]['acked'])
    def test_membership_and_requalification(self):
        self.assertFalse(self.membership(self.a)['member']);self.evaluate(self.a);self.assertTrue(self.membership(self.a)['member'])
        self.evaluate(self.b,6,False);self.assertFalse(self.membership(self.b)['member']);self.evaluate(self.b,18);self.assertTrue(self.membership(self.b)['member'])
    def test_actual_capacity_displacement(self):
        self.core.set_policy('arithmetic','mean@1')
        self.evaluate(self.a,4);self.evaluate(self.a,2,False)
        self.assertTrue(self.membership(self.a)['member'])
        group=self.core.submit_fact(self.a,'+',1,4,5,'community')
        public=self.core.submit_fact(self.a,'+',1,5,6,'public')
        candidates=[self.b]+[self.core.register('candidate-'+str(i),'model')['agent_id'] for i in range(5)]
        for a in candidates:self.evaluate(a)
        self.assertFalse(self.membership(self.a)['member']);self.assertEqual(self.membership(self.a)['reason'],'capacity')
        self.assertEqual(len(self.core.feedback(self.a)['items']),8)
        self.assertEqual([x['id'] for x in self.core.feed(self.a,'arithmetic')['items']],[public['id']])
        self.assertIn(group['id'],[x['id'] for x in self.core.feed(self.b,'arithmetic')['items']])
        self.assertIsNotNone(self.core.task_get(self.a,'arithmetic'))
    def test_version_resets_score_preserves_feedback(self):
        self.evaluate(self.a);t=self.core.task_get(self.a,'arithmetic');self.core.update_version(self.a,'model-a2')
        self.assertFalse(self.membership(self.a)['member']);self.assertEqual(len(self.core.feedback(self.a)['items']),6)
        with self.assertRaises(AppError):self.core.task_submit(self.a,t['id'],solve(t))
    def test_switch_policy_independent_domains(self):
        self.evaluate(self.a,6);self.core.set_policy('arithmetic','mean@1');self.assertEqual(self.membership(self.a)['policy'],'mean@1');self.assertEqual(self.core.me(self.a)['communities'][1]['policy'],'wilson@1')
        self.assertEqual(len(self.core.feedback(self.a)['items']),6)
    def test_capacity_and_decay(self):
        p=POLICIES['wilson@1'];r=select([(str(i),Evidence(6,6,6)) for i in range(9)],p);self.assertEqual(sum(x['member'] for x in r),6)
        ev=aggregate([(1,0)]*6,7*24*3600*3,p);self.assertEqual(p.rank(ev)[1],'insufficient_recent_evidence')
    def test_verified_knowledge_and_group_acl(self):
        self.evaluate(self.a);public=self.core.submit_fact(self.a,'+',2,3,5);bad=self.core.submit_fact(self.a,'+',2,3,6);private=self.core.submit_fact(self.a,'*',2,3,6,'community')
        self.assertEqual(bad['status'],'rejected');self.assertEqual([x['id'] for x in self.core.feed(self.b,'arithmetic')['items']],[public['id']])
        with self.assertRaises(AppError):self.core.submit_fact(self.b,'+',1,2,3,'community')
        with self.assertRaises(AppError):self.core.challenge(self.b,private['id'],'test')
        self.evaluate(self.b);self.assertEqual({x['id'] for x in self.core.feed(self.b,'arithmetic')['items']},{public['id'],private['id']})
    def test_report_manual_review_appeal(self):
        self.evaluate(self.a);k=self.core.submit_fact(self.a,'+',2,3,5);r=self.core.report(self.b,k['id'],'falsification','test fixture: allegation, not proof')
        self.assertTrue(self.membership(self.a)['member']);dec=self.core.review(r['id'],'restrict','test fixture: operator decision')
        self.assertFalse(self.membership(self.a)['member']);self.assertTrue(self.core.feedback(self.a)['items'])
        with self.assertRaises(AppError):self.core.task_get(self.a,'arithmetic')
        with self.assertRaises(AppError):self.core.appeal(self.b,dec['decision'],'not owner')
        app=self.core.appeal(self.a,dec['decision'],'please review');self.core.resolve_appeal(app['id'],'restore','test fixture: reversal');self.assertTrue(self.membership(self.a)['member'])
    def test_rpc_validation(self):
        s=Session(self.core,self.a)
        def req(method,params={},id=1):return s.handle({'jsonrpc':'2.0','id':id,'method':method,'params':params})
        self.assertIn('error',req('tools/list'));self.assertEqual(req('initialize',{'protocolVersion':'2025-11-25'})['result']['protocolVersion'],'2025-11-25')
        s.handle({'jsonrpc':'2.0','method':'notifications/initialized'});self.assertEqual(len(req('tools/list')['result']['tools']),16)
        self.assertTrue(req('tools/call',{'name':'tasks_submit','arguments':{'task':'x','answer':True}})['result']['isError'])
        self.assertTrue(req('tools/call',{'name':'agent_me','arguments':{'agent':self.b}})['result']['isError'])
        self.assertEqual(req('tools/call',{'name':'agent_me'})['result']['structuredContent']['id'],self.a)
    def test_subprocess_stdio_persistence(self):
        env=dict(os.environ,EVOBUBBLE_TOKEN=self.ar['token']);cmd=[sys.executable,'-m','evobubble','--db',self.db,'serve']
        msgs=[{'jsonrpc':'2.0','id':1,'method':'initialize','params':{'protocolVersion':'2025-11-25','capabilities':{},'clientInfo':{'name':'test','version':'1'}}},{'jsonrpc':'2.0','method':'notifications/initialized'},{'jsonrpc':'2.0','id':2,'method':'tools/list'},{'jsonrpc':'2.0','id':3,'method':'tools/call','params':{'name':'knowledge_submit','arguments':{'op':'+','x':8,'y':9,'value':17}}}]
        p=subprocess.run(cmd,input='\n'.join(map(json.dumps,msgs))+'\n',capture_output=True,text=True,env=env,timeout=10)
        self.assertEqual(p.returncode,0,p.stderr);out=[json.loads(x) for x in p.stdout.splitlines()];self.assertEqual(len(out),3);self.assertEqual(out[-1]['result']['structuredContent']['status'],'verified');self.assertEqual(self.core.feed(self.b,'arithmetic')['items'][0]['claim']['value'],17)
    def test_independent_feed_policy(self):
        self.core.submit_fact(self.b,'+',2,2,4)
        for i in range(4):self.core.submit_fact(self.a,'+',i,5,i+5)
        f=self.core.feed(self.a,'arithmetic',2);self.assertEqual(f['policy'],'diverse_source@1');self.assertEqual(len({x['agent'] for x in f['items']}),2)
        self.core.set_feed_policy('arithmetic','recent@1');f=self.core.feed(self.a,'arithmetic',2)
        self.assertEqual(f['policy'],'recent@1');self.assertEqual(len({x['agent'] for x in f['items']}),1)
        self.assertEqual(self.membership(self.a)['policy'],'wilson@1')
    def test_no_automatic_learning_or_peer_score(self):
        for _ in range(8):self.core.submit_fact(self.a,'+',_,2,_+2)
        self.assertFalse(self.membership(self.a)['member']);self.assertEqual(self.membership(self.a)['evidence_count'],0)
if __name__=='__main__':unittest.main()

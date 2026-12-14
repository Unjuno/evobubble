"""All exposed operations revalidate current credentials at transaction entry."""
import tempfile
import unittest
from pathlib import Path
from evobubble.core import Core
from evobubble.mcp_stdio import Session

CALLS={
 'agent_me':{},
 'agent_update_version':{'descriptor':'new'},
 'communities_list':{},
 'tasks_get':{'domain':'arithmetic'},
 'tasks_submit':{'task':'fixture','answer':0},
 'tasks_abstain':{'task':'fixture'},
 'tasks_get_batch':{'domains':['arithmetic','algebra']},
 'tasks_complete_batch':{'tasks':['fixture'],'answers':[0]},
 'agent_sync':{'domain':'arithmetic'},
 'feedback_get':{},
 'feedback_ack':{'id':1},
 'knowledge_submit':{'op':'+','x':1,'y':1,'value':2},
 'knowledge_equation_submit':{'k':1,'b':0,'target':2,'x':2},
 'knowledge_optimization_submit':{'weights':[1,2],'values':[2,3],'capacity':2,'chosen':[1]},
 'knowledge_recheck':{'id':'fixture'},
 'feed_get':{'domain':'arithmetic'},
 'knowledge_challenge':{'id':'fixture','body':'fixture'},
 'reports_submit':{'id':'fixture','rule':'falsification','evidence':'fixture'},
 'decisions_get':{},
 'appeals_submit':{'decision':'fixture','body':'fixture'},
}

class DispatchCredentialsTests(unittest.TestCase):
    def test_every_catalog_operation_rejects_revoked_or_rotated_token(self):
        with tempfile.TemporaryDirectory() as d:
            c=Core(str(Path(d)/'fixture.db'))
            a=c.register('a','v1')
            s=Session(c,a['agent_id'],a['token']);s.state='ready'
            self.assertEqual(set(CALLS),set(s.tools))
            def check():
                for name,args in CALLS.items():
                    r=s.handle({'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':name,'arguments':args}})['result']
                    self.assertTrue(r['isError'],name)
                    self.assertEqual(r['content'][0]['text'],'unauthorized',name)
            c.rotate_token(a['agent_id'])
            check()
            c.revoke(a['agent_id'])
            check()
            with c.tx(read_only=True) as db:
                for table in ('tasks','outcomes','feedback','knowledge'):
                    # Known fixed fixture tables.
                    count=dict((t,db.execute(q).fetchone()[0]) for t,q in (
                        ('tasks','SELECT COUNT(*) FROM tasks'),('outcomes','SELECT COUNT(*) FROM outcomes'),
                        ('feedback','SELECT COUNT(*) FROM feedback'),('knowledge','SELECT COUNT(*) FROM knowledge')))
                    self.assertEqual(count[table],0)

    def test_all_operations_recheck_oauth_binding(self):
        import time
        with tempfile.TemporaryDirectory() as d:
            c=Core(str(Path(d)/'fixture.db'));a=c.register('a','v1')['agent_id']
            issuer='https://issuer.example.invalid'
            c.bind_oauth(a,issuer,'subject','client')
            s=Session(c,a);s.state='ready'
            c.unbind_oauth(a)
            with c.request_oauth_identity(a,issuer,'subject','client',int(time.time())+60):
                for name,args in CALLS.items():
                    r=s.handle({'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':name,'arguments':args}})['result']
                    self.assertTrue(r['isError'],name)
                    self.assertEqual(r['content'][0]['text'],'unauthorized',name)

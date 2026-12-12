"""Operator-reviewed comments close the feedback loop without changing scores."""
import sqlite3
import tempfile
import unittest
from pathlib import Path
from evobubble.core import Core,AppError
from evobubble.mcp_stdio import Session
from evobubble.storage import backup_db
from evobubble.policies import Evidence,POLICIES,select

class ReviewedFeedbackTests(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory();self.addCleanup(tmp.cleanup)
        self.path=str(Path(tmp.name)/'review.db')
        self.core=Core(self.path)
        self.a=self.core.register('author','v1')
        self.b=self.core.register('reviewer','v1')
        self.c=self.core.register('other','v1')
        self.ai=self.a['agent_id'];self.bi=self.b['agent_id'];self.ci=self.c['agent_id']
        self.fact=self.core.submit_fact(self.ai,'+',2,3,5)
    def test_reviewed_feedback_is_private_and_not_capability(self):
        c=self.core
        ch=c.challenge(self.bi,self.fact['id'],'raw comment must remain in operator queue')['id']
        self.assertEqual(c.feedback(self.bi)['items'],[])
        self.assertEqual(len(c.feedback(self.ai)['items']),1)
        self.assertEqual(c.inspect('pending-challenges')[0]['id'],ch)
        c.update_version(self.ai,'v2')
        old=c.me(self.ai)['communities']
        r=c.review_challenge(ch,'share','Operator-reviewed clarification')
        self.assertFalse(r['account_sanction'])
        f=c.feedback(self.ai)['items'][-1]
        self.assertEqual(f['version'],1)
        self.assertEqual(f['kind'],'reviewed_peer_feedback')
        self.assertEqual(f['body']['verification'],'operator_comment_not_verified_claim')
        self.assertEqual(f['body']['note'],'Operator-reviewed clarification')
        self.assertTrue(f['body']['untrusted_text'])
        self.assertFalse(f['body']['learning_required'])
        self.assertNotIn('raw comment',str(f))
        self.assertEqual(c.feedback(self.bi)['items'][-1]['kind'],'challenge_review')
        self.assertEqual(c.feedback(self.ci)['items'],[])
        self.assertEqual(c.inspect('pending-challenges'),[])
        self.assertEqual(c.inspect('challenges')[0]['review_action'],'share')
        self.assertEqual(c.me(self.ai)['communities'],old)
        self.assertFalse(c.me(self.ai)['restricted'])
        self.assertEqual(c.feed(self.ci,'arithmetic')['items'][0]['status'],'verified')
        with self.assertRaises(AppError):c.ack(self.ci,f['id'])
    def test_dismissal_and_duplicate_review(self):
        c=self.core;ch=c.challenge(self.bi,self.fact['id'],'comment')['id']
        c.review_challenge(ch,'dismiss','not actionable')
        self.assertEqual(c.feedback(self.bi)['items'][-1]['body']['status'],'dismissed')
        self.assertEqual(len(c.feedback(self.ai)['items']),1)
        with self.assertRaisesRegex(AppError,'not_found_or_closed'):c.review_challenge(ch,'share','duplicate')
        self.assertEqual(len(c.feedback(self.bi)['items']),1)
    def test_self_challenge_delivered_once(self):
        c=self.core;ch=c.challenge(self.ai,self.fact['id'],'own correction')['id']
        c.review_challenge(ch,'share','clarification')
        self.assertEqual(len(c.feedback(self.ai)['items']),2)
    def test_review_persists_in_snapshot_and_migration(self):
        c=self.core;ch=c.challenge(self.bi,self.fact['id'],'legacy comment')['id']
        with sqlite3.connect(self.path) as db:db.execute('DROP TABLE challenge_reviews')
        upgraded=Core(self.path)
        self.assertEqual(upgraded.inspect('pending-challenges')[0]['id'],ch)
        upgraded.review_challenge(ch,'share','reviewed')
        dest=str(Path(self.path).parent/'snapshot.db')
        backup_db(self.path,dest)
        self.assertEqual(Core(dest).feedback(self.ai),upgraded.feedback(self.ai))
        self.assertEqual(Core(dest).inspect('pending-challenges'),[])
    def test_review_not_an_agent_tool(self):
        s=Session(self.core,self.bi,self.b['token']);s.state='ready'
        tools=s.handle({'jsonrpc':'2.0','id':1,'method':'tools/list'})['result']['tools']
        self.assertEqual(len(tools),15)
        self.assertNotIn('review_challenge',[x['name'] for x in tools])
    def test_score_semantics_distinguish_accuracy_and_evidence(self):
        p=POLICIES['wilson@1']
        small,large=sorted(select([('small',Evidence(8,10,10)),('large',Evidence(32,40,40))],p),key=lambda x:x['effective_weight'])
        self.assertEqual(small['observed_weighted_accuracy'],large['observed_weighted_accuracy'])
        self.assertLess(small['score'],large['score'])
        self.assertEqual(large['score_kind'],'weighted_wilson_heuristic')
        self.assertIsNone(self.core.me(self.ci)['communities'][0]['observed_weighted_accuracy'])
        self.assertIn('only',self.core.me(self.ci)['assessment_scope'])

"""Bounded batch and snapshot contracts using only generated local fixtures."""
import concurrent.futures
import json
import random
import tempfile
import time
import unittest
from pathlib import Path
from evobubble.core import Core,AppError,DOMAINS
from evobubble.mcp_stdio import Session
from evobubble.policies import diverse_feed
from evobubble.storage import verify_db,backup_db
from test_core import solve

class SwarmTests(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory();self.addCleanup(tmp.cleanup)
        self.path=str(Path(tmp.name)/'test.db');self.c=Core(self.path)
        self.ar=self.c.register('a','v1');self.br=self.c.register('b','v1')
        self.a=self.ar['agent_id'];self.b=self.br['agent_id']

    def batch(self,a=None):
        return self.c.task_get_batch(a or self.a,list(DOMAINS))['items']

    def answers(self,tasks):
        return [solve(t) if t['domain']!='optimization' else None for t in tasks]

    def invoke(self,account,name,args):
        s=Session(self.c,account['agent_id'],account['token']);s.state='ready'
        return s.handle({'jsonrpc':'2.0','id':1,'method':'tools/call',
            'params':{'name':name,'arguments':args}})['result']

    def test_batch_and_replay_survive_reopen_and_backup(self):
        c=self.c;t=self.batch();ids=[x['id'] for x in t];answers=self.answers(t)
        self.assertEqual(t,self.batch())
        first=c.task_complete_batch(self.a,ids,answers)
        self.assertTrue(first['atomic'])
        self.assertEqual([x['assessment_status'] for x in first['items']],['correct','correct','abstained'])
        self.assertTrue(all(not x['replayed'] for x in first['items']))
        other=Core(self.path)
        replay=other.task_complete_batch(self.a,ids,answers)
        self.assertTrue(all(x['replayed'] for x in replay['items']))
        self.assertEqual([{k:v for k,v in x.items() if k!='replayed'} for x in first['items']],
                         [{k:v for k,v in x.items() if k!='replayed'} for x in replay['items']])
        self.assertEqual(len(other.feedback(self.a)['items']),3)
        self.assertEqual([x['evidence_count'] for x in other.me(self.a)['communities']],[1,1,1])
        self.assertEqual(other.feedback(self.b)['items'],[])
        self.assertEqual(verify_db(self.path)['integrity'],'ok')
        copy=str(Path(self.path).parent/'copy.db')
        backup_db(self.path,copy)
        self.assertEqual(Core(copy).task_complete_batch(self.a,ids,answers),replay)

    def test_atomic_completion_rollback_and_conflict(self):
        c=self.c;t=self.batch();ids=[x['id'] for x in t];answers=self.answers(t)
        other=self.batch(self.b)
        with self.assertRaisesRegex(AppError,'not_found_or_stale'):
            c.task_complete_batch(self.a,[ids[0],other[1]['id']],[answers[0],0])
        self.assertEqual(c.feedback(self.a)['items'],[])
        self.assertEqual(self.batch(),t)
        c.task_complete_batch(self.a,ids[:1],answers[:1])
        with self.assertRaisesRegex(AppError,'batch_receipt_conflict'):
            c.task_complete_batch(self.a,[ids[1],ids[0]],[answers[1],answers[0]+1])
        self.assertEqual(len(c.feedback(self.a)['items']),1)
        self.assertEqual(c.task_get(self.a,'algebra'),t[1])

    def test_concurrent_duplicate_batch_once(self):
        t=self.batch();ids=[x['id'] for x in t];answers=self.answers(t)
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            r=list(pool.map(lambda _: self.c.task_complete_batch(self.a,ids,answers),range(2)))
        self.assertEqual(sum(not x['replayed'] for result in r for x in result['items']),3)
        self.assertEqual(len(self.c.feedback(self.a)['items']),3)

    def test_quota_atomic_batch_issuance(self):
        c=self.c
        # 47 completed tasks in the rolling window; no open tasks.
        now=time.time()
        with c.tx() as db:
            db.executemany('INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?)',
                [(f'fixture{i}',self.a,1,'arithmetic','fixture',0,now,1) for i in range(47)])
        with self.assertRaisesRegex(AppError,'daily_task_limit'):
            self.batch()
        with c.tx(read_only=True) as db:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM tasks WHERE agent=?',(self.a,)).fetchone()[0],47)
        self.assertIsNotNone(c.task_get(self.a,'arithmetic'))

    def test_validation_and_old_model_receipts(self):
        for domains in ([],['arithmetic','arithmetic'],['invalid'],['arithmetic']*4):
            self.assertTrue(self.invoke(self.ar,'tasks_get_batch',{'domains':domains})['isError'])
        t=self.batch();ids=[x['id'] for x in t];ans=self.answers(t)
        self.assertTrue(self.invoke(self.ar,'tasks_complete_batch',{'tasks':ids,'answers':[True,0,None]})['isError'])
        self.c.task_complete_batch(self.a,ids,ans)
        self.c.set_write_pause(True,'fixture')
        with self.assertRaisesRegex(AppError,'writes_paused'):
            self.c.task_complete_batch(self.a,ids,ans)
        self.c.set_write_pause(False,'fixture')
        self.c.update_version(self.a,'v2')
        with self.assertRaisesRegex(AppError,'not_found_or_stale'):
            self.c.task_complete_batch(self.a,ids,ans)

    def test_sync_authorization_digest_cursor_and_revocation(self):
        c=self.c
        for _ in range(8):
            t=c.task_get(self.a,'arithmetic');c.task_submit(self.a,t['id'],solve(t))
        public=c.submit_fact(self.a,'+',1,2,3)
        private=c.submit_fact(self.a,'+',1,3,4,'community')
        s=c.agent_sync(self.a,'arithmetic')
        self.assertEqual(s['account']['id'],self.a)
        self.assertEqual(s['feedback'],c.feedback(self.a))
        self.assertEqual({r['id'] for r in s['feed']['items']},{public['id'],private['id']})
        same=c.agent_sync(self.a,'arithmetic',after=s['feedback']['next_after'],known_feed_digest=s['feed']['digest'])
        self.assertTrue(same['feed']['unchanged'])
        self.assertEqual(same['feed']['items'],[])
        self.assertEqual(same['feedback']['items'],[])
        b=c.agent_sync(self.b,'arithmetic',known_feed_digest=s['feed']['digest'])
        self.assertFalse(b['feed']['unchanged'])
        self.assertEqual([x['id'] for x in b['feed']['items']],[public['id']])
        self.assertEqual(b['feedback']['items'],[])
        c.update_version(self.a,'v2')
        changed=c.agent_sync(self.a,'arithmetic',known_feed_digest=s['feed']['digest'])
        self.assertFalse(changed['feed']['unchanged'])
        self.assertEqual([x['id'] for x in changed['feed']['items']],[public['id']])
        c.revoke(self.a)
        self.assertEqual(c.agent_sync(self.b,'arithmetic',known_feed_digest=b['feed']['digest'])['feed']['items'],[])
        self.assertTrue(self.invoke(self.ar,'agent_sync',{'domain':'arithmetic'})['isError'])

    def test_bounded_admission_releases_and_is_per_account(self):
        c=Core(self.path,tool_concurrency=3);self.c=c
        with c.tool_slot(self.a),c.tool_slot(self.a):
            r=self.invoke(self.ar,'agent_me',{})
            self.assertTrue(r['isError'])
            self.assertEqual(r['content'][0]['text'],'busy_retry_later')
            self.assertFalse(self.invoke(self.br,'agent_me',{})['isError'])
            with c.tool_slot(self.b):
                self.assertEqual(self.invoke(self.br,'agent_me',{})['content'][0]['text'],'busy_retry_later')
        self.assertEqual(c._active_tools,{})
        with self.assertRaises(RuntimeError):
            with c.tool_slot(self.a):raise RuntimeError('fixture')
        self.assertFalse(self.invoke(self.ar,'agent_me',{})['isError'])

    def test_feed_round_robin_matches_old_algorithm(self):
        def old(rows,limit):
            result=[];remaining=list(rows)
            while remaining and len(result)<limit:
                seen=set();rest=[]
                for row in remaining:
                    if len(result)>=limit:break
                    if row['agent'] in seen:rest.append(row)
                    else:seen.add(row['agent']);result.append(row)
                remaining=rest
            return result
        rng=random.Random(20261214)
        for _ in range(512):
            rows=[{'id':i,'agent':rng.randrange(1,20)} for i in range(rng.randrange(0,201))]
            limit=rng.randrange(1,51)
            self.assertEqual(diverse_feed(rows,limit),old(rows,limit))

    def test_invalid_receipt_detected(self):
        t=self.batch();ids=[x['id'] for x in t]
        self.c.task_complete_batch(self.a,ids,self.answers(t))
        with self.c.tx() as db:
            r=json.loads(db.execute('SELECT result FROM assessment_batch_receipts WHERE task=?',(ids[0],)).fetchone()[0])
            r['assessment_status']='wrong'
            db.execute('UPDATE assessment_batch_receipts SET result=? WHERE task=?',(json.dumps(r),ids[0]))
        with self.assertRaisesRegex(AppError,'batch_receipt'):
            verify_db(self.path)

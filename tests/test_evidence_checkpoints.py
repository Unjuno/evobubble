import math
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch
from evobubble import evidence
from evobubble.core import Core,AppError
from evobubble.policies import POLICIES,select
from evobubble.storage import verify_db,backup_db
from test_core import solve

class CheckpointTests(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory();self.addCleanup(tmp.cleanup)
        self.path=str(Path(tmp.name)/'fixture.db');self.c=Core(self.path)
        self.a=self.c.register('a','v1')['agent_id']
        self.b=self.c.register('b','v1')['agent_id']
        for a in (self.a,self.b):
            for i in range(8):self.add(self.c,a,i%3!=0)

    def add(self,c,a,correct=True):
        t=c.task_get(a,'arithmetic')
        c.task_submit(a,t['id'],solve(t)+(not correct))
        return t

    def prepare(self):
        self.c.set_write_pause(True,'test maintenance')
        r=self.c.prepare_evidence()
        self.c.set_write_pause(False,'test complete')
        return r

    def compare(self,c):
        now=time.time();p=POLICIES['wilson@1']
        with c.tx(read_only=True) as db:
            expected={r['agent']:r for r in select(c.candidates(db,'arithmetic',p,now),p)}
            got={r['agent']:r for r in c.ranked_candidates(db,'arithmetic',p,now)}
        self.assertEqual(expected.keys(),got.keys())
        for a,r in expected.items():
            self.assertEqual(r['member'],got[a]['member'])
            self.assertEqual(r['reason'],got[a]['reason'])
            self.assertTrue(math.isclose(r['score'],got[a]['score'],rel_tol=1e-10,abs_tol=1e-11))

    def test_reopen_uses_prepared_summary_without_history_read(self):
        with self.assertRaisesRegex(AppError,'pause_required'):
            self.c.prepare_evidence()
        self.assertEqual(self.prepare()['prepared_groups']['arithmetic'],2)
        reopened=Core(self.path)
        with patch('evobubble.evidence._rows',wraps=evidence._rows) as scan:
            reopened.me(self.a)
            self.assertEqual(scan.call_count,0)
        self.compare(reopened)
        self.assertEqual(verify_db(self.path)['integrity'],'ok')

    def test_committed_update_refreshes_and_survives_backup(self):
        self.prepare()
        other=Core(self.path);self.add(other,self.a,True)
        with other.tx(read_only=True) as db:
            row=db.execute('SELECT outcome_count FROM evidence_checkpoints WHERE agent=?',(self.a,)).fetchone()
            self.assertEqual(row[0],9)
        self.compare(Core(self.path))
        destination=str(Path(self.path).parent/'backup.db')
        backup_db(self.path,destination)
        self.compare(Core(destination))

    def test_invalid_checkpoint_falls_back_to_raw(self):
        self.prepare()
        with self.c.tx() as db:
            db.execute("UPDATE evidence_checkpoints SET checksum='invalid' WHERE agent=?",(self.a,))
        reopened=Core(self.path)
        with patch('evobubble.evidence._rows',wraps=evidence._rows) as scan:
            reopened.me(self.a)
            self.assertEqual(scan.call_count,1)
        self.compare(reopened)
        with self.assertRaisesRegex(AppError,'invalid_evidence_checkpoint'):verify_db(self.path)
        self.prepare()
        self.assertEqual(verify_db(self.path)['integrity'],'ok')

    def test_edits_make_old_checkpoint_non_authoritative(self):
        self.prepare()
        with self.c.tx() as db:
            db.execute('UPDATE outcomes SET correct=1-correct WHERE agent=?',(self.a,))
        reopened=Core(self.path)
        with patch('evobubble.evidence._rows',wraps=evidence._rows) as scan:
            reopened.me(self.a)
            self.assertEqual(scan.call_count,1)
        self.compare(reopened)
        self.add(reopened,self.a)
        self.assertEqual(verify_db(self.path)['integrity'],'ok')

    def test_rollback_does_not_persist_new_checkpoint(self):
        self.prepare()
        with self.assertRaises(RuntimeError):
            with self.c.tx() as db:
                db.execute('UPDATE outcomes SET correct=1-correct WHERE agent=?',(self.a,))
                evidence.refresh_checkpoint(db,self.a,1,'arithmetic',POLICIES['wilson@1'])
                raise RuntimeError('rollback fixture')
        self.assertEqual(verify_db(self.path)['integrity'],'ok')
        self.compare(Core(self.path))

    def test_prepare_prunes_obsolete_model_groups(self):
        self.prepare()
        self.c.update_version(self.a,'v2')
        self.prepare()
        with self.c.tx(read_only=True) as db:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM evidence_checkpoints WHERE agent=?',(self.a,)).fetchone()[0],0)

    def test_segmentation_signature_and_rounding_guard(self):
        rows=[(int(i%3!=0),float(i*127)) for i in range(96)]
        p=POLICIES['wilson@1']
        full=evidence.summarize(rows,p)
        incremental=evidence.extend(evidence.summarize(rows[:20],p),rows[20:],p)
        self.assertNotEqual(full.signature,incremental.signature)
        self.assertTrue(math.isclose(full.evidence.total,incremental.evidence.total,rel_tol=1e-12))

    def test_unprepared_process_stays_on_raw_path_and_new_reader_recovers(self):
        old=Core(self.path)
        self.assertFalse(old._evidence_cache.checkpoints_enabled)
        self.prepare()
        with patch('evobubble.evidence.refresh_checkpoint',wraps=evidence.refresh_checkpoint) as update:
            self.add(old,self.a)
            self.assertEqual(update.call_count,0)
        new=Core(self.path)
        self.assertTrue(new._evidence_cache.checkpoints_enabled)
        self.compare(new)
        self.add(new,self.a)
        self.assertEqual(verify_db(self.path)['integrity'],'ok')

    def test_default_path_skips_checkpoint_lookup(self):
        fresh=Core(self.path)
        with patch('evobubble.evidence._load_checkpoint',wraps=evidence._load_checkpoint) as load:
            fresh.me(self.a)
            self.add(fresh,self.a)
            self.assertEqual(load.call_count,0)

    def test_legacy_revision_rebuild_discards_old_checkpoints(self):
        self.prepare()
        with self.c.tx() as db:
            for name in evidence.TRIGGERS:
                db.execute('DROP TRIGGER '+name)
            db.execute('DROP TABLE evidence_revisions')
        with self.assertRaisesRegex(AppError,'invalid_evidence_checkpoint'):verify_db(self.path)
        reopened=Core(self.path)
        self.assertFalse(reopened._evidence_cache.checkpoints_enabled)
        self.compare(reopened)

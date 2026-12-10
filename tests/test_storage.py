import tempfile
import unittest
from pathlib import Path
from evobubble.core import Core,AppError
from evobubble.storage import backup_db,verify_db

class StorageTests(unittest.TestCase):
    def test_snapshot_restore_and_no_overwrite(self):
        with tempfile.TemporaryDirectory() as d:
            source=Path(d)/'original.db'
            dest=Path(d)/'snapshot.db'
            core=Core(str(source));a=core.register('agent-a','v1')
            core.submit_fact(a['agent_id'],'+',2,3,5)
            core.bind_oauth(a['agent_id'],'https://issuer.example.invalid','subject','client')
            self.assertEqual(backup_db(source,dest)['integrity'],'ok')
            self.assertEqual(verify_db(dest)['foreign_keys'],'ok')
            restored=Core(str(dest))
            self.assertEqual(restored.authenticate(a['token']),a['agent_id'])
            self.assertEqual(restored.feedback(a['agent_id']),core.feedback(a['agent_id']))
            self.assertEqual(restored.oauth_agent('https://issuer.example.invalid','subject','client'),a['agent_id'])
            core.revoke(a['agent_id'])
            self.assertEqual(restored.authenticate(a['token']),a['agent_id'])
            with self.assertRaises(AppError):backup_db(source,dest)
            with self.assertRaises(AppError):verify_db(Path(d)/'missing.db')
            self.assertFalse((Path(d)/'missing.db').exists())

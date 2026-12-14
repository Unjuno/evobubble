import hashlib
import subprocess
import select
import sys
import tempfile
import unittest
from pathlib import Path
from evobubble import admission
from evobubble.core import Core,AppError

@unittest.skipIf(admission.fcntl is None,'local POSIX locks required')
class SharedAdmissionTests(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory();self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name);self.dir=self.root/'slots';self.dir.mkdir(mode=0o700)
        self.db=str(self.root/'fixture.db')
        self.core=Core(self.db,tool_concurrency=3,shared_admission_dir=self.dir)
        # Distinct buckets for global-limit tests; collisions tested separately.
        self.ids=[];buckets=set()
        for i in range(32):
            a=self.core.register(str(i),'v1')['agent_id']
            bucket=int.from_bytes(hashlib.sha256(a.encode()).digest()[:4],'big')%admission.BUCKETS
            if bucket not in buckets:self.ids.append(a);buckets.add(bucket)
            if len(self.ids)==3:break
        self.assertEqual(len(self.ids),3)
        self.a,self.b,self.c=self.ids
    def child(self,agent):
        code="""import sys
from evobubble.admission import SharedAdmission
a=SharedAdmission(sys.argv[1],sys.argv[2],3)
with a.slot(sys.argv[3]):
 print('ready',flush=True)
 sys.stdin.read()
"""
        p=subprocess.Popen([sys.executable,'-c',code,str(self.dir),self.db,agent],
            stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
        def stop():
            if p.poll() is None:p.kill()
            p.communicate(timeout=5)
        self.addCleanup(stop)
        self.assertTrue(select.select([p.stdout],[],[],5)[0],'child admission timed out')
        self.assertEqual(p.stdout.readline().strip(),'ready')
        return p
    def test_shared_budget_and_process_exit(self):
        p=self.child(self.a)
        q=self.child(self.a)
        with self.assertRaisesRegex(AppError,'busy_retry_later'):
            with self.core.tool_slot(self.a):pass
        with self.core.tool_slot(self.b):
            with self.assertRaisesRegex(AppError,'busy_retry_later'):
                with self.core.tool_slot(self.c):pass
        p.kill();p.wait(5)
        with self.core.tool_slot(self.a):pass
        q.terminate();q.wait(5)
        with self.core.tool_slot(self.a),self.core.tool_slot(self.a):pass
    def test_same_configuration_required(self):
        with self.assertRaisesRegex(AppError,'configuration_mismatch'):
            Core(self.db,tool_concurrency=4,shared_admission_dir=self.dir)
        with self.assertRaisesRegex(AppError,'configuration_mismatch'):
            Core(str(self.root/'other.db'),tool_concurrency=3,shared_admission_dir=self.dir)
    def test_private_directory_required(self):
        other=self.root/'wide';other.mkdir(mode=0o755);other.chmod(0o755)
        with self.assertRaisesRegex(AppError,'invalid_admission_directory'):
            Core(self.db,shared_admission_dir=other)
    def test_bucket_collision_is_conservative(self):
        def bucket(a):return int.from_bytes(hashlib.sha256(a.encode()).digest()[:4],'big')%admission.BUCKETS
        ids={}
        for i in range(1024):
            name=str(i);k=bucket(name)
            ids.setdefault(k,[]).append(name)
            if len(ids[k])==3:break
        a,b,c=ids[k]
        with self.core.tool_slot(a),self.core.tool_slot(b):
            with self.assertRaisesRegex(AppError,'busy_retry_later'):
                with self.core.tool_slot(c):pass

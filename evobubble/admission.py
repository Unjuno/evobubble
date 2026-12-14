"""Optional same-host admission budget on a private local POSIX filesystem.

Not a distributed lease service or a replacement for ingress limits. All
participating processes must use one stable directory and identical config.
"""
from contextlib import contextmanager
import hashlib
import json
import os
import stat
from pathlib import Path

try:
    import fcntl
except ImportError:
    fcntl=None

BUCKETS=256
PER_BUCKET=2

class AdmissionError(Exception):
    pass

class AdmissionBusy(AdmissionError):
    pass

def _private(info):
    return info.st_uid==os.geteuid() and not info.st_mode&0o077

def _open_file(directory,name,flags=os.O_RDWR|os.O_CREAT):
    fd=os.open(name,flags|os.O_NOFOLLOW|os.O_CLOEXEC,0o600,dir_fd=directory)
    info=os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or not _private(info) or info.st_nlink!=1:
        os.close(fd)
        raise AdmissionError('invalid_admission_file')
    return fd

@contextmanager
def _locked(directory,name):
    fd=_open_file(directory,name)
    try:
        fcntl.flock(fd,fcntl.LOCK_EX)
        yield fd
    finally:
        os.close(fd)

class SharedAdmission:
    def __init__(self,path,database,limit):
        if fcntl is None:raise AdmissionError('shared_admission_requires_posix')
        if type(limit) is not int or not 1<=limit<=32:raise AdmissionError('invalid_admission_limit')
        self.path=Path(path).absolute()
        self.limit=limit
        self.identity=None
        self.configuration={'format':'host_admission@1','database':str(Path(database).resolve()),
                            'limit':limit,'buckets':BUCKETS,'per_bucket':PER_BUCKET}
        try:
            with self._directory() as d:
                info=os.fstat(d);self.identity=(info.st_dev,info.st_ino)
                with _locked(d,'configuration.lock'):
                    fd=_open_file(d,'configuration.json')
                    with os.fdopen(fd,'r+',encoding='utf-8') as f:
                        raw=f.read(4097)
                        if raw:
                            if len(raw)>4096 or json.loads(raw)!=self.configuration:
                                raise AdmissionError('shared_admission_configuration_mismatch')
                        else:
                            json.dump(self.configuration,f,sort_keys=True)
                            f.flush();os.fsync(f.fileno())
        except (OSError,ValueError) as exc:
            raise AdmissionError('shared_admission_unavailable') from exc

    @contextmanager
    def _directory(self):
        d=os.open(self.path,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC)
        try:
            info=os.fstat(d)
            if not stat.S_ISDIR(info.st_mode) or not _private(info):
                raise AdmissionError('invalid_admission_directory')
            if self.identity is not None and self.identity!=(info.st_dev,info.st_ino):
                raise AdmissionError('admission_directory_changed')
            yield d
        finally:os.close(d)

    def _try(self,d,names):
        for name in names:
            fd=_open_file(d,name)
            try:
                fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
                return fd
            except BlockingIOError:
                os.close(fd)
            except BaseException:
                os.close(fd);raise
        raise AdmissionBusy('busy_retry_later')

    @contextmanager
    def slot(self,agent):
        bucket=int.from_bytes(hashlib.sha256(agent.encode()).digest()[:4],'big')%BUCKETS
        with self._directory() as d:
            own=self._try(d,(f'account-{bucket}-{i}.lock' for i in range(PER_BUCKET)))
            try:
                global_fd=self._try(d,(f'global-{(bucket+i)%self.limit}.lock' for i in range(self.limit)))
                try:yield
                finally:os.close(global_fd)
            finally:os.close(own)

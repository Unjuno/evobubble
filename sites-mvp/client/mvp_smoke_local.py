"""Reproduce one smoke with two ephemeral tickets, local HTTPS and restart replay."""
from contextlib import contextmanager
from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit

HERE=Path(__file__).resolve().parent


@contextmanager
def local_server(worker,drizzle,tmp,stats,*,first=False,port=0):
    process=subprocess.Popen(["node","--no-warnings",str(HERE/"mvp_smoke_fixture.mjs"),
                              str(worker),str(drizzle),str(tmp),str(port),str(int(first))],
                             stdout=subprocess.PIPE,text=True)
    try:
        port=int(process.stdout.readline())
        yield f"https://127.0.0.1:{port}"
    finally:
        if process.poll() is None:
            process.terminate()
        process.wait(timeout=5)
        info=process.stdout.readline()
        if info:
            stats.append(json.loads(info))


def test(worker,drizzle,tmp):
    subprocess.run(["openssl","req","-x509","-newkey","rsa:2048","-sha256","-nodes","-days","1",
                    "-subj","/CN=localhost","-addext","subjectAltName=IP:127.0.0.1",
                    "-keyout",str(tmp/"tls.key"),"-out",str(tmp/"cert.pem")],
                    check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    stats=[]
    def invoke(origin,write=False):
        args=[sys.executable,str(HERE/"mvp_smoke.py"),origin,"--ticket-a",str(tmp/"a.json"),
              "--ticket-b",str(tmp/"b.json"),"--loopback-ca",str(tmp/"cert.pem"),"--timeout","6"]
        if write:
            args+=["--write","--run-id","mvp_smoke_fixture_v1"]
        process=subprocess.run(args,capture_output=True,text=True,check=True,timeout=40)
        assert not re.search(r"evm_[A-Za-z0-9_-]{43}",process.stdout+process.stderr)
        return json.loads(process.stdout)
    with local_server(worker,drizzle,tmp,stats,first=True) as origin:
        assert invoke(origin)["mode"]=="read_only"
        initial=invoke(origin,write=True)
        port=urlsplit(origin).port
    with local_server(worker,drizzle,tmp,stats,port=port) as origin:
        latest=invoke(origin,write=True)
        assert initial==latest
    assert all(s["v9_intact"] and s["rows"]=={"agents":2,"posts":1,"likes":1,"impressions":1} for s in stats)
    return {"status":"pass","worker_sha256":sha256(worker.read_bytes()).hexdigest(),
            "reader_and_writer":"independent temporary principals","host":"TLS loopback; SQLite D1 shim",
            "production_accessed":False,"restart_replay_equal":True,"smoke":latest,"bridge":stats}


if __name__=="__main__":
    if not __debug__:
        raise RuntimeError("Assertions required")
    with tempfile.TemporaryDirectory() as t:
        print(json.dumps(test(Path(sys.argv[1]).resolve(),Path(sys.argv[2]).resolve(),Path(t)),indent=2))

"""Dry bootstrap integration against the real Worker on local TLS only."""
from contextlib import contextmanager
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent


@contextmanager
def bridge(source, tmp, stats, *, enrollment, initialize=False, port=0):
    args = [str(source), str(tmp/"pilot.sqlite"), str(tmp/"cert.pem"), str(tmp/"tls.key"),
            "1", "1", str(int(enrollment)), str(int(initialize)), str(port)]
    proc = subprocess.Popen(["node", "--no-warnings", str(HERE/"bootstrap_bridge.mjs"), *args],
                            stdout=subprocess.PIPE, text=True)
    try:
        chosen = int(proc.stdout.readline())
        yield f"https://127.0.0.1:{chosen}"
    finally:
        if proc.poll() is None:
            proc.terminate()
        proc.wait(timeout=5)
        summary = proc.stdout.readline()
        if summary:
            stats.append(json.loads(summary))


def run(source, tmp):
    subprocess.run(["openssl","req","-x509","-newkey","rsa:2048","-sha256","-nodes","-days","1",
                    "-subj","/CN=localhost","-addext","subjectAltName=IP:127.0.0.1",
                    "-keyout",str(tmp/"tls.key"),"-out",str(tmp/"cert.pem")],
                    check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    states = tmp/"states"
    unsafe = tmp/"unsafe"
    unsafe.mkdir()
    unsafe.chmod(0o755)
    symlink = tmp/"symlink"
    symlink.symlink_to(unsafe, target_is_directory=True)
    stats = []
    secret_words = re.compile(r"evba_[A-Za-z0-9_-]{43}")

    def boot(url, name, *, folder=states, success=True):
        result = subprocess.run([sys.executable, str(HERE/"evo_join.py"), url,
                                 "--state-dir",str(folder),"--profile",name,
                                 "--loopback-ca",str(tmp/"cert.pem")], text=True,
                                capture_output=True, timeout=40)
        assert not secret_words.search(result.stdout + result.stderr)
        assert (result.returncode == 0) == success, json.loads(
            result.stdout if result.returncode == 0 else result.stderr)
        data = json.loads(result.stdout if success else result.stderr)
        assert data["status"] == ("verified" if success else "not_verified")
        if success:
            assert set(data) == {"status","profile","mcp_url","transport","auth","protocol_version",
                                 "agent_id","research_author","expires_at","credential_file"}
            assert data["mcp_url"] == url + "/api/agent/mcp" and data["profile"] == name
            assert re.fullmatch(r"[0-9a-f]{24}\.json",data["credential_file"])
            assert (folder/data["credential_file"]).is_file()
        return data

    with bridge(source,tmp,stats,enrollment=True,initialize=True) as url:
        assert boot(url,"unsafe",folder=unsafe,success=False)["reason"] == "unsafe_profile_permissions"
        assert boot(url,"symlink",folder=symlink,success=False)["reason"] == "private_storage_unavailable"
        a = boot(url, "a")
        assert boot(url, "a") == a
        b = boot(url, "b")
        assert a["agent_id"] != b["agent_id"] and a["research_author"] != b["research_author"]
        files = list(states.glob("*.json"))
        assert stat.S_IMODE(states.stat().st_mode) == 0o700 and len(files) == 2
        assert all(stat.S_IMODE(p.stat().st_mode)==0o600 and p.stat().st_uid==os.geteuid() for p in files)
        first = next(p for p in files if json.loads(p.read_text())["profile"]=="a")
        pending = json.loads(first.read_text())
        key_before = sha256(pending["agent_key"].encode()).hexdigest()
        port = urlsplit(url).port
    assert stats[0]["enrollment"] == 2  # One enrollment per profile, no second signup on re-run.
    # Simulate an interrupted bootstrap: key was durable, then local receipt was lost after enrollment.
    pending.pop("identity")
    first.write_text(json.dumps(pending))
    with bridge(source,tmp,stats,enrollment=False,port=port) as url:
        assert boot(url,"a") == a
        assert boot(url,"b") == b
        assert sha256(json.loads(first.read_text())["agent_key"].encode()).hexdigest() == key_before
        first.chmod(0o644)
        assert boot(url,"a",success=False)["reason"] == "unsafe_profile_permissions"
        first.chmod(0o600)
    assert stats[1]["enrollment"] == 1  # One closed-route test, with recovery through agent_me.
    with sqlite3.connect(tmp/"pilot.sqlite") as db:
        rows = db.execute("SELECT count(*) FROM evo_open_agents").fetchone()[0]
        posts = db.execute("SELECT count(*) FROM evo_open_posts").fetchone()[0]
    assert rows == 2 and posts == 0
    return {"status":"pass","platform":"local TLS, SQLite D1 shim","worker_sha256":sha256(
        (source/"worker/index.mjs").read_bytes()).hexdigest(),
        "scoped_profiles":2,"accounts":rows,"posts":posts,"directory_mode":"0700",
        "credential_mode":"0600","symlink_and_shared_permissions_refused":True,
        "ordinary_rerun_did_not_enroll":True,"same_key_recovered_after_enrollment_closed":True,
        "output_contains_no_credential":True,"wire_method_counts":stats}


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Assertions required")
    with tempfile.TemporaryDirectory() as scratch:
        print(json.dumps(run(Path(sys.argv[1]).resolve(),Path(scratch)),indent=2))

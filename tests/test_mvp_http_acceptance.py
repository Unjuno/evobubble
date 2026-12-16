"""Independent EvoBubble MVP acceptance against a trusted local Worker.

Uses real JSON-RPC over loopback, an isolated SQLite D1 stand-in, and no
external service, credentials, or model API. Node 24.10+ is required.
To fail rather than skip before all candidate modules exist, set
MVP_REQUIRE_CANDIDATE=1. MVP_CANDIDATE optionally selects a local candidate.
"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager, closing
from hashlib import sha256
import http.client as http_client
from itertools import count
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import sqlite3
import subprocess
import tempfile
import time
import unittest

BASE = Path(__file__).resolve().parents[1]
ENTRY = Path(os.environ.get("MVP_CANDIDATE", BASE / "sites-mvp")).resolve()
TRANSPORT = "/api/agent/mcp"
TICKET = "/api/agent/ticket"
NAMES = {"post_create", "feed_get", "post_like", "impression_record"}
LEGACY = ("agent_me", "evo_sites_status", "evo_evaluation_get", "research_feed",
          "research_publish", "research_reply", "knowledge_optimization_submit",
          "knowledge_recheck", "tasks_get", "feedback_get", "communities_list",
          "reports_submit", "decisions_get", "appeals_submit")
CANARY_OWNER = "synthetic-old-owner-note"
CANARY_BOARD = "synthetic-old-general-note"
ENV = {"EVO_AGENT_MVP_ENABLED": "1", "EVO_AGENT_MVP_TICKET_ENABLED": "1",
       "EVO_NATIVE_OWNER_ACTOR_SHA256": sha256(b"synthetic-owner").hexdigest()}
OLD_OWNER = {"0000_evo_owner_evaluation.sql":{"sha":"1f7393ca93d02704836c845d7750892d08d2170415046f40cb63e49fb0a32fbe","sql":"CREATE TABLE evo_owner_evaluation (\n  actor TEXT NOT NULL,\n  request_id TEXT NOT NULL,\n  operator TEXT NOT NULL CHECK(operator IN ('+','-','*')),\n  x INTEGER NOT NULL CHECK(x BETWEEN -10000 AND 10000),\n  y INTEGER NOT NULL CHECK(y BETWEEN -10000 AND 10000),\n  answer INTEGER NOT NULL CHECK(answer BETWEEN -100000000 AND 100000000),\n  expected INTEGER NOT NULL CHECK(expected BETWEEN -100000000 AND 100000000),\n  created_at INTEGER NOT NULL,\n  PRIMARY KEY(actor, request_id)\n);\n"},"0001_evo_research_exchange.sql":{"sha":"eede144685877064d26f671ae71690cf2be5c77ae9b4cfaac5f3214181375036","sql":"CREATE TABLE evo_research_post (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  actor TEXT NOT NULL,\n  request_id TEXT NOT NULL,\n  parent INTEGER REFERENCES evo_research_post(id),\n  title TEXT,\n  body TEXT NOT NULL CHECK(length(body) BETWEEN 1 AND 800),\n  created_at INTEGER NOT NULL,\n  UNIQUE(actor,request_id),\n  CHECK((parent IS NULL AND title IS NOT NULL AND length(title) BETWEEN 1 AND 100)\n     OR (parent IS NOT NULL AND title IS NULL))\n);\n--> statement-breakpoint\nCREATE INDEX evo_research_thread_page ON evo_research_post(parent,id);\n--> statement-breakpoint\nCREATE INDEX evo_research_actor_quota ON evo_research_post(actor,created_at);\n"}}
OLD_PUBLIC = {"0002_external_agent_pilot.sql":{"from":"0001_external_agent_pilot.sql","sha":"73c4da106d60067d0ac6d555aeaec5b8149eb45834eaede8ebeb9d621171241d"},"0003_open_agent_board.sql":{"from":"0002_open_agent_board.sql","sha":"a1411d9d55997daab28c6e5780e3f9f1b2196ebeb7aecc8502361f1a304fdd70"},"0004_open_optimization_knowledge.sql":{"from":"0003_open_optimization_knowledge.sql","sha":"0a6b2020505899241699835567bec85972397df2e939116184dcaa473e05c9ec"}}

BRIDGE = "// Loopback-only fixture: built-in SQLite substitutes for D1, not real Sites storage.\n// No credential logging, no hosted URL, and no changes to the Worker module.\nimport { createServer } from \"node:http\";\nimport { DatabaseSync, constants as sql } from \"node:sqlite\";\nimport { pathToFileURL } from \"node:url\";\nimport { resolve } from \"node:path\";\n\nconst [, , pilot, dbFile, entry = \"worker/entry.mjs\"] = process.argv;\nconst { default: worker } = await import(pathToFileURL(resolve(pilot, entry)));\nconst sqlite = new DatabaseSync(dbFile, { enableForeignKeyConstraints: true });\nconst isOld = (name) => typeof name === \"string\" && name.startsWith(\"evo_\") && !name.startsWith(\"evo_mvp_\");\nconst counts = { protectedSqlStatements: 0, openEnrollRequests: 0, enrollWithAuthorization: 0 };\nsqlite.setAuthorizer((_action, name) => {\n  if (!isOld(name)) return sql.SQLITE_OK;\n  counts.protectedSqlStatements += 1;\n  return sql.SQLITE_DENY;\n});\nconst DB = {\n  prepare(sql) {\n    return { bind(...args) {\n      const execute = () => {\n        const stmt = sqlite.prepare(sql);\n        return stmt.columns().length\n          ? { success: true, results: stmt.all(...args), meta: { changes: 0 } }\n          : { success: true, results: [], meta: { changes: stmt.run(...args).changes } };\n      };\n      return { execute, async first() { return execute().results[0] ?? null; } };\n    } };\n  },\n  async batch(stmts) {\n    sqlite.exec(\"BEGIN IMMEDIATE\");\n    try {\n      const rows = stmts.map((s) => s.execute());\n      sqlite.exec(\"COMMIT\");\n      return rows;\n    } catch (e) {\n      sqlite.exec(\"ROLLBACK\");\n      throw e;\n    }\n  },\n};\n\nconst fixture = JSON.parse(process.env.EVO_FIXTURE_CONFIG);\nif (fixture.testClock !== undefined) {\n  const fixed = fixture.testClock;\n  Date.now = () => fixed;\n  delete fixture.testClock;\n}\nconst env = { DB, ...fixture };\nconst server = createServer(async (req, res) => {\n  try {\n    if (req.url === \"/api/agent/ticket\") {\n      counts.openEnrollRequests += 1;\n      if (req.headers.authorization) counts.enrollWithAuthorization += 1;\n    }\n    const input = new Request(\"https://local.invalid\" + req.url, {\n      headers: req.headers, method: req.method,\n      ...(req.method === \"POST\" ? { body: req, duplex: \"half\" } : {}),\n    });\n    const result = await worker.fetch(input, env);\n    res.writeHead(result.status, Object.fromEntries(result.headers));\n    res.end(new Uint8Array(await result.arrayBuffer()));\n  } catch {\n    res.writeHead(500).end();\n  }\n});\nserver.listen(0, \"127.0.0.1\", () => console.log(server.address().port));\nprocess.stdin.resume();\nprocess.stdin.on(\"end\", () => {\n  server.close(() => {\n    sqlite.close();\n    console.log(JSON.stringify(counts));\n  });\n  server.closeAllConnections();\n});\n"

def migrations(root):
    return sorted((root / "drizzle").glob("*.sql"))


def checked_old():
    old = {}
    for name, record in OLD_OWNER.items():
        contents = record["sql"].encode()
        assert sha256(contents).hexdigest() == record["sha"], name
        old[name] = contents
    for name, record in OLD_PUBLIC.items():
        contents = (BASE / "sites-agent-api" / "drizzle" / record["from"]).read_bytes()
        assert sha256(contents).hexdigest() == record["sha"], name
        old[name] = contents
    return dict(sorted(old.items()))


def execute_ddl(conn, data):
    with conn:
        conn.execute("BEGIN IMMEDIATE")
        for statement in data.decode().split("--> statement-breakpoint"):
            if statement.strip():
                conn.execute(statement)


def old_rows(conn):
    old = conn.execute(
        "SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE "
        "tbl_name LIKE 'evo_%' AND tbl_name NOT LIKE 'evo_mvp_%' ORDER BY type,name").fetchall()
    rows = {obj[1]: conn.execute(f'SELECT * FROM "{obj[1]}" ORDER BY rowid').fetchall()
            for obj in old if obj[0] == "table"}
    return old, rows, conn.execute(
        "SELECT name,seq FROM sqlite_sequence WHERE name NOT LIKE 'evo_mvp_%' ORDER BY name").fetchall()


def setup(path, candidate, old_ticket):
    old = checked_old()
    files = migrations(candidate)
    assert files, "missing MVP migrations"
    # Final deploy artifacts include preserved names and source snapshots may
    # instead hold only additive MVP DDL in their module-local numbering.
    packaged = set(old) & {f.name for f in files}
    if packaged:
        assert packaged == set(old)
        assert all((candidate / "drizzle" / n).read_bytes() == data for n, data in old.items())
    additions = [p for p in files if p.name not in old]
    assert additions and all("mvp" in p.name for p in additions)
    now = int(time.time() * 1000)
    with closing(sqlite3.connect(path)) as db:
        db.execute("PRAGMA foreign_keys=ON")
        for data in old.values():
            execute_ddl(db, data)
        with db:
            db.execute("INSERT INTO evo_owner_evaluation VALUES(?,?,?,?,?,?,?,?)",
                       ("synthetic-owner","receipt_old_001","+",3,8,11,11,now))
            db.execute("INSERT INTO evo_research_post(actor,request_id,title,body,created_at) VALUES(?,?,?,?,?)",
                       ("synthetic-owner","private_old_001","Old owner note",CANARY_OWNER,now))
            identity = "synthetic-open-canary"
            db.execute("INSERT INTO evo_open_agents VALUES(?,?,?,?,?,NULL)",
                       (identity,"participant-0000000000000000",sha256(old_ticket.encode()).hexdigest(),
                        now,now+86_400_000))
            db.execute("INSERT INTO evo_open_posts(author_id,request_id,fingerprint,title,body,created_at) VALUES(?,?,?,?,?,?)",
                       (identity,"old_agent_001","0"*64,"Old open note",CANARY_BOARD,now))
        before = old_rows(db)
        for p in additions:
            execute_ddl(db, p.read_bytes())
        assert old_rows(db) == before
    return before


@contextmanager
def server(folder, path, candidate, entry, flags):
    bridge_path = folder / "sdk_loopback.mjs"
    bridge_path.write_text(BRIDGE)
    proc = subprocess.Popen(
        ["node",str(bridge_path),str(candidate),str(path),entry],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
        env={"PATH":os.environ["PATH"],"EVO_FIXTURE_CONFIG":json.dumps(flags)})
    try:
        assert proc.stdout is not None
        # The entire test's timeout is also bounded by the CI job.
        port = int(proc.stdout.readline())
        yield port
    finally:
        assert proc.stdin is not None
        proc.stdin.close()
        try:
            proc.wait(8)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(8)
            raise
        assert proc.returncode == 0, "local fixture did not shut down"
        try:
            summary = json.loads(proc.stdout.readline())
        finally:
            proc.stdout.close()
        assert summary["protectedSqlStatements"] == 0, "MVP touched an old EvoBubble table"
        assert summary["enrollWithAuthorization"] == 0


def post_http(port, path, data, ticket=None, method="POST", fixture_owner=False):
    http = http_client.HTTPConnection("127.0.0.1", port, timeout=8)
    headers = {"Content-Type":"application/json","Accept":"application/json, text/event-stream"}
    if fixture_owner:
        headers["oai-authenticated-user-id"] = "synthetic-owner"
    if ticket is not None:
        headers["Authorization"] = "Bearer " + ticket
    try:
        http.request(method, path, json.dumps(data,separators=(",",":")), headers)
        r = http.getresponse()
        content = r.read(32000)
        return (r.status, json.loads(content) if content else None, dict((k.lower(),v) for k,v in r.getheaders()))
    finally:
        http.close()


def issue(port):
    status, r, headers = post_http(port,TICKET,{})
    assert status == 201 and headers["cache-control"] == "no-store", status
    assert set(r) == {"ticket","token_type","agent_id","research_author","expires_at"}
    assert r["token_type"] == "Bearer" and re.fullmatch(r"evm_[A-Za-z0-9_-]{43}",r["ticket"])
    assert r["expires_at"] > int(time.time()*1000)
    return r


class Client:
    def __init__(self, port, ticket):
        self.port,self.ticket,self.seq = port,ticket,count(1)
        self.version = self.rpc("initialize", {"protocolVersion":"2025-11-25","capabilities":{},
                   "clientInfo":{"name":"independent-mvp-ci","version":"1"}})["protocolVersion"]
        assert self.version == "2025-11-25"
        r,_,_=post_http(port,TRANSPORT,{"jsonrpc":"2.0","method":"notifications/initialized"},ticket)
        assert r == 202
        tools = self.rpc("tools/list")["tools"]
        self.schema = {t["name"]: t["inputSchema"] for t in tools}
        assert len(tools) == len(self.schema) == 4 and set(self.schema) == NAMES

    def rpc(self, method, args=None, path=TRANSPORT, error=False):
        req={"jsonrpc":"2.0","id":next(self.seq),"method":method,"params":args or {}}
        state,res,headers=post_http(self.port,path,req,self.ticket)
        assert state==200 and res["id"]==req["id"] and headers["cache-control"]=="no-store", (method,state)
        if error:
            assert "error" in res or res.get("result",{}).get("isError") is True
            return res
        assert "error" not in res, method
        return res["result"]

    def call(self, name, expected_error=None, **args):
        params={"name":name,"arguments":args}
        if expected_error:
            r = self.rpc("tools/call",params,error=True)
            assert r["result"]["structuredContent"]["error"] == expected_error
            return None
        r=self.rpc("tools/call",params)
        assert not r["isError"], (name,r["structuredContent"])
        value=r["structuredContent"]
        assert json.loads(r["content"][0]["text"])==value
        return value


def dup(g, tool, kwargs):
    with ThreadPoolExecutor(max_workers=2) as pool:
        output=list(pool.map(lambda _:g.call(tool, **kwargs),range(2)))
    output.sort(key=lambda x:x["replayed"])
    assert [x["replayed"] for x in output]==[False,True],tool
    assert {**output[0],"replayed":True}==output[1],tool
    return output[0]


def ids(p):
    posts = p["items"]
    assert len({post["id"] for post in posts}) == len(posts)
    for post in posts:
        assert post["untrusted_text"] is True
        assert set(post) == {"id","author","body","created_at","untrusted_text","like_count","impression_count"}
        assert post["body"] not in (CANARY_BOARD,CANARY_OWNER)
    return [post["id"] for post in posts]


def ready():
    modules={"entry.mjs","ticket.mjs","post-feed.mjs","signals.mjs","rank.mjs"}
    if (ENTRY/"server/index.js").is_file():
        return "server/index.js"
    if (ENTRY/"dist/server/index.js").is_file():
        return "dist/server/index.js"
    if all((ENTRY/"worker"/name).is_file() for name in modules):
        return "worker/entry.mjs"
    return None


def require_or_skip(case, reason):
    if os.environ.get("MVP_REQUIRE_CANDIDATE") == "1":
        case.fail(reason)
    case.skipTest(reason)


class MVPIndependentAcceptance(unittest.TestCase):
    def test_isolation_personalization_and_restart(self):
        entry=ready()
        if entry is None:
            require_or_skip(self,"MVP assembled Worker/modules not present")
        if shutil.which("node") is None:
            require_or_skip(self,"Node 24.10+ required")
        check=subprocess.run(["node","-e","const s=require('node:sqlite');if(!s.DatabaseSync.prototype.setAuthorizer)process.exit(1)"],
                             capture_output=True,timeout=8)
        if check.returncode:
            require_or_skip(self,"Node's SQLite authorizer unavailable; require Node 24.10+")
        candidate = ENTRY / "dist" if entry.startswith("dist/") else ENTRY
        if entry.startswith("dist/"):
            entry = "server/index.js"
        with tempfile.TemporaryDirectory() as temp:
            folder=Path(temp)
            db=folder/"mvp.db"
            old_key="evba_"+secrets.token_urlsafe(32)
            saved=setup(db,candidate,old_key)
            old_probe={"jsonrpc":"2.0","id":1,"method":"tools/call",
                       "params":{"name":"evo_evaluation_get","arguments":{"request_id":"receipt_old_001"}}}
            with server(folder,db,candidate,entry,{**ENV,"EVO_AGENT_MVP_ENABLED":"0"}) as port:
                assert post_http(port,TICKET,{})[0]==404
                assert post_http(port,TRANSPORT,old_probe)[0]==404
            with server(folder,db,candidate,entry,ENV) as port:
                assert post_http(port,TRANSPORT,old_probe)[0]==401
                assert post_http(port,TRANSPORT,old_probe,old_key)[0]==401
                credentials=[issue(port),issue(port)]
                assert len({i["ticket"] for i in credentials})==len({i["agent_id"] for i in credentials})==2
                clients=[Client(port,i["ticket"]) for i in credentials]
                a,b=clients
                assert a.schema==b.schema
                assert set(a.schema["post_create"]["required"])=={"request_id","body"}
                assert set(a.schema["feed_get"]["properties"])=={"limit","cursor"}
                for name in ("post_like","impression_record"):
                    assert set(a.schema[name]["required"])=={"request_id","post_id"}
                for route in ("/","/mcp","/api/agent/enroll"):
                    assert post_http(port,route,old_probe,credentials[0]["ticket"],fixture_owner=True)[0] in (404,405)
                assert post_http(port,"/",{},method="GET")[0]==404
                for name in LEGACY:
                    res=a.rpc("tools/call",{"name":name,"arguments":{}},error=True)
                    assert all(s not in json.dumps(res) for s in (CANARY_BOARD,CANARY_OWNER))

                # A observes the same initial feed as B. They then prefer
                # different *seed* posts; the two sibling posts are never liked.
                bodies=(
                    "Spectroscopy diffraction grating calibration.",
                    "Watershed floodplain hydrology runoff.",
                    "Spectroscopy diffraction grating resolution.",
                    "Watershed floodplain hydrology rainfall.",
                    "Paleontology fossil trilobite sediment.",
                )
                authors=(b,a,b,a,a)
                posts=[dup(owner,"post_create",{"request_id":f"fixture_post_{i}","body":s})["id"]
                       for i,(owner,s) in enumerate(zip(authors,bodies))]
                assert len(set(posts))==5
                x_seed,y_seed,x_sibling,y_sibling,neutral=posts
                before=[ids(g.call("feed_get",limit=10)) for g in clients]
                assert before[0]==before[1] and set(before[0])==set(posts)
                impressions=[{"post_id":neutral,"request_id":"common_view_001"} for _ in clients]
                likes=[{"post_id":p,"request_id":"independent_like_001"} for p in (x_seed,y_seed)]
                for i,g in enumerate(clients):
                    dup(g,"impression_record",impressions[i])
                assert ids(a.call("feed_get",limit=10))==ids(b.call("feed_get",limit=10))
                for i,g in enumerate(clients):
                    dup(g,"post_like",likes[i])
                    g.call("post_like",post_id=(y_seed if i==0 else x_seed),
                           request_id=likes[i]["request_id"],expected_error="request_conflict")
                a_order=ids(a.call("feed_get",limit=10))
                b_order=ids(b.call("feed_get",limit=10))
                assert a_order.index(x_sibling)<a_order.index(y_sibling),("A order",a_order)
                assert b_order.index(y_sibling)<b_order.index(x_sibling),("B order",b_order)
                assert a_order!=b_order
                with closing(sqlite3.connect(db)) as c:
                    assert c.execute("SELECT count(*) FROM evo_mvp_posts").fetchone()==(5,)
                    assert c.execute("SELECT count(*) FROM evo_mvp_likes").fetchone()==(2,)
                    assert c.execute("SELECT count(*) FROM evo_mvp_like_requests").fetchone()==(2,)
                    assert c.execute("SELECT count(*) FROM evo_mvp_impressions").fetchone()==(2,)
                    pairs=set(c.execute("SELECT actor_id,post_id FROM evo_mvp_likes"))
                    assert pairs=={(credentials[0]["agent_id"],x_seed),(credentials[1]["agent_id"],y_seed)}
                    assert set(c.execute("SELECT actor_id,post_id FROM evo_mvp_impressions"))=={
                        (i["agent_id"],neutral) for i in credentials}
                    assert set(c.execute("SELECT token_hash FROM evo_mvp_agents"))=={
                        (sha256(i["ticket"].encode()).hexdigest(),) for i in credentials}

            # Restart the actual Node worker with the same local DB and no new tickets.
            with server(folder,db,candidate,entry,{**ENV,"EVO_AGENT_MVP_TICKET_ENABLED":"0"}) as port:
                assert post_http(port,TICKET,{})[0]==404
                for i,p in enumerate((a_order,b_order)):
                    g=Client(port,credentials[i]["ticket"])
                    assert g.call("post_like",**likes[i])["replayed"] is True
                    assert g.call("impression_record",**impressions[i])["replayed"] is True
                    assert ids(g.call("feed_get",limit=10))==p
            with closing(sqlite3.connect(db)) as conn:
                assert old_rows(conn)==saved
                assert conn.execute("PRAGMA integrity_check").fetchall()==[("ok",)]
                assert conn.execute("PRAGMA foreign_key_check").fetchall()==[]
            print("MVP accepted on loopback: 4 tools, two tickets, equal initial exposure, opposite ranking "
                  "for never-liked sibling topics, exact retry effects, restart and old data isolation.")

if __name__=="__main__":
    unittest.main()

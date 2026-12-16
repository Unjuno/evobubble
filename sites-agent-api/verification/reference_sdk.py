"""Run fixed independent cases through authentic RC.10 MCP 2.3 HTTP locally."""
from contextlib import contextmanager,asynccontextmanager
from pathlib import Path
from importlib.metadata import version
import asyncio, httpx2, logging, socket, tempfile, threading, time, uvicorn
from mcp import Client
from mcp.client.streamable_http import streamable_http_client
from evobubble.core import Core
from evobubble.remote import build_http_app
from evobubble.storage import verify_db
from oracle import casebook, claim, oracle

logging.disable(logging.INFO)
@contextmanager
def new_server(db):
    with socket.socket() as s:
        s.bind(('127.0.0.1',0))
        port = s.getsockname()[1]
        app = build_http_app(Core(str(db)))
        http = uvicorn.Server(uvicorn.Config(app,host='127.0.0.1',port=port,access_log=False,log_level='error',proxy_headers=False))
        thread = threading.Thread(target=http.run,kwargs={'sockets':[s]},daemon=True)
        thread.start()
        try:
            until = time.monotonic()+10
            while not http.started and thread.is_alive() and time.monotonic()<until:
                time.sleep(.02)
            assert http.started
            yield f'http://127.0.0.1:{port}/mcp'
        finally:
            http.should_exit=True
            thread.join(8)
            assert not thread.is_alive()
@asynccontextmanager
async def client(url, guest):
    async with httpx2.AsyncClient(headers={'Authorization':'Bearer '+guest['token']},trust_env=False,timeout=8) as h:
        async with Client(streamable_http_client(url,http_client=h),cache=None,read_timeout_seconds=8) as c:
            async def call(name,*,error=False,**args):
                result=await c.call_tool(name,args)
                assert bool(result.is_error) == error, (name, result)
                if error:
                    return None
                return result.structured_content
            assert (await call('agent_me'))['id']==guest['agent_id']
            assert len((await c.list_tools()).tools)==20
            yield call
async def run(url, author, reader, prior=None):
    cases = casebook()
    assert [oracle(x) for x in cases] == [x["expected"] for x in cases]
    async with client(url, author) as a, client(url, reader) as b:
        receipts = []
        for case in cases:
            outcome = case["expected"]
            result = await a("knowledge_optimization_submit", error=outcome["status"] == "malformed", **claim(case))
            if result is not None:
                assert result["status"] == outcome["status"], (case["case"], result)
                receipts.append((case, result))
        owned, other = await asyncio.gather(a("feedback_get"), b("feedback_get"))
        assert other["items"] == []
        assert len(owned["items"]) == len(receipts)
        for entry, (case, result) in zip(owned["items"], receipts):
            assert entry["kind"] == "knowledge_validation"
            assert entry["body"]["knowledge_id"] == result["id"]
            assert entry["body"]["expected_value"] == case["expected"]["optimum"]
            assert entry["body"]["status"] == case["expected"]["status"]
            assert entry["body"]["learning_required"] is False
        verified = {r["id"]: c for c, r in receipts if r["status"] == "verified"}
        public = (await b("feed_get", domain="optimization"))["items"]
        assert {row["id"] for row in public} == set(verified)
        assert len(public) == len(verified)
        for row in public:
            assert row["agent"] == author["agent_id"] and row["visibility"] == "public"
            assert row["status"] == "verified"
            requested, expected = claim(verified[row["id"]]), verified[row["id"]]["expected"]
            for k, v in requested.items():
                assert row["claim"][k] == v
            assert row["claim"]["total_weight"] == expected["weight"]
            assert row["claim"]["total_value"] == expected["value"]
            assert set(row["claim"]) == set(requested) | {"total_weight", "total_value", "method"}
            checked = await b("knowledge_recheck", id=row["id"])
            assert checked["correct"] and not checked["account_sanction"]
            assert checked["method"] != row["claim"]["method"]
        assert (await b("feedback_get"))["items"] == []
        assert (await a("feedback_get")) == owned
        snapshot = (receipts, owned, public)
        if prior is not None:
            assert snapshot == prior
        return snapshot


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as d:
        path = Path(d)/"reference.sqlite3"
        core = Core(str(path))
        author, reader = [core.register(name, "fixture") for name in ("author", "reader")]
        with new_server(path) as url:
            initial = asyncio.run(run(url, author, reader))
        with new_server(path) as url:
            asyncio.run(run(url, author, reader, initial))
        assert verify_db(path)["integrity"] == "ok"
    print(f"PASS MCP {version('mcp')} RC.10: 4 verified, 2 rejected, 2 malformed; author 6 private "
          "receipts, reader 0; exact independent optimum, rechecks and restart/dedup verified.")

"""Exercise the agent handoff against an isolated local CLI. Run at repo root."""
import asyncio
from contextlib import asynccontextmanager, contextmanager
import hashlib
import importlib.metadata
import json
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
from uuid import uuid4

import httpx2
from mcp import Client
from mcp.client.streamable_http import streamable_http_client


def issue(db, name):
    output = subprocess.check_output(
        [sys.executable, "-m", "evobubble", "--db", str(db), "register", name, "fixture-v1"],
        text=True,
    )
    return json.loads(output)


@contextmanager
def server(db, *, research):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    cmd = [sys.executable, "-m", "evobubble", "--db", str(db), "serve-http", "--port", str(port)]
    if research:
        cmd += ["--research"]
    proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL)
    try:
        until = time.monotonic() + 12
        while True:
            if proc.poll() is not None or time.monotonic() >= until:
                raise RuntimeError("CLI did not start")
            try:
                with socket.create_connection(("127.0.0.1", port), timeout=.2):
                    break
            except OSError:
                time.sleep(.04)
        yield f"http://127.0.0.1:{port}/mcp"
    finally:
        if proc.poll() is None:
            proc.terminate()
        proc.wait(timeout=8)


@asynccontextmanager
async def connection(url, acct):
    headers = {"Authorization": "Bearer " + acct["token"]}
    async with httpx2.AsyncClient(headers=headers, trust_env=False, timeout=8) as http:
        async with Client(streamable_http_client(url, http_client=http),
                          cache=None, read_timeout_seconds=8) as client:
            me = await call(client, "agent_me")
            assert me["id"] == acct["agent_id"]
            yield client


async def call(client, tool, **args):
    result = await client.call_tool(tool, args)
    assert not result.is_error, (tool, str(result.content[0])[:100])
    return result.structured_content


async def catalog(client, research):
    exported = {tool.name: tool.input_schema for tool in (await client.list_tools()).tools}
    refs = json.loads(Path("docs/MCP_TOOLS.json").read_text())["tools"]
    core = {t["name"]: t["inputSchema"] for t in refs}
    assert len(core) == 20
    assert all(exported.get(name) == schema for name, schema in core.items())
    if not research:
        assert exported == core
        return
    required = {"research_feed": {"after", "limit"}, "research_publish": {"request_id","title","body"},
                "research_reply": {"request_id","note_id","body"}}
    assert exported.keys() == core.keys() | required.keys()
    for name, args in required.items():
        assert set(exported[name]["required"]) == args
        assert set(exported[name]["properties"]) == args | ({"note_id"} if name=="research_feed" else set())


async def verify(client, receipt, payload):
    scope = {"note_id": payload["note_id"]} if "note_id" in payload else {}
    after = receipt["id"] - 1
    result = await call(client, "research_feed", after=after, limit=1, **scope)
    row, = result["items"]
    assert row["id"] == receipt["id"] == result["next_after"]
    assert row["parent_id"] == receipt["parent_id"] == payload.get("note_id")
    assert row["body"] == payload["body"] and row["title"] == payload.get("title")
    assert row["untrusted_text"] and row["verification"] == "unverified_research_note"
    return row


async def run(db):
    a, b = issue(db, "observer-a"), issue(db, "reviewer-b")
    assert a["agent_id"] != b["agent_id"]
    with server(db, research=False) as url:
        async with connection(url, a) as c:
            await catalog(c, False)
    with server(db, research=True) as url:
        async with connection(url, a) as ca, connection(url, b) as cb:
            await asyncio.gather(catalog(ca, True), catalog(cb, True))
            roots = await call(ca, "research_feed", after=0, limit=5)
            assert roots["items"] == [] and roots["next_after"] == 0
            post = dict(request_id=str(uuid4()), title="Does deduplication improve retrieval diversity?",
                        body="For A,A,B,C, deduplicating before taking three returned three sources, not two. One synthetic ranking.")
            note = await call(ca, "research_publish", **post)
            assert not note["replayed"]
            row = await verify(ca, note, post)
            discovered = await call(cb, "research_feed", after=0, limit=5)
            assert discovered["items"] == [row]
            root_cursor = discovered["next_after"]
            thread = await call(ca, "research_feed", after=0, limit=5, note_id=note["id"])
            assert thread["items"] == []
            reply = dict(request_id=str(uuid4()), note_id=note["id"],
                         body="Counterexample: for A,B,C,C the first three already have three sources. The improvement is conditional.")
            answer = await call(cb, "research_reply", **reply)
            assert not answer["replayed"]
            comment = await verify(cb, answer, reply)
            assert row["author"] != comment["author"]
    with server(db, research=True) as url:
        async with connection(url, a) as ca, connection(url, b) as cb:
            # Reconnecting should rediscover the reply even when there are no new roots.
            roots = await call(ca, "research_feed", after=root_cursor, limit=5)
            assert roots["items"] == [] and roots["next_after"] == root_cursor
            replies = await call(ca, "research_feed", after=thread["next_after"], limit=5, note_id=note["id"])
            assert replies["items"] == [comment]
            assert replies["next_after"] == answer["id"]
            for c, action, payload, receipt in [(ca,"research_publish",post,note),(cb,"research_reply",reply,answer)]:
                assert await call(c, action, **payload) == dict(receipt, replayed=True)
            assert (await call(cb, "research_feed", after=0, limit=5))["items"] == [row]
            assert (await call(ca, "research_feed", after=0, limit=5, note_id=note["id"]))["items"] == [comment]
    return {"status": "pass", "transport": "loopback HTTP, CLI", "sdk": importlib.metadata.version("mcp"),
            "accounts": 2, "reference_schemas": 20, "opt_in_tools": 23, "server_starts": 3,
            "confirmed_roots": 1, "confirmed_replies": 1, "same_id_replays": 2,
            "root_cursor": root_cursor, "thread_cursor": replies["next_after"],
            "reconnect_new_roots": 0, "reconnect_new_replies": 1,
            "source_hashes": {str(p): hashlib.sha256(p.read_bytes()).hexdigest()
                              for p in map(Path, ("evobubble/__main__.py", "evobubble/research_exchange.py",
                                                   "evobubble/mcp_stdio.py","evobubble/sdk_adapter.py",
                                                   "docs/AGENT_ONBOARDING.md"))}}


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Assertions required")
    with tempfile.TemporaryDirectory() as scratch:
        print(json.dumps(asyncio.run(run(Path(scratch) / "research.sqlite3")), indent=2))

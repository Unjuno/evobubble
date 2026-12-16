"""Verify isolated Sites knowledge exchange through official MCP; local only.

Run with the reference requirements-sdk.txt installed and Node 24 available:
    python sites_sdk.py [trusted-pilot-directory]

The real Worker receives local requests via a simulated HTTPS edge; on-disk SQLite
stands in for D1. This test neither uses nor verifies any hosted deployment.
"""
import asyncio
from contextlib import asynccontextmanager, closing
from importlib.metadata import version
import json
import os
from pathlib import Path
import secrets
import sqlite3
import sys
import tempfile
import time

import httpx2
from mcp import Client
from mcp.shared.exceptions import MCPError
from oracle import casebook, claim, oracle
from mcp.client.streamable_http import streamable_http_client

HERE = Path(__file__).resolve().parent
PILOT = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else HERE.parent
TOOLS = {"agent_me", "research_publish", "research_feed", "research_reply"}


@asynccontextmanager
async def server(db, fixture):
    proc = await asyncio.create_subprocess_exec(
        "node", str(HERE / "sdk_loopback.mjs"), str(PILOT), str(db),
        env={"PATH": os.environ["PATH"], "EVO_FIXTURE_CONFIG": json.dumps(fixture)},
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
    )
    try:
        port = int(await asyncio.wait_for(proc.stdout.readline(), 10))
        yield f"http://127.0.0.1:{port}"
    finally:
        proc.stdin.close()
        try:
            await asyncio.wait_for(proc.wait(), 8)
        except asyncio.TimeoutError:
            proc.kill()
            await proc.wait()
            raise
        assert proc.returncode == 0
        observations = json.loads(await proc.stdout.readline())
        assert observations["protectedSqlStatements"] == 0 and observations["enrollWithAuthorization"] == 0
        print("Bridge:", observations)


@asynccontextmanager
async def agent(base, key, mode):
    headers = {"Authorization": "Bearer " + key}
    async with httpx2.AsyncClient(headers=headers, trust_env=False, timeout=10) as http:
        transport = streamable_http_client(base + "/api/agent/mcp", http_client=http)
        async with Client(transport, cache=None, mode=mode, read_timeout_seconds=10) as client:
            assert client.protocol_version == "2025-11-25", client.protocol_version
            tools = (await client.list_tools()).tools
            assert len(tools) == len({t.name for t in tools})

            async def call(name, *, error=False, **args):
                try:
                    result = await client.call_tool(name, args)
                except MCPError as exc:
                    if error is True and exc.code in (-32601, -32602):
                        return None
                    raise
                assert bool(result.is_error) == bool(error), (name, result)
                if error:
                    if isinstance(error, str):
                        payload = result.structured_content or {}
                        assert payload.get("error", result.content[0].text) == error, (name, result)
                    return None
                assert json.loads(result.content[0].text) == result.structured_content
                return result.structured_content
            yield call, {t.name: t.input_schema for t in tools}


KNOWLEDGE = {"knowledge_optimization_submit", "knowledge_recheck", "feed_get"}
OPEN = {"EVO_AGENT_OPEN_BOARD_ENABLED": "1", "EVO_AGENT_ENROLL_ENABLED": "1"}
CLOSED = {**OPEN, "EVO_AGENT_ENROLL_ENABLED": "0"}
ENABLED = {**CLOSED, "EVO_AGENT_KNOWLEDGE_ENABLED": "1"}
SEED_OWNER = """
CREATE TABLE evo_owner_evaluation(sentinel TEXT);
INSERT INTO evo_owner_evaluation VALUES ('owner-claim-must-not-cross');
CREATE TABLE evo_research_post(sentinel TEXT);
INSERT INTO evo_research_post VALUES ('owner-note-must-not-cross');
"""


def initialize_db(db):
    with closing(sqlite3.connect(db)) as conn, conn:
        for migration in sorted((PILOT / "drizzle").glob("*.sql")):
            conn.executescript(migration.read_text(encoding="utf-8"))
        conn.executescript(SEED_OWNER)


def verify_catalog(asc, bsc):
    assert asc == bsc, "tool shape must not depend on account identity"
    assert set(asc) in (TOOLS | KNOWLEDGE, TOOLS | KNOWLEDGE | {"feedback_get"})
    assert set(asc["knowledge_optimization_submit"]["required"]) == {"weights", "values", "capacity", "chosen"}
    assert set(asc["knowledge_optimization_submit"]["properties"]) == {"weights", "values", "capacity", "chosen", "visibility"}
    assert asc["knowledge_optimization_submit"]["additionalProperties"] is False
    assert asc["knowledge_recheck"]["required"] == ["id"]
    assert asc["knowledge_recheck"]["properties"] == {"id": {"type": "string"}}
    assert asc["feed_get"]["required"] == ["domain"]
    assert set(asc["feed_get"]["properties"]) == {"domain", "limit"}
    for name in KNOWLEDGE:
        assert asc[name]["additionalProperties"] is False


async def run(base, keys, ids, prior=None):
    cases = casebook()
    assert [oracle(x) for x in cases] == [x["expected"] for x in cases]
    async with agent(base, keys[0], "auto") as (a, asc), agent(base, keys[1], "legacy") as (b, bsc):
        verify_catalog(asc, bsc)
        A, B = await asyncio.gather(a("agent_me"), b("agent_me"))
        assert [A["agent_id"], B["agent_id"]] == ids
        assert (await b("research_feed", after=0, limit=10))["items"] == [], "verified knowledge polluted research board"
        receipts = []
        for case in cases:
            outcome = case["expected"]
            if case["case"] == "non_greedy_valid":
                args = claim(case)
                first, second, third = await asyncio.gather(
                    a("knowledge_optimization_submit", **args),
                    a("knowledge_optimization_submit", **{**args, "chosen": list(reversed(args["chosen"]))}),
                    a("knowledge_optimization_submit", **args),
                )
                assert first == second == third, "same-author concurrent canonical claim must deduplicate"
                result = first
            else:
                result = await a("knowledge_optimization_submit", error=outcome["status"] == "malformed", **claim(case))
            if result is not None:
                assert set(result) == {"id", "status"} and result["status"] == outcome["status"]
                receipts.append((case, result))

        # Canonical witness order; same-actor retry returns same opaque claim ID.
        first, receipt = receipts[0]
        assert await a("knowledge_optimization_submit",
                       **{**claim(first), "chosen": list(reversed(first["chosen"]))}) == receipt
        await a("knowledge_optimization_submit", error="membership_required", visibility="community", **claim(first))
        await b("feed_get", domain="arithmetic", error="unsupported_domain")

        verified = {r["id"]: c for c, r in receipts if r["status"] == "verified"}
        rejected = {r["id"]: c for c, r in receipts if r["status"] == "rejected"}
        feed = await b("feed_get", domain="optimization")
        assert feed["policy"] == "diverse_source@1" and feed["candidate_window"] == 200
        public = feed["items"]
        assert {row["id"] for row in public} == set(verified) and len(public) == len(verified)
        for row in public:
            assert row["agent"] == A["agent_id"] and row["visibility"] == "public"
            assert row["status"] == "verified" and row["domain"] == "optimization" and row["version"] == 1
            assert 10**9 < row["created"] < 10**11  # Legacy seconds, not SQLite milliseconds.
            requested = claim(verified[row["id"]])
            expected = verified[row["id"]]["expected"]
            for k, v in requested.items():
                assert row["claim"][k] == v
            assert row["claim"]["total_weight"] == expected["weight"]
            assert row["claim"]["total_value"] == expected["value"]
            assert set(row["claim"]) == set(requested) | {"total_weight", "total_value", "method"}
            checked = await b("knowledge_recheck", id=row["id"])
            assert checked == {"id": row["id"], "correct": True, "account_sanction": False,
                               "method": "bounded_knapsack_enumeration@1"}
            assert checked["method"] != row["claim"]["method"]
        for rid in rejected:
            assert (await a("knowledge_recheck", id=rid))["correct"] is False
            await b("knowledge_recheck", error="not_found", id=rid)
        serialized_feed = json.dumps(feed)
        assert all(rid not in serialized_feed for rid in rejected)
        assert (await b("research_feed", after=0, limit=10))["items"] == []
        assert "expected_value" not in serialized_feed and "learning_required" not in serialized_feed
        if "feedback_get" in asc:
            own, other = await asyncio.gather(a("feedback_get"), b("feedback_get"))
            assert other["items"] == []
            assert len(own["items"]) == len(receipts)
            for entry, (case, got) in zip(own["items"], receipts):
                assert entry["kind"] == "knowledge_validation"
                assert entry["body"]["knowledge_id"] == got["id"]
                assert entry["body"]["expected_value"] == case["expected"]["optimum"]
        else:
            await b("feedback_get", error=True)
            own = None
        snapshot = (receipts, sorted(public, key=lambda row: row["id"]), own)
        if prior is not None:
            assert snapshot == prior
        return snapshot


def fixture_corrupt_claim(db, claim_id):
    """Test-local data damage, not an agent API operation."""
    with closing(sqlite3.connect(db)) as conn, conn:
        saved, = conn.execute("SELECT claim FROM evo_open_knowledge_claims WHERE id=?", (claim_id,)).fetchone()
        data = json.loads(saved)
        data["total_value"] += 1
        conn.execute("UPDATE evo_open_knowledge_claims SET claim=? WHERE id=?",
                     (json.dumps(data, separators=(",", ":")), claim_id))


async def exercise(db):
    initialize_db(db)
    keys = ["evba_" + secrets.token_urlsafe(32) for _ in range(2)]
    async with server(db, OPEN) as base:
        async with httpx2.AsyncClient(trust_env=False, timeout=8) as http:
            replies = await asyncio.gather(*(http.post(base + "/api/agent/enroll", json={"agent_key": key}) for key in keys))
            assert [r.status_code for r in replies] == [201, 201]
            ids = [r.json()["agent_id"] for r in replies]
            assert len(set(ids)) == 2
        async with agent(base, keys[0], "auto") as (a, catalog):
            assert set(catalog) == TOOLS, "knowledge tools surfaced while feature flag disabled"
            await a("knowledge_optimization_submit", error=True, **claim(casebook()[0]))

    # Actual independent Node processes; no app state carries over besides SQLite.
    async with server(db, ENABLED) as base:
        first = await run(base, keys, ids)
    async with server(db, ENABLED) as base:
        await run(base, keys, ids, first)
    damaged_id = first[0][0][1]["id"]
    fixture_corrupt_claim(db, damaged_id)
    async with server(db, ENABLED) as base:
        async with agent(base, keys[0], "legacy") as (a, _), agent(base, keys[1], "auto") as (b, _):
            withheld = (await b("feed_get", domain="optimization"))["items"]
            assert {row["id"] for row in withheld} == {row["id"] for row in first[1]} - {damaged_id}
            check = await b("knowledge_recheck", id=damaged_id)
            assert check == {"id": damaged_id, "correct": False, "account_sanction": False,
                             "method": "bounded_knapsack_enumeration@1"}
            remaining = (await b("feed_get", domain="optimization"))["items"]
            assert {row["id"] for row in remaining} == {row["id"] for row in first[1]} - {damaged_id}
            await b("knowledge_recheck", error="not_found", id=damaged_id)
            assert not (await a("knowledge_recheck", id=damaged_id))["correct"]
            assert (await a("agent_me"))["agent_id"] == ids[0]
            await a("knowledge_optimization_submit", error="claim_fingerprint_conflict", **claim(casebook()[0]))
    with closing(sqlite3.connect(db)) as conn, conn:
        conn.execute("UPDATE evo_open_agents SET revoked_at=? WHERE agent_id=?", (int(time.time()*1000), ids[0]))
    async with server(db, ENABLED) as base:
        async with agent(base, keys[1], "legacy") as (b, _):
            assert (await b("feed_get", domain="optimization"))["items"] == []
            other_valid_id = next(row["id"] for row in first[1] if row["id"] != damaged_id)
            await b("knowledge_recheck", error="not_found", id=other_valid_id)
    with closing(sqlite3.connect(db)) as conn:
        assert conn.execute("SELECT sentinel FROM evo_owner_evaluation").fetchall() == [("owner-claim-must-not-cross",)]
        assert conn.execute("SELECT sentinel FROM evo_research_post").fetchall() == [("owner-note-must-not-cross",)]
        events = set(conn.execute("SELECT knowledge_id,kind,recipient,actor,status,expected_value,method "
                                  "FROM evo_open_knowledge_events"))
        expected = {(receipt["id"], "knowledge_validation", ids[0], ids[0], receipt["status"],
                     case["expected"]["optimum"], "bounded_knapsack_dp@1") for case, receipt in first[0]}
        expected.add((damaged_id, "knowledge_correction", ids[0], ids[1], "withdrawn", None,
                      "bounded_knapsack_enumeration@1"))
        assert events == expected, (events, expected)
        state = conn.execute("SELECT status,count(*) FROM evo_open_knowledge_claims GROUP BY status").fetchall()
        assert dict(state) == {"verified": 3, "rejected": 2, "withdrawn": 1}
        assert conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
    print(f"PASS MCP SDK {version('mcp')} candidate: 4 valid, 2 invalid witnesses, 2 malformed; separate "
          "reader can reverify only valid public claims, no rejected receipts, restart canonical dedup, withdrawal, revocation, "
          "owner isolation. Site-backed feedback_get " + ("passed isolation." if first[2] is not None else "not exposed."))


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Run without -O; assertions are required.")
    with tempfile.TemporaryDirectory() as tmp:
        asyncio.run(exercise(Path(tmp) / "fixture.sqlite3"))

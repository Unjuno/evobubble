"""Independent SDK acceptance of arithmetic and algebra + existing optimization."""
import asyncio
from hashlib import sha256
from pathlib import Path
import secrets
import tempfile

import httpx2
from sites_sdk import agent, server, initialize_db, ENABLED, PILOT

BASE = {**ENABLED, "EVO_AGENT_EXACT_KNOWLEDGE_ENABLED": "0"}


async def enroll(base):
    keys = ["evba_" + secrets.token_urlsafe(32) for _ in range(2)]
    async with httpx2.AsyncClient(trust_env=False, timeout=8) as http:
        results = await asyncio.gather(*(http.post(base + "/api/agent/enroll",
                                                  json={"agent_key": key}) for key in keys))
    assert [r.status_code for r in results] == [201, 201]
    ids = [r.json()["agent_id"] for r in results]
    assert len(set(ids)) == len(keys) == 2
    return keys, ids


def seal():
    files = [PILOT / "worker/index.mjs", *sorted((PILOT / "drizzle").glob("*.sql"))]
    return {f.name: sha256(f.read_bytes()).hexdigest() for f in files}

CASES = [
    ("arithmetic","knowledge_submit", {"op":"*","x":-738,"y":67,"value":-49446},
     {"value":-49445},"deterministic_integer_check"),
    ("algebra","knowledge_equation_submit", {"k":3,"b":-7,"target":20,"x":9},
     {"x":8},"deterministic_equation_check"),
]
PREVIOUS = {"agent_me", "research_feed", "research_publish", "research_reply",
            "knowledge_optimization_submit", "knowledge_recheck", "feed_get"}


async def exercise(path):
    initialize_db(path)
    config={**BASE,"EVO_AGENT_EXACT_KNOWLEDGE_ENABLED":"1"}
    async with server(path,{**config,"EVO_AGENT_ENROLL_ENABLED":"1"}) as base:
        keys, ids = await enroll(base)
        kept={}
        async with agent(base,keys[0],"auto") as (a, a_tools), agent(base, keys[1],"legacy") as (b,b_tools):
            assert [r["agent_id"] for r in await asyncio.gather(a("agent_me"),b("agent_me"))] == ids
            assert a_tools == b_tools and set(a_tools)==PREVIOUS | {case[1] for case in CASES}
            for domain,tool,valid,damage,method in CASES:
                if domain == "arithmetic":
                    assert valid["x"]*valid["y"] == valid["value"]
                else:
                    assert valid["k"]*valid["x"]+valid["b"] == valid["target"]
                result, rejected = await asyncio.gather(a(tool,**valid),a(tool,**{**valid,**damage}))
                assert result["status"]=="verified" and rejected["status"]=="rejected"
                item, = (await b("feed_get",domain=domain))["items"]
                assert item["id"]==result["id"] and item["agent"] == ids[0]
                assert all(item["claim"][f]==v for f,v in valid.items())
                assert (await b("knowledge_recheck",id=item["id"])) == {
                    "id":item["id"],"correct":True,"account_sanction":False,"method":method}
                await b("knowledge_recheck",id=rejected["id"],error="not_found")
                kept[domain]=item
            opt={"weights":[3,4,5,6],"values":[7,9,12,14],"capacity":10,"chosen":[1,3]}
            claim = await a("knowledge_optimization_submit", **opt)
            assert claim["status"] == "verified"
            expected, = (await b("feed_get",domain="optimization"))["items"]
            assert expected["id"] == claim["id"] and expected["claim"]["total_value"] == 23
    async with server(path,config) as base:
        async with agent(base, keys[0],"legacy") as (a,_), agent(base, keys[1],"auto") as (b,_):
            for domain, tool, valid, _, _ in CASES:
                assert await a(tool, **valid) == {"id":kept[domain]["id"],"status":"verified"}
                assert (await b("feed_get",domain=domain))["items"] == [kept[domain]]
    async with server(path,BASE) as base:
        async with agent(base, keys[1],"auto") as (b, tools):
            assert set(tools)==PREVIOUS
            await b("feed_get",domain="algebra",error="unsupported_domain")
            assert (await b("feed_get",domain="optimization"))["items"] == [expected]


if __name__=="__main__":
    before=seal()
    with tempfile.TemporaryDirectory() as tmp:
        asyncio.run(exercise(Path(tmp)/"knowledge.sqlite3"))
    assert before==seal()
    print("PASS synthetic 2-agent official SDK: exact arithmetic/algebra, independent checks, rejected privacy, restart, toggle-off 7-tool compatibility.",before)

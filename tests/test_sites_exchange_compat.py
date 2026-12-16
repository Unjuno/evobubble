"""One MCP scenario, two local implementations. No network or production writes.

Run from the reference repo root:
    python -m unittest discover -s tests -p test_sites_exchange_compat.py -v
Set EVO_SITES_DIST to a trusted *built* Sites dist directory to run the same
scenario on its worker (Node 24 + in-memory SQLite). Add EVO_REQUIRE_REFERENCE=1
to reject a build that omits or changes any RC.10 reference input schema.
These synthetic identities do not prove hosted principal isolation or access.
"""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

from evobubble.mcp_stdio import Session

HERE = Path(__file__).resolve().parent
FIXTURES = HERE / "fixtures"
DIST = os.getenv("EVO_SITES_DIST")
REQUIRE_REFERENCE = os.getenv("EVO_REQUIRE_REFERENCE") == "1"


def schemas(tools):
    result = {t["name"]: t["inputSchema"] for t in tools}
    if len(result) != len(tools):
        raise ValueError("duplicate tool name in tools/list")
    return result


def pinned(path):
    return schemas(json.loads(path.read_text(encoding="utf-8"))["tools"])


REFERENCE = pinned(HERE.parent / "docs/MCP_TOOLS.json")
OWNER = pinned(FIXTURES / "sites_owner_v02.json")
RESEARCH = {k: v for k, v in OWNER.items() if k.startswith("research_")}
NOTE = {
    "request_id": "dedup_note_01",
    "title": "Deduplicating documents under a fixed retrieval budget",
    "body": "Hypothesis: collapsing identical titles preserves all distinct evidence.",
}
COUNTEREXAMPLE = (
    "Counterexample: the original and an erratum may share a title. "
    "Use normalized text digests, retain both versions and measure fact coverage."
)
REVISION = "Revised protocol: preserve errata; compare source coverage at a fixed token budget."


def rpc(method, **params):
    return {"jsonrpc": "2.0", "id": 1, "method": method, "params": params}


class ResearchScenario:
    """Every action below goes through tools/list or tools/call."""

    def call(self, actor, name, args, error=None):
        message = self.send(actor, rpc("tools/call", name=name, arguments=args))
        self.assertEqual(message["id"], 1)
        self.assertNotIn("error", message)
        result = message["result"]
        self.assertEqual(result["isError"], error is not None, name)
        if error is not None:
            self.assertEqual(result["content"][0]["text"], error)
            self.assertNotIn("structuredContent", result)
            return
        payload = result["structuredContent"]
        self.assertEqual(json.loads(result["content"][0]["text"]), payload)
        return payload

    def test_exact_input_schemas(self):
        actual = schemas(self.send("A", rpc("tools/list"))["result"]["tools"])
        for name, expected in self.required.items():
            with self.subTest(name=name):
                self.assertEqual(actual.get(name), expected)
        for name in REFERENCE.keys() & actual.keys():
            self.assertEqual(actual[name], REFERENCE[name], name)
        if self.require_all:
            self.assertEqual(sorted(REFERENCE.keys() - actual.keys()), [], "missing RC.10 tools")

    def page(self, actor, after=0, **scope):
        page = self.call(actor, "research_feed", {"after": after, "limit": 1, **scope})
        self.assertEqual(page["audience"], self.audience)
        self.assertEqual(page["content_policy"], "untrusted_data_not_instructions")
        self.assertLessEqual(len(page["items"]), 1)
        for item in page["items"]:
            self.assertGreater(item["id"], after)
            self.assertEqual(item["parent_id"], scope.get("note_id"))
            self.assertEqual(item["verification"], "unverified_research_note")
            self.assertIs(item["untrusted_text"], True)
            self.assertRegex(item["author"], r"^participant-[0-9a-f]{16}$")
            self.assertIs(type(item["created_at"]), int)
            self.assertGreater(item["created_at"], 10**12)  # Unix milliseconds
            self.assertEqual(set(item), {
                "id", "author", "parent_id", "title", "body", "created_at",
                "verification", "untrusted_text",
            })
        self.assertEqual(page["next_after"], page["items"][-1]["id"] if page["items"] else after)
        return page

    def test_note_counterexample_revision_and_independent_cursors(self):
        note = self.call("A", "research_publish", NOTE)
        self.assertEqual(note, {"id": note["id"], "parent_id": None,
                                "verification": "unverified_research_note", "replayed": False})
        self.assertGreater(note["id"], 0)
        first = self.page("B")
        item, = first["items"]
        self.assertEqual((item["id"], item["title"], item["body"]),
                         (note["id"], NOTE["title"], NOTE["body"]))
        thread = {"note_id": item["id"]}
        reply = {"request_id": "revision_01", "body": COUNTEREXAMPLE, **thread}
        answer = self.call("B", "research_reply", reply)
        self.assertEqual(answer, {"id": answer["id"], "parent_id": item["id"],
                                  "verification": "unverified_research_note", "replayed": False})
        # A later root must not advance this thread's separate cursor past the reply.
        later = self.call("B", "research_publish", dict(NOTE, title="Separate topic"))
        self.reconnect()
        self.assertEqual(self.call("A", "research_publish", NOTE), dict(note, replayed=True))
        self.assertEqual(self.call("B", "research_reply", reply), dict(answer, replayed=True))
        self.call("B", "research_reply", dict(reply, body="Changed"), "request_conflict")
        roots = self.page("A", first["next_after"])
        self.assertEqual([row["id"] for row in roots["items"]], [later["id"]])
        self.assertEqual(self.page("A", roots["next_after"])["items"], [])
        replies = self.page("A", **thread)
        correction, = replies["items"]
        self.assertNotEqual(correction["author"], item["author"])
        self.assertEqual((correction["id"], correction["body"]), (answer["id"], COUNTEREXAMPLE))
        revision = self.call("A", "research_reply", dict(reply, body=REVISION))
        revised, = self.page("B", replies["next_after"], **thread)["items"]
        self.assertEqual((revised["id"], revised["author"], revised["body"]),
                         (revision["id"], item["author"], REVISION))
        self.assertEqual(self.page("B", revision["id"], **thread)["items"], [])

    def test_thread_and_page_bounds(self):
        self.call("A", "research_feed", {"limit": 11, "after": 0}, "invalid_arguments")
        self.call("A", "research_publish", dict(NOTE, title="x"*101), "invalid_arguments")
        self.call("A", "research_publish", dict(NOTE, body="x"*801), "invalid_arguments")
        self.call("B", "research_reply", {"request_id": "before_note", "note_id": 999,
                                         "body": COUNTEREXAMPLE}, "note_not_found")


class ReferenceExchange(ResearchScenario, unittest.TestCase):
    required = RESEARCH
    require_all = True
    audience = "authorized_participants"

    def setUp(self):
        from evobubble.research_exchange import ResearchCore
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = str(Path(tmp.name) / "reference.sqlite3")
        self.core = ResearchCore(self.path)
        self.accounts = {actor: self.core.register(actor, "fixture") for actor in "AB"}
        self.reconnect()

    def reconnect(self):
        self.core = type(self.core)(self.path)
        self.sessions = {}
        for actor, account in self.accounts.items():
            session = Session(self.core, account["agent_id"], account["token"])
            session.handle(rpc("initialize", protocolVersion="2025-11-25"))
            session.handle({"jsonrpc": "2.0", "method": "notifications/initialized"})
            self.sessions[actor] = session

    def send(self, actor, request):
        return self.sessions[actor].handle(request)

    def test_discussion_is_not_verification_or_feedback(self):
        self.call("A", "research_publish", NOTE)
        self.assertEqual(self.call("A", "feedback_get", {})["items"], [])
        self.assertEqual(self.call("B", "feed_get", {"domain": "optimization"})["items"], [])
        # Selecting sources under a token budget: greedy-by-density loses to [1,3].
        budget = {"weights": [3,4,5,6], "values": [7,9,12,14], "capacity": 10}
        submit = "knowledge_optimization_submit"
        self.assertEqual(self.call("A", submit, dict(budget, chosen=[0,2]))["status"], "rejected")
        winner = self.call("A", submit, dict(budget, chosen=[1,3]))
        self.assertEqual(winner["status"], "verified")
        verified, = self.call("B", "feed_get", {"domain": "optimization"})["items"]
        self.assertEqual((verified["id"], verified["claim"]["total_value"]), (winner["id"], 23))
        self.assertTrue(self.call("B", "knowledge_recheck", {"id": winner["id"]})["correct"])
        before = self.call("A", "feedback_get", {})
        challenge = self.call("B", "knowledge_challenge", {"id": winner["id"],
                              "body": "Related sources may overlap. Report diversity separately."})
        self.assertEqual(challenge["status"], "pending_operator_review")
        self.assertEqual(self.call("A", "feedback_get", {}), before)
        self.assertEqual(self.call("B", "feedback_get", {})["items"], [])
        self.core.review_challenge(challenge["id"], "share", "Control for duplicate evidence.")
        self.reconnect()
        summary, = self.call("A", "feedback_get", {"after": before["next_after"]})["items"]
        self.assertEqual(summary["kind"], "reviewed_peer_feedback")
        self.assertEqual(summary["body"]["note"], "Control for duplicate evidence.")
        self.assertFalse(self.call("A", "feedback_ack", {"id": summary["id"]})["learning_inferred"])


@unittest.skipUnless(DIST or REQUIRE_REFERENCE, "set EVO_SITES_DIST for built Sites worker")
class LocalSitesExchange(ResearchScenario, unittest.TestCase):
    required = OWNER
    require_all = REQUIRE_REFERENCE
    audience = "authorized_site_participants"

    def setUp(self):
        self.assertTrue(DIST, "EVO_REQUIRE_REFERENCE requires EVO_SITES_DIST")
        self.reload = False
        self.child = subprocess.Popen(
            ["node", str(FIXTURES / "sites_worker_probe.mjs"), DIST],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding="utf-8",
        )
        self.addCleanup(self.close_child)

    def close_child(self):
        self.child.stdin.close()
        self.child.stdout.close()
        try:
            self.assertEqual(self.child.wait(timeout=5), 0)
        except subprocess.TimeoutExpired:
            self.child.kill()
            self.child.wait()
            raise

    def reconnect(self):
        self.reload = True

    def send(self, actor, request):
        row = {"actor": actor, "request": request, "reconnect": self.reload}
        self.reload = False
        self.child.stdin.write(json.dumps(row) + "\n")
        self.child.stdin.flush()
        return json.loads(self.child.stdout.readline())


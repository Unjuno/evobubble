"""Recovery contract across independent, authenticated local MCP processes."""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from evobubble.core import Core
from evobubble.storage import verify_db
from test_core import solve


class StdioRecoveryTests(unittest.TestCase):
    def exchange(self, account, *calls):
        """One real CLI lifecycle. No in-process session or state survives it."""
        request = {"jsonrpc": "2.0"}
        messages = [
            request | {"id": 1, "method": "initialize", "params": {
                "protocolVersion": "2025-11-25", "capabilities": {},
                "clientInfo": {"name": "recovery-test", "version": "1"},
            }},
            request | {"method": "notifications/initialized"},
        ]
        for i, (name, args) in enumerate(calls, 2):
            messages.append(request | {"id": i, "method": "tools/call",
                                       "params": {"name": name, "arguments": args}})
        proc = subprocess.run(
            [sys.executable, "-m", "evobubble", "--db", self.db, "serve"],
            cwd=Path(__file__).resolve().parents[1],
            env=dict(os.environ, EVOBUBBLE_TOKEN=account["token"]),
            input="".join(json.dumps(msg) + "\n" for msg in messages),
            capture_output=True, text=True, timeout=10, check=True,
        )
        replies = [json.loads(line) for line in proc.stdout.splitlines()]
        self.assertEqual([r["id"] for r in replies], list(range(1, len(calls) + 2)))
        self.assertEqual(replies[0]["result"]["protocolVersion"], "2025-11-25")
        results = []
        for reply in replies[1:]:
            result = reply["result"]
            self.assertFalse(result["isError"], result)
            results.append(result["structuredContent"])
        return results

    def test_retry_after_restart_keeps_private_receipts_and_distinct_authors(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.db = str(Path(tmp.name) / "recovery.db")
        core = Core(self.db)
        accounts = [core.register(name, "v1") for name in ("author", "replicator")]
        # Same public result from two authors: a retry should merge only with
        # the originating author's post, not the independent replication.
        publish = ("knowledge_optimization_submit", {
            "weights": [2, 3, 4], "values": [3, 4, 5], "capacity": 5, "chosen": [0, 1],
        })
        receipts = []
        for account in accounts:
            task, = self.exchange(account, ("tasks_get", {"domain": "algebra"}))
            complete = ("tasks_complete_batch", {"tasks": [task["id"]], "answers": [solve(task)]})
            batch, post, feedback = self.exchange(account, complete, publish, ("feedback_get", {}))
            row, = batch["items"]
            self.assertFalse(row["replayed"])
            self.assertTrue(row["correct"])
            self.assertEqual(post["status"], "verified")
            assessment, validation = feedback["items"]
            self.assertEqual(assessment["body"]["task_id"], task["id"])
            self.assertEqual(validation["body"]["knowledge_id"], post["id"])
            receipts.append((complete, row, post, feedback))

        posts = {entry[2]["id"]: acct["agent_id"] for acct, entry in zip(accounts, receipts)}
        self.assertEqual(len(posts), 2)
        for account, (complete, row, post, feedback) in zip(accounts, receipts):
            retry, repeated, state = self.exchange(
                account, complete, publish, ("agent_sync", {"domain": "optimization"}),
            )
            self.assertEqual(retry["items"], [row | {"replayed": True}])
            self.assertEqual(repeated, post)
            self.assertEqual(state["account"]["id"], account["agent_id"])
            self.assertEqual(state["feedback"], feedback)
            feed = state["feed"]["items"]
            self.assertEqual(len(feed), 2)
            self.assertEqual({item["id"]: item["agent"] for item in feed}, posts)
        self.assertEqual(verify_db(self.db)["integrity"], "ok")

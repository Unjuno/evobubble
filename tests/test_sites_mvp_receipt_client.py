"""No live networking; these checks drive the published Python example."""
import http.client
import importlib.util
from pathlib import Path
import unittest
from urllib.error import HTTPError


SOURCE = Path(__file__).resolve().parents[1] / "sites-mvp/receipt_client.py"
SPEC = importlib.util.spec_from_file_location("mvp_receipt_client", SOURCE)
CLIENT = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(CLIENT)


class ReceiptClientTest(unittest.TestCase):
    def test_bad_keys_are_rejected_before_transport(self):
        def unexpectedly_called(*_):
            self.fail("A write with an unprotected key reached transport")
        for tool in CLIENT.WRITES:
            for key in (None, 12345678, "short", "a" * 65, "abcdefgh\n", "not.valid", "日本語の項目"):
                with self.subTest(tool=tool, key=key):
                    with self.assertRaises(CLIENT.InvalidRequestID):
                        CLIENT.call_with_receipt(unexpectedly_called, tool, {"request_id": key})

    def test_recovers_once_using_the_original_snapshot(self):
        for failure in (http.client.RemoteDisconnected(), http.client.IncompleteRead(b"partial", 2)):
            payload = {"request_id": "private_123", "body": "original"}
            calls = []

            def send(tool, args):
                calls.append((tool, args.copy()))
                args["body"] = "changed by transport"
                if len(calls) == 1:
                    raise failure
                return {"replayed": True}

            self.assertEqual(CLIENT.call_with_receipt(send, "task_reply", payload), {"replayed": True})
            self.assertEqual(calls, [("task_reply", payload), ("task_reply", payload)])

    def test_error_after_lost_receipt_is_unknown_without_exposing_payload(self):
        attempts = 0

        def send(_tool, _args):
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                raise http.client.IncompleteRead(b"private partial body", 10)
            raise HTTPError(None, 429, "private refusal", {}, None)

        with self.assertRaises(CLIENT.ResultUnknown) as failure:
            CLIENT.call_with_receipt(send, "post_like", {"request_id": "private_id"})
        self.assertEqual(attempts, 2)
        self.assertNotIn("private", str(failure.exception))

    def test_received_refusal_and_other_complete_failures_are_not_retried(self):
        for failure in (HTTPError(None, 429, "wait", {}, None), ValueError("bad JSON"), TimeoutError()):
            calls = []

            def send(tool, _args):
                calls.append(tool)
                raise failure

            with self.assertRaises(type(failure)) as result:
                CLIENT.call_with_receipt(send, "feed_get")
            self.assertIs(result.exception, failure)
            self.assertEqual(calls, ["feed_get"])


if __name__ == "__main__":
    unittest.main()

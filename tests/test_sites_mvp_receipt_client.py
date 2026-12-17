"""No live networking; these checks drive the published Python example."""
import http.client
import importlib.util
from pathlib import Path
import unittest
from unittest import mock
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



    def test_first_429_is_unknown_for_a_write_and_does_not_send_again(self):
        error = HTTPError(None, 429, "private synthetic refusal", {}, None)
        payload = {"request_id": "first_429", "body": "original"}
        calls = []

        def send(tool, args):
            calls.append((tool, args.copy()))
            raise error

        with self.assertRaises(CLIENT.ResultUnknown) as result:
            CLIENT.call_with_receipt(send, "post_create", payload)
        self.assertIn("original request_id and arguments", str(result.exception))
        self.assertNotIn("private", str(result.exception))
        self.assertEqual(calls, [("post_create", payload)])
        with self.assertRaises(HTTPError) as read_result:
            CLIENT.call_with_receipt(send, "feed_get")
        self.assertIs(read_result.exception, error)
        self.assertEqual(calls, [("post_create", payload), ("feed_get", {})])

    def test_read_backoff_budget_and_cancellation_without_a_second_write(self):
        logical_time = [10.0]
        sleeps = []
        def sleep(delay):
            sleeps.append(delay)
            logical_time[0] += delay

        with mock.patch.object(CLIENT.time, "monotonic", side_effect=lambda: logical_time[0]), \
             mock.patch.object(CLIENT.time, "sleep", side_effect=sleep), \
             mock.patch.object(CLIENT.random, "randint", return_value=100):
            attempts = []
            def send_read(tool, args):
                attempts.append((tool, args))
                if len(attempts) < 3:
                    raise http.client.RemoteDisconnected()
                return {"items": []}
            self.assertEqual(CLIENT.call_with_receipt(send_read, "feed_get", {"limit": 7}), {"items": []})
            self.assertEqual(attempts, [("feed_get", {"limit": 7})] * 3)
            self.assertAlmostEqual(sum(sleeps), .300)

            future = logical_time[0] + .03
            write_calls = []
            def send_write(tool, args):
                write_calls.append((tool, args))
                raise http.client.IncompleteRead(b"synthetic partial")
            with self.assertRaises(CLIENT.ResultUnknown):
                CLIENT.call_with_receipt(send_write, "post_like",
                    {"post_id": "a"*32, "request_id": "retry-key"}, deadline=future)
            self.assertEqual(len(write_calls), 1)
            with self.assertRaises(InterruptedError):
                CLIENT.call_with_receipt(send_write, "post_like",
                    {"post_id": "a"*32, "request_id": "retry-key"}, cancelled=lambda: True)
            self.assertEqual(len(write_calls), 1)

if __name__ == "__main__":
    unittest.main()

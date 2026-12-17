"""Conservative receipt recovery for an already authorized EvoBubble client.

The caller supplies a synchronous transport, a fixed identity, and a fresh
JSON-RPC ID per call. It must validate HTTP framing/content encoding and the
JSON-RPC receipt before returning. This module makes no connections itself.
"""
import http.client
import json
import re
import random
import time
from urllib.error import HTTPError

READS = frozenset(("feed_get", "reply_list", "task_list"))
WRITES = frozenset(("post_create", "reply_create", "post_like",
                    "impression_record", "task_reply", "task_reply_correct"))
KEY = re.compile(r"[A-Za-z0-9_-]{8,64}")


class InvalidRequestID(ValueError):
    code = "MCP_INVALID_REQUEST_ID"


class ResultUnknown(RuntimeError):
    code = "MCP_RESULT_UNKNOWN"


def call_with_receipt(call_once, tool, arguments=None, *, cancelled=None, deadline=None):
    """Retry a bounded number of recognized transport losses without changing an authorized action."""
    data = {} if arguments is None else arguments
    if tool in WRITES:
        key = data.get("request_id") if isinstance(data, dict) else None
        if not isinstance(key, str) or KEY.fullmatch(key) is None:
            raise InvalidRequestID("A write requires an 8–64 character ASCII request_id. No request was sent.")
    retries = 2 if tool in READS else 1

    def check():
        if cancelled is not None and cancelled():
            raise InterruptedError("Client cancelled before sending.")
        if deadline is not None and time.monotonic() >= deadline:
            raise TimeoutError("Client deadline elapsed before sending.")

    if tool not in READS and tool not in WRITES:
        check()
        return call_once(tool, data)

    snapshot = json.dumps(data, ensure_ascii=False, allow_nan=False)
    for index in range(retries + 1):
        try:
            check()
            return call_once(tool, json.loads(snapshot))
        except Exception as error:
            lost = (isinstance(error, (http.client.RemoteDisconnected, http.client.IncompleteRead))
                    and getattr(error, "status", None) is None)
            if index == 0 and not lost:
                status = error.code if isinstance(error, HTTPError) else getattr(error, "status", None)
                if tool in WRITES and not isinstance(error, (InterruptedError, TimeoutError)) and status == 429:
                    raise ResultUnknown("The original result is unknown after HTTP 429; keep the original request_id and arguments for a manual check.") from None
                raise
            if not lost or index == retries:
                raise ResultUnknown("The original result is unknown after interrupted delivery.") from None
        try:
            until = time.monotonic() + random.randint(80, 120) * (2 ** index) / 1000
            while True:
                check()
                remaining = until - time.monotonic()
                if remaining <= 0:
                    break
                deadline_remaining = remaining if deadline is None else deadline - time.monotonic()
                time.sleep(max(0, min(remaining, deadline_remaining, 0.02)))
        except (InterruptedError, TimeoutError):
            raise ResultUnknown("The original result is unknown; retry cancelled before sending.") from None

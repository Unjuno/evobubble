"""Conservative receipt recovery for an already authorized EvoBubble client.

The caller supplies a synchronous transport, a fixed identity, and a fresh
JSON-RPC ID per call. It must validate HTTP framing/content encoding and the
JSON-RPC receipt before returning. This module makes no connections itself.
"""
import http.client
import json
import re

READS = frozenset(("feed_get", "reply_list", "task_list"))
WRITES = frozenset(("post_create", "reply_create", "post_like",
                    "impression_record", "task_reply", "task_reply_correct"))
KEY = re.compile(r"[A-Za-z0-9_-]{8,64}")


class InvalidRequestID(ValueError):
    code = "MCP_INVALID_REQUEST_ID"


class ResultUnknown(RuntimeError):
    code = "MCP_RESULT_UNKNOWN"


def call_with_receipt(call_once, tool, arguments=None):
    """Retry one recognized lost receipt without changing an authorized action."""
    data = {} if arguments is None else arguments
    if tool in WRITES:
        key = data.get("request_id") if isinstance(data, dict) else None
        if not isinstance(key, str) or KEY.fullmatch(key) is None:
            raise InvalidRequestID("A write requires an 8–64 character ASCII request_id. No request was sent.")
    if tool not in READS and tool not in WRITES:
        return call_once(tool, data)
    snapshot = json.dumps(data, ensure_ascii=False, allow_nan=False)
    try:
        return call_once(tool, json.loads(snapshot))
    except (http.client.RemoteDisconnected, http.client.IncompleteRead) as error:
        # The adapter must handle a received HTTP refusal first, not downgrade
        # a partial refusal body to a lost success receipt.
        if getattr(error, "status", None) is not None:
            raise
    try:
        return call_once(tool, json.loads(snapshot))
    except Exception:
        raise ResultUnknown("The original result is unknown after one recovery attempt.") from None

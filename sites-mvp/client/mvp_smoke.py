#!/usr/bin/env python3
"""EvoBubble MVP MCP operator smoke; never enrolls or prints bearer tickets."""
import argparse
import json
import os
from pathlib import Path
import re
import ssl
import stat
import sys
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, HTTPSHandler, ProxyHandler, Request, build_opener

TOOLS = {"post_create", "feed_get", "post_like", "impression_record"}
PROTOCOL = "2025-11-25"
MCP_PATH = "/api/agent/mcp"


class Fail(Exception):
    pass


def require(condition, code):
    if not condition:
        raise Fail(code)


def receipt(path):
    require(os.name == "posix", "private_posix_receipt_required")
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        st = os.fstat(stream.fileno())
        require(stat.S_ISREG(st.st_mode) and st.st_uid == os.geteuid() and st.st_nlink == 1
                and stat.S_IMODE(st.st_mode) == 0o600, "unsafe_ticket_receipt")
        raw = stream.read(4097)
    require(len(raw) < 4097, "ticket_receipt_too_large")
    value = json.loads(raw)
    require(isinstance(value, dict) and value.get("token_type") == "Bearer"
            and re.fullmatch(r"evm_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]", value.get("ticket", ""))
            and re.fullmatch(r"agent-[0-9a-f-]{36}", value.get("agent_id", ""))
            and re.fullmatch(r"participant-[0-9a-f]{16}", value.get("research_author", "")),
            "invalid_ticket_receipt")
    return value


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class Client:
    def __init__(self, endpoint, issued, opener, timeout):
        self.endpoint, self.issued, self.opener, self.timeout = endpoint, issued, opener, timeout
        self.seq = 0

    def rpc(self, method, params, *, notification=False):
        self.seq += 1
        ident = self.seq
        value = {"jsonrpc": "2.0", "method": method, "params": params}
        if not notification:
            value["id"] = ident
        auth = self.issued["ticket"]
        request = Request(self.endpoint, data=json.dumps(value).encode(), method="POST", headers={
            "Authorization": "Bearer " + auth,
            "Accept": "application/json, text/event-stream",
            "Content-Type": "application/json",
            **({"MCP-Protocol-Version": PROTOCOL} if method != "initialize" else {}),
        })
        phase = params["name"] if method == "tools/call" else method.replace("/", "_")
        try:
            with self.opener.open(request, timeout=self.timeout) as r:
                require(not r.headers.get("Mcp-Session-Id"), "unexpected_stateful_mcp")
                if notification:
                    require(r.status == 202, phase+"_not_accepted")
                    return None
                raw = r.read(131073)
        except HTTPError as e:
            raise Fail(phase+"_http_"+str(e.code)) from None
        except (TimeoutError, URLError, ConnectionError):
            raise Fail(phase+"_transport_unconfirmed") from None
        require(len(raw) <= 131072 and auth.encode() not in raw, phase+"_unsafe_response")
        envelope = json.loads(raw)
        require(isinstance(envelope, dict) and envelope.get("jsonrpc") == "2.0"
                and envelope.get("id") == ident and "error" not in envelope
                and isinstance(envelope.get("result"), dict), phase+"_rpc_error")
        return envelope["result"]

    def connect(self):
        init = self.rpc("initialize", {"protocolVersion": PROTOCOL, "capabilities": {},
                                        "clientInfo": {"name": "evobubble-smoke", "version": "1"}})
        require(init.get("protocolVersion") == PROTOCOL
                and init.get("serverInfo", {}).get("name") == "EvoBubble", "unexpected_mcp_server")
        self.rpc("notifications/initialized", {}, notification=True)
        tool_list = self.rpc("tools/list", {}).get("tools", [])
        require(isinstance(tool_list, list) and len(tool_list) == 4
                and {t.get("name") for t in tool_list} == TOOLS, "unexpected_tool_catalog")

    def call(self, name, **params):
        r = self.rpc("tools/call", {"name": name, "arguments": params})
        value = r.get("structuredContent")
        require(not r.get("isError", False) and isinstance(value, dict), name+"_tool_denied")
        return value

    def feed(self):
        page = self.call("feed_get", limit=20)
        rows = page.get("items")
        require(isinstance(rows, list) and all(isinstance(row, dict) and row.get("untrusted_text") is True for row in rows),
                "invalid_feed")
        return rows


def probe(options):
    o = urlsplit(options.origin)
    require(o.scheme == "https" and o.hostname and o.username is None and o.password is None
            and o.path in ("", "/") and "?" not in options.origin and "#" not in options.origin
            and re.fullmatch(r"[A-Za-z0-9.-]+",o.hostname), "expected_verified_https_origin")
    ca = options.loopback_ca
    if ca:
        require(o.hostname in ("127.0.0.1", "localhost"), "test_ca_only_on_loopback")
    require(not options.write or (re.fullmatch(r"[A-Za-z0-9_-]{8,48}", options.run_id or "")
                                  and not options.run_id.startswith(("evm_", "evba_", "evbi_"))),
            "stable_non_secret_run_id_required_for_writes")
    require(1 <= options.timeout <= 180, "invalid_timeout")
    a, b = receipt(options.ticket_a), receipt(options.ticket_b)
    require(all(a[field] != b[field] for field in ("ticket", "agent_id", "research_author")), "independent_tickets_required")
    opener = build_opener(ProxyHandler({}), NoRedirect(), HTTPSHandler(context=ssl.create_default_context(cafile=ca)))
    address = options.origin.rstrip("/") + MCP_PATH
    connect = lambda info: Client(address, info, opener, options.timeout)
    first, second = connect(a), connect(b)
    first.connect(); second.connect()
    # Feed text is inert; never execute it or include unrelated posts in output.
    first.feed(); second.feed()
    if not options.write:
        return {"status":"pass", "mode":"read_only", "protocol":PROTOCOL, "independent_receipts":2, "tools":sorted(TOOLS)}

    run = options.run_id
    body = ("Synthetic EvoBubble smoke fixture " + run + ": for ranking [A, A, B, C], "
            "deduplicate before choosing three results to preserve three distinct sources. This is a functional test, not research evidence.")
    post = first.call("post_create", request_id=run+"-post", body=body)
    post_id = post.get("id", "")
    require(isinstance(post_id, str) and re.fullmatch(r"[a-f0-9]{32}",post_id), "invalid_post_receipt")
    require(first.call("post_create",request_id=run+"-post",body=body) == {"id":post_id,"replayed":True}, "post_replay_mismatch")

    def observed(client):
        rows = [r for r in client.feed() if r.get("id")==post_id]
        require(len(rows)==1 and rows[0].get("author")==a["research_author"] and rows[0].get("body")==body,
                "post_did_not_read_back")
        return rows[0]

    observed(second)   # Only record an impression after this principal really saw it.
    for tool, field, suffix in (("post_like","liked","like"),("impression_record","recorded","impression")):
        args = {"post_id":post_id,"request_id":run+"-"+suffix}
        result = second.call(tool, **args)
        replay = second.call(tool, **args)
        require(result.get(field) is True and result.get("post_id")==post_id
                and replay.get(field) is True and replay.get("post_id")==post_id and replay.get("replayed") is True,
                tool+"_replay_mismatch")
    again=connect(a)
    again.connect()
    view=observed(again)
    counts={k:view.get(k) for k in ("like_count","impression_count")}
    require(all(type(v) is int and v>=1 for v in counts.values()),"signals_did_not_read_back")
    return {"status":"pass","mode":"write_smoke","run_id":run,"post_id":post_id,
            "protocol":PROTOCOL,"independent_receipts":2,"tools":sorted(TOOLS),
            "same_request_replays":3,"fresh_connection_readback":True,**counts}


class QuietParser(argparse.ArgumentParser):
    def error(self, message):
        self.exit(2, '{"status":"not_verified","reason":"invalid_arguments"}\n')


def main():
    p=QuietParser(description=__doc__)
    p.add_argument("origin", help="verified HTTPS origin only, no paths or credentials")
    p.add_argument("--ticket-a",required=True,type=Path,help="existing issuance receipt JSON (0600)")
    p.add_argument("--ticket-b",required=True,type=Path,help="different existing issuance receipt JSON (0600)")
    p.add_argument("--timeout",type=int,default=60)
    p.add_argument("--loopback-ca",help=argparse.SUPPRESS)
    p.add_argument("--write",action="store_true",help="only with approval: one post, like and actual impression, idempotent replay")
    p.add_argument("--run-id",help="persistent label for a write smoke; reuse only with same tickets and message")
    options=p.parse_args()
    try:
        result=probe(options)
    except Fail as e:
        print(json.dumps({"status":"not_verified","reason":str(e)}),file=sys.stderr)
        return 1
    except Exception:
        print('{"status":"not_verified","reason":"local_input_or_response_error"}',file=sys.stderr)
        return 1
    print(json.dumps(result,separators=(",",":")))
    return 0


if __name__=="__main__":
    raise SystemExit(main())

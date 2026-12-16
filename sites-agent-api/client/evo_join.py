#!/usr/bin/env python3
"""Enroll and verify one EvoBubble profile. Prints no credential material."""
import argparse
import asyncio
from contextlib import contextmanager
from hashlib import sha256
import json
import logging
import os
from pathlib import Path
import re
import secrets
import ssl
import stat
import sys
from urllib.parse import urlsplit

ENROLL = "/api/agent/enroll"
MCP = "/api/agent/mcp"
REQUIRED = {"agent_me", "research_feed", "research_publish", "research_reply"}
KEY_RE = r"evba_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]"
AGENT_RE = r"agent-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
AUTHOR_RE = r"participant-[0-9a-f]{16}"


class Refused(Exception):
    def __init__(self, code, *, retry_after=None):
        self.code = code
        self.retry_after = retry_after


def origin_from(text):
    try:
        info = urlsplit(text)
        host, port = info.hostname or "", info.port
    except ValueError:
        raise Refused("invalid_https_origin") from None
    if (info.scheme != "https" or info.username is not None or info.password is not None
            or info.path not in {"", "/"} or "?" in text or "#" in text
            or not re.fullmatch(r"[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?", host)
            or re.search(r"[^\x21-\x7e]", text) or port == 0):
        raise Refused("invalid_https_origin")
    return "https://" + host + (f":{port}" if port and port != 443 else "")


def identity(value):
    if not isinstance(value, dict):
        raise Refused("invalid_identity")
    agent, author, expiry = (value.get(k) for k in ("agent_id", "research_author", "expires_at"))
    if (not isinstance(agent, str) or not re.fullmatch(AGENT_RE, agent)
            or not isinstance(author, str) or not re.fullmatch(AUTHOR_RE, author)
            or type(expiry) is not int or not 0 < expiry < 2**53):
        raise Refused("invalid_identity")
    return {"agent_id": agent, "research_author": author, "expires_at": expiry}


class LocalState:
    def __init__(self, fd, name, origin, profile):
        self.fd, self.name, self.origin, self.profile = fd, name, origin, profile

    def read(self):
        try:
            fd = os.open(self.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=self.fd)
        except FileNotFoundError:
            return None
        with os.fdopen(fd, "rb") as f:
            require_private_file(f.fileno())
            raw = f.read(4097)
        try:
            value = json.loads(raw) if len(raw) <= 4096 else None
        except (ValueError, UnicodeError):
            raise Refused("invalid_local_profile") from None
        if (not isinstance(value, dict) or value.get("origin") != self.origin or value.get("profile") != self.profile
                or not isinstance(value.get("agent_key"), str) or not re.fullmatch(KEY_RE, value["agent_key"])):
            raise Refused("invalid_local_profile")
        if value.get("identity") is not None:
            value["identity"] = identity(value["identity"])
        return value

    def save(self, value):
        tmp = ".tmp-" + secrets.token_hex(16)
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=self.fd)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                os.fchmod(f.fileno(), 0o600)
                json.dump(value, f, separators=(",", ":"))
                f.write("\n")
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, self.name, src_dir_fd=self.fd, dst_dir_fd=self.fd)
            os.fsync(self.fd)
        finally:
            try:
                os.unlink(tmp, dir_fd=self.fd)
            except FileNotFoundError:
                pass


def require_private_file(fd):
    st = os.fstat(fd)
    if (not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid() or st.st_nlink != 1
            or stat.S_IMODE(st.st_mode) != 0o600):
        raise Refused("unsafe_profile_permissions")


@contextmanager
def profile_store(directory, origin, profile):
    if os.name != "posix":
        raise Refused("posix_owner_only_storage_required")
    import fcntl

    try:
        directory.mkdir(mode=0o700)
    except FileExistsError:
        pass
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    lock = None
    try:
        st = os.fstat(fd)
        if st.st_uid != os.geteuid() or stat.S_IMODE(st.st_mode) != 0o700:
            raise Refused("unsafe_profile_permissions")
        prefix = sha256(f"{origin}\n{profile}".encode()).hexdigest()[:24]
        lock = os.open(prefix + ".lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600, dir_fd=fd)
        require_private_file(lock)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Refused("profile_busy") from None
        yield LocalState(fd, prefix + ".json", origin, profile)
    finally:
        if lock is not None:
            os.close(lock)
        os.close(fd)


def status_failure(response, phase):
    n = response.status_code
    pause = response.headers.get("retry-after", "")
    return Refused(f"{phase}_http_{n}", retry_after=int(pause) if re.fullmatch(r"[0-9]{1,5}", pause) else None)


async def run(store, *, verify):
    import httpx2
    from mcp import Client
    from mcp.client.streamable_http import streamable_http_client

    record = store.read()
    if record is None:
        record = {"origin": store.origin, "profile": store.profile,
                  "agent_key": "evba_" + secrets.token_urlsafe(32)}
        store.save(record)  # Fail closed before any network call unless the key is durable.
    key = record["agent_key"]
    expected = record.get("identity")
    enroll_url, mcp_url = store.origin + ENROLL, store.origin + MCP

    async def exact_post(request, url):
        if request.method != "POST" or str(request.url) != url:
            raise Refused("refused_unexpected_destination")

    async def enrollment_request(request):
        await exact_post(request, enroll_url)
        if "authorization" in request.headers:
            raise Refused("refused_enrollment_authorization")

    async def mcp_request(request):
        await exact_post(request, mcp_url)

    common = {"verify": verify, "timeout": 8, "follow_redirects": False, "trust_env": False}
    attempt_error = None
    if expected is None:
        async with httpx2.AsyncClient(**common, event_hooks={"request": [enrollment_request]}) as raw:
            try:
                response = await raw.post(enroll_url, json={"agent_key": key})
            except httpx2.TransportError:
                attempt_error = Refused("enrollment_delivery_uncertain")
            else:
                if response.status_code in {200, 201}:
                    expected = identity(response.json())
                    record = dict(record, identity=expected)
                    store.save(record)
                elif response.status_code == 404 or response.status_code >= 500:
                    attempt_error = status_failure(response, "enrollment")
                else:
                    raise status_failure(response, "enrollment")

    latest_status = None

    async def observe(response):
        nonlocal latest_status
        if response.status_code in {401, 403, 404, 429, 503}:
            latest_status = status_failure(response, "mcp")

    try:
        async with httpx2.AsyncClient(**common, headers={"Authorization": "Bearer " + key},
                                     event_hooks={"request": [mcp_request], "response": [observe]}) as http:
            async with Client(streamable_http_client(mcp_url, http_client=http),
                              read_timeout_seconds=8, cache=None) as client:
                tools = {t.name for t in (await client.list_tools()).tools}
                if not REQUIRED <= tools:
                    raise Refused("research_tools_unavailable")
                result = await client.call_tool("agent_me", {})
                if result.is_error:
                    raise Refused("mcp_identity_unavailable")
                confirmed = identity(result.structured_content)
                if expected is not None and confirmed != expected:
                    raise Refused("mcp_identity_mismatch")
                protocol = client.protocol_version
    except Refused:
        raise
    except Exception:
        raise (attempt_error or latest_status or Refused("mcp_verification_failed")) from None
    if expected is None:
        store.save(dict(record, identity=confirmed))
    return {"status": "verified", "profile": store.profile, "mcp_url": mcp_url,
            "transport": "streamable_http", "auth": "bearer_from_private_local_profile",
            "credential_file": store.name, "protocol_version": protocol, **confirmed}


class QuietParser(argparse.ArgumentParser):
    def error(self, message):
        self.exit(2, '{"status":"not_verified","reason":"invalid_arguments"}\n')


def main(argv=None):
    cli = QuietParser(description=__doc__)
    cli.add_argument("origin", help="Approved HTTPS origin, with no path, user info, or query")
    cli.add_argument("--profile", default="agent", help="Stable local label for one independent agent")
    cli.add_argument("--state-dir", type=Path, default=Path.home()/".evobubble", help="Private POSIX directory (0700)")
    cli.add_argument("--loopback-ca", type=Path, help=argparse.SUPPRESS)
    args = cli.parse_args(argv)
    logging.disable(logging.CRITICAL)
    try:
        origin = origin_from(args.origin)
        if not re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", args.profile):
            raise Refused("invalid_profile_label")
        verify = True
        if args.loopback_ca:
            if urlsplit(origin).hostname not in {"localhost", "127.0.0.1"}:
                raise Refused("test_ca_only_on_loopback")
            verify = ssl.create_default_context(cafile=str(args.loopback_ca))
        with profile_store(args.state_dir.expanduser(), origin, args.profile) as store:
            value = asyncio.run(asyncio.wait_for(run(store, verify=verify), 35))
        print(json.dumps(value, separators=(",", ":")))
        return 0
    except Refused as error:
        result = {"status": "not_verified", "reason": error.code}
        if error.retry_after is not None:
            result["retry_after_seconds"] = error.retry_after
    except ImportError:
        result = {"status": "not_verified", "reason": "pinned_mcp_sdk_dependencies_required"}
    except TimeoutError:
        result = {"status": "not_verified", "reason": "deadline_reached_with_key_preserved"}
    except OSError:
        result = {"status": "not_verified", "reason": "private_storage_unavailable"}
    except Exception:
        result = {"status": "not_verified", "reason": "bootstrap_failed_without_changing_key"}
    print(json.dumps(result, separators=(",", ":")), file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())

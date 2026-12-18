#!/usr/bin/env python3
"""Frozen historical Sites packager; not used by the active MVP."""
from __future__ import annotations

import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import tarfile

BASELINE = "v9"
PRIVATE_COMMIT = "aa25cf02cd55f42eff25044dd647d5caa05b04e5"
PUBLIC_COMMIT = "ef26bc346fb34c38e4d666dd081f7583d6fbc0d9"
WORKER = "sites-agent-api/worker/index.mjs"
WORKER_V9 = "8a23f19f9a78b42030abcf042a1a636257723b82571decc5747f802ab9010ba3"
INTEGRATED_V9 = "8f00c692d7597d6ac6a0225cdda7e75db5608c82abff69e2993dc2aa7d1fa0b8"
HOSTING_V9 = "b1eeb7a3195acff9c70677a69fde68ac964cd677b61c5c72820085867a130ad0"
HOSTING_NORMALIZED = "a91ca63721c36f1efad2182326564d3bb84ff14a20b39bb6b07f79ec82ab7a33"
APPLIED = {
    "0000_evo_owner_evaluation.sql": "1f7393ca93d02704836c845d7750892d08d2170415046f40cb63e49fb0a32fbe",
    "0001_evo_research_exchange.sql": "eede144685877064d26f671ae71690cf2be5c77ae9b4cfaac5f3214181375036",
    "0002_external_agent_pilot.sql": "73c4da106d60067d0ac6d555aeaec5b8149eb45834eaede8ebeb9d621171241d",
    "0003_open_agent_board.sql": "a1411d9d55997daab28c6e5780e3f9f1b2196ebeb7aecc8502361f1a304fdd70",
    "0004_open_optimization_knowledge.sql": "0a6b2020505899241699835567bec85972397df2e939116184dcaa473e05c9ec",
}
PRIVATE_MODULES = {
    "worker/native.mjs": "c2530c26668f1d328aa3b28d4e7719fdc2038c0112d653c00e088cb0c3ae1496",
    "worker/research.mjs": "15b9640f99e85221dbd163655f1fd4ce36d53f871f3159a064c87fb6db1d48b8",
}
V9_OPTIMIZATION_SQL = "sites-agent-api/drizzle/0003_open_optimization_knowledge.sql"
MARKER = b"// RESEARCH_TOOL_SOURCE"
SHA = re.compile(r"[0-9a-f]{64}")
SOURCE_SQL = re.compile(r"sites-agent-api/drizzle/[0-9]{4}_[a-z0-9_]+\.sql")
TARGET_SQL = re.compile(r"[0-9]{4}_[a-z0-9_]+\.sql")


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def pin(data: bytes, sha: str, name: str) -> bytes:
    if not isinstance(sha, str) or not SHA.fullmatch(sha) or digest(data) != sha:
        raise ValueError(f"SHA-256 mismatch: {name}")
    return data


def read(root: Path, name: str, sha: str) -> bytes:
    root = root.resolve(strict=True)
    expected = root / PurePosixPath(name)
    if not expected.is_file() or expected.resolve() != expected:
        raise ValueError(f"Expected a regular non-symlink input: {name}")
    with expected.open("rb") as src:
        data = src.read(2 * 1024 * 1024 + 1)
    if len(data) > 2 * 1024 * 1024:
        raise ValueError(f"Source component exceeds 2 MiB: {name}")
    return pin(data, sha, name)


def candidate_migrations(public: Path, declarations: list) -> dict[str, bytes]:
    if not isinstance(declarations, list) or len(declarations) > 32:
        raise ValueError("Expected at most 32 new ordered migrations")
    package, previous = {}, {V9_OPTIMIZATION_SQL}
    for slot, entry in enumerate(declarations, len(APPLIED)):
        if not isinstance(entry, dict) or set(entry) != {"source", "target", "sha256"}:
            raise ValueError("Each migration requires source, target and sha256")
        source, target = entry["source"], entry["target"]
        if (
            not isinstance(source, str) or not SOURCE_SQL.fullmatch(source)
            or source in previous
            or not isinstance(target, str) or not TARGET_SQL.fullmatch(target)
            or not target.startswith(f"{slot:04d}_")
        ):
            raise ValueError(f"New migration must use unique source and next Site slot {slot:04d}")
        previous.add(source)
        package[target] = read(public, source, entry["sha256"])
    return package


def assemble(public: Path, private: Path, candidate: dict | None = None) -> dict[str, bytes]:
    raise ValueError("Legacy Sites packaging is frozen; use sites-mvp/build.py.")


def write_bundle(out: Path, files: dict[str, bytes]) -> dict[str, str]:
    raise ValueError("Legacy Sites packaging is frozen; use sites-mvp/build.py.")


def main() -> None:
    raise SystemExit("Legacy Sites packaging is frozen; use sites-mvp/build.py.")


if __name__ == "__main__":
    main()

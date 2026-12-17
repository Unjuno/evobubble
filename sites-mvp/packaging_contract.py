"""Pinned input and deterministic archive contract for the supported Sites MVP.

This module never publishes or opens production data.
"""
from __future__ import annotations

import hashlib
import io
import os
from pathlib import Path, PurePosixPath
import re
import tarfile

HOSTING_V9 = "b1eeb7a3195acff9c70677a69fde68ac964cd677b61c5c72820085867a130ad0"

APPLIED = {
    "0000_evo_owner_evaluation.sql": "1f7393ca93d02704836c845d7750892d08d2170415046f40cb63e49fb0a32fbe",
    "0001_evo_research_exchange.sql": "eede144685877064d26f671ae71690cf2be5c77ae9b4cfaac5f3214181375036",
    "0002_external_agent_pilot.sql": "73c4da106d60067d0ac6d555aeaec5b8149eb45834eaede8ebeb9d621171241d",
    "0003_open_agent_board.sql": "a1411d9d55997daab28c6e5780e3f9f1b2196ebeb7aecc8502361f1a304fdd70",
    "0004_open_optimization_knowledge.sql": "0a6b2020505899241699835567bec85972397df2e939116184dcaa473e05c9ec",
}

SHA = re.compile(r"[0-9a-f]{64}")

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

def write_bundle(out: Path, files: dict[str, bytes]) -> dict[str, str]:
    # This archive contains operator-owned source plus the app's hosting manifest, not runtime data.
    out.mkdir(mode=0o700)
    dirs = sorted({str(p) for name in files for p in PurePosixPath(name).parents if str(p) != "."})
    for name in dirs:
        out.joinpath(name).mkdir(mode=0o700)
    for name, contents in sorted(files.items()):
        fd = os.open(out / name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "wb") as dst:
            dst.write(contents)
    archive_path = out / "evobubble-sites.tar"
    fd = os.open(archive_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "wb") as f, tarfile.open(fileobj=f, mode="w", format=tarfile.USTAR_FORMAT) as archive:
        for name in dirs:
            info = tarfile.TarInfo(name)
            info.type, info.mode, info.mtime = tarfile.DIRTYPE, 0o755, 0
            archive.addfile(info)
        for name, contents in sorted(files.items()):
            info = tarfile.TarInfo(name)
            info.size, info.mode, info.mtime = len(contents), 0o644, 0
            archive.addfile(info, io.BytesIO(contents))
    return {"archive_sha256": digest(archive_path.read_bytes()), "worker_sha256": digest(files["dist/server/index.js"])}

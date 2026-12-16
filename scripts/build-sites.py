#!/usr/bin/env python3
"""Assemble EvoBubble's headless Sites worker offline; never publish or read runtime data."""
from __future__ import annotations

import argparse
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
    if candidate is not None and (
        not isinstance(candidate, dict)
        or set(candidate) != {"worker_sha256", "assembled_sha256", "additional_migrations"}
    ):
        raise ValueError("Candidate lock must pin public and assembled worker and ordered migration mapping")
    worker = read(public, WORKER, (candidate or {}).get("worker_sha256", WORKER_V9))
    native, research = [read(private, name, sha) for name, sha in PRIVATE_MODULES.items()]
    if native.count(MARKER) != 1:
        raise ValueError("Owner research splice marker must occur exactly once")
    if re.search(rb"^import[ \t]", worker, re.M) or len(re.findall(rb"^export default ", worker, re.M)) != 1:
        raise ValueError("Expected the current self-contained public ESM module, with one default export")
    worker = (
        b"const EXTERNAL_AGENT_ROUTER=(()=>{\n"
        + re.sub(rb"^export default ", b"return ", worker, count=1, flags=re.M)
        + b"\n})();\n"
        + native.replace(MARKER, research, 1)
    )
    pin(worker, (candidate or {}).get("assembled_sha256", INTEGRATED_V9), "composed Worker")
    applied = {name: read(private, f"drizzle/{name}", digest) for name, digest in APPLIED.items()}
    sql = read(public, V9_OPTIMIZATION_SQL, APPLIED["0004_open_optimization_knowledge.sql"])
    if sql != applied["0004_open_optimization_knowledge.sql"]:
        raise ValueError("Current public optimization migration and applied Site version differ")
    additions = candidate_migrations(public, candidate["additional_migrations"]) if candidate else {}
    manifest = json.loads(read(private, ".openai/hosting.json", HOSTING_V9))
    formatted = (json.dumps(manifest, indent=2, ensure_ascii=False) + "\n").encode()
    pin(formatted, HOSTING_NORMALIZED, "normalized Site hosting manifest")
    files = {"dist/server/index.js": worker, "dist/.openai/hosting.json": formatted}
    # Retain both migration locations used in the accepted Sites v9 upload.
    for name, content in (applied | additions).items():
        for prefix in ("dist/drizzle", "dist/.openai/drizzle"):
            files[f"{prefix}/{name}"] = content
    return files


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


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--public-source", type=Path, default=Path(__file__).resolve().parents[1])
    p.add_argument("--private-site-source", type=Path, required=True)
    p.add_argument("--output-dir", type=Path, required=True, help="Must be a fresh child of an existing directory")
    p.add_argument("--candidate-lock", type=Path, help="Use only for an explicitly reviewed offline port candidate")
    options = p.parse_args()
    try:
        candidate = json.loads(options.candidate_lock.read_text(encoding="utf-8")) if options.candidate_lock else None
        if options.candidate_lock is not None and candidate is None:
            raise ValueError("Candidate lock must be a JSON object")
        files = assemble(options.public_source, options.private_site_source, candidate)
        receipt = write_bundle(options.output_dir, files)
        print(json.dumps({
            "mode": "local-candidate" if candidate else BASELINE,
            "public_baseline": PUBLIC_COMMIT,
            "private_baseline": PRIVATE_COMMIT,
            "applied_migrations": len(APPLIED),
            "new_migrations": len((candidate or {}).get("additional_migrations", [])),
            **receipt,
        }, sort_keys=True))
    except (OSError, ValueError) as error:
        p.exit(2, f"Build refused: {error}\n")


if __name__ == "__main__":
    main()

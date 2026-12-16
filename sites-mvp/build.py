#!/usr/bin/env python3
"""Build a deterministic headless EvoBubble MVP Worker without deploying it."""
from __future__ import annotations
import argparse
import importlib.util
import json
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parent
MODS = {
 "ticket-auth.mjs": ("mvpAuth",),
 "post-feed.mjs": ("MVP_POST_FEED_TOOLS","prepareMvpPostFeed","finishMvpPostFeed"),
 "signals.mjs": ("SIGNAL_TOOLS","SIGNAL_NAMES","parseSignal","signalStatements","signalResult"),
 "rank.mjs": ("rankFeed",),
 "reply-write.mjs": ("REPLY_CREATE_TOOL","prepareReplyCreate","finishReplyCreate"),
 "reply-read.mjs": ("REPLY_LIST_TOOL","prepareReplyList","finishReplyList"),
}
MIGRATIONS = {
 "0000_mvp_ticket_auth.sql": "0005_mvp_ticket_auth.sql",
 "0001_mvp_posts.sql": "0006_mvp_posts.sql",
 "0002_mvp_signals.sql": "0007_mvp_signals.sql",
 "0003_mvp_replies.sql": "0008_mvp_replies.sql",
}
SPEC=importlib.util.spec_from_file_location("sites_baseline",ROOT.parent/"scripts"/"build-sites.py")
baseline=importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(baseline)


def components():
    with (ROOT/"components.lock.json").open(encoding="utf8") as file:
        lock=json.load(file)
    expected={"worker/"+n for n in [*MODS,"entry.mjs"]}|{"drizzle/"+n for n in MIGRATIONS}
    if set(lock)!=expected:
        raise ValueError("Unexpected MVP baseline lock file listing")
    return {n:baseline.read(ROOT,n,pin["sha256"]) for n,pin in sorted(lock.items())}


def assemble_worker(files):
    parts=[]
    for i,(name,names) in enumerate(MODS.items()):
        code=files["worker/"+name].decode()
        code=re.sub(r"^export\s+\{[^{}\n]+\};?\s*$","",code,flags=re.M)
        code=re.sub(r"^export (?=(?:async )?(?:function|const|class) )","",code,flags=re.M)
        if re.search(r"^(?:import|export)\b",code,re.M):
            raise ValueError(f"Unexpected ESM dependency in {name}")
        exports=",".join(names)
        parts.append(f"const __mvp_module_{i}=(()=>{{\n{code}\nreturn {{{exports}}};\n}})();\n"
                     f"const {{{exports}}}=__mvp_module_{i};\n")
    entry=files["worker/entry.mjs"].decode()
    expected_imports=set(MODS)
    imports=set(re.findall(r"^import \{ [^\n{}]+ \} from '\./([^'\n]+)';$",entry,re.M))
    if imports!=expected_imports:
        raise ValueError("Entry imports do not match pinned MVP components")
    entry=re.sub(r"^import \{ [^\n{}]+ \} from '\./[^'\n]+';\n","",entry,flags=re.M)
    if re.search(r"^import\b",entry,re.M) or len(re.findall(r"^export default ",entry,re.M))!=1:
        raise ValueError("Expected one deployable Worker entry export")
    return ("".join(parts)+entry).encode()


def assemble(private,files):
    manifest=json.loads(baseline.read(private,".openai/hosting.json",baseline.HOSTING_V9))
    if set(manifest)!={"project_id","capabilities","d1"} or not manifest["project_id"] or manifest["d1"]!="DB":
        raise ValueError("Unexpected Sites project or database binding")
    # Existing Sites project, database and sharing policy are outside this package.
    # Native ChatGPT plugin discovery is intentionally absent in the MVP.
    manifest.pop("capabilities")
    installed={n:baseline.read(private,"drizzle/"+n,sha) for n,sha in baseline.APPLIED.items()}
    additions={target:files["drizzle/"+source] for source,target in MIGRATIONS.items()}
    bundle={"dist/server/index.js":assemble_worker(files),
            "dist/.openai/hosting.json":(json.dumps(manifest,indent=2)+"\n").encode()}
    for name,raw in (installed|additions).items():
        for prefix in ("dist/drizzle","dist/.openai/drizzle"):
            bundle[prefix+"/"+name]=raw
    return bundle


def main():
    p=argparse.ArgumentParser(description=__doc__)
    group=p.add_mutually_exclusive_group(required=True)
    group.add_argument("--worker-only",action="store_true",help="Build the same Worker for synthetic tests; no private Site source required")
    group.add_argument("--private-site-source",type=Path,help="Authorized export or checkout of exact private v9 source")
    p.add_argument("--output-dir",type=Path,required=True,help="Fresh child of an existing directory")
    a=p.parse_args()
    try:
        pinned=components()
        files={"dist/server/index.js":assemble_worker(pinned)} if a.worker_only else assemble(a.private_site_source,pinned)
        receipt=baseline.write_bundle(a.output_dir,files)
        print(json.dumps({**receipt,"scope":"worker-only" if a.worker_only else "offline-package-not-deployed",
            "mapped_additive_migrations":MIGRATIONS,
            "historical_migrations_included":0 if a.worker_only else len(baseline.APPLIED)},sort_keys=True))
    except (OSError,ValueError) as exc:
        p.exit(2,f"Build refused: {exc}\n")


if __name__=="__main__":
    main()

#!/usr/bin/env python3
"""Build a deterministic EvoBubble Worker without deploying it."""
from __future__ import annotations
import argparse
import importlib.util
import json
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parent
MODS = {
 "capacity.mjs": ("MVP_CAPACITY",),
 "ticket-auth.mjs": ("mvpAuth",),
 "post-feed.mjs": ("MVP_POST_FEED_TOOLS","prepareMvpPostFeed","finishMvpPostFeed"),
 "signals.mjs": ("SIGNAL_TOOLS","SIGNAL_NAMES","parseSignal","signalStatements","signalResult"),
 "rank.mjs": ("rankFeed",),
 "reply-write.mjs": ("REPLY_CREATE_TOOL","prepareReplyCreate","finishReplyCreate"),
 "reply-read.mjs": ("REPLY_LIST_TOOL","prepareReplyList","finishReplyList"),
 "task-agent.mjs": ("TASK_AGENT_TOOLS","prepareTaskAgent","finishTaskAgent"),
 "task-http.mjs": ("serveTaskHttp",),
 "task-ui.mjs": ("serveTaskUi",),
 "swarm-detector.mjs": ("detectSwarmCandidates","MVP_SWARM_LIMITS","detectSwarmFromSpans","collectSwarmReplyCounts","detectSwarmReplyCounts"),
 "swarm-scan.mjs": ("hasSwarmScan","advanceSwarmScan","readSwarmReplyCounts","swarmReplyCountsState"),
 "swarm-continuity.mjs": ("planSwarmContinuity",),
 "swarm-registry-scan.mjs": ("registryScanAvailable","advanceRegistryScan","readRelatedSwarmRegistry","completeRegistryFence"),
 "swarm-observer.mjs": ("observeOrdinaryReply","observePendingSwarm"),
}
# This dependency allow-list and the module order above keep the Worker deterministic.
PRIVATE_DEPS = {"capacity.mjs","swarm-detector.mjs","swarm-continuity.mjs","swarm-scan.mjs","swarm-registry-scan.mjs"}
COMPONENT_DEPS = {
    name: {"capacity.mjs"} for name in (
        "task-http.mjs","swarm-detector.mjs","swarm-continuity.mjs","post-feed.mjs","rank.mjs"
    )
}
COMPONENT_DEPS["swarm-scan.mjs"] = {"swarm-detector.mjs"}
COMPONENT_DEPS["swarm-observer.mjs"] = {"swarm-detector.mjs","swarm-continuity.mjs","swarm-scan.mjs","swarm-registry-scan.mjs"}
IMPORT = re.compile(r"^import \{ ([^\n{}]+) \} from '\./([^'\n]+)';$",re.M)

MIGRATIONS = {
 "0000_mvp_ticket_auth.sql": "0005_mvp_ticket_auth.sql",
 "0001_mvp_posts.sql": "0006_mvp_posts.sql",
 "0002_mvp_signals.sql": "0007_mvp_signals.sql",
 "0003_mvp_replies.sql": "0008_mvp_replies.sql",
 "0004_swarms.sql": "0009_swarms.sql",
 "0005_tasks.sql": "0010_tasks.sql",
 "0006_swarm_ticks.sql": "0011_swarm_ticks.sql",
 "0007_swarm_provenance.sql": "0012_swarm_provenance.sql",
 "0008_task_reply_corrections.sql": "0018_task_reply_corrections.sql",
 "0009_task_reply_page_index.sql": "0014_task_reply_page_index.sql",
 "0010_swarm_scan.sql": "0015_swarm_scan.sql",
 "0011_swarm_registry_scan.sql": "0016_swarm_registry_scan.sql",
 "0012_retire_quota_counters.sql": "0017_retire_quota_counters.sql",
 "0013_swarm_reply_counts.sql": "0019_swarm_reply_counts.sql",
 "0014_capacity_pilot.sql": "0020_capacity_pilot.sql",
}
SPEC=importlib.util.spec_from_file_location("sites_packaging_contract",ROOT/"packaging_contract.py")
contract=importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(contract)


def components():
    with (ROOT/"components.lock.json").open(encoding="utf8") as file:
        lock=json.load(file)
    expected={"worker/"+n for n in [*MODS,"entry.mjs","swarm-registry.mjs"]}|{"drizzle/"+n for n in MIGRATIONS}
    if set(lock)!=expected:
        raise ValueError("Unexpected MVP baseline lock file listing")
    return {n:contract.read(ROOT,n,pin["sha256"]) for n,pin in sorted(lock.items())}


# These worker modules intentionally import only the detector APIs they call.
# Every named import remains pinned to an exact ordered tuple.
IMPORT_SUBSETS = {
    ("swarm-scan.mjs", "swarm-detector.mjs"): ("collectSwarmReplyCounts",),
    ("swarm-observer.mjs", "swarm-detector.mjs"): ("MVP_SWARM_LIMITS", "collectSwarmReplyCounts", "detectSwarmReplyCounts"),
}


def strip_imports(code, expected, source):
    imports = IMPORT.findall(code)
    if (len(imports) != len(expected) or {name for _,name in imports} != expected or
        any(tuple(part.strip() for part in names.split(",")) != IMPORT_SUBSETS.get((source, name), MODS[name])
            for names,name in imports)):
        raise ValueError(f"Unexpected MVP component imports in {source}")
    return IMPORT.sub("",code)


def assemble_worker(files):
    parts=[]
    for i,(name,names) in enumerate(MODS.items()):
        deps=COMPONENT_DEPS.get(name,set())
        code=strip_imports(files["worker/"+name].decode(),deps,name)
        code=re.sub(r"^export\s+\{[^{}\n]+\};?\s*$","",code,flags=re.M)
        code=re.sub(r"^export (?=(?:async )?(?:function|const|class) )","",code,flags=re.M)
        if re.search(r"^(?:import|export)\b",code,re.M):
            raise ValueError(f"Unexpected ESM dependency in {name}")
        exports=",".join(names)
        parts.append(f"const __mvp_module_{i}=(()=>{{\n{code}\nreturn {{{exports}}};\n}})();\n"
                     f"const {{{exports}}}=__mvp_module_{i};\n")
    entry=files["worker/entry.mjs"].decode()
    entry=strip_imports(entry,set(MODS)-PRIVATE_DEPS,"entry.mjs")
    if re.search(r"^import\b",entry,re.M) or len(re.findall(r"^export default ",entry,re.M))!=1:
        raise ValueError("Expected one deployable Worker entry export")
    return ("".join(parts)+entry).encode()


def standalone(files):
    """Fresh database only. No host identity, inherited data or detector endpoint."""
    return {
        "dist/server/index.js": assemble_worker(files),
        "operator/swarm-registry.mjs": files["worker/swarm-registry.mjs"],
        "operator/capacity.mjs": files["worker/capacity.mjs"],
        **{"dist/drizzle/"+name: files["drizzle/"+name] for name in MIGRATIONS},
    }


def assemble(private,files):
    manifest=json.loads(contract.read(private,".openai/hosting.json",contract.HOSTING_V9))
    if set(manifest)!={"project_id","capabilities","d1"} or not manifest["project_id"] or manifest["d1"]!="DB":
        raise ValueError("Unexpected Sites project or database binding")
    # Existing Sites project, database and sharing policy are outside this package.
    # Native ChatGPT plugin discovery is intentionally absent in the MVP.
    manifest.pop("capabilities")
    installed={n:contract.read(private,"drizzle/"+n,sha) for n,sha in contract.APPLIED.items()}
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
    group.add_argument("--standalone",action="store_true",help="New empty database: Worker, ordered MVP migrations and private registry library; no Site identity")
    group.add_argument("--worker-only",action="store_true",help="Build the same Worker for synthetic tests; no private Site source required")
    group.add_argument("--private-site-source",type=Path,help="Authorized export or checkout of exact private v9 source")
    p.add_argument("--output-dir",type=Path,required=True,help="Fresh child of an existing directory")
    a=p.parse_args()
    try:
        pinned=components()
        if a.standalone:
            files,scope=standalone(pinned),"standalone-no-project"
        elif a.worker_only:
            files,scope={"dist/server/index.js":assemble_worker(pinned)},"worker-only"
        else:
            files,scope=assemble(a.private_site_source,pinned),"offline-package-not-deployed"
        receipt=contract.write_bundle(a.output_dir,files)
        print(json.dumps({**receipt,"scope":scope,
            "mapped_additive_migrations":{n:n for n in MIGRATIONS} if a.standalone else MIGRATIONS,
            "historical_migrations_included":len(contract.APPLIED) if a.private_site_source else 0},sort_keys=True))
    except (OSError,ValueError) as exc:
        p.exit(2,f"Build refused: {exc}\n")


if __name__=="__main__":
    main()

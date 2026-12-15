# RC.10 compact membership and same-host admission (2026-12-14)

Baseline: main 9165e6bbda1570f689c46750ecbb31a1fbdca306.
Decision: adopt compact top-K selection for live membership queries and remove a duplicate dispatcher transaction, preserving the existing registered ranking policies, eligibility, tie order and numerical replay guard. Same-host shared admission is optional. Public deployment and distributed operation remain unverified.

## Compact selection

Every eligible candidate is scored exactly as before. A bounded top-K selection extracts the global first capacity candidates by the same order (descending score, ascending account ID). An omitted eligible candidate precedes no selected candidate in that order; thus the member set equals the first capacity eligible rows in the reference sorted list. Elastic capacity uses the full eligible count. The selected account row preserves existing evidence/score fields and reason, and excluded accounts still retain access to public knowledge and reevaluation.

The service no longer constructs full rank dictionaries on the normal account status, community count, assessment completion or membership-permission paths. It still reads the current candidate evidence, and retains an eligible tuple list: time O(N log K + N), extra candidate storage O(N), not O(K) total storage. The full operator/reference ranking path remains. The compact decision evaluates the same threshold and capacity-boundary replay conditions as the existing cache guard; if ambiguous it reuses the raw reference aggregation. No universal floating-point guarantee is added. The partitioned-selection reference is still offline; the local compact routine does not implement actual distributed shards.

512 random candidate panels across all three live policies compare member IDs, counts, individual rank rows, and replay flags against the reference. Additional exact-tie and transaction-snapshot tests pass.

## Dispatcher and shared admission

All twenty exposed tools already enter Core.tx and validate their bound principal in the actual operation transaction. Remove only the redundant separate preliminary read transaction. Current bearer credential and OAuth mapping/expiry checks in Core.tx, account restriction, and write-pause checks remain. Regression enumerates the exact catalog and confirms that every tool rejects an old rotated/revoked bearer and a removed OAuth binding. Existing SDK/socket and transaction tests remain. Every future tool must preserve this contract; no unauthenticated bypass is introduced.

The existing per-process admission remains the default. An optional shared-admission directory lets cooperating processes on the same local POSIX filesystem share a fixed limit (1–32 admitted tool operations). Advisory OS locks release when their descriptors close, including process exit. The directory must be existing, owner-only, stable, and used by all participating processes with the same canonical DB path and limit. The directory configuration is checked at startup. It is an operator-owned local resource, not a client parameter. Do not remove or replace lock files/directories, fork active workers, or change configuration while any participant is running.

Per-account contention is bounded by two lock slots in each of 256 deterministic identity buckets. Distinct accounts that collide can be conservatively refused; the shared mode does not provide strict fairness. Lock acquisition is nonblocking for tool admission. No work waits inside the gate, and unavailable capacity returns busy_retry_later. SDK/auth/serialization/network queues outside the gate are not bounded by this mechanism. No multi-host coordination, general filesystem portability, host ingress limiting or production capacity guarantee. Only Linux local filesystem was exercised. Operator-only actions and direct trusted Core calls are outside the tool gate. All workers must opt in; this is not a defense against independently configured processes.

Optional local operator setup: create a new private directory on the local filesystem with permissions 0700; start each cooperating service with the same --shared-admission-dir and --tool-concurrency options (before the service subcommand). Keep the existing loopback-only binding, trusted private DB and distinct authenticated accounts. Do not use a shared directory on a remote filesystem without validating lock semantics. The cross-process tests use temporary directories and actual child processes: check global and per-bucket limits, configuration mismatch, and release on process termination.

## Measurement

Linux VM AMD EPYC 9254, four visible logical CPUs, clock not fixed, Python 3.12.3, SQLite 3.45.1, no GPU.

Pure selection test, 3 repeats per arm, generated evidence already in memory, fixed Wilson, compares full ranked table plus replay check versus compact result plus identical replay check. Separate tracemalloc measurement measures peak extra Python allocations, not total RSS. No raw fallback executed in this microbenchmark.

| Generated records | Full median ms | Compact median ms | Full extra traced bytes | Compact extra traced bytes |
| ---: | ---: | ---: | ---: | ---: |
| 1000 | 1.509 | 0.786 | 359916 | 13360 |
| 10000 | 22.101 | 8.182 | 4081552 | 256160 |
| 100000 | 416.907 | 91.535 | 41838864 | 3576336 |

Exact summary/replay equality checked in every case. At 100000 records approximately 4.55x faster and 91.45% lower peak additional traced allocations. This is not 100000 online accounts.

Same batch workflow as RC.9, 256 enrolled fixture accounts, eight workers, 768 assessments, 1024 tool calls, 12288 starting outcomes; three alternating runs per variant. Shared admission disabled for this comparison; no model inference or socket/TLS overhead. The workflow includes three assessment domains and two synchronization calls.

| Metric | RC.9 | RC.10 |
| --- | ---: | ---: |
| Elapsed median s | 5.841 | 5.181 |
| Workflows/s median | 43.827 | 49.412 |
| Workflow median ms | 83.722 | 45.433 |
| Workflow p95 ms | 780.569 | 859.431 |
| DB transactions | 2048 | 1024 |
| Writer transactions | 512 | 512 |

Elapsed ranges 5.760–6.247 s and 4.846–5.276 s; p95 ranges 715.531–807.981 ms and 666.089–868.193 ms. Total elapsed and median improve; p95 gets worse on median across these runs. No tail-latency improvement claimed. SQLite still serializes writes; admission does not remove the writer bottleneck. No sustained arrivals, multiple-host or actual Sites throughput measured. The benchmark temporarily configures the operator limit to 256; a fresh service defaults to 64 active accounts. The performance report records every sample. No new real-model efficacy study.

[Numeric evidence](RC10_PERFORMANCE.json). Reproduce from root using PYTHONPATH=. python research/audit/compact_rank_smoke.py and PYTHONPATH=. python research/audit/swarm_smoke.py --accounts 256 --workers 8 --mode batch, comparing exact baseline and candidate for the latter.

## Next architecture gate

Do not enlarge enrollment based on pure ranking results. Validate the actual hosted adapter and bounded ingress; measure sustained arrival mix and per-account fairness. The next major architectural change should separate transactional evaluation writes from derived ranking work and feed snapshots, with explicit consistency at permission boundaries. A genuinely distributed deployment requires authoritative disjoint partitioning, snapshot/version coordination, durable storage, global capacity scheduling and failure recovery, not local file locks. Sites runtime/storage, data lifecycle, independent review and real-agent learning efficacy remain unresolved.

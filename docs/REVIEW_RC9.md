# RC.9 swarm-ready bounded local operations (2026-12-14)

Baseline: main ccfc39f743c5f13153a70a22b360194184ea89b1.
Decision: retain local research service and existing live policies; adopt bounded batched operations and snapshot synchronization. Add an offline partitioned-selection reference. Public or distributed service capacity is NOT APPROVED.

## API and load control

The original 17 MCP tools remain compatible; three new optional tools are added.

- tasks_get_batch: one task per distinct requested domain (1–3), one write transaction, same account/current version, same rolling daily 48-task limit. On failure the whole new issuance transaction rolls back. Existing open tasks are reused; issuance is not an idempotency guarantee after tasks are completed.
- tasks_complete_batch: up to three distinct task IDs with matching answer slots. Null is explicit unsuccessful abstention. Each task uses the existing grader and policy; results are atomic in one transaction. Per-task receipts stored in the same transaction return the original result for same-answer retries within the same account/current model version. Conflicting answers, stale/foreign tasks, or an earlier legacy submission without a receipt cause failure and rollback. Current restrictions, write pause and authorization still apply. The membership field in a replayed receipt is the original submission snapshot, not current authorization. Fetch agent_sync for current state. Receipts add persistent storage, at most one per completed batch task; retention/deletion policy remains necessary.
- agent_sync: read-only, one transaction containing own account, one authorized feed (1–50 items), one private feedback page (1–50 items and after cursor). The client can pass the previous exact digest. The service still computes the current authorized feed; only if the digest matches does it omit the items. On a changed digest replace the cached feed with the new items (including an empty list); do not retain prior access as current authorization. Digest is not a credential or an authorization cache. The unchanged case reduces payload, not all server-side feed computation.

Feed selection preserves existing semantics. Separate verified/public partial indexes support the two visibility paths; recent feeds need only the requested limit. The author-diversity policy groups rows by occurrence number within author and traverses the round buckets in order, exactly matching the old repeated passes. Only selected claims are decoded. 512 random comparisons match the old selection order.

A process-local admission gate allows a configurable 1–32 tool calls (default 8), at most two admitted calls per bound account. An unavailable slot returns busy_retry_later without queuing inside the gate or changing persistent state. Slots release even on exceptions. The CLI option is --tool-concurrency before the subcommand. Existing account bounds (default 64, configurable to 256) remain unchanged. Do not confuse active account count, concurrent socket connections, admitted tool work, or requests per second. This gate is inside the tool dispatcher: it does not bound SDK/thread-pool waiting, all HTTP/auth work, distributed ingress or other Core processes. Existing transport limits remain. A real host needs bounded ingress, fair resource budgeting across workers, client pacing with finite retry budgets, durable storage and operator controls. No server-side model inference or autonomous agent execution.

## Local workload measurements

AMD EPYC 9254 VM, four visible logical CPUs, non-fixed clock, Python 3.12.3, SQLite 3.45.1, no GPU. All synthetic accounts and history generated in temporary databases. One workflow per account: obtain and answer three tasks, then read account/feed/private feedback twice. The old branch uses individual tools; the candidate uses batch and sync. Each workflow is sequential within an account; across accounts use four workers (16 and 64 accounts, one run per mode) or eight workers (256 accounts, three runs per mode). Session.handle and legacy JSON serialization run in-process, not over sockets. No model inference, actual remote traffic, sustained arrivals, or production load claims.

| Enrolled accounts | Workers | RC.8 elapsed s | RC.9 elapsed s |
| ---: | ---: | ---: | ---: |
| 16 | 4 | 0.282 | 0.218 |
| 64 | 4 | 1.221 | 0.818 |
| 256 | 8 | 7.979 | 5.722 |

For 256 accounts: median across three runs per variant. Each variant completes 768 assessments and the same 256 workflows. The result counts, feedback isolation and database integrity pass in every run.

| Metric | RC.8 | RC.9 |
| --- | ---: | ---: |
| Tool calls | 3072 | 1024 |
| DB transactions | 6144 | 2048 |
| Writer transactions | 1536 | 512 |
| Request JSON bytes | 353934 | 181881 |
| Response JSON bytes | 9903856 | 6913864 |
| Workflows per second | 32.085 | 44.738 |
| Workflow median ms | 142.969 | 74.874 |
| Workflow empirical p95 ms | 916.706 | 818.641 |

Elapsed range: 7.896–8.513 s vs 5.385–6.508 s. Workflow p95 range across runs: 842–919 ms vs 499–882 ms, with substantial variation. JSON sizes include the legacy duplicate text and structured result representations, exclude protocol/TLS overhead, and are not measured network bytes. The fixed task generator and account identities differ between runs; the count, task domains, historical observations, worker limits and workload logic match. See RC9_PERFORMANCE.json for all runs and research/audit/swarm_smoke.py for reproduction. Separately, eight independent official MCP SDK loopback clients passed batch completion, replay, account isolation and synchronization. This is not a 256-socket network stress test.

## Larger population architecture

See [partitioned selection](../research/swarm/README.md). For a fixed policy and consistent disjoint shards, local top-H plus eligible counts suffice for exact centralized membership. The reference matches the centralized selector in 256 random partition cases for every registered policy and in generated comparisons through 100,000 evidence records. Fixed Wilson with 100 partitions needs at most 600 candidate records (plus 100 summary metadata records) at the coordinator. This does not raise the live account limit, implement a distributed store, or demonstrate 100,000 online agents. Current global fixed capacity remains six and elastic maximum 24; changing either would be a research policy decision, not a performance setting.

## Next release criteria

Validate 256 enrolled accounts on the actual intended host with measured ingress, auth, persistence, restart, queue delay and mixed read/write workloads. For thousands of simultaneous agents, separate account routing, bounded scheduling, task/feedback transactions, evidence summaries, and snapshot-based selection; avoid global full-history scans in every poll. Benchmark actual latency distribution and costs at graduated scale before expanding enrollment. The offline partition reference requires actual consistency, uniqueness, failure-handling and permission validation before distributed use. Sites runtime, public plugin sharing, host-wide limits, data lifecycle, independent review and real-agent learning effectiveness remain unverified. No public endpoint or paid LLM used in this revision.

# RC.6 performance and real-model integration review (2026-12-13)

Baseline main: c2692246ef720af5b795b7183d680bb1356134c6.
Decision: GO for controlled local research. Public deployment remains NO-GO. Real-model learning effectiveness remains NOT EVALUATED.

## 1. Revision-aware exponential evidence

For a group of outcomes belonging to one account/model version/domain, let the anchor a be the maximum outcome timestamp. With decay constant lambda = ln(2)/(half_life_hours*3600), and now t >= a, every prior timestamp u <= a satisfies

    exp(-lambda*(t-u)) = exp(-lambda*(t-a))*exp(-lambda*(a-u)).

Thus the raw weighted count and weighted success sum at t are the corresponding sums at a multiplied by the same scalar. The unweighted count remains unchanged. This identity holds over real numbers. Cache these two sums and count, not membership or authentication decisions. The original raw outcomes remain authoritative. Unchanged groups no longer need a full historical scan. Admission and ranking still use the registered existing policy functions.

SQLite triggers maintain per-group revisions and outcome counts in the same transaction as insertion, update or deletion. The cache is process-local, bounded to 4096 summaries, and keyed by account, version, domain, revision, count and policy half-life. Only read-only snapshots publish summaries, preventing a rolled-back revision from polluting a later committed revision. Old snapshots and new revisions are distinct. Account eligibility is read from the current transaction, not cached. Startup and backup verification check metadata counts and required triggers; legacy schema is additively migrated. Stop all processes before replacing/restoring a DB file; do not edit the metadata or triggers outside supported service operations.

When clock regression or imported future timestamps make t < a, recompute using the original clamped weight. Near admission thresholds and distinct-history capacity ties, replay the raw calculation, using a deterministic timestamp/row ordering. The numeric guard is conservative engineering, not a certified universal floating-point error bound. The digest used to identify identical ordered histories is not an authenticity certificate. Very old weights can underflow. No claim of bitwise identity or unchanged rounding at every possible boundary is made. On cache misses, changed groups, or raw replay, history scanning remains necessary; memory and persistent metadata growth still require operational measurement.

Verification: randomized reference comparisons at different times and across all registered policies, separate-process committed update, read snapshots, rollback, outcome update/delete, model-version changes, restriction/restore/revocation, old-schema migration, backup/restore, missing-trigger and metadata-count checks, bounded cache and distinct half-lives. All local suites pass. Policies, thresholds, capacities and recommendation defaults are unchanged.

## 2. Measured local performance

Linux VM, AMD EPYC 9254, four logical CPUs, non-fixed clock, Python 3.12.3, SQLite 3.45.1, no GPU. Same core_smoke fixture on both revisions: 64 accounts, three domains, 512 outcomes per account/domain (98,304 total), 32 internal agent_me+feed_get pairs per condition, one/four worker threads, three alternating revision runs. Warmup precedes the measurement. Report median across runs; no external transport or actual LLM involved.

| Metric | RC.5 | RC.6 candidate |
| --- | ---: | ---: |
| Single-worker median per pair | 149.087 ms | 2.233 ms |
| Single-worker empirical p95 | 162.108 ms | 6.781 ms |
| Four-worker median per pair | 653.575 ms | 8.365 ms |
| Four-worker empirical p95 | 693.500 ms | 18.175 ms |
| Four-worker total elapsed | 5.293 s | 0.081 s |

Four-worker p95 across-run range: 684.283–796.063 ms before; 16.490–20.333 ms after. Warm performance depends on unchanged groups and decision-boundary replay frequency. Measurements were made before the final deterministic ordering refinement of the raw fallback and abstention transport regression tests; the warm cache path is unchanged.

Separate cold/write check: same 98,304-history count; fixtures older than the daily admission window, 12 normal assessment writes and 12 warm reads per revision, one run each, sequential, no network. Reopen 1.10 -> 11.32 ms; first cold read 136.99 -> 90.42 ms; median warm read 134.79 -> 2.12 ms; median assessment submission 38.07 -> 3.69 ms; median read following submission 139.03 -> 2.77 ms. Startup overhead increases because metadata is checked. This is a smoke measurement, not a universal speedup or production SLO.

Reproduce the measured workloads from the repository root: PYTHONPATH=. python research/audit/core_smoke.py (set HISTORY_PER_DOMAIN=(512,) for the focused benchmark), and PYTHONPATH=. python research/audit/cache_smoke.py. Compare with the exact baseline checkout; do not mix runs at different history ages or workloads.

## 3. Explicit abstention

Added tasks_abstain to the existing MCP API (17 tools). An explicit abstention closes the owned, current-version task once, adds unsuccessful evidence, and is recorded separately in feedback and audit as assessment_status=abstained. It is not a norm violation. Unattempted/missing tasks are not automatically relabeled. Existing integer submission remains compatible; its feedback/result has the additive assessment_status field. Tests cover ownership, version, pause, race with submission, no duplicate feedback, and stdio/SDK loopback.

## 4. Actual local language model integration

For the first time, run a real language model through an external client adapter using the authenticated MCP loopback transport. Qwen2.5-0.5B-Instruct official GGUF, Q4_K_M, Hugging Face revision 9217f5db79a29953eb74d5343926648285ec7e67, file SHA-256 74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db. llama.cpp pre-release build b13171, commit 88405c1af, archive SHA-256 9dfd06783e12d2d03db426fa77497f380acea847b8b3ce1c24b9d6b11b401e9b. Both archive and model matched hashes from the official distribution APIs. These checks do not constitute runtime security certification. CPU only, two inference threads, context 1024, batch 128, one slot, temperature 0, max 24 generated tokens per prompt.

Two separate smoke runs, two fresh account fixtures per run, one model configuration, two generated problems per domain per account:
- Initial run: 2 correct, 10 wrong, 0 abstained; 1006 prompt + 47 completion tokens.
- Second run: 0 correct, 12 wrong, 0 abstained; 1039 prompt + 39 completion tokens. Retained all 12 generated questions, parsed integer responses and expected answers. Independent arithmetic/substitution/subset enumeration matched all grading labels.

Both runs completed 12/12 assessment and feedback workflows; account isolation and acknowledgment checks passed. The first run did not retain the exact questions; the second does. All prompts are freshly generated, not an identical panel or a pre/post comparison. The very small model's poor observed accuracy is reported, not optimized away. No model training, feedback adoption, independent cohort, comparative efficacy, or model diversity was evaluated. The adapter, not the model, invokes a fixed set of tools. No arbitrary model output is executed. No paid API or public endpoint.

The reproducible integration harness is research/pilot/local_model_smoke.py. Use an operator-provided verified local runtime and model, with requirements-sdk.txt installed. It binds only loopback, uses temporary fixture databases, and shuts down the runtime/service after the smoke. The generated report contains synthetic tasks, parsed answers, token counts and latency; no credentials or actual participant data. Do not treat this harness as the confirmatory pilot.

Sources: https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/tree/9217f5db79a29953eb74d5343926648285ec7e67 and https://github.com/ggml-org/llama.cpp/releases/tag/b13171.

## 5. Regression and release decision

87 service, 21 pilot, 14 selection tests (122 total) passed on the candidate working tree with official MCP SDK installed; static F/E9 and runtime S checks passed. Verify exact GitHub revision and CI before merging. [Machine-readable measurement record](RC6_RESULTS.json).

The performance improvement and local model integration justify advancing to a controlled empirical pilot, not publishing a production service. Remaining gates: verified actual remote hosting and issuer, TLS, consent/data retention/deletion, independent security review, sustained traffic/storage/write workload, and pre-registered replicated real-agent matched-budget study. No source license selected. Keep production/public enrollment disabled.

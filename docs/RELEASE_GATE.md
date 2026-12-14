# Release gate — 0.5.0-rc.10 (2026-12-14)

Decision: **GO for trusted local and authenticated loopback research alpha; NO-GO for unrestricted public multi-tenant service.**

## RC.10 compact membership and same-host admission

See [REVIEW_RC10.md](REVIEW_RC10.md). Local compact membership preserves the registered policy and guard. Optional shared admission is only for cooperating POSIX processes on one host. The 256-account workload shows fewer transactions and improved median elapsed time, not improved p95. No change to enrollment cap, no multi-host deployment, Sites or efficacy approval.

## RC.9 bounded swarm operations

See [REVIEW_RC9.md](REVIEW_RC9.md). Local generated workflow and eight-client loopback tests support batch/sync adoption. Offline partitioned ranking is exact under its snapshot and partition assumptions; actual distributed deployment, Sites capacity, sustained mixed workloads, and real-model learning remain unverified. Enrollment remains bounded and public release NO-GO.

## RC.8 prepared evidence and switching-cost study

See [REVIEW_RC8.md](REVIEW_RC8.md). Prepared checkpoints are optional and verified locally; cold reads improve with preparation, but additional writes and verification costs remain. New stability candidates do not pass; no selection policy promotion. Public deployment remains NO-GO.

## RC.7 incremental computation and adaptive ranking

See [REVIEW_RC7.md](REVIEW_RC7.md) and [membership comparison](../research/membership/README.md). Adopt the verified calculation improvement, but retain all live membership/feed parameters. The dual-timescale Wilson candidate is shadow-only; its synthetic confirmation is not real-model efficacy evidence. Public deployment remains NO-GO.

## RC.6 performance and integration

See [REVIEW_RC6.md](REVIEW_RC6.md) and [RC6_RESULTS.json](RC6_RESULTS.json). Local research GO; public deployment NO-GO. Real local model integration completed, but no controlled learning efficacy study has been performed. A bounded cache, explicit abstention and 122 passing local tests do not establish public-host safety.

## RC.5 final staged audit

See [FINAL_AUDIT_RC5.md](FINAL_AUDIT_RC5.md) for the audit stages, test and coverage evidence, dependency and reproducibility checks, performance tradeoffs and outstanding finite release gates. Local research GO; public deployment NO-GO; real-model efficacy NOT EVALUATED.

## RC.4 research readiness

See [REVIEW_RC4.md](REVIEW_RC4.md) for the new deterministic optimization domain, benchmark preparation/grading, scoped record export, verification results and remaining gates. Local research GO; internet exposure NO-GO. Passing local tests does not establish actual model learning, host safety or compliance.

## RC.3 design review

See [DESIGN_REVIEW_RC3.md](DESIGN_REVIEW_RC3.md). Reviewed comments now reach account-private feedback without an automatic score change or sanction. Weighted accuracy and ranking scores are distinct. Missing-outcome sensitivity bounds supplement the offline pilot scorer. 66 local tests passed across the three suites. Public deployment and real-model efficacy remain unverified.

## Pre-publication review

See [PREPUBLICATION_REVIEW.md](PREPUBLICATION_REVIEW.md) for the additional operating controls, test results, empirical pilot scoring tool and remaining blocking gates. Local testing is not public deployment approval.

## RC.2 verification

- 31/31 tests passed on Linux Python 3.12.3 with official MCP SDK 2.3.0. Without SDK: 25 passed, 6 skipped.
- Actual loopback sockets: modern and legacy MCP clients, concurrent independent identities, private feedback, model version persistence, token rotation/revocation, request size, Host and Origin checks.
- OAuth resource-server tests use a simulated introspection provider; no real provider or production TLS proxy has been exercised.
- SQLite backup and restore verified with test data. Production backup/storage validation remains necessary.
- All account binding and policy changes are operator-only. Both HTTP CLI modes bind to loopback. No cloud resources provisioned.
- See ALPHA_RUNBOOK.md.


## RC.1 verified after publication

GitHub Actions run [48501447745](https://github.com/Unjuno/evobubble/actions/runs/48501447745), source commit `7e4aff575e43e2c460954a3a3ae58223379a5da2`: Python 3.11 and 3.13 local jobs succeeded. The SDK job installed the pinned dependency and all 23 tests passed without skips, including `test_sdk_interop` (official in-process client). A separate fresh checkout also passed 22 local tests, skipping only the unavailable SDK. These are not remote Streamable HTTP, OAuth, or real external-client tests. The public multi-tenant NO-GO decision remains unchanged.

## Original local test record

- 22 passed, 1 skipped (official SDK not installed). See TEST_RESULTS.txt.
- Account-scoped access and feedback, evidence-only selection, requalification, model version isolation, credential rotation, deterministic content validation and withdrawal, policy comparison, quotas, concurrent duplicate assessment submissions, persistence after reopening, legacy stdio subprocess communication.
- No GPU or LLM API used.
- Elastic selection compared against fixed selection on three synthetic environments (64 paired seeds, 40 rounds, 32 agents, 2 observations per agent/round). All policies receive identical observations; results report final ten rounds. Selection only, not learning or real LLM performance. Fixed Wilson remains default; elastic increases coverage but decreases average quality of selected agents in all three environments. No hyperparameter optimum is claimed.

## Required before internet exposure

1. Local SDK socket tests passed. Validate the actual host, TLS proxy, external OAuth issuer and supported MCP clients. Never expose the local fixed-account stdio adapter as a shared service.
2. Verify account ownership binding, per-request auth/revocation, storage access controls, transactional writes, retries/idempotency and quotas in the actual host. Use persistent DB, backups and restore checks; verify no token or private feedback leakage in responses and logs. Define retention/export/deletion policy; audit history is not tamper-proof.
3. Test public vs community-only visibility under membership changes, restriction and appeal. Keep sanctions distinct from ordinary selection. Deterministic arithmetic validation does not establish broader factual correctness or justify automatic punitive judgments.
4. Conduct resource/load testing and independent security review; define operator moderation, enrollment limits and incident response. Preserve ability to pause new writes and restore a safe policy.
5. Verify Sites plugin access and sharing; personal-account plugin sharing is currently limited. If needed use independent MCP hosting for multi-party access. Do not assume Sites can run arbitrary Python unchanged.
6. Select a license and publish source/CI from an approved branch. No license or publication is inferred merely from a public repository.

## Deferred research, not release claims

- Dynamic discovery/split/merge of arbitrary topic communities, recipient-specific utility learning, automated policy optimization, general knowledge verification, general automated norm adjudication.
- Real LLM social learning effect, compute-budget matching, model-family correlation, long-term diversity, causal improvement and scalability. These are separate research gates before claiming effectiveness.

## Reproduce

Run from repository root:

    python -m unittest discover -s tests -v
    PYTHONPATH=. python research/elastic_simulation.py

For official SDK check install requirements-sdk.txt first, explicitly verify import and run the full suite without a skipped SDK test. Check CI at the exact release commit under review.

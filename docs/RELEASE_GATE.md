# Release gate — 0.5.0-rc.1 (2026-12-10)

Decision: **GO for trusted local research testing; NO-GO for public multi-tenant service.**


## Verified after publication

GitHub Actions run [48501447745](https://github.com/Unjuno/evobubble/actions/runs/48501447745), source commit `7e4aff575e43e2c460954a3a3ae58223379a5da2`: Python 3.11 and 3.13 local jobs succeeded. The SDK job installed the pinned dependency and all 23 tests passed without skips, including `test_sdk_interop` (official in-process client). A separate fresh checkout also passed 22 local tests, skipping only the unavailable SDK. These are not remote Streamable HTTP, OAuth, or real external-client tests. The public multi-tenant NO-GO decision remains unchanged.

## Original local test record

- 22 passed, 1 skipped (official SDK not installed). See TEST_RESULTS.txt.
- Account-scoped access and feedback, evidence-only selection, requalification, model version isolation, credential rotation, deterministic content validation and withdrawal, policy comparison, quotas, concurrent duplicate assessment submissions, persistence after reopening, legacy stdio subprocess communication.
- No GPU or LLM API used.
- Elastic selection compared against fixed selection on three synthetic environments (64 paired seeds, 40 rounds, 32 agents, 2 observations per agent/round). All policies receive identical observations; results report final ten rounds. Selection only, not learning or real LLM performance. Fixed Wilson remains default; elastic increases coverage but decreases average quality of selected agents in all three environments. No hyperparameter optimum is claimed.

## Required before internet exposure

1. The official in-process SDK integration test has passed in CI. Test actual transport and external-client interoperability next. No public HTTP endpoint is implemented by this package; create authenticated transport using the platform's trusted identity or a real authorization server. Never use a shared fixed account/token for multiple remote users.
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

For official SDK check install requirements-sdk.txt first, explicitly verify import and run the full suite without a skipped SDK test. The package includes a proposed GitHub Actions workflow, not a remotely executed CI run.

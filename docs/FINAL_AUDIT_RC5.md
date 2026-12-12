# Final staged audit — 0.5.0-rc.5 (2026-12-12)

Baseline: main 57a1e473e401404f42a5b563a261bc750fd2060f.
Scope: owned EvoBubble source, generated local fixtures, loopback SDK transport, installed dependency versions and public platform documentation. No third-party target testing, production database, external credentials, hosted deployment or paid model execution.
Decision: **GO for controlled local research source; NO-GO for public service. Effectiveness NOT EVALUATED.** This is an internal assisted audit, not independent third-party certification.

## Stage register

| Stage | Evidence and conclusion |
| --- | --- |
| 1. Baseline and scope | Fresh main checkout; pinned baseline; three fixed domains, optional agent-side learning, distinct membership, access, moderation and research selector. Claims remain restricted-domain. |
| 2. Static source review | Compile check, Ruff F/E9 and runtime S checks. Remove unused bindings and ambiguous research imports; replace three flagged fixed-name SQL constructions with fixed query strings. Final selected rules pass. These checks are not proof of absence of security defects. |
| 3. Trust boundaries | Defense-in-depth request-principal and trusted-operator boundary checks; existing tests cover distinct identities, private feedback, policy control, account limits, pause, credential changes and local OAuth fixtures. Added four independent SDK clients on loopback. No live OAuth issuer, host TLS or independent security review. |
| 4. Data and recovery | SQLite physical checks plus logical record consistency for versions, outcomes, domain, policies and active restrictions, in one read snapshot. Test valid lifecycle and backup, rejected inconsistent fixture and no invalid backup left behind. Older snapshots may omit additive tables; these checks are selected invariants, not complete schema/provenance certification. Retention/deletion and real host recovery remain open. |
| 5. Numerical verification | 6,561 exhaustive small knapsack instances, 256 previously generated instances in regression, all 16 binary two-agent acceptance/correctness cases, 256 random pair panels x 28 pairs, 256 missing-data completions, selection capacity/ordering and score monotonicity. All pass. |
| 6. Scientific reproducibility | Replayed v0.10 fixed confirmation in 6,528 synthetic worlds; settings, all recorded metrics, confidence-bound decisions and choice matched exactly apart from runtime. Preserve v0.9 offline selector; sequential early stopping not promoted. No evidence of real-agent learning or actual token savings. |
| 7. Runtime and concurrency | Long-history performance defect observed; reject uncontrolled parallel Python scans. Adopt read-consistent WAL snapshots, process-local serialization of selection scans and lighter row retrieval; original weighting and policy definitions retained. Fixed-time reference comparison passes. Existing read snapshots may finish after an operator change; new transactions observe current state. Multi-process/host throughput unverified. |
| 8. Dependencies and CI | pip check passed in both observed environments; pip-audit 2.10.1 via PyPI advisory data: 28 SDK runtime distributions and one research distribution checked, zero matches/skips. Added version constraints for observed SDK environment and pinned CI actions to verified commit refs. This is not a cryptographic lockfile, exhaustive supply-chain assessment or a statement of future safety. |
| 9. Repository hygiene | Limited private-key/common-token pattern review over 16 commits reachable from reviewed main, 109 distinct blobs: zero matches. No values emitted. This is not comprehensive secret detection over all refs or services. |
| 10. Deployment and governance | Official Sites documentation checked 2026-12-12. Personal/Pro Site-hosted plugins cannot currently be directly shared with other ChatGPT users by invite or link. Site sharing is separate; external MCP access and deployment compatibility remain unverified. An independent host may be required for multi-party access. No host has been created. |

## Test and coverage evidence

Linux VM, Python 3.12.3, SQLite 3.45.1, MCP SDK 2.3.0, NumPy 2.3.5.
70 service + 20 pilot + 14 selection = **104 distinct tests passed**.
Coverage.py 7.18.0, combined three suites, scoped to evobubble and pilot benchmark/score: 1,204/1,272 statements (94.65%), 391/502 branches (77.89%), combined 89.91%. Initial combined measure was approximately 81% for that scope. Operator CLI dispatch tested in-process; transport launches mocked for dispatch and actual protocol communication covered separately by SDK/socket and subprocess tests. Coverage does not certify requirements or all failure modes. The complete research experiment entry points and subprocess internals are not included in the quoted coverage scope.

## Performance experiment

AMD EPYC 9254 virtual CPU, four visible logical CPUs, non-fixed clock, Python 3.12.3 and temporary SQLite; 64 fixture accounts, 3 domains, 512 outcomes per account/domain (98,304 total); four workers, 32 internal agent_me+feed_get pairs per run, three alternating exact-baseline/final code runs. No network, TLS, OAuth provider, LLM, real workload or sustained arrival-rate test.

| Metric | RC.4 median across 3 runs | RC.5 median across 3 runs |
| --- | ---: | ---: |
| Median per-pair elapsed time | 181.113 ms | 686.663 ms |
| Empirical p95 per-pair elapsed time | 5,642.393 ms | 716.489 ms |
| Total elapsed time for 32 pairs | 6.072 s | 5.539 s |

p95 across-run ranges: 5,521–5,757 ms before, 682–774 ms after. The earlier unconstrained read-parallel trial had substantial throughput regression and was discarded. The adopted approach reduces observed tail latency and permits operator writes alongside read snapshots, with worse median latency under this synthetic workload. There is no universal speedup or fairness guarantee. Selection still scans historical outcomes; storage growth, write latency and multiprocess concurrency must be tested on the host. Do not use these numbers as a public service SLO. Reproduction: PYTHONPATH=. python research/audit/core_smoke.py (default three history sizes and one/four workers; the focused repeated experiment overrides the history/worker constants).

## Finite release gates

| Release layer | Required evidence | Status |
| --- | --- | --- |
| Local research source | Regression, numerical checks, reproducibility and successful CI for exact revision | Local checks PASS; verify remote CI at the revision |
| Hosted invite-only pilot | Actual endpoint, provider and TLS, distinct account identities, persistent storage, restore drill, rate/size/storage limits and host logging/privacy; realistic workload and independent review | NOT EVALUATED / blocking |
| Data governance | Owner-approved retention, deletion/backup lifecycle and access procedures; verified participant consent, terms and moderation; test actual workflows | NOT EVALUATED / blocking |
| Public distribution | Intended hosting/sharing access confirmed; owner-selected source license, participant terms, review and incident response | NOT EVALUATED / blocking |
| Empirical effectiveness | Matched inference/grading budgets, independent randomized cohorts, frozen held-out panels, missing sensitivity, replicated results with preregistered efficacy and harm limits | NOT EVALUATED; no real LLM measurements |

Proposed host acceptance targets must be frozen with the actual deployment and threat model, not retroactively inferred from this benchmark. Do not equate no unresolved local regression failure with perfect software. Do not release solely because synthetic tests pass. The next meaningful work is a private hosted validation and actual model pilot; adding unvalidated feature domains is not a release criterion.

## Reproduction and evidence

- Install requirements-sdk.txt (includes audited version constraints); install research/selection_v09/requirements.txt separately.
- python -m unittest discover -s tests -v
- PYTHONPATH=. python -m unittest discover -s research/pilot -v
- From research/selection_v09: python -m unittest -v test_sequential test_staged_policy test_final_audit
- From a disposable copy of research/selection_v09: python confirm.py; compare settings/full_absolute/results/selected against tracked results/confirmation.json; ignore runtime_s.
- Ruff 0.17.7: ruff check evobubble research tests --select F,E9; ruff check evobubble --select S.
- pip check and pip-audit against the actual installed environment; repeat when dependencies or target platforms change. CI action pins were resolved from public checkout/setup-python tags at audit time.
- [Machine-readable evidence](FINAL_AUDIT_RC5_RESULTS.json).
- [Hosting a plugin with ChatGPT Sites](https://help.openai.com/en/articles/20001547-hosting-a-plugin-with-chatgpt-sites); [Creating and using ChatGPT Sites](https://help.openai.com/en/articles/20001339-creating-and-using-chatgpt-sites).

No public service, deployment, license grant, real participant data collection, real-model trial or independent third-party review was performed by this audit.

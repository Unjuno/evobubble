# RC.7 incremental evidence and adaptive selection review (2026-12-13)

Baseline: main bbe4ab7288713ab58e7c002a8702bb155396a3da.
Decision: improve local calculation path; retain the live membership and feed policies; add the confirmed synthetic candidate as shadow-only. No public deployment or real-model learning claim.

## 1. Avoiding repeated per-group history scans

RC.6 memoized evidence for a committed revision but rebuilt a group's entire summary after a new assessment. RC.7 reuses the preceding committed summary only when the revision increase equals the positive count increase. For a given group let additions be I and removals D (an edit in the same group is one removal and one addition). The existing triggers give revision increase I+D and count increase I-D. Equality implies D=0. This is contingent on the existing transaction and trigger contract, not a defense against arbitrary database tampering.

Require all new records to have timestamps strictly later than the preceding anchor. Query the timestamp-index suffix and require its count to equal the expected increase. If these checks fail, rebuild from authoritative raw history. No rowid watermark is used. For old anchor a and new anchor b, b>=a, multiply the old success/total sums by exp(-lambda*(b-a)) and add the new records' sums at b, where lambda is ln(2) divided by the policy half-life in seconds. Thus the two sums and the unweighted count equal full aggregation in exact real arithmetic. The exponent is dimensionless.

The summary cache remains process-local and bounded. A bounded latest-revision index helps find a preceding committed summary. Only read-only snapshots publish entries, and an old snapshot cannot replace a newer latest-revision pointer. Rollback, update/delete, equal/backdated timestamps, missing suffix data, or the extension limit fall back to raw calculation. Extension chains are limited to 128 before a full rebuild. Clock regression and borderline eligibility/tie checks retain RC.6 raw replay. Identical digest chains imply identical encoded records subject to hash collision assumptions; different segmentations can conservatively cause an unnecessary fallback. No certified floating-point error bound or bitwise identity claim.

Tests cover warm and incremental reads, separate-process changes, rollback, version/revocation/restriction, correction/deletion, backdated records, cache limits, old snapshots, extension limits and reference comparisons. No changes to database triggers, live scoring parameters or authorization.

## 2. Local performance

AMD EPYC 9254 VM, four visible logical CPUs, non-fixed clock, Python 3.12.3, SQLite 3.45.1, GPU unused. 16 synthetic accounts, three domains, 4,096 historical outcomes per account/domain (196,608 total). Use the same RC.6 cache_smoke fixture on both revisions, with 12 sequential assessment submissions and post-write internal reads per run, three alternating runs per revision. Summary: median of the three per-run medians (or three single cold/reopen observations).

| Metric | RC.6 median ms | RC.7 median ms | Across-run range before / after, ms |
| --- | ---: | ---: | --- |
| Reopen | 20.976 | 19.751 | 20.137–24.613 / 19.713–21.216 |
| Cold read | 176.545 | 177.104 | 173.358–206.130 / 174.512–191.882 |
| Warm read | 1.443 | 1.393 | 1.412–1.449 / 1.391–1.400 |
| Assessment submission | 9.083 | 5.164 | 8.424–10.181 / 4.706–5.956 |
| Read following submission | 6.282 | 1.572 | 5.318–7.463 / 1.538–3.427 |

The observed median improvements are approximately 43.1% and 75.0% for submission and post-submission read, respectively. Cold starts are not improved. Occasional raw replay for near ties still produces long latencies, and the measurement has only three runs. No production latency/throughput claim. See [all raw timing summaries](RC7_PERFORMANCE.json). Reproduce from root with PYTHONPATH=.: import research.audit.cache_smoke and call measure(accounts=16,history=4096,rounds=12).

## 3. Algorithm choice

[Study specification](../research/membership/README.md), [initial results](../research/membership/results.json), [new independent confirmation](../research/membership/confirmation.json).

Ten rank functions, identical seven-day Wilson admission and fixed six seats. The training-selected adaptive Bayesian candidate fails on the first independent 3,072-world panel. The adaptive Wilson candidate is the sole exploratory pass. Freeze it, then confirm it on an additional 6,144 worlds across sixteen environments (four new stresses). Mean expected correct success per seat rises from 79.1288% to 79.7286%, +0.5999 pp. Adjusted one-sided lower and upper bounds are +0.5795 and +0.6203 pp. Worst utility lower bound -0.1173 pp vs allowed -0.5; worst low-effort eligible-oracle recall lower bound -1.4788 pp vs allowed -3. Turnover rises 0.696 pp, a cost not constrained in this study. All conditions are synthetic assumptions, and these bounds are conditional on the model and normal approximation.

Candidate: dual_wilson_shadow@1. Keep the existing seven-day gate; normally rank by the seven-day score, but switch the ranking score to the three-day Wilson value when the difference of beta-smoothed long/short means is at least 0.10 and recent weighted evidence is at least six. The service implementation and experimental vectorized ranking agree on 256 generated evidence panels. Synthetic results were replayed exactly. The registry accepts this candidate solely in the operator shadow command; set-policy rejects it and active policies are not changed.

## 4. Remaining decisions

The ranking improvement is an evidence-based research choice, not an empirical real-agent result. Different task distributions, compute budgets, observation selection bias, correlated model errors and social learning may reverse it. Real-agent comparisons with held-out measurements, actual costs, turnover and harm criteria are necessary before promotion. A finite history scan can still be expensive at cold start or a near tie. Retention, actual-host performance and privacy, independent operational review, source license, and public deployment are outstanding. The two prior real-model integration smoke runs are unchanged; no new real-model learning experiment was conducted here.

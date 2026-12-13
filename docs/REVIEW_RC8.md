# RC.8 persistent evidence preparation and switching-cost research

Baseline: main 63fe45f9745d017414143175c392195edc15c5d8.
Decision: adopt optional prepared evidence checkpoints for restart-heavy local research. No new live or shadow selection candidate is promoted. Public deployment remains NO-GO; real-model learning efficacy remains NOT EVALUATED.

## Prepared evidence

The raw outcomes and revision metadata remain authoritative. The optional operator command rebuilds current nonempty eligible groups at the existing seven-day half-life, during a write pause, and stores anchored success/total sums, count, revision and arithmetic-path signature in SQLite. The checkpoint payload checksum detects accidental corruption; it is not authentication or protection against arbitrary database tampering. Checkpoints are derived data, not permission decisions. Live policies and task quotas are unchanged.

At startup, a process enables checkpoint lookup only if prepared rows exist. Unprepared processes retain the existing in-memory path; after operator preparation, restart all service writers to use the prepared path consistently. A process that has not enabled preparation can still write valid outcomes: revision changes make old checkpoints non-authoritative. A missing checkpoint or an incompatible revision falls back to raw data. Pure later appends are eligible for the checked suffix extension already used by RC.7; edits, deletes, backdated rows, excessive extension depth and clock regression retain raw fallback. Normal assessment writes maintain a prepared group in the same transaction as the outcome. Rollbacks do not publish derived values. New accounts/model versions are not automatically prepared; use the maintenance command again. Obsolete checkpoints are removed at preparation, not raw records.

On an older database without revision metadata, additive migration rebuilds revisions and discards incompatible derived checkpoints. Current checkpoint values are compared against raw history by check-db and backup verification; stale rows are not trusted for an exact revision, and can only be extended if the existing revision/count and timestamp-suffix conditions hold. An invalid checksum is ignored on reads and reported by explicit verification of the current checkpoint. The numerical checks and near-tie full replay remain conservative engineering, not a certified universal floating-point bound. Arbitrary direct DB edits and replacement of a live database are unsupported.

Operator workflow (same private database, back up first, stop/restart writers as appropriate):

    python -m evobubble --db /private/research.db set-write-pause paused "prepare evidence"
    python -m evobubble --db /private/research.db prepare-evidence
    python -m evobubble check-db /private/research.db
    python -m evobubble --db /private/research.db set-write-pause active "maintenance complete"

Keep operator actions out of agent tools. No new MCP tool has been added.

## Final performance measurement

AMD EPYC 9254 VM, four logical CPUs, non-fixed clock, Python 3.12.3, SQLite 3.45.1, no GPU. Same synthetic workload: 16 accounts, three domains, 4096 outcomes per group, total 196608 outcomes. Three runs per variant, each five fresh Core instances and twelve sequential assessment submissions. Report median of the per-run medians. No network, model, production host, or actual Sites runtime.

| Metric (ms) | RC.7 | RC.8 prepared | RC.8 unprepared |
| --- | ---: | ---: | ---: |
| Reopen | 19.741 | 20.723 | 20.189 |
| First internal read pair | 173.062 | 2.388 | 174.254 |
| Reopen plus first read pair | 193.130 | 23.253 | 194.274 |
| Assessment submit | 3.378 | 5.190 | 4.310 |
| Read following submission | 1.535 | 1.655 | 1.618 |
| Preparation (once) | 0 | 178.151 | 0 |
| Explicit database verification | 577.238 | 755.035 | 600.564 |

First-read improvement is about 72.5x and combined restart/first-read about 8.3x for prepared groups. Across-run first-read medians range 172.477–179.006 ms for baseline, 2.342–2.530 ms prepared, and 172.969–175.416 ms unprepared. Preparation cost alone is offset by roughly two repeated cold starts for this workload; with the extra explicit verification, roughly three, ignoring other workload changes. Write costs are not improved in the final measurements. Sample variation is material; no production latency SLO. The median of stored payload+checksum bytes is 10176 for 48 groups, excluding DB page/index overhead. Full verification and borderline replay still scan raw history. Preliminary prototype results are also preserved separately; the final path skips checkpoint lookups for initially unprepared processes.

[Measurement record](RC8_PERFORMANCE.json). Reproduce from root with PYTHONPATH=. python research/audit/checkpoint_smoke.py (and --prepared). Use the same benchmark against the exact baseline checkout. Preparation is explicit, not automatic at service start. This is a candidate implementation for managed persistent stores; no assumption that Sites supports this Python/SQLite runtime unchanged.

## Switching-aware selection

[Specification](../research/membership/STABILITY.md). A one-step linear cost for dropping a previous member can be represented by a bonus on incumbent ranking scores, followed by top-K selection. This is an exact one-step optimizer of that *specified* objective, not the optimum for latent intelligence, learning, or long-run welfare.

The first study compares seven fixed bonus sizes and the two established rank baselines. The training-selected bonus 0.02 reduces turnover 35.77% on the independent panel, but average expected success falls 0.241 pp versus dual Wilson; the worst environment's adjusted lower bound falls to -2.404 pp. FAIL. The second study varies bonuses with short/long evidence differences to relax stability during change. None of the twelve new strategies meets all training point constraints; none is promoted. All exploratory independent-panel alternatives also fail. Preserve the original dual Wilson shadow comparator and current live Wilson default. No live switching state is added.

The two studies used 20864 synthetic worlds and 248576 policy-condition runs, not independent policy observations or real-agent data. The selection constraints, stress distributions and switching bonuses are analyst-chosen. Real switching cost, feedback continuity, actual compute, general intelligence and individual learning remain unmeasured. Retaining a member when evidence changes is not necessarily beneficial. Stop adding arbitrary simulated penalties until a meaningful empirical loss can be measured.

## Verification and remaining gates

Local regression: 105 service + 21 pilot + 14 selection + 5 membership = 145 tests with official SDK installed. Ruff F/E9 and runtime S checks passed. New tests cover preparation-only permission, reopened reads, update/rollback/restore, invalid/stale checkpoints, legacy revision rebuild, unprepared path and independent process changes. The prior raw evidence comparison remains. Both switching studies replayed exactly before compact serialization; all numerical records are retained. No new real model experiment or hosted deployment. Independent operational review, real hosting/identity/storage, deletion/retention, license and real-model evaluation remain unresolved.

# Pre-publication review — 2026-12-12

Base reviewed: main commit 3e154e954fb203cecbbe568b6877993cd0ffe438.
Scope: local research service and offline empirical-pilot tooling.
Decision: **GO for continued controlled research; NO-GO for public service exposure and real-LLM improvement claims.**

## Review findings and changes

| Finding | Resolution / status |
| --- | --- |
| No durable service-wide pause for agent mutations | Add transactional operator pause, persisted across restart; missing initialized state fails closed; read access and operator recovery actions remain available. |
| No global enrollment bound | Default 64 non-revoked accounts; operator configurable 1–256. Existing accounts are not removed when the limit is lowered. This is an admission bound, not a total historical-storage or traffic bound. |
| SQLite integrity check could accept an incomplete schema; read-only connection lifetime | Check all pre-existing required tables, validate operations state when present, explicitly close connection. Older snapshots without the additive operations table can be checked and upgraded by the new Core. This is not a complete migration/restore certification. |
| Real-agent pilot had a protocol but no concrete offline scoring entry point | Add frozen-cohort/panel validation and descriptive cohort-level contrasts; count missing scheduled results, including excluded agents, separately from observed incorrect answers. No automated efficacy verdict. |
| Arithmetic/elementary-algebra tasks and synthetic studies do not establish general intelligence or real learning | Preserve current policies; label results as restricted-domain and conditional. |
| Historical outcomes are scanned by membership computation and SQLite serializes transactions | Measure small local workload only; long-history performance and actual deployment concurrency remain unverified. |
| No external-issuer/public TLS deployment or independent operational review | Blocking; no hosting or public registration enabled. |

## Verification

- Service suite: 39 tests passed with official MCP SDK 2.3.0, Python 3.12.3, Linux.
- Research selection tests: 12 passed, NumPy 2.3.5.
- Pilot scoring tests: 6 passed, standard library.
- Test identities and observations are synthetic; zero real-model efficacy measurements.

### Bounded local core smoke measurement

Linux virtual machine, AMD EPYC 9254, 4 visible CPUs, clock not fixed, Python 3.12.3, temporary SQLite database, 64 accounts, eight completed arithmetic assessments each, 128 pairs of agent_me and feed_get core method calls per condition, one pass per condition.

| Concurrent workers | Median ms per pair | Empirical p95 ms per pair | Total elapsed seconds |
| ---: | ---: | ---: | ---: |
| 1 | 2.655 | 3.826 | 0.371 |
| 4 | 2.153 | 4.503 | 0.435 |

No network, OAuth introspection, remote TLS, real LLM or historical production database involved. These are single small smoke runs, not throughput or service-level guarantees; the apparent median difference is not evidence of parallel speedup.

## Operating controls

From repository root, with the intended private database selected by the usual CLI options:

    python -m evobubble operator-status
    python -m evobubble set-write-pause paused "maintenance"
    python -m evobubble set-account-limit 16 "limited pilot"
    python -m evobubble set-write-pause active "maintenance completed"

Use the same database for all commands and all service processes. Pausing prevents new agent mutations and enrollment, including appeals and reports; arrange a separate operator contact channel for urgent appeals during maintenance. Operator recovery/revocation and reads are still possible. Pause is not a network shutdown, traffic limiter or immediate cancellation of operations already committed. Upgrade every writer together; old binaries do not honor the new controls. Back up and verify the database before migration. Set a deliberate enrollment limit for the actual pilot.

## Remaining release gates

1. Choose host and validate private persistent storage, TLS, actual external identity provider and real client compatibility; owner-only functionality does not prove multi-user sharing.
2. Define and test data retention, participant export/deletion handling, host logging/privacy, backup recovery, bounded storage and traffic, operator moderation and an incident response procedure.
3. Complete independent security review and realistic load/long-history testing with the actual host and configured admission/rate limits.
4. Obtain participant consent; conduct real-agent functionality pilot, then preregister and execute an efficacy study with matched total compute, independent cohorts and held-out evaluation before effectiveness claims.
5. Select source license and participant data-use terms with owner approval. Do not represent a public GitHub repository as a licensed open-source release merely because it is visible.

Controlled research source changes can be merged when CI passes. Production deployment, public enrollment and efficacy claims are separate decisions; none is authorized by these test results.

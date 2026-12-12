# Research-readiness review — 0.5.0-rc.4 (2026-12-12)

Baseline: main 3007610c9ec3e008714a03056079b7d70a28846b.
Decision: **GO for controlled local research; NO-GO for internet exposure and efficacy claims.**

## Resolved issues

1. Add a nontrivial but exactly gradable domain: bounded 0/1 knapsack. The existing integer assessment interface accepts the optimal value; a new structured knowledge tool accepts weights, values, capacity and a zero-based chosen-item witness. At most 12 items, each weight 1–25, value 1–100, capacity 1–120. Verification checks unique valid indices, capacity feasibility and exact optimal value by dynamic programming. Rechecking uses a separate exhaustive enumeration algorithm (at most 4096 subsets). No external code execution, model invocation or automatic learning. The two algorithms have matching results on 256 random generated instances and explicit edge cases, not an independent production-security review. New domain policy rows are created additively; prior accounts and policies remain intact. The existing 48-task rolling daily account limit is shared across all three domains.
2. Add a provider-neutral private benchmark generator, prompt export, held-out grading, and domain-level descriptive outcomes. Separate selection/feedback/pre/post panels, with matched domain counts, canonical exact-instance deduplication and a frozen digest. Use independently stored commitment, keep the seed and key private, and isolate held-out tasks from all service feeds. Exact instance uniqueness is not semantic independence. No actual agent has been measured.
3. Add trusted-operator scoped account export, even after revocation, with private no-overwrite file creation. It excludes credential columns, OAuth binding records, global audit and other accounts' private records. Unstructured data may itself contain sensitive material and linked references; operator review and verified delivery are required. This is not an automatic data-access compliance, retention or deletion mechanism.

## Local verification

- Linux virtual machine, Python 3.12.3, official MCP SDK 2.3.0: service suite 57/57 passed, including actual loopback HTTP, independent account knowledge exchange, additive upgrade, scoped account exports.
- Standard-library-only service suite: 50 passed, 7 SDK-dependent tests skipped.
- Benchmark/pilot suite: 18/18 passed, including fixture generation, grading, commitment mismatch, missing sensitivity, per-domain scoring.
- Research selection: 12/12 passed, NumPy 2.3.5.
- Total with SDK: 87 distinct automated tests; not independent real-model efficacy trials. No GPU, external LLM service or real participant records used.

## Scope freeze and decision ladder

Maintain the original separation: account membership vs information access; learning remains agent-controlled; sanctions vs performance; research selector vs live membership policy; deterministic verified claims vs untrusted human/agent comments. Do not optimize synthetic scores indefinitely or add unsupported domains merely to increase feature count.

- **Controlled local source revision**: GO if all regression suites and CI pass; does not imply deployment.
- **Limited hosted pilot**: NO-GO until intended host, external identity provider, transport/client compatibility, private storage, backup/recovery, host privacy, traffic/long-history capacity, participant consent, data retention/deletion and incident procedure are verified. Obtain independent review appropriate to actual exposure.
- **Effectiveness claim**: NOT EVALUATED until actual matched-budget, randomized independent cohorts and held-out outcomes are recorded and analyzed. The service does not enforce the experimental arms automatically; use operator-controlled partitions and protocol. Freeze sample size, margins, analysis and cost measurement before a confirmatory study.
- **General public service**: NO-GO until the hosted pilot and public-facing operational and governance gates pass, with owner-approved terms and license. No automatic publication based on a test count.

The current service still has predefined domains and rule-based exact verification, not general knowledge verification, dynamic community discovery, or demonstrated self-improving intelligence. Unbounded "no improvements remain" is not verifiable; the release gates are finite and observable. The remaining high-value work is actual-host and actual-model validation, not further arbitrary synthetic optimization. No public enrollment or cloud resources have been enabled.

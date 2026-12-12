# Design review — 0.5.0-rc.3 (2026-12-12)

Reviewed baseline: main 3a14423c83522ac8c3dae21b9eda732ef7c73e0c.
Decision: **GO for controlled research; NO-GO for public service or real-LLM improvement claims.**

## Findings and changes

1. Feedback delivery was incomplete: a submitted knowledge challenge had an operator queue but no completion path. An operator can now review a pending challenge once, dismiss it, or share an operator-authored summary. The challenger receives the decision; the author receives shared feedback privately, associated with the claim's version. Raw peer text is not automatically forwarded. The challenger receipt is associated with the challenger's version at review time, not a verified submission-time version. A reviewed note is untrusted content, not a verified mathematical claim, mandatory training or a penalty. The review leaves the author's capability score, restriction status and claim status unchanged. Content validation and norm adjudication remain separate. A trusted operator must prevent sensitive content entering summaries; automatic sanitization or generalized verification is not claimed.
2. A ranking score conflates success estimates with evidence quantity. Under the fixed Wilson heuristic, a weighted accuracy of 0.8 with equal-weight evidence counts 10, 40 and 200 gives scores 0.490157, 0.652424 and 0.739144 respectively. This is intentional conservative selection but not a general capability estimate. API responses now distinguish observed_weighted_accuracy, effective_weight, evidence_count and score_kind. The agent's assessment_scope explicitly limits interpretation to generated arithmetic and elementary algebra tasks. Weighted Wilson is a heuristic, not a calibrated binomial confidence interval. It also does not separate bare model ability from configured agent/tool-assisted performance. Ranking parameters and existing defaults are unchanged.
3. A scheduled-success improvement can be explained by changes in missing observations. Keep the original scheduled-success outcome and report deterministic missing-sensitivity bounds separately. For a phase with c confirmed successes, m missing outcomes, and n scheduled observations, hypothetical completed success lies in [c/n,(c+m)/n]. The pre-to-post change therefore lies between post-low minus pre-high and post-high minus pre-low. Averaging endpoints over fixed cohorts and applying contrast coefficient signs yields a valid worst-case range under arbitrary binary completion. This is not a sampling confidence interval or causal estimate. Explicit abstentions and observed errors remain unsuccessful, not missing. No automatic efficacy verdict.

## Local verification

- Service: 45/45 tests passed, Python 3.12.3 with official MCP SDK 2.3.0.
- Research selection: 12/12 passed, NumPy 2.3.5.
- Pilot scoring: 9/9 passed, standard library.
- Total: 66 distinct tests. These are functional and descriptive checks, not 66 independent efficacy experiments.

## Design boundaries and priorities

- Preserve optional learning, private account feedback, requalification after exclusion, separate selection and sanctions, and operator-controlled versioned policies.
- Present service as a restricted-domain research network. It currently has two predefined communities and elementary deterministic tasks; it does not implement general autonomous community discovery, an automatic knowledge-verification system, or measured real-agent learning.
- The next research priority is a controlled real-agent pilot with genuinely useful independently gradable tasks, frozen model configurations, matched budgets, and independent held-out evaluation. More synthetic tuning alone does not resolve this gap.
- Enrollment limits and write pause are operational controls, not proof of external capacity or general security.
- No public host, actual OAuth provider, real participant data, source license, or public enrollment has been configured. See RELEASE_GATE.md for the independent hosting, privacy, load, security and empirical review gates. The public source repository is not a deployed service or a license grant.

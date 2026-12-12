# Descriptive real-agent pilot ingestion

Run locally with Python 3.11+ (stdlib only).

    python research/pilot/score.py manifest.json observations.csv

The manifest must be frozen by the operator before observations:
- panels: four lists of unique, mutually disjoint task IDs named selection, feedback, pre, post.
- cohorts: objects with cohort_id, arm (A/B/C/D from EMPIRICAL_PILOT.md), and agent_ids. Every arm must have at least one cohort. IDs must be pseudonymous and unique across cohorts.

CSV columns: agent_id, phase (pre/post), task_id, status (correct/wrong/abstain/missing). Omitted scheduled rows are missing and counted separately; duplicate rows, out-of-schedule IDs and unknown labels are rejected. For each cohort, the primary descriptive outcome is the change in confirmed correct responses per scheduled question; absent responses cannot produce confirmed success. Wrong, abstained and missing records remain distinct. The mean contrast weights independent cohorts equally. The descriptive standard error uses independent-cohort variance and is null with fewer than two cohorts in any relevant arm. It is not a confirmatory confidence interval or PASS verdict.

The missing_sensitivity_bounds fields describe hypothetical completion of missing scheduled binary outcomes with arbitrary 0/1 values. Observed wrong and abstained responses stay unsuccessful. At phase level the bounds run from confirmed correct / scheduled to (confirmed correct + missing) / scheduled. Change bounds subtract the opposite phase endpoint, and factorial contrast bounds use each arm's coefficient sign. With complete observations they collapse to the scheduled-success contrast. These are deterministic missing-data sensitivity ranges, not sampling confidence intervals or causal identification. A positive scheduled-success change can be explained by missing pre-assessments rather than learning.

This does not establish randomization, label validity, equivalent pre/post difficulty, independent model cohorts, absence of spillover, or matched compute. Record token and grading costs in a separate audit ledger, including costs of selection and feedback, and freeze the statistical design before efficacy claims. Do not upload real participant data to this public repository.

Tests:

    cd research/pilot
    python -m unittest -v test_score

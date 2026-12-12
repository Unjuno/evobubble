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

    PYTHONPATH=. python -m unittest discover -s research/pilot -v

## Preparing a new benchmark

From repository root, use a new private directory outside Git. Generate a fresh random benchmark seed and answer key, then store the printed commitment independently in the study protocol before collecting any observations. The same benchmark can be regenerated with its private seed and the exact generator/runtime revision.

    PYTHONPATH=. python research/pilot/benchmark.py generate /private/new-pilot --per-domain 8
    PYTHONPATH=. python research/pilot/benchmark.py prompts /private/new-pilot/answer_key.json pre /private/pre-prompts.json --commitment FROZEN_DIGEST
    PYTHONPATH=. python research/pilot/benchmark.py manifest /private/new-pilot/answer_key.json /private/cohorts.json /private/manifest.json --commitment FROZEN_DIGEST
    PYTHONPATH=. python research/pilot/benchmark.py grade /private/new-pilot/answer_key.json /private/replies.jsonl /private/observations.csv --commitment FROZEN_DIGEST
    python research/pilot/score.py /private/manifest.json /private/observations.csv

FROZEN_DIGEST is the benchmark commitment captured independently, not a value copied from a possibly altered key. Prompt exports include only task IDs, domains and questions. The operator must give the right panel to the right isolated agent/arm at the right time, and must not provide the answer key or held-out solutions in training or feedback. The cohort file contains a JSON array of cohort objects as described above.

Each response JSONL row has agent_id, phase, task_id and response (a string or null for missing). Only pre/post observations are graded; strict signed ASCII integer responses are accepted. Nonconforming responses are abstentions. Duplicate or off-panel rows are rejected. The resulting CSV has no answer key. The manifest includes task_domains; the scorer reports the same contrasts and missing-data bounds separately by domain. No causal inference, model invocation, external cost accounting or automatic efficacy verdict is performed.

Question IDs use canonicalized instance content to avoid exact duplicate instances; this does not establish semantic independence or equal difficulty. Panel counts are matched across three task families. Optimization labels are checked by dynamic programming and bounded exhaustive enumeration. Protect the private seed, answer key, prompt schedule, raw replies and output files. The digest establishes a commitment to a particular key, not its provenance or trustworthiness; preserve the frozen digest separately. Do not upload participant data or actual seeds to GitHub.

## Local real-model integration (optional)

Install the pinned SDK requirements, separately provide a verified local llama-server executable and GGUF model, then run from repository root:

    PYTHONPATH=. python research/pilot/local_model_smoke.py --runtime /private/llama-server --model /private/model.gguf --sha256 EXPECTED_MODEL_SHA256 --rounds 2 --threads 2 --max-tokens 24 --output /private/new-smoke.json

Only loopback and generated bounded math questions are used. The fixed client adapter submits parsed integers or explicit abstention, fetches its own feedback and acknowledges receipt. No model-controlled tool execution, feedback learning or efficacy verdict. See ../../docs/REVIEW_RC6.md for tested runtime/model revisions and limitations. Do not publish model binaries, credentials or actual participant records.

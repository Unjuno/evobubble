# Membership ranking comparison — RC.7

This is a paired **synthetic selection study**, not a social-learning or real-LLM experiment. The live membership policy is unchanged.

## Design

48 agents, six seats, 48 days, last 24 days scored. The same generated observations and seven-day Wilson admission gate are used by all ten arms. Admission requires at least six observations, weighted count at least three, and the existing Wilson heuristic at least 0.30. Every arm ranks only this eligible pool. Ties use the fixed agent order. There is no endogenous learning, strategic response, or resource feedback from membership.

The daily latent success probability comes from a logistic transformation of a generated ability. Observation budgets range from 1 to 12 before binomial availability; the generator covers unequal and inverse-effort observations, sparse data, label noise, bias, common day effects, drift, reversals and missingness bursts. Exogenous label error is separate from latent ability. All distributions are analyst-chosen stress models, not fitted to real model measurements.

Metrics:
- Utility: sum of selected agents' true current success probabilities divided by six, counting vacancies as zero. This is expected individual success per seat, not team answer quality or a measure of general intelligence.
- Low-effort oracle recall: fraction of the eligible latent top-six selections whose nominal evaluation effort is at or below the world's median that are also selected by the candidate; accumulated across scored days, then averaged equally over worlds. Ties in effort are included. Worlds with no relevant oracle agent receive recall one (no missed opportunity); this convention and the conditional eligible pool limit fairness interpretation.
- Oracle gap: eligible oracle utility minus policy utility.
- Coverage: fraction of filled seats.
- Turnover: symmetric difference of successive membership sets divided by twice the seat count.

The training selection maximizes mean utility improvement among candidates satisfying point-estimate environment constraints: no worse than -0.5 percentage points utility and -3 points low-effort oracle recall. For the preselected candidate, the independent test requires a lower bound on mean utility improvement of at least +0.25 points and all environment lower bounds within the above margins. Bounds use paired society-level normal standard errors and a Bonferroni one-sided quantile across the primary mean and environment constraints; upper bounds give a failure rule. Environments are equally weighted. Other arms on the first test are exploratory. The margins and model are fixed in the scripts, not externally preregistered. Turnover is reported but not constrained.

## Result and separate confirmation

- Exploration: six environments x 96 worlds, ten arms (5,760 condition runs).
- First independent test: twelve environments x 256 worlds, ten arms (30,720 condition runs). The training-selected dual Bayesian arm fails; the dual Wilson arm is the sole exploratory pass.
- Freeze that single exploratory candidate before a new draw. Confirmation: sixteen environments x 384 new worlds (6,144 worlds, 61,440 condition runs calculated, only the candidate-versus-reference result used for the decision). Four added stresses: late reversal, rapid shifts, skewed effort, and a temporary missingness burst.

The confirmed dual Wilson candidate ranks by the seven-day score unless the absolute difference between the three-day and seven-day beta-smoothed means (prior pseudo-successes 3, pseudo-count 6) is at least 0.10 and three-day weighted evidence is at least six; then use the three-day Wilson score. The seven-day gate and six-seat capacity never change.

Confirmation: mean utility 79.1288% -> 79.7286%, +0.5999 pp; one-sided adjusted lower/upper bounds +0.5795/+0.6203 pp. Worst utility lower bound -0.1173 pp; worst low-effort recall lower bound -1.4788 pp. PASS under the stated synthetic constraints. Turnover increases 0.696 pp. Real-model efficacy, matched token costs, and welfare consequences remain untested. This is not evidence of a universal optimum.

## Reproduction

From repository root with NumPy 2.3.5 installed:

    PYTHONPATH=. python research/membership/compare.py
    PYTHONPATH=. python research/membership/confirm.py
    PYTHONPATH=. python -m unittest discover -s research/membership -v

The two JSON results were reproduced byte-for-byte in the original environment. Tests compare scalar service ranking to the vectorized research calculation for 256 generated evidence panels and check common-gate invariance and deterministic replay.

The service exposes the candidate only through trusted operator shadow evaluation:

    python -m evobubble --db /private/research.db shadow-policy arithmetic dual_wilson_shadow@1

No membership, access permission, account state or persisted active policy is changed. The candidate is deliberately absent from the live set-policy registry. Operator comparison is a diagnostic, not proof of effectiveness.

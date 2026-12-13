# Switching-aware membership experiment (RC.8)

Goal: reduce member turnover without hiding the utility cost. All arms see the same generated observations and fixed seven-day Wilson eligibility and six-seat capacity, as in RC.7. The two reference arms are seven-day Wilson and dual-timescale Wilson. No policy influences the agents' latent success probabilities, observation effort, or learning. No actual social learning or token costs are represented.

For a fixed eligible set, a previous member's departure incurs a hypothetical nonnegative penalty. Holding the estimated scores, penalties and eligible pool fixed for one decision, maximize the sum of the selected scores minus the sum of departure penalties. Dropping the constant sum of penalties of previous members shows that the objective is a sum of independent adjusted scores: add the departure penalty to each still-eligible incumbent's score, and select the highest K adjusted scores. Exchanging any selected lower score with an unselected higher score cannot decrease the objective; repeated exchanges yield an optimal set. Ties use deterministic agent order. This proof does not extend to intertemporal interactions, unknown true utility or learned costs. The test suite compares the one-step optimizer with all subsets in 128 small cases.

Simulation: 48 agents, six seats, 72 days, scored days 24–71 (48 days). Wilson scores and the dual-timescale switch reproduce the RC.7 formulas. Turnover is symmetric difference of successive memberships divided by twice capacity. Utility is expected correct success per seat, recall is eligible low-effort oracle recall (see RC.7 README). All arms use the same gate; vacancies count zero in utility. The penalty is in ranking-score units, not an estimate of actual switching loss.

Stage 1: seven fixed bonuses (0.003, 0.006, 0.01, 0.015, 0.02, 0.03, 0.05). Training 8 x 128 worlds, independent test 20 x 384 worlds, 9 arms = 78336 condition runs. Train seeds 8102026 and test seeds 8202026, plus per-environment offsets. The first train-selected candidate fails.

Stage 2: twelve adaptive bonuses (global, local, both). Global factor clips one minus the 75th percentile absolute smoothed short/long difference divided by a threshold; local factor clips one minus the nonnegative decline divided by a threshold. Both multiplies the two. Each bonus is multiplied by the appropriate factor. Training 20 x 128 worlds; new independent panel 25 x 384 worlds; 14 arms = 170240 condition runs. Seeds 8302026/8402026 with per-environment offsets. Added staggered/partial reversals, sparse flips, alternating effort and stable noisy labels. No training-feasible candidate; independent-panel results are exploratory.

Selection criteria (fixed in stability.py before simulation): mean utility loss vs dual <=0.10 pp, each environment utility loss <=0.50 pp and low-effort recall loss <=3 pp, turnover reduction >=15% relative to dual, and overall gain vs original Wilson >=0.25 pp. Training selects maximum turnover reduction among point-feasible candidates. Independent evaluation uses paired society normal bounds with Bonferroni one-sided correction over the three overall and two per-environment constraints. Lower bounds must satisfy every criterion. Opposite upper bounds can establish failure, otherwise uncertain. The reported bounds are not calibrated for arbitrary model misspecification or exploratory multiplicity. No candidate meets all criteria; no policy or state is deployed.

Reproduce with NumPy 2.3.5, from repository root:

    PYTHONPATH=. python research/membership/stability.py
    PYTHONPATH=. python research/membership/adaptive_stability.py
    PYTHONPATH=. python -m unittest discover -s research/membership -v

Full numeric records: stability_results.json and adaptive_stability_results.json. Output files are compact JSON. Both experiments were rerun with exactly matching numeric results. Simulated candidate selection is not a real empirical result. The two earlier real-model integration smoke runs are unchanged.

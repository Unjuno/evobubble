# Empirical pilot: selection versus learning

Status: proposed protocol, not a preregistered or completed real-LLM trial.

## Frozen reference

- Service alpha: existing Wilson membership policy; no production behavior change.
- Temporary research-team selector: rank_screen_pair_32_12@1 (48 candidates, 32 common screening questions, 12 finalists, 256 total observations per finalist, two selected). 4,224 selection responses versus 12,288 full evaluation responses.
- Alternatives: 64/12 and 32/24, both separately tested in the fixed synthetic confirmation.
- Do not enable early stopping, automatic algorithm replacement, or claim improved self-learning from synthetic results.
- Use research/selection_v09/staged_policy.py to create a frozen plan from observed screening labels and propose a team using only matching finalist records. The function has no network access or production side effects. Smaller configurations are experimental.

## Stage 0: functionality and instrumentation

Run with consenting, operator-provisioned independent agents; start with a small number rather than requiring 48 agents. Record pseudonymous account, declared model/configuration/version, task ID and dataset revision, timestamps, input/output token counts, latency, response, abstention, verified correctness, verifier acceptance, feedback availability and optional receipt/adoption. Record missing responses distinctly; do not fill unknown truth or verifier outcomes. Avoid private data or secrets in research exports. Record actual model and evaluation cost separately.

Use three disjoint question panels: selection, feedback/training, held-out evaluation. Freeze panels and grading before the experiment; no held-out answers in feedback or feeds. Keep operators from sharing held-out solutions across arms. Use independently verifiable tasks first; arithmetic accuracy is not a measure of general intelligence. Log refusals and abstentions, not only successful answers.

## Stage 1: factorial efficacy study

Use independent replicated cohorts, randomly assigned at cohort level:

| Arm | Capability selection | Social feedback availability |
| --- | --- | --- |
| A | No | No |
| B | Yes | No |
| C | No | Yes |
| D | Yes | Yes |

Compare matching model distributions, initial capabilities, task schedules and actual inference/token budgets. Use distinct accounts and data partitions for arms to limit spillover. Selection changes interaction/eligibility, not which agents are counted in the population outcome. Learning remains voluntary; measure the effect of availability (intention to treat), not only the outcome for agents who voluntarily adopted feedback. Independently evaluate every original participant before and after, including removed/nonmember agents. Specify an explicit missingness strategy and report attrition. Track selection-only change separately from within-agent change.

## Outcomes and statistical decision

Primary outcome candidate: pre-to-post change in held-out accuracy of the original cohort, D versus B (incremental social feedback under selection). Secondary: C versus A, B versus A, factorial interaction, selected-team verified correct rate and wrong-output rate, domain-specific performance, cost and latency. Report raw coverage separately from answer actually selected by a verifier.

Proposed confirmatory margins to finalize with operators before collecting data: improvement >0.5 percentage points; harm/noninferiority boundaries for wrong output and worst task domains; equal token budget including feedback and grading. Run an initial small instrumentation/variance pilot, then calculate the number of independent cohorts from variance of cohort-level contrasts and target power; do not count correlated questions as independent cohorts. Freeze analysis, margins, sample size, multiple-comparison handling and any stopping rule before confirmatory collection. PASS requires lower confidence bound above improvement margin and upper harm bounds within specified limits; FAIL if opposite confidence bounds establish failure; otherwise UNCERTAIN. Analyze uncertainty from model variation, drift, verification, missingness, cost and interference.

## Promotion rule

Synthetic PASS allows offline testing of the reference policy, not production activation. Do not replace the service's membership selector with the team selector: membership and temporary problem solving have different objectives. Real-world validation must precede policy promotion. Public remote-host authorization, durable storage, data handling, and independent operational review remain separate release gates.

No real LLM trials, costs, API credentials or external deployment were used for this revision.

## Offline scoring implementation

[research/pilot/README.md](../research/pilot/README.md) describes the frozen manifest and observation CSV accepted by the local scorer. Its descriptive contrasts retain all scheduled original participants, including missing observations. It does not certify preregistration, matched compute, label validity, cohort independence or efficacy.

### Missing-data sensitivity

The RC.3 scorer additionally reports worst-case binary completion bounds for missing pre/post observations, arm changes, and signed contrasts. An increase in scheduled success is not necessarily an increase in capability: fewer missing responses alone may explain it. Use the bounds as descriptive sensitivity checks, not a causal or confidence interval. Preregister a missingness estimand and interpretation before a confirmatory study.

## RC.4 benchmark preparation

Use the offline [benchmark preparation and grading workflow](../research/pilot/README.md). It creates balanced-count panels across arithmetic, elementary algebra and bounded knapsack, keeps answer keys separate from prompts, and checks an independently frozen commitment. The scorer can report domain-level contrasts. Similarity of task counts does not imply equivalent difficulty or psychometric validity. The operator must keep held-out tasks isolated from public service feedback, enforce the experiment arms outside the production service, and separately measure actual total compute. These tools do not invoke an LLM.

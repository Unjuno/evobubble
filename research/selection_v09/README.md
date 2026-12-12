# EvoBubble v0.10 — stopping study and independent confirmation

研究用のオフライン合成実験。サービスへの組み込み、GitHub更新、デプロイ、実LLMの呼び出しは行っていない。

## Decision

**Keep v0.9's rank_screen_pair_32_12 as the initial research policy.**
No shortened/stability-based rule passed all stricter v0.10 criteria. The fixed 192-question policy chosen on tuning was UNCERTAIN on the locked test panel. In a subsequent independent fixed-budget comparison, all three predeclared configurations passed the original v0.9 noninferiority gates. v0.9 had the lowest evaluation count. The 64/12 and 32/24 modes are conservative alternatives for future experiments, not validated adaptive switching rules. Stop tuning synthetic parameters for now; prioritize real-agent measurements.

## Reproduction

Python 3.13.5 / NumPy 2.3.5, AMD EPYC 9V74 virtual CPU (5 visible logical CPUs), one BLAS/OpenMP thread, no fixed clock, no GPU. The previous v0.9 generator and selection code are bundled unchanged. From this directory:

    python -m pip install -r requirements.txt
    python sequential.py
    python confirm.py
    python -m unittest -v test_sequential

The scripts produce JSON summaries and compressed NumPy arrays of the paired outcomes under `results/`. Six deterministic implementation tests passed. Wall times to calculation/summary (excluding array serialization) were 10.968 and 13.893 seconds, respectively, in this runtime. These are single measured runs, not throughput benchmarks.

## Sequential study

48 candidates, 32 common screening questions, 12 finalists, final pair of 2. Checkpoints at 32,64,96,128,160,192,224,256 total questions per finalist. The fixed v0.9 chooses the pair using all 256 questions; each pair utility is the v0.9 empirical checked-correct probability minus wrong-output probability plus half the pair mean accuracy, with the original capability and improvement guards. Compare full evaluation, v0.9, five truncated fixed budgets, eight successive-pair-stability variants, and three agreement-between-disjoint-halves variants. Stable/agreement rules use only observed prefixes and are heuristic, not anytime-valid confidence certificates.

Tuning: 8 environments ×64 independent worlds ×18 arms = 9,216 condition runs, seed base 30,100,000. Test: 17 environments ×192 independent worlds ×18 arms = 58,752 condition runs, base 33,100,000. The 17 include the previous 14 and three additional stress settings (strong joint shift, high label noise, and skewed rare specialization). Each world's 512 test tasks are held out from selection. Actual model response costs are not incurred; latent responses for all policies are generated offline. Reported cost counts only the selection/evaluation responses the policy would request, not testing, verification, inference tokens, or storage. Within a world arms are paired, not independent. Across environments the reported mean gives equal weight to each specified environment. All seeds are distinct from the prior v0.9 runs.

Locked selection rule: among tuning candidates meeting all point-estimate gates, choose the one with smallest mean evaluation count (break ties by checked accuracy/name). Compare to both full and v0.9: at least 10% further cost reduction vs v0.9; mean checked accuracy loss <=0.25 pp vs v0.9 and <=0.5 pp vs full; mean wrong-output increase <=0.1 pp for both. In each environment allow <=2 pp loss in checked accuracy/member accuracy, <=4 pp in worst task type, <=0.75 pp wrong-output increase. Simultaneous one-sided normal-approximation Bonferroni bounds across 141 declared constraints, including cost. The locked candidate was fixed_192, 3,456 evaluations (18.18% further saving), checked accuracy 78.2134%, difference -0.1971 pp vs v0.9 and -0.5491 pp vs full. Corrected mean lower bounds -0.3310 pp and -0.7111 pp respectively: UNCERTAIN. No new arm passed all gates, including exploratory arms. Reference-arm FAIL labels reflect the extra saving requirement, not a claim that reference algorithms failed their own original performance criteria. Only the tuning-selected arm has confirmatory interpretation; other sequential arms are exploratory.

## Independent fixed-budget confirmation

Following the sequential result, a separate study with three fixed, predefined configurations was run using a new, untouched seed range. It compares 32/12 (v0.9), 64/12, and 32/24 against full 48×256 evaluation. 17 environments ×384 fresh worlds ×4 arms = 26,112 condition runs. Base 37,100,000. The original full-reference noninferiority margins are retained, with >=40% cost reduction. Bonferroni bounds cover all 3×(2+17×4)=210 comparisons; z=3.493804. PASS means every declared lower bound satisfies its limit. FAIL means a bound on the opposite side establishes failure, or deterministic cost violates the requirement; otherwise UNCERTAIN. Among passing modes, select the minimum-cost one.

| configuration | responses | savings vs full | checked accuracy | mean difference vs full | corrected mean lower | worst-env corrected lower | status |
|---|---:|---:|---:|---:|---:|---:|---|
| Full |12288|0%|78.6705%|—|—|—|reference|
| 32/12 |4224|65.625%|78.3419%|-0.3285 pp|-0.4233 pp|-1.4572 pp|PASS|
| 64/12 |5376|56.25%|78.5504%|-0.1201 pp|-0.1912 pp|-1.1071 pp|PASS|
| 32/24 |6912|43.75%|78.6278%|-0.0427 pp|-0.0944 pp|-0.6165 pp|PASS|

Total 94,080 condition runs (512+3,264+6,528 independent synthetic worlds over the three phases, with paired arms). Costs and results are conditional on the synthetic generator. The confirmation is designed after the sequential study but before looking at its own seed panel. It is not external validation against independently collected real data. The intervals use normal approximations and are not distribution-free guarantees. No new real learning effects, general intelligence measure, or actual service performance is established. `delta_beneficial` reverses the sign of false_output only.

## Required next stage: empirical pilot, not more synthetic tuning

Freeze the initial policy and reference configurations. Build a versioned, deterministic evaluation corpus with training/feedback tasks separate from held-out tasks. Start with a few externally operated models; the 48-agent simulation budget is not required for the first functionality check. Pilot independent cohorts (not thousands of correlated questions as independent observations); pre-register the smallest practically relevant gain and harm margins, use pilot variance to set confirmatory sample size, and allocate equal actual inference/token budget. Randomize whole cohorts to prevent spillover between isolated and socially learning agents. Keep model/version and optional adoption records; estimate intention-to-treat effect of feedback availability separately from the descriptive selection effect. Include task diversity, uncertainty, no-response/abstention, verifier precision, actual tokens and cost. Ensure no held-out answers are disclosed in feedback, and protect private data. If results are null or negative, retain the research service's ability assessment/feedback functions without claiming self-improvement. Public-host deployment/authentication remains a separate gate.

## Repository review update

The original source files for the world generator, v0.9 budget study, v0.10 sequential study and fixed confirmation were transferred with matching SHA-256 hashes. The independent fixed confirmation was replayed on 2026-12-12; all reported statistics and statuses matched the original record exactly (excluding runtime). The staged adapter adds explicit observation-only inputs, frozen candidate and screening evidence, and a temporary team proposal. This is an offline experimental interface, not a new MCP service default. Original large per-world arrays are omitted; regenerate them using the scripts. See ../../docs/EMPIRICAL_PILOT.md for actual evaluation design.

    python -m unittest -v test_sequential test_staged_policy

The staged adapter rejects inconsistent screening labels, invalid dimensions, missing/nonbinary labels and mismatched IDs. Only actual supplied observations enter selection; panel separation and grading remain operator responsibilities. Smaller configurations are explicitly experimental.

## RC.5 final audit

Explicit imports replace previous wildcard imports, with no intended mathematical change. Replayed all 6,528 confirmation worlds on Python 3.12.3/NumPy 2.3.5; archived statistics and all decisions exactly reproduced (excluding runtime). Additional pair-utility oracle tests: python -m unittest -v test_final_audit. See ../../docs/FINAL_AUDIT_RC5.md.

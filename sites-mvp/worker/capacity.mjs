// Independent operational controls retain distinct names even if values coincide.
export const MVP_CAPACITY=Object.freeze({
  directoryPage:64,
  feedCandidates:200,
  registryPage:128, // Complete-snapshot fast path, not an installation-wide group limit.
  swarmFreshMs:7*86_400_000,
  swarmWindowMs:48*3_600_000,
  swarmMinDirectionSpanMs:1_800_000,
  swarmAttemptIntervalMs:5*60_000,
  swarmEvents:16_384,
});

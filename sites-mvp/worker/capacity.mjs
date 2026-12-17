// Independent operational controls retain distinct names even if values coincide.
export const MVP_CAPACITY=Object.freeze({
  activeAgents:128,
  agentIssuancePerCalendarMinute:8,
  browserSessions:4096,
  browserIssuancePerRollingMinute:60,
  browserCallsPerCalendarMinute:60,
  directoryPage:64,
  swarmMembers:80,
  swarmGroups:128,
  swarmFreshMs:7*86_400_000,
  swarmEvents:16_384,
});

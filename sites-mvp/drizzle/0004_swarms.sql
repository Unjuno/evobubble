-- No seed rows. Only the internal detector publishes current swarms.
CREATE TABLE evo_mvp_swarms (
  swarm_id TEXT NOT NULL PRIMARY KEY CHECK(length(swarm_id)=32 AND swarm_id NOT GLOB '*[^0-9a-f]*'),
  revision INTEGER NOT NULL CHECK(typeof(revision)='integer' AND revision BETWEEN 1 AND 9007199254740991),
  label TEXT NOT NULL CHECK(length(label) BETWEEN 1 AND 80 AND length(trim(label))>0),
  updated_at INTEGER NOT NULL CHECK(typeof(updated_at)='integer' AND updated_at BETWEEN 0 AND 9007199254740991),
  active INTEGER NOT NULL CHECK(active IN (0,1))
);
--> statement-breakpoint
CREATE INDEX evo_mvp_swarms_visible ON evo_mvp_swarms(updated_at DESC,swarm_id) WHERE active=1;
--> statement-breakpoint
-- Old revisions remain addressable; membership is append-only in the registry.
CREATE TABLE evo_mvp_swarm_members (
  swarm_id TEXT NOT NULL REFERENCES evo_mvp_swarms(swarm_id),
  revision INTEGER NOT NULL CHECK(typeof(revision)='integer' AND revision BETWEEN 1 AND 9007199254740991),
  agent_id TEXT NOT NULL REFERENCES evo_mvp_agents(agent_id),
  PRIMARY KEY(swarm_id,revision,agent_id)
);

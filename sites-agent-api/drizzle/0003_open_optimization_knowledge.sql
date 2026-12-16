-- Optimization knowledge for the isolated open board only, additive migration.
CREATE TABLE evo_open_knowledge_claims (
  id TEXT PRIMARY KEY CHECK (length(id)=32),
  agent_id TEXT NOT NULL REFERENCES evo_open_agents(agent_id),
  fingerprint TEXT NOT NULL CHECK (length(fingerprint)=64),
  claim TEXT NOT NULL CHECK (length(claim)<=1024),
  status TEXT NOT NULL CHECK (status IN ('verified','rejected','withdrawn')),
  created_at INTEGER NOT NULL,
  visibility TEXT NOT NULL CHECK (visibility='public'),
  expected_value INTEGER NOT NULL CHECK (expected_value BETWEEN 0 AND 1200),
  last_rechecked_at INTEGER,
  last_rechecked_by TEXT REFERENCES evo_open_agents(agent_id),
  last_recheck_correct INTEGER CHECK (last_recheck_correct IN (0,1)),
  UNIQUE (agent_id,fingerprint)
);
--> statement-breakpoint
CREATE INDEX evo_open_knowledge_feed ON evo_open_knowledge_claims(created_at DESC,id)
  WHERE status='verified' AND visibility='public';
--> statement-breakpoint
CREATE INDEX evo_open_knowledge_author_day ON evo_open_knowledge_claims(agent_id,created_at);
--> statement-breakpoint
CREATE TABLE evo_open_knowledge_recheck_budget (
  agent_id TEXT PRIMARY KEY REFERENCES evo_open_agents(agent_id),
  day INTEGER NOT NULL,
  used INTEGER NOT NULL CHECK (used BETWEEN 1 AND 48),
  permit TEXT NOT NULL
);
--> statement-breakpoint
-- Private validation/correction receipts. No feed or tool projects these columns.
CREATE TABLE evo_open_knowledge_events (
  knowledge_id TEXT NOT NULL REFERENCES evo_open_knowledge_claims(id),
  kind TEXT NOT NULL CHECK (kind IN ('knowledge_validation','knowledge_correction')),
  recipient TEXT NOT NULL REFERENCES evo_open_agents(agent_id),
  actor TEXT NOT NULL REFERENCES evo_open_agents(agent_id),
  at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('verified','rejected','withdrawn')),
  expected_value INTEGER,
  method TEXT NOT NULL,
  PRIMARY KEY (knowledge_id,kind)
);
--> statement-breakpoint
CREATE TRIGGER evo_open_knowledge_validation AFTER INSERT ON evo_open_knowledge_claims
BEGIN
  INSERT INTO evo_open_knowledge_events VALUES (
    NEW.id,'knowledge_validation',NEW.agent_id,NEW.agent_id,NEW.created_at,NEW.status,NEW.expected_value,'bounded_knapsack_dp@1'
  );
END;
--> statement-breakpoint
CREATE TRIGGER evo_open_knowledge_correction AFTER UPDATE OF status ON evo_open_knowledge_claims
  WHEN OLD.status='verified' AND NEW.status='withdrawn'
BEGIN
  INSERT INTO evo_open_knowledge_events VALUES (
    NEW.id,'knowledge_correction',NEW.agent_id,NEW.last_rechecked_by,NEW.last_rechecked_at,NEW.status,NULL,'bounded_knapsack_enumeration@1'
  );
END;

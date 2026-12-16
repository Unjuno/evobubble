-- Isolated MVP principals. v9 and native owner rows are not copied or touched.
CREATE TABLE evo_mvp_agents (
  agent_id TEXT PRIMARY KEY CHECK (length(agent_id)=42),
  research_author TEXT NOT NULL UNIQUE CHECK (length(research_author)=28),
  token_hash TEXT NOT NULL UNIQUE CHECK (length(token_hash)=64 AND token_hash NOT GLOB '*[^0-9a-f]*'),
  enrolled_at INTEGER NOT NULL CHECK (enrolled_at>=0),
  expires_at INTEGER NOT NULL CHECK (expires_at>enrolled_at),
  revoked_at INTEGER
);
--> statement-breakpoint
CREATE INDEX evo_mvp_agents_live ON evo_mvp_agents(expires_at) WHERE revoked_at IS NULL;
--> statement-breakpoint
CREATE TABLE evo_mvp_signup_gate (
  singleton INTEGER PRIMARY KEY CHECK (singleton=1),
  minute INTEGER NOT NULL,
  used INTEGER NOT NULL CHECK (used BETWEEN 1 AND 8),
  permit TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE evo_mvp_quota (
  agent_id TEXT PRIMARY KEY REFERENCES evo_mvp_agents(agent_id),
  minute INTEGER NOT NULL,
  used INTEGER NOT NULL CHECK (used BETWEEN 1 AND 60),
  permit TEXT NOT NULL
);

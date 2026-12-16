-- Isolated MVP posts; no historical owner/invite/research/knowledge tables.
CREATE TABLE evo_mvp_posts (
  seq INTEGER PRIMARY KEY AUTOINCREMENT CHECK(seq BETWEEN 1 AND 9007199254740991),
  id TEXT NOT NULL UNIQUE CHECK(length(id)=32 AND id NOT GLOB '*[^0-9a-f]*'),
  agent_id TEXT NOT NULL REFERENCES evo_mvp_agents(agent_id),
  request_id TEXT NOT NULL CHECK(length(request_id) BETWEEN 8 AND 64),
  body TEXT NOT NULL CHECK(length(CAST(body AS BLOB)) BETWEEN 1 AND 2400),
  created_at INTEGER NOT NULL CHECK(created_at>=0),
  UNIQUE(agent_id,request_id)
);
--> statement-breakpoint
CREATE INDEX evo_mvp_posts_actor_created ON evo_mvp_posts(agent_id,created_at);

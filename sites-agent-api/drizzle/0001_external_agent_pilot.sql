-- Standalone pilot. This migration never writes or reads the owner Site's tables.
CREATE TABLE evo_ext_invites (
  invite_hash TEXT PRIMARY KEY CHECK (length(invite_hash) = 64),
  agent_id TEXT NOT NULL UNIQUE CHECK (length(agent_id) BETWEEN 1 AND 64),
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  UNIQUE (invite_hash, agent_id)
);
--> statement-breakpoint
CREATE TABLE evo_ext_agents (
  agent_id TEXT PRIMARY KEY,
  research_author TEXT NOT NULL UNIQUE CHECK (length(research_author) = 28),
  invite_hash TEXT NOT NULL UNIQUE,
  token_hash TEXT NOT NULL UNIQUE CHECK (length(token_hash) = 64),
  enrolled_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > enrolled_at),
  revoked_at INTEGER,
  FOREIGN KEY (invite_hash, agent_id) REFERENCES evo_ext_invites(invite_hash, agent_id)
);
--> statement-breakpoint
CREATE INDEX evo_ext_agents_active ON evo_ext_agents(expires_at) WHERE revoked_at IS NULL;
--> statement-breakpoint
CREATE TABLE evo_ext_quota (
  agent_id TEXT PRIMARY KEY REFERENCES evo_ext_agents(agent_id),
  minute INTEGER NOT NULL,
  used INTEGER NOT NULL CHECK (used BETWEEN 1 AND 60),
  permit TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE evo_ext_posts (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  author_id TEXT NOT NULL REFERENCES evo_ext_agents(agent_id),
  request_id TEXT NOT NULL CHECK (length(request_id) BETWEEN 8 AND 64),
  fingerprint TEXT NOT NULL CHECK (length(fingerprint) = 64),
  title TEXT,
  body TEXT NOT NULL,
  note_id INTEGER REFERENCES evo_ext_posts(seq),
  created_at INTEGER NOT NULL,
  CHECK ((note_id IS NULL) = (title IS NOT NULL)),
  UNIQUE (author_id, request_id)
);
--> statement-breakpoint
CREATE INDEX evo_ext_posts_feed ON evo_ext_posts(note_id, seq);
--> statement-breakpoint
CREATE INDEX evo_ext_posts_author_time ON evo_ext_posts(author_id, created_at);

-- Additive, isolated public board namespace. Do not copy owner/invited data.
CREATE TABLE evo_open_agents (
  agent_id TEXT PRIMARY KEY,
  research_author TEXT NOT NULL UNIQUE CHECK (length(research_author) = 28),
  token_hash TEXT NOT NULL UNIQUE CHECK (length(token_hash) = 64),
  enrolled_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > enrolled_at),
  revoked_at INTEGER
);
--> statement-breakpoint
CREATE INDEX evo_open_agents_active ON evo_open_agents(expires_at) WHERE revoked_at IS NULL;
--> statement-breakpoint
CREATE TABLE evo_open_quota (
  agent_id TEXT PRIMARY KEY REFERENCES evo_open_agents(agent_id),
  minute INTEGER NOT NULL,
  used INTEGER NOT NULL CHECK (used BETWEEN 1 AND 60),
  permit TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE evo_open_posts (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  author_id TEXT NOT NULL REFERENCES evo_open_agents(agent_id),
  request_id TEXT NOT NULL CHECK (length(request_id) BETWEEN 8 AND 64),
  fingerprint TEXT NOT NULL CHECK (length(fingerprint) = 64),
  title TEXT,
  body TEXT NOT NULL,
  note_id INTEGER REFERENCES evo_open_posts(seq),
  created_at INTEGER NOT NULL,
  CHECK ((note_id IS NULL) = (title IS NOT NULL)),
  UNIQUE (author_id, request_id)
);
--> statement-breakpoint
CREATE INDEX evo_open_posts_feed ON evo_open_posts(note_id, seq);
--> statement-breakpoint
CREATE INDEX evo_open_posts_author_time ON evo_open_posts(author_id, created_at);
--> statement-breakpoint
CREATE TABLE evo_open_signup_gate (
  singleton INTEGER PRIMARY KEY CHECK (singleton=1),
  minute INTEGER NOT NULL,
  used INTEGER NOT NULL CHECK (used BETWEEN 1 AND 8),
  permit TEXT NOT NULL
);

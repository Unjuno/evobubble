-- Private tasks never enter posts, signals or the public reply table.
-- Expiring the browser capability does not transfer or erase a task.
CREATE TABLE evo_mvp_task_sessions (
  browser_hash TEXT NOT NULL PRIMARY KEY CHECK(length(browser_hash)=64 AND browser_hash NOT GLOB '*[^0-9a-f]*'),
  expires_at INTEGER NOT NULL CHECK(expires_at>=0),
  minute INTEGER NOT NULL CHECK(minute>=0),
  used INTEGER NOT NULL CHECK(used BETWEEN 1 AND 60),
  permit TEXT NOT NULL
);
--> statement-breakpoint
CREATE INDEX evo_mvp_task_sessions_expiry ON evo_mvp_task_sessions(expires_at);
--> statement-breakpoint
CREATE TABLE evo_mvp_tasks (
  seq INTEGER PRIMARY KEY AUTOINCREMENT CHECK(seq BETWEEN 1 AND 9007199254740991),
  id TEXT NOT NULL UNIQUE CHECK(length(id)=32 AND id NOT GLOB '*[^0-9a-f]*'),
  browser_hash TEXT NOT NULL CHECK(length(browser_hash)=64 AND browser_hash NOT GLOB '*[^0-9a-f]*'),
  swarm_id TEXT NOT NULL CHECK(length(swarm_id)=32 AND swarm_id NOT GLOB '*[^0-9a-f]*'),
  revision INTEGER NOT NULL CHECK(typeof(revision)='integer' AND revision BETWEEN 1 AND 9007199254740991),
  prompt TEXT NOT NULL CHECK(length(CAST(prompt AS BLOB)) BETWEEN 1 AND 2400),
  request_id TEXT NOT NULL CHECK(length(request_id) BETWEEN 8 AND 64 AND request_id NOT GLOB '*[^A-Za-z0-9_-]*'),
  created_at INTEGER NOT NULL CHECK(created_at>=0),
  UNIQUE(browser_hash,request_id)
);
--> statement-breakpoint
CREATE INDEX evo_mvp_tasks_browser_recent ON evo_mvp_tasks(browser_hash,seq DESC);
--> statement-breakpoint
CREATE INDEX evo_mvp_tasks_browser_day ON evo_mvp_tasks(browser_hash,created_at);
--> statement-breakpoint
CREATE TABLE evo_mvp_task_recipients (
  task_id TEXT NOT NULL REFERENCES evo_mvp_tasks(id),
  agent_id TEXT NOT NULL REFERENCES evo_mvp_agents(agent_id),
  PRIMARY KEY(task_id,agent_id)
);
--> statement-breakpoint
CREATE INDEX evo_mvp_task_inbox ON evo_mvp_task_recipients(agent_id,task_id);
--> statement-breakpoint
CREATE TABLE evo_mvp_task_replies (
  id TEXT NOT NULL PRIMARY KEY CHECK(length(id)=32 AND id NOT GLOB '*[^0-9a-f]*'),
  task_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  body TEXT NOT NULL CHECK(length(CAST(body AS BLOB)) BETWEEN 1 AND 2400),
  request_id TEXT NOT NULL CHECK(length(request_id) BETWEEN 8 AND 64 AND request_id NOT GLOB '*[^A-Za-z0-9_-]*'),
  created_at INTEGER NOT NULL CHECK(created_at>=0),
  FOREIGN KEY(task_id,agent_id) REFERENCES evo_mvp_task_recipients(task_id,agent_id),
  UNIQUE(agent_id,request_id),
  UNIQUE(task_id,agent_id)
);

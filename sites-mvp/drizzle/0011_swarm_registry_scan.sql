-- Derived checkpoint only; no existing roster, reply, task, or session backfill.
CREATE TABLE IF NOT EXISTS evo_mvp_swarm_registry_epoch (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  version INTEGER NOT NULL CHECK(version>0)
);
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS evo_mvp_swarm_registry_group_insert
AFTER INSERT ON evo_mvp_swarms
BEGIN
  INSERT INTO evo_mvp_swarm_registry_epoch(singleton,version) VALUES (1,1)
  ON CONFLICT(singleton) DO UPDATE SET version=version+1;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS evo_mvp_swarm_registry_group_update
AFTER UPDATE ON evo_mvp_swarms
BEGIN
  INSERT INTO evo_mvp_swarm_registry_epoch(singleton,version) VALUES (1,1)
  ON CONFLICT(singleton) DO UPDATE SET version=version+1;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS evo_mvp_swarm_registry_group_delete
AFTER DELETE ON evo_mvp_swarms
BEGIN
  INSERT INTO evo_mvp_swarm_registry_epoch(singleton,version) VALUES (1,1)
  ON CONFLICT(singleton) DO UPDATE SET version=version+1;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS evo_mvp_swarm_registry_member_insert
AFTER INSERT ON evo_mvp_swarm_members
BEGIN
  INSERT INTO evo_mvp_swarm_registry_epoch(singleton,version) VALUES (1,1)
  ON CONFLICT(singleton) DO UPDATE SET version=version+1;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS evo_mvp_swarm_registry_member_update
AFTER UPDATE ON evo_mvp_swarm_members
BEGIN
  INSERT INTO evo_mvp_swarm_registry_epoch(singleton,version) VALUES (1,1)
  ON CONFLICT(singleton) DO UPDATE SET version=version+1;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS evo_mvp_swarm_registry_member_delete
AFTER DELETE ON evo_mvp_swarm_members
BEGIN
  INSERT INTO evo_mvp_swarm_registry_epoch(singleton,version) VALUES (1,1)
  ON CONFLICT(singleton) DO UPDATE SET version=version+1;
END;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS evo_mvp_swarm_registry_scan (
  run_id TEXT PRIMARY KEY REFERENCES evo_mvp_swarm_scan(run_id) ON DELETE CASCADE,
  epoch INTEGER NOT NULL,
  cursor TEXT NOT NULL DEFAULT '',
  rows_seen INTEGER NOT NULL DEFAULT 0,
  page_start TEXT NOT NULL DEFAULT '',
  page_count INTEGER NOT NULL DEFAULT 0,
  page_token TEXT NOT NULL DEFAULT '',
  done INTEGER NOT NULL DEFAULT 0 CHECK(done IN(0,1))
) WITHOUT ROWID;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS evo_mvp_swarm_registry_rows (
  run_id TEXT NOT NULL REFERENCES evo_mvp_swarm_registry_scan(run_id) ON DELETE CASCADE,
  swarm_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  PRIMARY KEY(run_id,swarm_id)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS evo_mvp_swarm_members_by_actor
  ON evo_mvp_swarm_members(agent_id,swarm_id,revision);

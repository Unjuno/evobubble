-- Derived observation state only; no ordinary replies or registry rows are rewritten.
CREATE TABLE IF NOT EXISTS evo_mvp_swarm_count_cursor (
  run_id TEXT PRIMARY KEY REFERENCES evo_mvp_swarm_scan(run_id) ON DELETE CASCADE,
  cursor_at INTEGER NOT NULL,
  cursor_seq INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS evo_mvp_swarm_count_pair (
  run_id TEXT NOT NULL REFERENCES evo_mvp_swarm_count_cursor(run_id) ON DELETE CASCADE,
  a TEXT NOT NULL, b TEXT NOT NULL CHECK(a<b),
  ab INTEGER NOT NULL CHECK(ab BETWEEN 0 AND 2),
  ba INTEGER NOT NULL CHECK(ba BETWEEN 0 AND 2),
  first_dir INTEGER NOT NULL CHECK(first_dir IN (0,1)),
  last_dir INTEGER NOT NULL CHECK(last_dir IN (0,1)),
  switches INTEGER NOT NULL CHECK(switches BETWEEN 0 AND 3),
  PRIMARY KEY(run_id,a,b)
) WITHOUT ROWID;

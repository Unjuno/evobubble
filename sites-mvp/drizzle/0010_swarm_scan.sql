-- Derived scan metadata only. Existing application tables are unchanged.
CREATE TABLE IF NOT EXISTS evo_mvp_swarm_scan (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1),
 run_id TEXT NOT NULL UNIQUE,
 cut_ms INTEGER NOT NULL,
 hi INTEGER NOT NULL,
 cursor_at INTEGER NOT NULL,
 cursor_seq INTEGER NOT NULL,
 base_at INTEGER NOT NULL,
 base_seq INTEGER NOT NULL,
 page_token TEXT NOT NULL DEFAULT '',
 done INTEGER NOT NULL DEFAULT 0 CHECK(done IN(0,1))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS evo_mvp_swarm_scan_pair (
 run_id TEXT NOT NULL REFERENCES evo_mvp_swarm_scan(run_id) ON DELETE CASCADE,
 src TEXT NOT NULL,
 dst TEXT NOT NULL,
 min_at INTEGER NOT NULL,
 max_at INTEGER NOT NULL CHECK(max_at>=min_at),
 PRIMARY KEY(run_id,src,dst)
) WITHOUT ROWID;

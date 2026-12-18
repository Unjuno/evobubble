-- Additive shared capacity-pilot state. This migration never changes user rows.
CREATE TABLE IF NOT EXISTS evo_mvp_capacity_pilot (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  generation INTEGER NOT NULL CHECK(generation>=0),
  paused INTEGER NOT NULL CHECK(paused IN(0,1)),
  cleanup_exhausted INTEGER NOT NULL CHECK(cleanup_exhausted IN(0,1)),
  measured_at INTEGER NOT NULL CHECK(measured_at>=0)
);
--> statement-breakpoint
INSERT INTO evo_mvp_capacity_pilot(singleton,generation,paused,cleanup_exhausted,measured_at)
VALUES (1,0,0,0,0) ON CONFLICT(singleton) DO NOTHING;

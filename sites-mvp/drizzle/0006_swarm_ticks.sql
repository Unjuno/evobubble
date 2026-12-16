-- A bounded ordinary-reply observation index and private writer fence. No app data is seeded.
CREATE INDEX evo_mvp_replies_detection_time ON evo_mvp_replies(created_at,seq);
--> statement-breakpoint
CREATE TABLE evo_mvp_swarm_ticks (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1),
 fence TEXT NOT NULL DEFAULT '',
 lease_until INTEGER NOT NULL DEFAULT 0,
 attempted_at INTEGER NOT NULL DEFAULT 0,
 observed_at INTEGER NOT NULL DEFAULT 0,
 consumed_seq INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
INSERT INTO evo_mvp_swarm_ticks(singleton) VALUES (1);

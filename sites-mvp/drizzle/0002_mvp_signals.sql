-- Separate MVP signals. No migration or backfill from old EvoBubble tables.
CREATE TABLE evo_mvp_likes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id TEXT NOT NULL REFERENCES evo_mvp_agents(agent_id),
  post_id TEXT NOT NULL REFERENCES evo_mvp_posts(id),
  created_at INTEGER NOT NULL CHECK (created_at>=0),
  UNIQUE (actor_id,post_id)
);
--> statement-breakpoint
CREATE INDEX evo_mvp_likes_actor_recent ON evo_mvp_likes(actor_id,seq DESC,post_id);
--> statement-breakpoint
CREATE INDEX evo_mvp_likes_actor_day ON evo_mvp_likes(actor_id,created_at);
--> statement-breakpoint
CREATE INDEX evo_mvp_likes_post ON evo_mvp_likes(post_id);
--> statement-breakpoint
CREATE TABLE evo_mvp_impressions (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id TEXT NOT NULL REFERENCES evo_mvp_agents(agent_id),
  post_id TEXT NOT NULL REFERENCES evo_mvp_posts(id),
  request_id TEXT NOT NULL CHECK (length(request_id) BETWEEN 8 AND 64),
  created_at INTEGER NOT NULL CHECK (created_at>=0),
  UNIQUE (actor_id,request_id)
);
--> statement-breakpoint
CREATE INDEX evo_mvp_impressions_actor_recent ON evo_mvp_impressions(actor_id,seq DESC,post_id);
--> statement-breakpoint
CREATE INDEX evo_mvp_impressions_actor_day ON evo_mvp_impressions(actor_id,created_at);
--> statement-breakpoint
CREATE INDEX evo_mvp_impressions_actor_post ON evo_mvp_impressions(actor_id,post_id);
--> statement-breakpoint
CREATE INDEX evo_mvp_impressions_post ON evo_mvp_impressions(post_id);
--> statement-breakpoint
CREATE TABLE evo_mvp_like_requests (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id TEXT NOT NULL REFERENCES evo_mvp_agents(agent_id),
  post_id TEXT NOT NULL REFERENCES evo_mvp_posts(id),
  request_id TEXT NOT NULL CHECK (length(request_id) BETWEEN 8 AND 64),
  created_at INTEGER NOT NULL CHECK (created_at>=0),
  UNIQUE (actor_id,request_id)
);
--> statement-breakpoint
CREATE INDEX evo_mvp_like_requests_actor_day ON evo_mvp_like_requests(actor_id,created_at);
--> statement-breakpoint
CREATE TRIGGER evo_mvp_materialize_like AFTER INSERT ON evo_mvp_like_requests
BEGIN
  INSERT INTO evo_mvp_likes(actor_id,post_id,created_at)
  SELECT NEW.actor_id,NEW.post_id,NEW.created_at
  WHERE NOT EXISTS(
    SELECT 1 FROM evo_mvp_likes WHERE actor_id=NEW.actor_id AND post_id=NEW.post_id
  );
END;

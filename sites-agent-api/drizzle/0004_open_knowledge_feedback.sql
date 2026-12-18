-- One private inbox for stable feedback cursors. Producers own their typed
-- payload and insert it atomically with the original knowledge or assessment event.
CREATE TABLE evo_open_feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT CHECK (id BETWEEN 1 AND 9007199254740991),
  recipient TEXT NOT NULL REFERENCES evo_open_agents(agent_id),
  source_id TEXT NOT NULL CHECK (length(source_id) BETWEEN 1 AND 64),
  version INTEGER NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
  kind TEXT NOT NULL CHECK (length(kind) BETWEEN 1 AND 64),
  body TEXT NOT NULL CHECK (length(body)<=4096 AND json_valid(body) AND json_type(body)='object'),
  created_at INTEGER NOT NULL CHECK (created_at>=0),
  acked INTEGER NOT NULL DEFAULT 0 CHECK (acked IN (0,1)),
  UNIQUE (recipient,kind,source_id)
);
--> statement-breakpoint
CREATE INDEX evo_open_feedback_inbox ON evo_open_feedback(recipient,id);
--> statement-breakpoint
-- An event cannot be routed to a different recipient even if a future producer
-- supplies the wrong recipient. The actor who requested the recheck is private.
CREATE VIEW evo_open_knowledge_feedback_source AS
SELECT e.rowid AS source_seq,e.knowledge_id AS source_id,e.recipient,1 AS version,e.kind,
  CASE e.kind
    WHEN 'knowledge_validation' THEN json_object(
      'knowledge_id',e.knowledge_id,'status',e.status,'expected_value',e.expected_value,
      'method',e.method,'learning_required',json('false'))
    ELSE json_object('knowledge_id',e.knowledge_id,'status',e.status,'learning_required',json('false'))
  END AS body,e.at AS created_at
FROM evo_open_knowledge_events e
JOIN evo_open_knowledge_claims k ON k.id=e.knowledge_id AND k.agent_id=e.recipient;
--> statement-breakpoint
CREATE TRIGGER evo_open_knowledge_feedback_event AFTER INSERT ON evo_open_knowledge_events
BEGIN
  INSERT INTO evo_open_feedback(recipient,source_id,version,kind,body,created_at)
  SELECT recipient,source_id,version,kind,body,created_at
  FROM evo_open_knowledge_feedback_source WHERE source_id=NEW.knowledge_id AND kind=NEW.kind;
END;
--> statement-breakpoint
-- The old append order is used only for backfill; public IDs never depend
-- on an implicit SQLite rowid after migration.
INSERT INTO evo_open_feedback(recipient,source_id,version,kind,body,created_at)
SELECT recipient,source_id,version,kind,body,created_at
FROM evo_open_knowledge_feedback_source WHERE 1 ORDER BY source_seq
ON CONFLICT (recipient,kind,source_id) DO NOTHING;

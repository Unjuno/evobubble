-- Optional exact-knowledge → unified private feedback bridge.
-- Requires the exact claims/events migration and the existing feedback ledger.
-- It must receive a new deployment ordinal after BOTH dependencies.
CREATE VIEW evo_open_exact_knowledge_feedback_source AS
SELECT e.rowid AS source_seq,
       'exact-knowledge:' || e.knowledge_id AS source_id,
       e.recipient,1 AS version,e.kind,
       CASE e.kind
         WHEN 'knowledge_validation' THEN json_object(
           'knowledge_id',e.knowledge_id,'status',e.status,'expected_value',e.expected_value,
           'method',e.method,'learning_required',json('false'))
         ELSE json_object('knowledge_id',e.knowledge_id,'status',e.status,'learning_required',json('false'))
       END AS body,e.at AS created_at
FROM evo_open_exact_knowledge_events e
JOIN evo_open_exact_knowledge_claims k
ON k.id=e.knowledge_id AND k.agent_id=e.recipient AND k.domain=e.domain;
--> statement-breakpoint
CREATE TRIGGER evo_open_exact_knowledge_feedback_event AFTER INSERT ON evo_open_exact_knowledge_events
BEGIN
  INSERT INTO evo_open_feedback(recipient,source_id,version,kind,body,created_at)
  SELECT recipient,source_id,version,kind,body,created_at
  FROM evo_open_exact_knowledge_feedback_source WHERE source_seq=NEW.rowid;
END;
--> statement-breakpoint
-- Append historical events in their original deterministic sequence. Never
-- recompute or replace any numeric cursor already issued by the shared ledger.
INSERT INTO evo_open_feedback(recipient,source_id,version,kind,body,created_at)
SELECT recipient,source_id,version,kind,body,created_at
FROM evo_open_exact_knowledge_feedback_source WHERE 1 ORDER BY source_seq
ON CONFLICT (recipient,kind,source_id) DO NOTHING;

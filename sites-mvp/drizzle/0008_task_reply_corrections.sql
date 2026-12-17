CREATE TABLE IF NOT EXISTS evo_mvp_task_reply_corrections (
 reply_id TEXT NOT NULL REFERENCES evo_mvp_task_replies(id),
 revision INTEGER NOT NULL CHECK(typeof(revision)='integer' AND revision BETWEEN 1 AND 9007199254740991),
 request_id TEXT NOT NULL CHECK(length(request_id) BETWEEN 8 AND 64 AND request_id NOT GLOB '*[^A-Za-z0-9_-]*'),
 body TEXT NOT NULL CHECK(length(CAST(body AS BLOB)) BETWEEN 1 AND 2400),
 created_at INTEGER NOT NULL CHECK(created_at>=0),
 PRIMARY KEY(reply_id, revision), UNIQUE(reply_id,request_id)
);

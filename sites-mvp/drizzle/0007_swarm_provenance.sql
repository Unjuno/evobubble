-- Schema only. Existing and manually registered rosters are not detector-owned.
ALTER TABLE evo_mvp_swarms
 ADD COLUMN automatic INTEGER NOT NULL DEFAULT 0 CHECK(automatic IN (0,1));

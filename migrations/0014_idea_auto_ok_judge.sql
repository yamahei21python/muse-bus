-- Phase C1/C2: persist the latest Gemini Decision auto_ok judgment per idea.
-- Additive only. Apply after 0013_d1_read_reduction.sql.
ALTER TABLE ideas ADD COLUMN auto_ok_judge_choice TEXT;
ALTER TABLE ideas ADD COLUMN auto_ok_judge_confidence REAL;
ALTER TABLE ideas ADD COLUMN auto_ok_judge_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE ideas ADD COLUMN auto_ok_judge_at TEXT;
ALTER TABLE ideas ADD COLUMN auto_ok_judge_model TEXT;
ALTER TABLE ideas ADD COLUMN auto_ok_judge_applied INTEGER NOT NULL DEFAULT 0 CHECK (auto_ok_judge_applied IN (0, 1));

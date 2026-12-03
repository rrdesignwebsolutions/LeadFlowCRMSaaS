ALTER TABLE ai_settings ADD COLUMN followup_sequence_enabled INTEGER NOT NULL DEFAULT 0
  CHECK (followup_sequence_enabled IN (0,1));
ALTER TABLE ai_settings ADD COLUMN followup_include_existing INTEGER NOT NULL DEFAULT 0
  CHECK (followup_include_existing IN (0,1));

CREATE TABLE ai_followup_sequence_steps (
  id TEXT PRIMARY KEY,
  first_job_id TEXT NOT NULL REFERENCES ai_followup_jobs(id) ON DELETE CASCADE,
  step INTEGER NOT NULL CHECK (step BETWEEN 2 AND 4),
  status TEXT NOT NULL DEFAULT 'processing' CHECK (status IN ('processing','sent','skipped','needs_review')),
  message_id TEXT,
  error_summary TEXT,
  locked_until TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (first_job_id,step)
);

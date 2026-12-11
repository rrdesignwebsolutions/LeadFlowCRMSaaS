ALTER TABLE ai_settings
  ADD COLUMN lead_classification_enabled INTEGER NOT NULL DEFAULT 0
  CHECK (lead_classification_enabled IN (0,1));

CREATE TABLE lead_classification_jobs (
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  inbound_external_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','processing','completed','cancelled','failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  locked_until TEXT,
  error_summary TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (organization_id,inbound_external_id)
);

CREATE INDEX idx_lead_classification_jobs_ready
  ON lead_classification_jobs(status,next_attempt_at,locked_until,created_at);

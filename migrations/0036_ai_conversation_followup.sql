ALTER TABLE ai_settings ADD COLUMN followup_enabled INTEGER NOT NULL DEFAULT 0 CHECK (followup_enabled IN (0,1));
ALTER TABLE ai_settings ADD COLUMN followup_enabled_at TEXT;

CREATE TABLE ai_followup_jobs (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  inbound_message_id TEXT NOT NULL,
  outbound_message_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'processing' CHECK (status IN ('processing','sent','skipped','failed','needs_review')),
  message_id TEXT,
  error_summary TEXT,
  locked_until TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (organization_id, conversation_id, inbound_message_id)
);

CREATE INDEX idx_ai_followup_conversation ON ai_followup_jobs(organization_id, conversation_id, status);
CREATE INDEX idx_ai_followup_processing ON ai_followup_jobs(status, locked_until);

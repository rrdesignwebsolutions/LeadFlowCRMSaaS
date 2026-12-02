ALTER TABLE ai_settings ADD COLUMN learning_enabled INTEGER NOT NULL DEFAULT 0
  CHECK (learning_enabled IN (0,1));
ALTER TABLE ai_settings ADD COLUMN learning_reference_user_id TEXT
  REFERENCES users(id) ON DELETE SET NULL;

CREATE TABLE ai_learning_profiles (
  organization_id TEXT PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  reference_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  profile TEXT NOT NULL DEFAULT '',
  last_processed_message_rowid INTEGER NOT NULL DEFAULT 0,
  last_processed_webchat_rowid INTEGER NOT NULL DEFAULT 0,
  last_processed_sale_rowid INTEGER NOT NULL DEFAULT 0,
  learned_samples INTEGER NOT NULL DEFAULT 0,
  last_learned_at TEXT,
  lock_token TEXT,
  locked_until TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_messages_reference_learning
  ON messages(organization_id,sent_by,direction,is_ai,status);
CREATE INDEX idx_webchat_messages_reference_learning
  ON webchat_messages(organization_id,sent_by,direction,status);
CREATE INDEX idx_sales_organization
  ON sales(organization_id);

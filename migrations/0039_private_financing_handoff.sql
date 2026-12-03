ALTER TABLE ai_settings ADD COLUMN financing_private_handoff_enabled INTEGER NOT NULL DEFAULT 0
  CHECK (financing_private_handoff_enabled IN (0,1));
ALTER TABLE conversations ADD COLUMN financing_private_inbound_id TEXT;

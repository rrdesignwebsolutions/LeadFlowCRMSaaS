ALTER TABLE asaas_events ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE asaas_events ADD COLUMN next_attempt_at TEXT NOT NULL DEFAULT '1970-01-01 00:00:00';

CREATE INDEX idx_asaas_events_retry ON asaas_events(status, event, next_attempt_at);

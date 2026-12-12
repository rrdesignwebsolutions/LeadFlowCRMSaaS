CREATE TABLE asaas_events (
  id TEXT PRIMARY KEY,
  event TEXT NOT NULL,
  checkout_id TEXT,
  checkout_reference TEXT,
  subscription_id TEXT,
  payment_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processed')),
  received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  processed_at TEXT
);

CREATE INDEX idx_asaas_events_pending ON asaas_events(status, received_at);

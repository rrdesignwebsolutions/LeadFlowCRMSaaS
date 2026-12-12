CREATE TABLE asaas_subscriptions (
  organization_id TEXT PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  subscription_id TEXT NOT NULL UNIQUE,
  checkout_id TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE asaas_checkout_attempts (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  plan TEXT NOT NULL CHECK (plan IN ('essencial', 'pro', 'scale')),
  cycle TEXT NOT NULL CHECK (cycle IN ('monthly', 'annual')),
  amount_cents INTEGER NOT NULL,
  first_due_date TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('creating', 'ready', 'uncertain', 'failed', 'completed', 'canceled', 'expired')),
  checkout_id TEXT UNIQUE,
  checkout_url TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX idx_asaas_checkout_one_open
  ON asaas_checkout_attempts(organization_id)
  WHERE status IN ('creating', 'ready', 'uncertain', 'completed');

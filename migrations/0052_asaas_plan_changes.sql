ALTER TABLE asaas_subscriptions ADD COLUMN current_amount_cents INTEGER;

UPDATE asaas_subscriptions
SET current_amount_cents=(
  SELECT amount_cents FROM asaas_checkout_attempts
  WHERE checkout_id=asaas_subscriptions.checkout_id
);

CREATE TABLE asaas_plan_changes (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  from_plan TEXT NOT NULL,
  from_amount_cents INTEGER NOT NULL,
  to_plan TEXT NOT NULL CHECK (to_plan IN ('essencial', 'pro', 'scale')),
  to_amount_cents INTEGER NOT NULL,
  cycle TEXT NOT NULL CHECK (cycle IN ('monthly', 'annual')),
  status TEXT NOT NULL CHECK (status IN ('creating', 'uncertain', 'failed', 'completed')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX idx_asaas_plan_change_open
  ON asaas_plan_changes(organization_id)
  WHERE status IN ('creating', 'uncertain');

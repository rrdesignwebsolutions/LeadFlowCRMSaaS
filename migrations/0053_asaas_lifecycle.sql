CREATE TABLE asaas_billing_subscriptions (
  subscription_id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  checkout_id TEXT NOT NULL UNIQUE,
  plan TEXT NOT NULL CHECK (plan IN ('essencial', 'pro', 'scale')),
  cycle TEXT NOT NULL CHECK (cycle IN ('monthly', 'annual')),
  current_amount_cents INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'INACTIVE', 'DELETED')),
  canceled_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO asaas_billing_subscriptions(
  subscription_id,organization_id,checkout_id,plan,cycle,current_amount_cents
)
SELECT subscription_id,organization_id,checkout_id,plan,cycle,current_amount_cents
FROM asaas_subscriptions;

CREATE INDEX idx_asaas_billing_subscriptions_org
  ON asaas_billing_subscriptions(organization_id,status,created_at);
CREATE UNIQUE INDEX idx_asaas_billing_one_active_subscription
  ON asaas_billing_subscriptions(organization_id)
  WHERE status='ACTIVE';

CREATE TABLE asaas_billing_payments (
  payment_id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL REFERENCES asaas_billing_subscriptions(subscription_id) ON DELETE CASCADE,
  due_date TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  paid INTEGER NOT NULL CHECK (paid IN (0, 1)),
  paid_through TEXT NOT NULL,
  provider_status TEXT NOT NULL DEFAULT 'UNKNOWN',
  chargeback_status TEXT,
  sync_token TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO asaas_billing_payments(
  payment_id,subscription_id,due_date,amount_cents,paid,paid_through,sync_token,updated_at
)
SELECT payment_id,subscription_id,due_date,amount_cents,paid,paid_through,sync_token,updated_at
FROM asaas_payments;

CREATE INDEX idx_asaas_billing_payments_subscription
  ON asaas_billing_payments(subscription_id,paid,paid_through);

ALTER TABLE asaas_public_subscriptions
  ADD COLUMN status TEXT NOT NULL DEFAULT 'ACTIVE'
  CHECK (status IN ('ACTIVE', 'INACTIVE', 'DELETED'));
ALTER TABLE asaas_public_subscriptions ADD COLUMN canceled_at TEXT;
ALTER TABLE asaas_public_payments
  ADD COLUMN provider_status TEXT NOT NULL DEFAULT 'UNKNOWN';
ALTER TABLE asaas_public_payments ADD COLUMN chargeback_status TEXT;

CREATE TABLE asaas_refund_attempts (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  payment_id TEXT NOT NULL REFERENCES asaas_billing_payments(payment_id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('creating', 'uncertain', 'requested', 'completed', 'failed')),
  requested_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX idx_asaas_refund_one_open
  ON asaas_refund_attempts(payment_id)
  WHERE status IN ('creating', 'uncertain', 'requested', 'completed');

ALTER TABLE asaas_subscriptions ADD COLUMN plan TEXT;
ALTER TABLE asaas_subscriptions ADD COLUMN cycle TEXT;

UPDATE asaas_subscriptions SET
  plan=(SELECT plan FROM asaas_checkout_attempts WHERE checkout_id=asaas_subscriptions.checkout_id),
  cycle=(SELECT cycle FROM asaas_checkout_attempts WHERE checkout_id=asaas_subscriptions.checkout_id);

CREATE TABLE asaas_payments (
  payment_id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL REFERENCES asaas_subscriptions(subscription_id) ON DELETE CASCADE,
  due_date TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  paid INTEGER NOT NULL CHECK (paid IN (0, 1)),
  paid_through TEXT NOT NULL,
  sync_token TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_asaas_payments_subscription ON asaas_payments(subscription_id, paid, paid_through);

CREATE TABLE asaas_reconcile_locks (
  subscription_id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  locked_until TEXT NOT NULL
);

CREATE TABLE asaas_public_subscriptions (
  reference TEXT PRIMARY KEY REFERENCES asaas_public_checkouts(reference),
  subscription_id TEXT NOT NULL UNIQUE,
  checkout_id TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE asaas_public_payments (
  payment_id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL REFERENCES asaas_public_subscriptions(subscription_id),
  due_date TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  paid INTEGER NOT NULL CHECK (paid IN (0, 1)),
  paid_through TEXT NOT NULL,
  sync_token TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_asaas_public_payments_subscription
  ON asaas_public_payments(subscription_id, paid, paid_through);

CREATE TABLE asaas_public_checkouts (
  token_hash TEXT PRIMARY KEY,
  reference TEXT NOT NULL UNIQUE,
  plan TEXT NOT NULL CHECK (plan IN ('essencial', 'pro', 'scale')),
  cycle TEXT NOT NULL CHECK (cycle IN ('monthly', 'annual')),
  amount_cents INTEGER NOT NULL,
  first_due_date TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('creating', 'ready', 'uncertain', 'failed', 'completed', 'canceled', 'expired')),
  checkout_id TEXT UNIQUE,
  checkout_url TEXT,
  claimed_organization_id TEXT REFERENCES organizations(id) DEFERRABLE INITIALLY DEFERRED,
  claimed_at TEXT,
  claim_nonce TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

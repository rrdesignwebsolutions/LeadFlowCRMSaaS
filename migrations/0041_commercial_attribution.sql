ALTER TABLE leads ADD COLUMN source TEXT NOT NULL DEFAULT 'unknown'
  CHECK (source IN ('unknown','meta_ads','google_ads','instagram_organic','referral','whatsapp_direct','in_person','returning_customer','organic_website'));
ALTER TABLE leads ADD COLUMN source_method TEXT NOT NULL DEFAULT 'unknown'
  CHECK (source_method IN ('unknown','automatic','manual'));

ALTER TABLE sales ADD COLUMN source TEXT NOT NULL DEFAULT 'unknown'
  CHECK (source IN ('unknown','meta_ads','google_ads','instagram_organic','referral','whatsapp_direct','in_person','returning_customer','organic_website'));
ALTER TABLE sales ADD COLUMN seller_id TEXT REFERENCES users(id);
ALTER TABLE sales ADD COLUMN model TEXT;
ALTER TABLE sales ADD COLUMN request_key TEXT;
CREATE UNIQUE INDEX idx_sales_request_key ON sales(organization_id,request_key) WHERE request_key IS NOT NULL;

CREATE TABLE commercial_ad_spend (
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  spend_date TEXT NOT NULL,
  platform TEXT NOT NULL CHECK (platform IN ('meta_ads','google_ads')),
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  updated_by TEXT NOT NULL REFERENCES users(id),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (organization_id, spend_date, platform)
);

CREATE TABLE commercial_monthly_goals (
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  month TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  updated_by TEXT NOT NULL REFERENCES users(id),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (organization_id, month)
);

CREATE INDEX idx_sales_commercial ON sales(organization_id,sold_at);
